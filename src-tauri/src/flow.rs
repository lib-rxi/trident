//! Flows: run a graph of requests in dependency order, extract values from
//! each response and feed them into later requests.

use crate::console;
use crate::engine::{self, BodyKind, Ctx, FuzzJob, FuzzResult, HeaderKV, Marker, Mode, RequestTemplate, Settings, Variant};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputDef {
    pub name: String,
    /// json | header | cookie | regex | status
    pub source: String,
    #[serde(default)]
    pub path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    /// var | header | query | gqlVar | jsonBody
    pub kind: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Transform {
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    /// "" | url | base64
    #[serde(default)]
    pub encoding: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub from: String,
    pub output: String,
    pub target: Target,
    #[serde(default)]
    pub transform: Transform,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub disabled: bool,
    pub request: RequestTemplate,
    #[serde(default)]
    pub markers: Vec<Marker>,
    #[serde(default)]
    pub variant: Option<Variant>,
    #[serde(default)]
    pub outputs: Vec<OutputDef>,
    #[serde(default)]
    pub inputs: Vec<Binding>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowJob {
    pub run_id: String,
    pub steps: Vec<Step>,
    pub settings: Settings,
    /// Run just this step, using `seed` for upstream outputs.
    #[serde(default)]
    pub only: Option<String>,
    #[serde(default)]
    pub seed: HashMap<String, BTreeMap<String, Value>>,
    /// Where this came from, for the console. `None` keeps it out of the console.
    #[serde(default)]
    pub console: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepEvent {
    pub run_id: String,
    pub node_id: String,
    /// running | done | failed | skipped
    pub state: String,
    pub result: Option<FuzzResult>,
    pub outputs: BTreeMap<String, Value>,
    /// Values that went into this step, keyed by "<node>.<output> → <target>".
    pub inputs: BTreeMap<String, String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowDone {
    pub run_id: String,
    pub cancelled: bool,
    pub error: Option<String>,
}

// ------------------------------------------------------------- ordering

/// Kahn's algorithm over the input bindings. Errors on cycles.
pub fn order(steps: &[Step]) -> Result<Vec<usize>, String> {
    let idx: HashMap<&str, usize> = steps.iter().enumerate().map(|(i, s)| (s.id.as_str(), i)).collect();
    let mut indeg = vec![0usize; steps.len()];
    let mut out: Vec<Vec<usize>> = vec![Vec::new(); steps.len()];
    for (i, s) in steps.iter().enumerate() {
        let froms: HashSet<&str> = s.inputs.iter().map(|b| b.from.as_str()).collect();
        for f in froms {
            if let Some(&j) = idx.get(f) {
                out[j].push(i);
                indeg[i] += 1;
            }
        }
    }
    let mut q: VecDeque<usize> = (0..steps.len()).filter(|&i| indeg[i] == 0).collect();
    let mut res = Vec::with_capacity(steps.len());
    while let Some(i) = q.pop_front() {
        res.push(i);
        for &k in &out[i] {
            indeg[k] -= 1;
            if indeg[k] == 0 {
                q.push_back(k);
            }
        }
    }
    if res.len() != steps.len() {
        return Err("The flow has a loop: a request depends on itself through its wires.".into());
    }
    Ok(res)
}

// ------------------------------------------------------------ extraction

fn json_get<'a>(v: &'a Value, path: &str) -> Option<&'a Value> {
    let p = path.trim().trim_start_matches('$').trim_start_matches('.');
    let mut cur = v;
    if p.is_empty() {
        return Some(cur);
    }
    for raw in p.split('.') {
        // "items[0][1]" -> "items", 0, 1
        let mut parts = raw.split('[');
        let key = parts.next().unwrap_or("");
        if !key.is_empty() {
            cur = cur.get(key)?;
        }
        for idx in parts {
            let n: usize = idx.trim_end_matches(']').parse().ok()?;
            cur = cur.get(n)?;
        }
    }
    Some(cur)
}

fn json_set(root: &mut Value, path: &str, val: Value) -> Result<(), String> {
    let p = path.trim().trim_start_matches('$').trim_start_matches('.');
    let segs: Vec<&str> = p.split('.').filter(|s| !s.is_empty()).collect();
    if segs.is_empty() {
        return Err("empty JSON path".into());
    }
    let mut cur = root;
    for (i, seg) in segs.iter().enumerate() {
        let last = i == segs.len() - 1;
        if !cur.is_object() {
            *cur = Value::Object(Default::default());
        }
        let obj = cur.as_object_mut().unwrap();
        if last {
            obj.insert(seg.to_string(), val);
            return Ok(());
        }
        cur = obj.entry(seg.to_string()).or_insert_with(|| Value::Object(Default::default()));
    }
    Ok(())
}

pub fn extract(defs: &[OutputDef], r: &FuzzResult) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let json: Option<Value> = serde_json::from_str(&r.body).ok();
    for d in defs {
        let name = d.name.trim();
        if name.is_empty() {
            continue;
        }
        let v = match d.source.as_str() {
            "json" => json.as_ref().and_then(|j| json_get(j, &d.path)).cloned(),
            "header" => r
                .headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(d.path.trim()))
                .map(|(_, v)| Value::String(v.clone())),
            "cookie" => r
                .headers
                .iter()
                .filter(|(k, _)| k.eq_ignore_ascii_case("set-cookie"))
                .filter_map(|(_, v)| {
                    let pair = v.split(';').next()?;
                    let (k, val) = pair.split_once('=')?;
                    (k.trim() == d.path.trim()).then(|| Value::String(val.trim().to_string()))
                })
                .next(),
            "regex" => regex::Regex::new(&d.path).ok().and_then(|re| {
                re.captures(&r.body).map(|c| {
                    Value::String(c.get(1).or_else(|| c.get(0)).map(|m| m.as_str().to_string()).unwrap_or_default())
                })
            }),
            "status" => r.status.map(|s| Value::from(s)),
            _ => None,
        };
        if let Some(v) = v {
            out.insert(name.to_string(), v);
        }
    }
    out
}

pub fn as_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn transformed(v: &Value, t: &Transform) -> (String, Value) {
    let plain = t.prefix.is_empty() && t.suffix.is_empty() && t.encoding.is_empty();
    let s = as_text(v);
    let enc = match t.encoding.as_str() {
        "url" => urlencoding::encode(&s).into_owned(),
        "base64" => base64::engine::general_purpose::STANDARD.encode(&s),
        _ => s,
    };
    let text = format!("{}{}{}", t.prefix, enc, t.suffix);
    // Without a transform, JSON targets keep the original type (numbers stay numbers).
    let typed = if plain { v.clone() } else { Value::String(text.clone()) };
    (text, typed)
}

fn graphql_error(body: &str) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    let errs = v.get("errors")?.as_array()?;
    let first = errs.first()?;
    Some(first.get("message").and_then(Value::as_str).unwrap_or("GraphQL error").to_string())
}

// ----------------------------------------------------------------- running

fn emit_step(app: &AppHandle, ev: StepEvent) {
    let _ = app.emit("flow://step", ev);
}

/// Prepares one step's request with its input bindings applied.
pub fn prepare(step: &Step, outputs: &HashMap<String, BTreeMap<String, Value>>, names: &HashMap<String, String>) -> Result<(FuzzJob, BTreeMap<String, String>), String> {
    let mut variant = step.variant.clone().unwrap_or_default();
    let mut applied = BTreeMap::new();
    let mut body_sets: Vec<(String, Value)> = Vec::new();
    let mut missing = Vec::new();

    for b in &step.inputs {
        let label = format!("{}.{}", names.get(&b.from).map(String::as_str).unwrap_or(&b.from), b.output);
        let Some(v) = outputs.get(&b.from).and_then(|m| m.get(&b.output)) else {
            missing.push(label);
            continue;
        };
        let (text, typed) = transformed(v, &b.transform);
        let name = b.target.name.trim().to_string();
        applied.insert(format!("{label} → {name}"), text.clone());
        match b.target.kind.as_str() {
            "header" => {
                variant.headers.retain(|h| !h.key.eq_ignore_ascii_case(&name));
                variant.headers.push(HeaderKV { key: name, value: text });
            }
            "query" => variant.query.push(HeaderKV { key: name, value: text }),
            "gqlVar" => body_sets.push((format!("variables.{name}"), typed)),
            "jsonBody" => body_sets.push((name, typed)),
            _ => {
                variant.vars.insert(name, text);
            }
        }
    }
    if !missing.is_empty() {
        return Err(format!("Missing input: {} (run the earlier step first)", missing.join(", ")));
    }

    let mut req = step.request.clone();
    if !body_sets.is_empty() {
        let defaults: BTreeMap<String, String> = step.markers.iter().map(|m| (m.name.clone(), m.default.clone())).collect();
        let raw = req.body.clone().unwrap_or_else(|| "{}".into());
        let filled = engine::apply_vars(&engine::fill(&raw, &step.markers, &defaults, Ctx::Body(BodyKind::Json)), &variant.vars);
        let mut json: Value = serde_json::from_str(if filled.trim().is_empty() { "{}" } else { &filled })
            .map_err(|e| format!("Body isn't valid JSON, so a value can't be placed into it: {e}"))?;
        for (path, v) in body_sets {
            json_set(&mut json, &path, v)?;
        }
        req.body = Some(json.to_string());
    }

    let job = FuzzJob {
        run_id: String::new(),
        request: req,
        markers: step.markers.clone(),
        mode: Mode::Sniper,
        settings: Settings { concurrency: 1, ..dummy_settings() },
        variants: vec![variant],
        console: None,
    };
    Ok((job, applied))
}

fn dummy_settings() -> Settings {
    Settings {
        concurrency: 1,
        delay_ms: 0,
        jitter_ms: 0,
        timeout_ms: 15000,
        max_requests: 0,
        follow_redirects: false,
        insecure_tls: false,
        proxy: String::new(),
        backoff_on_429: false,
        body_preview_bytes: 8 * 1024 * 1024,
    }
}

/// Runs the steps in dependency order, reporting each step through `on`.
/// Returns whether the run was cancelled.
pub async fn execute<F: FnMut(StepEvent)>(job: &FlowJob, cancel: &AtomicBool, mut on: F) -> Result<bool, String> {
    let Some(src) = job.console.clone() else {
        return execute_inner(job, cancel, on).await;
    };
    let names: HashMap<String, String> = job.steps.iter().map(|s| (s.id.clone(), s.name.clone())).collect();
    let total = job.steps.iter().filter(|s| !s.disabled && job.only.as_ref().map_or(true, |o| o == &s.id)).count() as u64;
    let group = console::group_start(&src, total);
    let res = execute_inner(job, cancel, |ev| {
        if ev.state != "running" {
            if let Some(g) = group.as_deref() {
                let name = names.get(&ev.node_id).cloned().unwrap_or_default();
                let step_src = console::with(&src, &[("nodeId", Value::from(ev.node_id.clone())), ("label", Value::from(name.clone()))]);
                for (k, v) in &ev.inputs {
                    console::log(&step_src, Some(g), "info", format!("{name}: used {k} = {}", short(v)));
                }
                if let Some(r) = &ev.result {
                    console::request(&step_src, Some(g), r);
                    console::group_tick(g, r);
                }
                for (k, v) in &ev.outputs {
                    console::log(&step_src, Some(g), "info", format!("{name}: extracted {k} = {}", short(&as_text(v))));
                }
                if ev.state == "failed" {
                    console::group_mark_bad(g);
                    let why = ev.error.clone().unwrap_or_else(|| ev.result.as_ref().and_then(|r| r.status).map_or("failed".into(), |s| format!("HTTP {s}")));
                    console::log(&step_src, Some(g), "error", format!("{name}: {why}"));
                }
            }
        }
        on(ev)
    })
    .await;
    if let Some(g) = group.as_deref() {
        match &res {
            Ok(c) => console::group_end(g, *c),
            Err(e) => {
                console::group_mark_bad(g);
                console::log(&src, Some(g), "error", e.clone());
                console::group_end(g, false);
            }
        }
    }
    res
}

fn short(s: &str) -> String {
    if s.chars().count() > 120 {
        format!("{}…", s.chars().take(120).collect::<String>())
    } else {
        s.to_string()
    }
}

async fn execute_inner<F: FnMut(StepEvent)>(job: &FlowJob, cancel: &AtomicBool, mut on: F) -> Result<bool, String> {
    let order = order(&job.steps)?;
    let client = engine::build_client(&job.settings)?;
    let names: HashMap<String, String> = job.steps.iter().map(|s| (s.id.clone(), s.name.clone())).collect();
    let mut outputs = job.seed.clone();
    let mut first = true;

    for i in order {
        let step = &job.steps[i];
        if cancel.load(Ordering::Relaxed) {
            return Ok(true);
        }
        if let Some(only) = &job.only {
            if &step.id != only {
                continue;
            }
        }
        let ev = |state: &str, result: Option<FuzzResult>, outs: BTreeMap<String, Value>, inputs: BTreeMap<String, String>, error: Option<String>| StepEvent {
            run_id: job.run_id.clone(),
            node_id: step.id.clone(),
            state: state.into(),
            result,
            outputs: outs,
            inputs,
            error,
        };
        if step.disabled {
            outputs.remove(&step.id);
            on(ev("skipped", None, BTreeMap::new(), BTreeMap::new(), Some("Disabled".into())));
            continue;
        }
        let (mut fj, applied) = match prepare(step, &outputs, &names) {
            Ok(x) => x,
            Err(e) => {
                outputs.remove(&step.id);
                on(ev("failed", None, BTreeMap::new(), BTreeMap::new(), Some(e)));
                continue;
            }
        };
        fj.run_id = job.run_id.clone();
        fj.settings = job.settings.clone();
        if !first && job.settings.delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(job.settings.delay_ms)).await;
        }
        first = false;
        on(ev("running", None, BTreeMap::new(), applied.clone(), None));

        let defaults = fj.markers.iter().map(|m| (m.name.clone(), m.default.clone())).collect();
        let r = engine::send(&client, &fj, 0, defaults, fj.variants.first()).await;
        let outs = extract(&step.outputs, &r);
        let error = r.error.clone().or_else(|| graphql_error(&r.body).map(|m| format!("GraphQL: {m}")));
        let failed = error.is_some() || r.status.map_or(true, |s| s >= 400);
        outputs.insert(step.id.clone(), outs.clone());
        on(ev(if failed { "failed" } else { "done" }, Some(r), outs, applied, error));
    }
    Ok(cancel.load(Ordering::Relaxed))
}

/// Runs a flow in the background, streaming `flow://step` and `flow://done`.
pub async fn run(app: AppHandle, job: FlowJob, cancel: Arc<AtomicBool>) {
    let res = execute(&job, &cancel, |ev| emit_step(&app, ev)).await;
    let (cancelled, error) = match res {
        Ok(c) => (c, None),
        Err(e) => (false, Some(e)),
    };
    let _ = app.emit("flow://done", FlowDone { run_id: job.run_id.clone(), cancelled, error });
}

/// Runs a flow to completion and returns the final state of every step
/// (used by collection runs, which wait for each item in turn).
pub async fn run_collect(job: FlowJob, cancel: Arc<AtomicBool>) -> Result<Vec<StepEvent>, String> {
    let mut events: Vec<StepEvent> = Vec::new();
    execute(&job, &cancel, |ev| {
        if ev.state != "running" {
            events.push(ev);
        }
    })
    .await?;
    Ok(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(id: &str, inputs: Vec<Binding>) -> Step {
        Step {
            id: id.into(),
            name: id.into(),
            disabled: false,
            request: RequestTemplate { method: "GET".into(), url: "http://x/".into(), headers: vec![], body: None },
            markers: vec![],
            variant: None,
            outputs: vec![],
            inputs,
        }
    }
    fn bind(from: &str, out: &str, kind: &str, name: &str) -> Binding {
        Binding { from: from.into(), output: out.into(), target: Target { kind: kind.into(), name: name.into() }, transform: Transform::default() }
    }

    #[test]
    fn orders_by_dependency_and_detects_loops() {
        let s = vec![step("b", vec![bind("a", "t", "var", "t")]), step("a", vec![])];
        assert_eq!(order(&s).unwrap(), vec![1, 0]);
        let cyc = vec![step("a", vec![bind("b", "x", "var", "x")]), step("b", vec![bind("a", "y", "var", "y")])];
        assert!(order(&cyc).is_err());
    }

    #[test]
    fn extracts_json_header_cookie_regex() {
        let r = FuzzResult {
            status: Some(200),
            body: r#"{"data":{"token":"abc","items":[{"id":7}]},"csrf":"<input name=csrf value=\"zz9\">"}"#.into(),
            headers: vec![("X-Req".into(), "r1".into()), ("set-cookie".into(), "sid=s3cr; Path=/".into())],
            ..Default::default()
        };
        let defs = vec![
            OutputDef { name: "token".into(), source: "json".into(), path: "$.data.token".into() },
            OutputDef { name: "id".into(), source: "json".into(), path: "data.items[0].id".into() },
            OutputDef { name: "req".into(), source: "header".into(), path: "x-req".into() },
            OutputDef { name: "sid".into(), source: "cookie".into(), path: "sid".into() },
            OutputDef { name: "csrf".into(), source: "regex".into(), path: r#"value=\\"(\w+)"#.into() },
            OutputDef { name: "code".into(), source: "status".into(), path: String::new() },
        ];
        let o = extract(&defs, &r);
        assert_eq!(o["token"], "abc");
        assert_eq!(o["id"], 7);
        assert_eq!(o["req"], "r1");
        assert_eq!(o["sid"], "s3cr");
        assert_eq!(o["csrf"], "zz9");
        assert_eq!(o["code"], 200);
    }

    #[test]
    fn prepares_bindings_into_headers_and_graphql_variables() {
        let mut s = step("b", vec![
            Binding { from: "a".into(), output: "token".into(), target: Target { kind: "header".into(), name: "Authorization".into() }, transform: Transform { prefix: "Bearer ".into(), ..Default::default() } },
            bind("a", "id", "gqlVar", "orderId"),
            bind("a", "token", "var", "tok"),
        ]);
        s.request.body = Some(r#"{"query":"query($orderId:Int!){o(id:$orderId){x}}","variables":{"orderId":0,"note":"{{tok}}"}}"#.into());
        let mut outs = HashMap::new();
        outs.insert("a".to_string(), BTreeMap::from([("token".to_string(), Value::from("abc")), ("id".to_string(), Value::from(42))]));
        let (job, applied) = prepare(&s, &outs, &HashMap::new()).unwrap();
        let v = &job.variants[0];
        assert_eq!(v.headers[0].value, "Bearer abc");
        let body: Value = serde_json::from_str(job.request.body.as_ref().unwrap()).unwrap();
        assert_eq!(body["variables"]["orderId"], 42); // stays a number
        assert_eq!(body["variables"]["note"], "abc"); // {{var}} resolved before parsing
        assert_eq!(applied["a.token → Authorization"], "Bearer abc");
        assert_eq!(applied["a.token → tok"], "abc");

        let none = prepare(&s, &HashMap::new(), &HashMap::new());
        assert!(none.unwrap_err().contains("Missing input"));
    }
}
