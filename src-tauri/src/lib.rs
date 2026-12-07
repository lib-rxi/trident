mod console;
mod engine;
mod flow;

use engine::{FuzzJob, FuzzResult};
use tauri::{Emitter, Manager, RunEvent, WindowEvent};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct AppState {
    cancel: Mutex<Option<Arc<AtomicBool>>>,
    flow_cancel: Mutex<Option<Arc<AtomicBool>>>,
    /// .trident.json files the OS asked us to open before the UI was ready to take them.
    opened: Mutex<Vec<String>>,
}

fn is_trident_file(p: &str) -> bool {
    p.to_ascii_lowercase().ends_with(".json")
}

/// Queues files to open and tells the UI; it drains them with `take_opened_files`.
fn queue_open(app: &tauri::AppHandle, paths: Vec<String>) {
    let paths: Vec<String> = paths.into_iter().filter(|p| is_trident_file(p)).collect();
    if paths.is_empty() {
        return;
    }
    app.state::<AppState>().opened.lock().unwrap().extend(paths);
    let _ = app.emit("open-files", ());
}

#[tauri::command]
fn take_opened_files(state: tauri::State<'_, AppState>) -> Vec<String> {
    std::mem::take(&mut *state.opened.lock().unwrap())
}

/// Reads a Trident file the user picked or opened. Capped so a wrong pick can't hang the UI.
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("{path}: {e}"))?;
    if meta.len() > 32 * 1024 * 1024 {
        return Err(format!("{path} is too large to open ({} MB)", meta.len() / (1024 * 1024)));
    }
    std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))
}

/// Writes an export to the path the user chose in the save dialog.
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    std::fs::write(&path, contents).map_err(|e| format!("{path}: {e}"))
}

/// Starts a fuzz run in the background. Results stream to the UI as
/// `fuzz://result` events and the run ends with a `fuzz://done` event.
/// Returns the number of requests that will be sent.
#[tauri::command]
fn start_fuzz(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    job: FuzzJob,
) -> Result<u64, String> {
    let total = engine::total(&job);
    if total == 0 {
        return Err("Nothing to send: every fuzz variable needs at least one value.".into());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(prev) = state.cancel.lock().unwrap().replace(cancel.clone()) {
        prev.store(true, Ordering::SeqCst);
    }
    tauri::async_runtime::spawn(engine::run(app, job, cancel));
    Ok(total)
}

#[tauri::command]
fn stop_fuzz(state: tauri::State<'_, AppState>) {
    if let Some(c) = state.cancel.lock().unwrap().take() {
        c.store(true, Ordering::SeqCst);
    }
}

/// Sends one request, with every fuzz variable set to its default value.
#[tauri::command]
async fn send_once(job: FuzzJob) -> Result<FuzzResult, String> {
    let r = engine::send_single(&job).await?;
    if let Some(src) = &job.console {
        console::request(src, None, &r);
    }
    Ok(r)
}

/// Runs a flow (or one step of it). Progress streams as `flow://step`
/// events and finishes with `flow://done`.
#[tauri::command]
fn run_flow(app: tauri::AppHandle, state: tauri::State<'_, AppState>, job: flow::FlowJob) -> Result<(), String> {
    flow::order(&job.steps)?;
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(prev) = state.flow_cancel.lock().unwrap().replace(cancel.clone()) {
        prev.store(true, Ordering::SeqCst);
    }
    tauri::async_runtime::spawn(flow::run(app, job, cancel));
    Ok(())
}

/// Runs a flow and waits for it, returning every step's result.
#[tauri::command]
async fn run_flow_collect(state: tauri::State<'_, AppState>, job: flow::FlowJob) -> Result<Vec<flow::StepEvent>, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(prev) = state.flow_cancel.lock().unwrap().replace(cancel.clone()) {
        prev.store(true, Ordering::SeqCst);
    }
    flow::run_collect(job, cancel).await
}

#[tauri::command]
fn stop_flow(state: tauri::State<'_, AppState>) {
    if let Some(c) = state.flow_cancel.lock().unwrap().take() {
        c.store(true, Ordering::SeqCst);
    }
}

/// Quits for real, after the UI has dealt with unsaved work. `exit(0)` carries a
/// code, so the `ExitRequested` guard below lets it through.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            console::init(app.handle().clone());
            // Windows/Linux pass "open with" files as arguments.
            queue_open(app.handle(), std::env::args().skip(1).collect());
            Ok(())
        })
        // Closing the window or ⌘Q asks the UI first (it may hold unsaved requests).
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.emit("close-requested", ());
            }
        })
        .invoke_handler(tauri::generate_handler![quit_app, take_opened_files, read_text_file, write_text_file, start_fuzz, stop_fuzz, send_once, run_flow, run_flow_collect, stop_flow,
            console::console_list,
            console::console_get,
            console::console_children,
            console::console_clear,
            console::console_log
        ])
        .build(tauri::generate_context!())
        .expect("error while building trident")
        .run(|app, event| {
            // macOS delivers double-clicked / "Open With" files as an event.
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let RunEvent::Opened { urls } = &event {
                queue_open(app, urls.iter().filter_map(|u| u.to_file_path().ok()).map(|p| p.to_string_lossy().into_owned()).collect());
            }
            if let RunEvent::ExitRequested { code: None, api, .. } = &event {
                api.prevent_exit();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.emit("close-requested", ());
                }
            }
        });
}
