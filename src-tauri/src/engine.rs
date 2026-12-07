//! Fuzz engine: payload generation, marker substitution, throttling and HTTP.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, Semaphore};

pub const MARK: char = '§';

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeaderKV {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestTemplate {
    pub method: String,
    pub url: String,
    pub headers: Vec<HeaderKV>,
    pub body: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Encoding {
    Auto,
    None,
    Url,
    Json,
    Base64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub name: String,
    #[serde(default)]
    pub default: String,
    pub values: Vec<String>,
    pub encoding: Encoding,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Sniper,
    BatteringRam,
    Pitchfork,
    Clusterbomb,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub concurrency: usize,
    pub delay_ms: u64,
    pub jitter_ms: u64,
    pub timeout_ms: u64,
    pub max_requests: u64,
    pub follow_redirects: bool,
    pub insecure_tls: bool,
    pub proxy: String,
    pub backoff_on_429: bool,
    pub body_preview_bytes: usize,
}

/// One identity to send the request as (a "session"): auth headers, auth
/// query params and `{{variables}}`. A run repeats every payload per variant.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Variant {
    pub label: String,
    #[serde(default)]
    pub headers: Vec<HeaderKV>,
    #[serde(default)]
    pub query: Vec<HeaderKV>,
    #[serde(default)]
    pub vars: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FuzzJob {
    pub run_id: String,
    pub request: RequestTemplate,
    pub markers: Vec<Marker>,
    pub mode: Mode,
    pub settings: Settings,
    #[serde(default)]
    pub variants: Vec<Variant>,
    /// Where this came from, for the console. `None` keeps it out of the console.
    #[serde(default)]
    pub console: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FuzzResult {
    pub run_id: String,
    pub index: u64,
    pub payloads: BTreeMap<String, String>,
    pub session: Option<String>,
    pub method: String,
    pub url: String,
    pub request_headers: Vec<(String, String)>,
    pub request_body: Option<String>,
    pub status: Option<u16>,
    pub length: usize,
    pub words: usize,
    pub lines: usize,
    pub time_ms: u64,
    /// Time until the response headers arrived.
    pub ttfb_ms: u64,
    pub content_type: Option<String>,
    pub headers: Vec<(String, String)>,
    pub body: String,
    pub truncated: bool,
    pub retries: u32,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FuzzDone {
    pub run_id: String,
    pub sent: u64,
    pub cancelled: bool,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

// ---------------------------------------------------------------- payloads

fn raw_total(markers: &[Marker], mode: Mode) -> u64 {
    if markers.is_empty() {
        return 1;
    }
    match mode {
        Mode::Sniper => markers.iter().map(|m| m.values.len() as u64).sum(),
        Mode::BatteringRam => markers[0].values.len() as u64,
        Mode::Pitchfork => markers.iter().map(|m| m.values.len() as u64).min().unwrap_or(0),
        Mode::Clusterbomb => markers
            .iter()
            .try_fold(1u64, |acc, m| acc.checked_mul(m.values.len() as u64))
            .unwrap_or(u64::MAX),
    }
}

/// Number of requests a job will send, after the `max_requests` cap.
pub fn total(job: &FuzzJob) -> u64 {
    let n = raw_total(&job.markers, job.mode).saturating_mul(job.variants.len().max(1) as u64);
    if job.settings.max_requests > 0 {
        n.min(job.settings.max_requests)
    } else {
        n
    }
}

/// The payload assignment for request number `i`, computed without
/// materialising the full (possibly huge) combination list.
pub fn payloads_at(markers: &[Marker], mode: Mode, mut i: u64) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> =
        markers.iter().map(|m| (m.name.clone(), m.default.clone())).collect();
    match mode {
        Mode::Sniper => {
            for m in markers {
                let n = m.values.len() as u64;
                if i < n {
                    out.insert(m.name.clone(), m.values[i as usize].clone());
                    break;
                }
                i -= n;
            }
        }
        Mode::BatteringRam => {
            if let Some(v) = markers.first().and_then(|m| m.values.get(i as usize)) {
                for m in markers {
                    out.insert(m.name.clone(), v.clone());
                }
            }
        }
        Mode::Pitchfork => {
            for m in markers {
                if let Some(v) = m.values.get(i as usize) {
                    out.insert(m.name.clone(), v.clone());
                }
            }
        }
        Mode::Clusterbomb => {
            // Mixed-radix decode: the last marker varies fastest.
            for m in markers.iter().rev() {
                let n = m.values.len() as u64;
                if n == 0 {
                    continue;
                }
                out.insert(m.name.clone(), m.values[(i % n) as usize].clone());
                i /= n;
            }
        }
    }
    out
}

// ------------------------------------------------------------ substitution

#[derive(Clone, Copy)]
pub(crate) enum BodyKind {
    Json,
    Form,
    Other,
}

#[derive(Clone, Copy)]
pub(crate) enum Ctx {
    Url,
    Header,
    Body(BodyKind),
}

fn encode(v: &str, enc: Encoding, ctx: Ctx) -> String {
    let enc = match (enc, ctx) {
        (Encoding::Auto, Ctx::Url) | (Encoding::Auto, Ctx::Body(BodyKind::Form)) => Encoding::Url,
        (Encoding::Auto, Ctx::Body(BodyKind::Json)) => Encoding::Json,
        (Encoding::Auto, _) => Encoding::None,
        (e, _) => e,
    };
    match enc {
        Encoding::None | Encoding::Auto => v.to_string(),
        Encoding::Url => urlencoding::encode(v).into_owned(),
        Encoding::Json => {
            let s = serde_json::to_string(v).unwrap_or_default();
            s[1..s.len() - 1].to_string()
        }
        Encoding::Base64 => base64::engine::general_purpose::STANDARD.encode(v),
    }
}

/// Replaces `§name§` tokens in a single pass, so a payload that itself
/// contains `§` is never substituted again.
pub(crate) fn fill(tpl: &str, markers: &[Marker], p: &BTreeMap<String, String>, ctx: Ctx) -> String {
    if !tpl.contains(MARK) {
        return tpl.to_string();
    }
    let parts: Vec<&str> = tpl.split(MARK).collect();
    let mut out = String::with_capacity(tpl.len() + 32);
    for (i, part) in parts.iter().enumerate() {
        if i % 2 == 0 {
            out.push_str(part);
        } else if i + 1 < parts.len() {
            match markers.iter().find(|m| m.name == *part) {
                Some(m) => {
                    let v = p.get(&m.name).map(String::as_str).unwrap_or("");
                    out.push_str(&encode(v, m.encoding, ctx));
                }
                None => {
                    out.push(MARK);
                    out.push_str(part);
                    out.push(MARK);
                }
            }
        } else {
            out.push(MARK);
            out.push_str(part);
        }
    }
    out
}

// --------------------------------------------------------------------- http

pub fn build_client(s: &Settings) -> Result<reqwest::Client, String> {
    let mut b = reqwest::Client::builder()
        .timeout(Duration::from_millis(s.timeout_ms.max(1)))
        .redirect(if s.follow_redirects {
            reqwest::redirect::Policy::limited(10)
        } else {
            reqwest::redirect::Policy::none()
        })
        .danger_accept_invalid_certs(s.insecure_tls)
        .pool_max_idle_per_host(s.concurrency.max(1));
    let proxy = s.proxy.trim();
    if !proxy.is_empty() {
        b = b.proxy(reqwest::Proxy::all(proxy).map_err(|e| format!("proxy: {e}"))?);
    }
    b.build().map_err(|e| e.to_string())
}

fn err_chain(e: &(dyn std::error::Error + 'static)) -> String {
    let mut s = e.to_string();
    let mut src = e.source();
    while let Some(inner) = src {
        let msg = inner.to_string();
        if !s.contains(&msg) {
            s.push_str(": ");
            s.push_str(&msg);
        }
        src = inner.source();
    }
    s
}

/// Replaces `{{name}}` with session variables. Unknown names are left as-is.
pub(crate) fn apply_vars(s: &str, vars: &BTreeMap<String, String>) -> String {
    if vars.is_empty() || !s.contains("{{") {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        match after.find("}}") {
            Some(end) => {
                let name = after[..end].trim();
                match vars.get(name) {
                    Some(v) => out.push_str(v),
                    None => out.push_str(&rest[start..start + 2 + end + 2]),
                }
                rest = &after[end + 2..];
            }
            None => {
                out.push_str(&rest[start..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

pub(crate) async fn send(
    client: &reqwest::Client,
    job: &FuzzJob,
    index: u64,
    payloads: BTreeMap<String, String>,
    variant: Option<&Variant>,
) -> FuzzResult {
    let r = &job.request;
    let m = &job.markers;
    let empty = BTreeMap::new();
    let vars = variant.map(|v| &v.vars).unwrap_or(&empty);
    let mut url = apply_vars(&fill(&r.url, m, &payloads, Ctx::Url), vars);
    let mut headers: Vec<(String, String)> = r
        .headers
        .iter()
        .filter(|h| !h.key.trim().is_empty())
        .map(|h| {
            (
                apply_vars(&fill(h.key.trim(), m, &payloads, Ctx::Header), vars),
                apply_vars(&fill(&h.value, m, &payloads, Ctx::Header), vars),
            )
        })
        .collect();
    if let Some(v) = variant {
        // Session auth wins over a request header with the same name.
        for h in v.headers.iter().filter(|h| !h.key.trim().is_empty()) {
            let key = apply_vars(h.key.trim(), vars);
            headers.retain(|(k, _)| !k.eq_ignore_ascii_case(&key));
            headers.push((key, apply_vars(&h.value, vars)));
        }
        for q in v.query.iter().filter(|q| !q.key.trim().is_empty()) {
            let (base, frag) = match url.find('#') {
                Some(i) => (url[..i].to_string(), url[i..].to_string()),
                None => (url.clone(), String::new()),
            };
            let sep = if base.contains('?') { '&' } else { '?' };
            url = format!(
                "{base}{sep}{}={}{frag}",
                urlencoding::encode(q.key.trim()),
                urlencoding::encode(&apply_vars(&q.value, vars))
            );
        }
    }
    let ct = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.to_ascii_lowercase())
        .unwrap_or_default();
    let kind = if ct.contains("json") {
        BodyKind::Json
    } else if ct.contains("x-www-form-urlencoded") {
        BodyKind::Form
    } else {
        BodyKind::Other
    };
    let body = r.body.as_ref().map(|b| apply_vars(&fill(b, m, &payloads, Ctx::Body(kind)), vars));
    let method = r.method.trim().to_uppercase();

    let mut res = FuzzResult {
        run_id: job.run_id.clone(),
        index,
        payloads,
        session: variant.map(|v| v.label.clone()),
        method: method.clone(),
        url: url.clone(),
        request_headers: headers.clone(),
        request_body: body.clone(),
        ..Default::default()
    };

    let start = Instant::now();
    let outcome = async {
        let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
        let mut rb = client.request(method, &url);
        for (k, v) in &headers {
            rb = rb.header(k.as_str(), v.as_str());
        }
        if let Some(b) = body {
            rb = rb.body(b);
        }
        let resp = rb.send().await.map_err(|e| err_chain(&e))?;
        let ttfb = start.elapsed().as_millis() as u64;
        let status = resp.status().as_u16();
        let hdrs: Vec<(String, String)> = resp
            .headers()
            .iter()
            .map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
            .collect();
        let bytes = resp.bytes().await.map_err(|e| err_chain(&e))?;
        Ok::<_, String>((status, hdrs, bytes, ttfb))
    }
    .await;
    res.time_ms = start.elapsed().as_millis() as u64;

    match outcome {
        Ok((status, hdrs, bytes, ttfb)) => {
            res.ttfb_ms = ttfb;
            let text = String::from_utf8_lossy(&bytes);
            res.status = Some(status);
            res.length = bytes.len();
            res.words = text.split_whitespace().count();
            res.lines = if bytes.is_empty() { 0 } else { text.lines().count() };
            res.content_type = hdrs
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
                .map(|(_, v)| v.clone());
            let cap = job.settings.body_preview_bytes.max(1);
            res.truncated = bytes.len() > cap;
            res.body = if res.truncated {
                String::from_utf8_lossy(&bytes[..cap]).into_owned()
            } else {
                text.into_owned()
            };
            res.headers = hdrs;
        }
        Err(e) => res.error = Some(e),
    }
    res
}

fn retry_after(r: &FuzzResult) -> Option<Duration> {
    r.headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("retry-after"))
        .and_then(|(_, v)| v.trim().parse::<u64>().ok())
        .map(|s| Duration::from_secs(s.min(300)))
}

/// Global throttle: every request start is spaced `delay + random(jitter)`
/// after the previous one, no matter how many workers are running.
async fn wait_turn(gate: &Mutex<Instant>, s: &Settings) {
    let jitter = if s.jitter_ms > 0 { fastrand::u64(0..=s.jitter_ms) } else { 0 };
    let spacing = Duration::from_millis(s.delay_ms + jitter);
    let target = {
        let mut g = gate.lock().await;
        let t = (*g).max(Instant::now());
        *g = t + spacing;
        t
    };
    tokio::time::sleep_until(tokio::time::Instant::from_std(target)).await;
}

pub async fn send_single(job: &FuzzJob) -> Result<FuzzResult, String> {
    let client = build_client(&job.settings)?;
    let payloads = job.markers.iter().map(|m| (m.name.clone(), m.default.clone())).collect();
    Ok(send(&client, job, 0, payloads, job.variants.first()).await)
}

pub async fn run(app: AppHandle, job: FuzzJob, cancel: Arc<AtomicBool>) {
    let started = Instant::now();
    let total = total(&job);
    let client = match build_client(&job.settings) {
        Ok(c) => c,
        Err(e) => {
            let _ = app.emit(
                "fuzz://done",
                FuzzDone { run_id: job.run_id.clone(), sent: 0, cancelled: false, elapsed_ms: 0, error: Some(e) },
            );
            return;
        }
    };
    let group = job.console.as_ref().and_then(|s| crate::console::group_start(s, total));
    let job = Arc::new(job);
    let sem = Arc::new(Semaphore::new(job.settings.concurrency.clamp(1, 512)));
    let gate = Arc::new(Mutex::new(Instant::now()));
    let sent = Arc::new(AtomicU64::new(0));
    let mut set = tokio::task::JoinSet::new();

    for i in 0..total {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let permit = match sem.clone().acquire_owned().await {
            Ok(p) => p,
            Err(_) => break,
        };
        wait_turn(&gate, &job.settings).await;
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let (client, job, app, sent, gate, cancel, group) =
            (client.clone(), job.clone(), app.clone(), sent.clone(), gate.clone(), cancel.clone(), group.clone());
        set.spawn(async move {
            let _permit = permit;
            // Sessions vary fastest so the same payload under each identity
            // lands side by side in the results.
            let nv = job.variants.len().max(1) as u64;
            let variant = job.variants.get((i % nv) as usize);
            let payloads = payloads_at(&job.markers, job.mode, i / nv);
            let mut attempt = 0u32;
            loop {
                let mut r = send(&client, &job, i, payloads.clone(), variant).await;
                if r.status == Some(429)
                    && job.settings.backoff_on_429
                    && attempt < 3
                    && !cancel.load(Ordering::Relaxed)
                {
                    attempt += 1;
                    let wait = retry_after(&r).unwrap_or(Duration::from_secs(2u64.pow(attempt)));
                    {
                        // Push the global gate back so every worker pauses.
                        let mut g = gate.lock().await;
                        let t = Instant::now() + wait;
                        if *g < t {
                            *g = t;
                        }
                    }
                    tokio::time::sleep(wait).await;
                    continue;
                }
                r.retries = attempt;
                sent.fetch_add(1, Ordering::Relaxed);
                let _ = app.emit("fuzz://result", &r);
                if let Some(g) = &group {
                    crate::console::group_tick(g, &r);
                }
                break;
            }
        });
        while set.try_join_next().is_some() {}
    }
    while set.join_next().await.is_some() {}
    if let Some(g) = &group {
        crate::console::group_end(g, cancel.load(Ordering::Relaxed));
    }

    let _ = app.emit(
        "fuzz://done",
        FuzzDone {
            run_id: job.run_id.clone(),
            sent: sent.load(Ordering::Relaxed),
            cancelled: cancel.load(Ordering::Relaxed),
            elapsed_ms: started.elapsed().as_millis() as u64,
            error: None,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk(name: &str, vals: &[&str]) -> Marker {
        Marker {
            name: name.into(),
            default: "d".into(),
            values: vals.iter().map(|s| s.to_string()).collect(),
            encoding: Encoding::Auto,
        }
    }

    #[test]
    fn totals() {
        let ms = vec![mk("a", &["1", "2", "3"]), mk("b", &["x", "y"])];
        assert_eq!(raw_total(&ms, Mode::Sniper), 5);
        assert_eq!(raw_total(&ms, Mode::Pitchfork), 2);
        assert_eq!(raw_total(&ms, Mode::Clusterbomb), 6);
        assert_eq!(raw_total(&ms, Mode::BatteringRam), 3);
    }

    #[test]
    fn clusterbomb_covers_all() {
        let ms = vec![mk("a", &["1", "2"]), mk("b", &["x", "y"])];
        let all: Vec<String> = (0..4)
            .map(|i| {
                let p = payloads_at(&ms, Mode::Clusterbomb, i);
                format!("{}{}", p["a"], p["b"])
            })
            .collect();
        assert_eq!(all, vec!["1x", "1y", "2x", "2y"]);
    }

    #[test]
    fn sniper_keeps_defaults() {
        let ms = vec![mk("a", &["1"]), mk("b", &["x"])];
        let p = payloads_at(&ms, Mode::Sniper, 1);
        assert_eq!((p["a"].as_str(), p["b"].as_str()), ("d", "x"));
    }

    /// End to end: a tiny local HTTP server echoes the request back.
    #[tokio::test]
    async fn sends_substituted_request() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let mut got = Vec::new();
            loop {
                let n = s.read(&mut buf).await.unwrap();
                got.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&got);
                if let Some(h) = text.find("\r\n\r\n") {
                    let len = text
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                        .unwrap_or(0);
                    if got.len() >= h + 4 + len {
                        break;
                    }
                }
            }
            let body = String::from_utf8_lossy(&got).to_string();
            let resp = format!("HTTP/1.1 418 I'm a teapot\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
            s.write_all(resp.as_bytes()).await.unwrap();
        });

        let job = FuzzJob {
            run_id: "t".into(),
            request: RequestTemplate {
                method: "post".into(),
                url: format!("http://{addr}/u/§id§"),
                headers: vec![
                    HeaderKV { key: "Content-Type".into(), value: "application/json".into() },
                    HeaderKV { key: "X-Role".into(), value: "§id§".into() },
                ],
                body: Some(r#"{"id":"§id§"}"#.into()),
            },
            markers: vec![mk("id", &["a/\"b"])],
            mode: Mode::Sniper,
            variants: vec![Variant {
                label: "admin".into(),
                headers: vec![HeaderKV { key: "x-role".into(), value: "Bearer {{tok}}".into() }],
                query: vec![HeaderKV { key: "api_key".into(), value: "k 1".into() }],
                vars: [("tok".to_string(), "T0K".to_string())].into(),
            }],
            settings: Settings {
                concurrency: 1, delay_ms: 0, jitter_ms: 0, timeout_ms: 5000, max_requests: 0,
                follow_redirects: false, insecure_tls: false, proxy: String::new(), backoff_on_429: false,
                body_preview_bytes: 65536,
            },
            console: None,
        };
        let client = build_client(&job.settings).unwrap();
        let r = send(&client, &job, 0, payloads_at(&job.markers, job.mode, 0), job.variants.first()).await;
        assert_eq!(r.status, Some(418), "{:?}", r.error);
        assert!(r.body.starts_with("POST /u/a%2F%22b?api_key=k%201 HTTP/1.1"), "{}", r.body);
        // The session header replaces the request's own X-Role header.
        assert!(r.body.to_ascii_lowercase().contains("x-role: bearer t0k"), "{}", r.body);
        assert!(!r.body.contains("a/\"b\r\n"), "{}", r.body);
        assert_eq!(r.session.as_deref(), Some("admin"));
        assert!(r.body.ends_with(r#"{"id":"a/\"b"}"#), "{}", r.body);
    }

    #[test]
    fn fill_encodes_by_context() {
        let ms = vec![mk("q", &[])];
        let p: BTreeMap<_, _> = [("q".to_string(), "a b\"&".to_string())].into();
        assert_eq!(fill("/s?q=§q§", &ms, &p, Ctx::Url), "/s?q=a%20b%22%26");
        assert_eq!(fill(r#"{"q":"§q§"}"#, &ms, &p, Ctx::Body(BodyKind::Json)), r#"{"q":"a b\"&"}"#);
        assert_eq!(fill("§unknown§ §q", &ms, &p, Ctx::Header), "§unknown§ §q");
    }
}
