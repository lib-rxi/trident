//! The console: a bounded, in-memory log of everything Trident sends.
//!
//! Every send path (one-off sends, fuzz runs, flow steps, collection runs)
//! records here when the frontend attaches a `console` source to its job.
//! The source is opaque to Rust: it is handed back to the UI so it can open
//! the entry in the view it came from.
//!
//! New entries go out as `console://entry`, group progress as
//! `console://update` (throttled). Both carry a light copy without bodies;
//! the UI asks for the full entry with `console_get` when one is selected.

use crate::engine::FuzzResult;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const MAX_ENTRIES: usize = 3000;
const MAX_BODY: usize = 1024 * 1024;
const UPDATE_EVERY: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GroupStats {
    pub total: u64,
    pub sent: u64,
    pub ok: u64,
    pub client_err: u64,
    pub server_err: u64,
    pub failed: u64,
    pub time_ms: u64,
    pub done: bool,
    pub cancelled: bool,
    /// Set when a step or check in the group failed.
    pub bad: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub ts: u64,
    pub parent: Option<String>,
    /// request | group | log
    pub kind: String,
    /// info | warn | error (logs only)
    pub level: Option<String>,
    pub label: String,
    pub message: Option<String>,
    pub source: Value,
    pub result: Option<FuzzResult>,
    pub group: Option<GroupStats>,
    /// True when the bodies were left out (events and listings).
    pub light: bool,
}

impl Entry {
    fn light(&self) -> Entry {
        let mut e = self.clone();
        if let Some(r) = e.result.as_mut() {
            r.body = String::new();
            r.request_body = r.request_body.as_ref().map(|_| String::new());
        }
        e.light = true;
        e
    }
}

struct Inner {
    entries: VecDeque<Entry>,
    next: u64,
    started: HashMap<String, Instant>,
    last_emit: HashMap<String, Instant>,
}

struct Store {
    app: AppHandle,
    inner: Mutex<Inner>,
}

static STORE: OnceLock<Store> = OnceLock::new();

pub fn init(app: AppHandle) {
    let _ = STORE.set(Store {
        app,
        inner: Mutex::new(Inner { entries: VecDeque::new(), next: 1, started: HashMap::new(), last_emit: HashMap::new() }),
    });
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn push(mut e: Entry) -> Option<String> {
    let s = STORE.get()?;
    let light = {
        let mut g = s.inner.lock().ok()?;
        e.id = format!("c{}", g.next);
        g.next += 1;
        let light = e.light();
        g.entries.push_back(e);
        while g.entries.len() > MAX_ENTRIES {
            if let Some(old) = g.entries.pop_front() {
                g.started.remove(&old.id);
                g.last_emit.remove(&old.id);
            }
        }
        light
    };
    let id = light.id.clone();
    let _ = s.app.emit("console://entry", &light);
    Some(id)
}

fn cap(mut r: FuzzResult) -> FuzzResult {
    if r.body.len() > MAX_BODY {
        let mut end = MAX_BODY;
        while !r.body.is_char_boundary(end) {
            end -= 1;
        }
        r.body.truncate(end);
        r.truncated = true;
    }
    r
}

fn base(source: &Value, parent: Option<&str>, kind: &str, label: String) -> Entry {
    Entry {
        id: String::new(),
        ts: now_ms(),
        parent: parent.map(str::to_string),
        kind: kind.into(),
        level: None,
        label,
        message: None,
        source: source.clone(),
        result: None,
        group: None,
        light: false,
    }
}

/// Copies `source` and sets extra fields on it (e.g. the flow node).
pub fn with(source: &Value, extra: &[(&str, Value)]) -> Value {
    let mut v = source.clone();
    if let Value::Object(m) = &mut v {
        for (k, x) in extra {
            m.insert((*k).to_string(), x.clone());
        }
    }
    v
}

fn label_of(source: &Value, fallback: &str) -> String {
    source.get("label").and_then(Value::as_str).unwrap_or(fallback).to_string()
}

/// Records one request and its response.
pub fn request(source: &Value, parent: Option<&str>, r: &FuzzResult) -> Option<String> {
    let mut e = base(source, parent, "request", label_of(source, "Request"));
    e.result = Some(cap(r.clone()));
    push(e)
}

pub fn log(source: &Value, parent: Option<&str>, level: &str, message: String) -> Option<String> {
    let mut e = base(source, parent, "log", label_of(source, ""));
    e.level = Some(level.into());
    e.message = Some(message);
    push(e)
}

/// Starts a group (a fuzz run or a flow run). Children point at its id.
pub fn group_start(source: &Value, total: u64) -> Option<String> {
    let mut e = base(source, None, "group", label_of(source, "Run"));
    e.group = Some(GroupStats { total, ..Default::default() });
    let id = push(e)?;
    if let Some(s) = STORE.get() {
        if let Ok(mut g) = s.inner.lock() {
            g.started.insert(id.clone(), Instant::now());
        }
    }
    Some(id)
}

fn update(id: &str, force: bool, f: impl FnOnce(&mut GroupStats)) {
    let Some(s) = STORE.get() else { return };
    let light = {
        let Ok(mut g) = s.inner.lock() else { return };
        let started = g.started.get(id).copied();
        let Some(e) = g.entries.iter_mut().rev().find(|e| e.id == id) else { return };
        let Some(st) = e.group.as_mut() else { return };
        f(st);
        if let Some(t) = started {
            st.time_ms = t.elapsed().as_millis() as u64;
        }
        let light = e.light();
        let due = g.last_emit.get(id).map_or(true, |t| t.elapsed() >= UPDATE_EVERY);
        if !(force || due) {
            return;
        }
        g.last_emit.insert(id.to_string(), Instant::now());
        light
    };
    let _ = s.app.emit("console://update", &light);
}

/// Counts one finished request against a group.
pub fn group_tick(id: &str, r: &FuzzResult) {
    update(id, false, |g| {
        g.sent += 1;
        match r.status {
            None => g.failed += 1,
            Some(s) if s >= 500 => g.server_err += 1,
            Some(s) if s >= 400 => g.client_err += 1,
            Some(_) => g.ok += 1,
        }
    });
}

pub fn group_mark_bad(id: &str) {
    update(id, false, |g| g.bad = true);
}

pub fn group_end(id: &str, cancelled: bool) {
    update(id, true, |g| {
        g.done = true;
        g.cancelled = cancelled;
    });
    if let Some(s) = STORE.get() {
        if let Ok(mut g) = s.inner.lock() {
            g.started.remove(id);
            g.last_emit.remove(id);
        }
    }
}

// ------------------------------------------------------------- commands

#[tauri::command]
pub fn console_list() -> Vec<Entry> {
    STORE
        .get()
        .and_then(|s| s.inner.lock().ok().map(|g| g.entries.iter().map(Entry::light).collect()))
        .unwrap_or_default()
}

#[tauri::command]
pub fn console_get(id: String) -> Option<Entry> {
    STORE.get()?.inner.lock().ok()?.entries.iter().rev().find(|e| e.id == id).cloned()
}

/// Entries of one group, full (used to restore a flow run into its view).
#[tauri::command]
pub fn console_children(id: String) -> Vec<Entry> {
    STORE
        .get()
        .and_then(|s| s.inner.lock().ok().map(|g| g.entries.iter().filter(|e| e.parent.as_deref() == Some(&id)).cloned().collect()))
        .unwrap_or_default()
}

#[tauri::command]
pub fn console_clear() {
    if let Some(s) = STORE.get() {
        if let Ok(mut g) = s.inner.lock() {
            g.entries.clear();
            g.started.clear();
            g.last_emit.clear();
        }
    }
}

/// Lets the UI add its own lines (e.g. a collection check that failed).
#[tauri::command]
pub fn console_log(source: Value, parent: Option<String>, level: String, message: String) -> Option<String> {
    log(&source, parent.as_deref(), &level, message)
}
