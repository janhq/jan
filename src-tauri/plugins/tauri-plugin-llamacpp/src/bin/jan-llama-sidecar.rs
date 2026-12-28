//! Trial: the engine worker's contract, served by llama.cpp's released
//! `llama-server` instead of a llama.cpp compiled into Jan. See
//! `engine::sidecar`.
//!
//! Takes the flags the desktop passes to `jan-llama-worker` and prints the same
//! handshake, so trying it needs no change to the app:
//!   JAN_LLAMA_WORKER_BIN=/path/to/jan-llama-sidecar
//!   JAN_LLAMA_SERVER_BIN=/path/to/llama-server
//!
//! The ggml op diagnostics (`--diagnose*`) are not available here: the released
//! archives do not include `test-backend-ops`.

use std::sync::Arc;
use std::time::Duration;

use tauri_plugin_llamacpp::engine::sidecar::{self, Sidecar, SidecarConfig};
use tauri_plugin_llamacpp::engine::PINNED_TAG;

/// How long in-flight requests get to finish once shutdown is requested. The
/// desktop waits 15 s for the whole exit.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(8);

const DEVICES_GRACE: Duration = Duration::from_secs(1);

/// Never argv: any process on the machine can read another's command line.
const API_KEY_ENV: &str = "JAN_LLAMA_API_KEY";

#[derive(Default)]
struct Args {
    preset: Option<String>,
    port: u16,
    models_max: Option<usize>,
    slot_cache_mib: u64,
    list_devices: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut out = Args::default();
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let mut value = || it.next().ok_or_else(|| format!("{flag} needs a value"));
        match flag.as_str() {
            "--preset" => out.preset = Some(value()?),
            "--port" => out.port = number(&flag, value()?)?,
            "--models-max" => out.models_max = Some(number(&flag, value()?)?),
            "--slot-cache-mib" => out.slot_cache_mib = number(&flag, value()?)?,
            "--list-devices" => out.list_devices = true,
            "--version" => {
                println!("jan-llama-sidecar (llama.cpp {PINNED_TAG})");
                std::process::exit(0);
            }
            other if other.starts_with("--diagnose") => {
                return Err(
                    "the hardware check is not available with the released llama-server".into(),
                )
            }
            other => return Err(format!("unknown flag: {other}")),
        }
    }
    Ok(out)
}

fn number<T: std::str::FromStr>(flag: &str, value: String) -> Result<T, String> {
    value.parse().map_err(|_| format!("bad {flag}: {value}"))
}

fn fail(code: i32, message: String) -> ! {
    eprintln!("jan-llama-sidecar: {message}");
    std::process::exit(code);
}

#[cfg(unix)]
fn reap_if_asked() {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some(sidecar::REAP_FLAG) {
        if let Some(pid) = args.next().and_then(|p| p.parse().ok()).filter(|p| *p > 1) {
            sidecar::reap(pid);
        }
        std::process::exit(0);
    }
}

#[tokio::main]
async fn main() {
    #[cfg(unix)]
    reap_if_asked();

    let args = parse_args().unwrap_or_else(|e| fail(2, e));
    let api_key = std::env::var(API_KEY_ENV).unwrap_or_default();
    std::env::remove_var(API_KEY_ENV);

    let exe = sidecar::server_exe().unwrap_or_else(|e| fail(3, e));
    if args.list_devices {
        match sidecar::devices(&exe).await {
            Ok(devices) => println!("{}", serde_json::Value::from(devices)),
            Err(e) => fail(6, format!("could not list devices: {e}")),
        }
        return;
    }

    // Alongside the start and only waited for briefly after it: a first start
    // can take most of the 30 s the desktop allows for the handshake, and it
    // can do without this.
    let devices = {
        let exe = exe.clone();
        tokio::spawn(async move { sidecar::devices(&exe).await })
    };

    let (sidecar, listener) = Sidecar::start(SidecarConfig {
        server: &exe,
        preset: args.preset.as_deref(),
        port: args.port,
        models_max: args.models_max.unwrap_or(1),
        slot_cache_mib: args.slot_cache_mib,
        api_key,
    })
    .await
    .unwrap_or_else(|e| fail(4, e));
    let sidecar = Arc::new(sidecar);
    let devices = tokio::time::timeout(DEVICES_GRACE, devices)
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(Result::ok);

    println!(
        "{}",
        serde_json::json!({
            "port": sidecar.port,
            "pid": std::process::id(),
            "models": sidecar.models(),
            // The published builds do not say which CUDA they were built with.
            "cuda_toolkit": null,
            // `null` is "not reported", which is not the same as "no GPU".
            "devices": devices.map(|found| {
                found
                    .iter()
                    .map(|d| serde_json::json!({ "id": d["id"], "name": d["name"] }))
                    .collect::<Vec<_>>()
            }),
        })
    );
    use std::io::Write;
    let _ = std::io::stdout().flush();

    // Set only when llama-server goes first, which ends this process too: the
    // desktop already knows what to do about an engine that is gone.
    let lost = Arc::new(std::sync::OnceLock::new());
    let shutdown = {
        let (sidecar, lost) = (Arc::clone(&sidecar), Arc::clone(&lost));
        async move {
            tokio::select! {
                _ = shutdown_requested() => {}
                status = sidecar.router_exited() => { let _ = lost.set(status); }
            }
        }
    };
    Arc::clone(&sidecar)
        .serve_until(listener, shutdown, DRAIN_TIMEOUT)
        .await;

    if let Some(status) = lost.get() {
        drop(sidecar);
        fail(7, format!("llama-server stopped by itself ({status})"));
    }
    sidecar.shutdown().await;
    // By hand, here and above, because `exit` skips destructors and this one
    // removes the preset copy. Exit rather than return: the stdin watcher is a blocking
    // read that would otherwise keep the runtime alive after a SIGTERM.
    drop(sidecar);
    std::process::exit(0);
}

/// Resolves when the desktop closes our stdin, or on SIGTERM where there is
/// one. The same rule as `jan-llama-worker`.
async fn shutdown_requested() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = stdin_eof() => {}
                _ = term.recv() => {}
            }
            return;
        }
    }
    stdin_eof().await;
}

async fn stdin_eof() {
    use tokio::io::AsyncReadExt;
    let mut stdin = tokio::io::stdin();
    let mut buf = [0u8; 64];
    while matches!(stdin.read(&mut buf).await, Ok(n) if n > 0) {}
}
