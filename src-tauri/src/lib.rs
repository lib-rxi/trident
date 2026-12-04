mod console;
mod engine;
mod flow;

use engine::{FuzzJob, FuzzResult};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct AppState {
    cancel: Mutex<Option<Arc<AtomicBool>>>,
    flow_cancel: Mutex<Option<Arc<AtomicBool>>>,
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .setup(|app| {
            console::init(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![start_fuzz, stop_fuzz, send_once, run_flow, run_flow_collect, stop_flow,
            console::console_list,
            console::console_get,
            console::console_children,
            console::console_clear,
            console::console_log
        ])
        .run(tauri::generate_context!())
        .expect("error while running trident");
}
