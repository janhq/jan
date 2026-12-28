//! Trial: llama.cpp's *released* `llama-server` behind the worker contract.
//!
//! `jan-llama-worker` compiles llama.cpp and drives it through a C shim. This
//! module serves the same loopback contract without compiling any of it: it
//! starts the published `llama-server` in router mode, which already runs one
//! child process per model, and adds only what Jan needs on top:
//!
//! - `/models/load` answers when the load has finished, with the reason it
//!   failed (the router answers at once and reports only an exit code);
//! - `models_max` can change without a restart, and a model with a request in
//!   flight is never evicted or unloaded;
//! - each thread's KV cache is parked and restored under the same identity
//!   checks as the compiled engine ([`StateStore`]).
//!
//! The router is started with no model limit and no autoload, so every load,
//! eviction and unload is decided here, behind one gate.
//!
//! Because each model is its own process, a model that crashes takes down
//! neither this process nor the other models.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex, MutexGuard};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{StreamExt, TryStreamExt};
use http_body_util::{BodyExt, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Method, Request, Response as HttpResponse, StatusCode};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch, Mutex};

use super::http::{
    authorized, extract_model, json_error, json_ok, request_model, serve_connections,
    strip_thread_field, Body, SlotHint, STREAM_BUFFER,
};
use super::registry::LoadSpec;
use super::slots::{
    state_key, Claim, Identity, Reject, SlotOccupancy, StateStore, MIN_TOKENS_TO_SAVE,
};
use super::{preset, worker, Route, PINNED_BUILD_NUMBER, PINNED_TAG};

/// Points at the released `llama-server`. Without it, the one beside this
/// executable is used, which is where a bundle would put it.
pub const SERVER_BIN_ENV: &str = "JAN_LLAMA_SERVER_BIN";

/// llama-server's own variable for its key. The router's children inherit it,
/// so their ports refuse unauthenticated requests too; passing `--api-key`
/// instead would put the key in argv and leave the children open.
const UPSTREAM_KEY_ENV: &str = "LLAMA_API_KEY";

/// How long the handshake waits for the router. The desktop gives up on it, and
/// kills everything, after 30 s; the first start on a Mac can take longer,
/// because macOS compiles llama.cpp's Metal kernels then. Past this, requests
/// wait instead.
const START_GRACE: Duration = Duration::from_secs(20);
/// When a router that is still not listening is taken to be stuck.
const START_TIMEOUT: Duration = Duration::from_secs(300);
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const STATUS_POLL: Duration = Duration::from_millis(50);
/// The router force-kills a child that ignores its exit command after 10 s.
const UNLOAD_TIMEOUT: Duration = Duration::from_secs(20);
#[cfg(unix)]
const ROUTER_EXIT_GRACE: Duration = Duration::from_secs(5);

/// Where the released server is: the override, else beside this executable.
pub fn server_exe() -> Result<PathBuf, String> {
    let path = match std::env::var_os(SERVER_BIN_ENV) {
        Some(p) => PathBuf::from(p),
        None => std::env::current_exe()
            .map_err(|e| format!("could not find my own path: {e}"))?
            .with_file_name(if cfg!(windows) {
                "llama-server.exe"
            } else {
                "llama-server"
            }),
    };
    if path.is_file() {
        Ok(path)
    } else {
        Err(format!(
            "{} is not a file; set {SERVER_BIN_ENV} to the released llama-server",
            path.display()
        ))
    }
}

/// Runs `llama-server <flag>` to completion and returns stdout then stderr.
async fn probe(exe: &Path, flag: &str) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new(exe);
    jan_utils::system::setup_windows_process_flags(&mut cmd);
    cmd.arg(flag).stdin(Stdio::null()).kill_on_drop(true);
    let out = tokio::time::timeout(PROBE_TIMEOUT, cmd.output())
        .await
        .map_err(|_| format!("{} {flag} did not finish", exe.display()))?
        .map_err(|e| format!("could not run {} {flag}: {e}", exe.display()))?;
    if !out.status.success() {
        return Err(format!(
            "{} {flag} failed ({}): {}",
            exe.display(),
            worker::describe_exit(&out.status),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    ))
}

/// Refuses a server other than the pinned release, from its `/props`. Saved KV
/// caches are stamped with the pinned build, so another one would be fed states
/// it did not write.
fn check_build(props: &Value) -> Result<(), String> {
    // `b12359-b1b770d90`
    let build = props["build_info"].as_str().unwrap_or("unknown");
    let number = build.split('-').next().and_then(|b| b.strip_prefix('b'));
    if number == Some(PINNED_BUILD_NUMBER) {
        Ok(())
    } else {
        Err(format!(
            "this llama-server is build {build}, but Jan is pinned to {PINNED_TAG}"
        ))
    }
}

/// The offloadable devices, in the worker's `--list-devices` shape:
/// `[{"id","name","mem","free"}]`, sizes in MiB.
pub async fn devices(exe: &Path) -> Result<Vec<Value>, String> {
    parse_devices(&probe(exe, "--list-devices").await?)
}

/// Reads `common_print_available_devices`:
/// `  CUDA0: NVIDIA GeForce RTX 3060 (12287 MiB, 11000 MiB free)`.
fn parse_devices(out: &str) -> Result<Vec<Value>, String> {
    let (_, list) = out
        .split_once("Available devices:")
        .ok_or("llama-server printed no device list")?;
    Ok(list.lines().filter_map(parse_device).collect())
}

fn parse_device(line: &str) -> Option<Value> {
    let (id, rest) = line.strip_prefix("  ")?.split_once(": ")?;
    // From the right: a device name may itself carry parentheses.
    let (name, memory) = rest
        .trim_end()
        .strip_suffix(" MiB free)")?
        .rsplit_once(" (")?;
    let (total, free) = memory.split_once(" MiB, ")?;
    Some(json!({
        "id": id,
        "name": name,
        "mem": total.parse::<u64>().ok()?,
        "free": free.parse::<u64>().ok()?,
    }))
}

/// The router renames a section whose id carries a tag (`repo:q4_k_m` becomes
/// `repo:Q4_K_M`; `canonical_tag` in common/preset.cpp), so an id has to be
/// translated before it is looked up there.
fn router_name(id: &str) -> String {
    let Some((repo, tag)) = id.rsplit_once(':') else {
        return id.to_string();
    };
    let quant = tag
        .rfind(['-', '.'])
        .map(|i| &tag[i + 1..])
        .filter(|q| !q.is_empty() && q.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(tag);
    format!("{repo}:{}", quant.to_ascii_uppercase())
}

/// The last lines the router printed. A failed load is reported by the API as
/// an exit code alone; the reason is only ever here.
#[derive(Default)]
struct RouterLog {
    lines: std::collections::VecDeque<String>,
    total: u64,
}

const LOG_LINES: usize = 400;
const REASON_LINES: usize = 8;

impl RouterLog {
    fn push(&mut self, line: String) {
        if self.lines.len() == LOG_LINES {
            self.lines.pop_front();
        }
        self.lines.push_back(line);
        self.total += 1;
    }

    /// Why a model process that wrote after `mark` went down, or `None` when it
    /// logged nothing that says.
    fn reason_since(&self, mark: u64) -> Option<String> {
        let fresh = (self.total - mark).min(self.lines.len() as u64) as usize;
        let reasons: Vec<&str> = self
            .lines
            .iter()
            .skip(self.lines.len() - fresh)
            .filter_map(|l| child_error(l))
            .take(REASON_LINES)
            .collect();
        (!reasons.is_empty()).then(|| reasons.join("\n"))
    }
}

/// The message of a child's error line, or `None` for anything else.
///
/// Children are prefixed `[port] `. Their log lines are then
/// `<time> <level> <message>`; anything without that shape was printed around
/// the logger, which is how `GGML_ASSERT` and an uncaught exception arrive.
fn child_error(line: &str) -> Option<&str> {
    let (port, rest) = line.strip_prefix('[')?.split_once("] ")?;
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut parts = rest.splitn(3, ' ');
    let (time, level, message) = (parts.next()?, parts.next(), parts.next());
    let is_time = time.contains('.') && time.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    match (is_time, level) {
        (true, Some("E")) => message.map(str::trim),
        (true, _) => None,
        (false, _) => worker::classify_fault(&rest.to_lowercase()).map(|_| rest.trim()),
    }
    .filter(|m| !m.is_empty())
}

/// The running `llama-server`, addressed over loopback.
#[derive(Clone)]
struct Router {
    key: String,
    client: reqwest::Client,
    log: Arc<StdMutex<RouterLog>>,
    /// Its base URL once it answers as the pinned build, or why it never will.
    ready: watch::Receiver<Option<Result<String, String>>>,
    /// The router's exit status once it has exited.
    exited: watch::Receiver<Option<String>>,
    /// Asks the task that owns the process to stop it.
    stop: mpsc::Sender<()>,
}

impl Router {
    /// Starts the process without waiting for it; see [`Self::ready`].
    fn start(exe: &Path, preset: &Path, api_key: &str) -> Result<Self, String> {
        let mut cmd = tokio::process::Command::new(exe);
        jan_utils::system::setup_windows_process_flags(&mut cmd);
        cmd.args(["--host", "127.0.0.1", "--port", "0"])
            .args(["--models-max", "0", "--no-models-autoload"])
            .arg("--models-preset")
            .arg(preset)
            .env(UPSTREAM_KEY_ENV, api_key)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start {}: {e}", exe.display()))?;
        #[cfg(unix)]
        let reaper = child.id().and_then(spawn_reaper);

        let log = Arc::new(StdMutex::new(RouterLog::default()));
        let (port_tx, port_rx) = mpsc::channel(1);
        if let Some(out) = child.stdout.take() {
            forward_output(out, Arc::clone(&log), port_tx.clone());
        }
        if let Some(err) = child.stderr.take() {
            forward_output(err, Arc::clone(&log), port_tx);
        }

        let (exit_tx, exited) = watch::channel(None);
        let (stop, mut stop_rx) = mpsc::channel(1);
        tokio::spawn(async move {
            let status = tokio::select! {
                status = child.wait() => status,
                _ = stop_rx.recv() => {
                    terminate(&mut child).await;
                    child.wait().await
                }
            };
            let status = match status {
                Ok(s) => worker::describe_exit(&s),
                Err(e) => e.to_string(),
            };
            // The reaper goes only after the router has: it exists for exactly
            // the case where this task never gets here.
            #[cfg(unix)]
            drop(reaper);
            let _ = exit_tx.send(Some(status));
        });

        let (ready_tx, ready) = watch::channel(None);
        let router = Self {
            key: api_key.to_string(),
            client: worker::loopback_client(),
            log,
            ready,
            exited,
            stop,
        };
        let starting = router.clone();
        tokio::spawn(async move {
            let outcome = starting.first_answer(port_rx).await;
            let failed = outcome.is_err();
            let _ = ready_tx.send(Some(outcome));
            if failed {
                starting.stop().await;
            }
        });
        Ok(router)
    }

    /// Waits for the port, then checks what answers on it.
    async fn first_answer(&self, mut port: mpsc::Receiver<u16>) -> Result<String, String> {
        // Both senders are gone once the router has closed its output, so a
        // router that dies at start is reported at once, not after the timeout.
        let port = match tokio::time::timeout(START_TIMEOUT, port.recv()).await {
            Ok(Some(port)) => port,
            Ok(None) => {
                return Err(format!(
                    "llama-server exited before serving ({})",
                    self.exit_status().await
                ));
            }
            Err(_) => return Err("llama-server did not start listening in time".into()),
        };
        let base = format!("http://127.0.0.1:{port}");
        let props = self
            .client
            .get(format!("{base}/props"))
            .bearer_auth(&self.key)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| format!("llama-server did not answer /props: {e}"))?
            .json()
            .await
            .map_err(|e| format!("unreadable answer from /props: {e}"))?;
        check_build(&props)?;
        Ok(base)
    }

    /// Resolves once the router can be called, or with why it cannot be.
    async fn ready(&self) -> Result<(), String> {
        let mut ready = self.ready.clone();
        let outcome = ready
            .wait_for(Option::is_some)
            .await
            .map_err(|_| "llama-server is gone")?;
        match outcome.as_ref() {
            Some(Err(e)) => Err(e.clone()),
            _ => Ok(()),
        }
    }

    async fn exit_status(&self) -> String {
        let mut exited = self.exited.clone();
        let status = exited.wait_for(Option::is_some).await;
        status
            .ok()
            .and_then(|s| s.clone())
            .unwrap_or_else(|| "exit status unknown".to_string())
    }

    fn url(&self, path: &str, query: &[(&str, &str)]) -> Result<reqwest::Url, String> {
        let base = match self.ready.borrow().as_ref() {
            Some(Ok(base)) => format!("{base}{path}"),
            Some(Err(e)) => return Err(e.clone()),
            None => return Err("llama-server is still starting".into()),
        };
        if query.is_empty() {
            reqwest::Url::parse(&base)
        } else {
            reqwest::Url::parse_with_params(&base, query)
        }
        .map_err(|e| e.to_string())
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<String>,
    ) -> Result<reqwest::Response, String> {
        let mut req = self
            .client
            .request(method, self.url(path, query)?)
            .bearer_auth(&self.key);
        if let Some(body) = body {
            req = req
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body);
        }
        req.send()
            .await
            .map_err(|e| format!("llama-server did not answer {path}: {e}"))
    }

    /// The same, for a call whose non-2xx answer is an error.
    async fn call(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<Value, String> {
        let res = self
            .send(method, path, query, body.map(|b| b.to_string()))
            .await?;
        let status = res.status();
        let text = res.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!(
                "llama-server answered {path} with {status}: {text}"
            ));
        }
        serde_json::from_str(&text).map_err(|e| format!("unreadable answer from {path}: {e}"))
    }

    /// Every model's status, keyed by the router's own name for it.
    async fn statuses(&self, reload: bool) -> Result<HashMap<String, RouterStatus>, String> {
        let query: &[(&str, &str)] = if reload { &[("reload", "1")] } else { &[] };
        let v = self.call(Method::GET, "/models", query, None).await?;
        Ok(v["data"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let status = &m["status"];
                Some((
                    m["id"].as_str()?.to_string(),
                    RouterStatus {
                        value: status["value"].as_str()?.to_string(),
                        failed: status["failed"].as_bool().unwrap_or(false),
                        exit_code: status["exit_code"].as_i64(),
                    },
                ))
            })
            .collect())
    }

    async fn status(&self, name: &str) -> Result<RouterStatus, String> {
        self.statuses(false)
            .await?
            .remove(name)
            .ok_or_else(|| format!("llama-server does not know the model {name}"))
    }

    fn log_mark(&self) -> u64 {
        lock(&self.log).total
    }

    async fn stop(&self) {
        let _ = self.stop.send(()).await;
        let mut exited = self.exited.clone();
        let _ = exited.wait_for(Option::is_some).await;
    }
}

#[derive(Debug, Clone)]
struct RouterStatus {
    value: String,
    failed: bool,
    exit_code: Option<i64>,
}

impl RouterStatus {
    fn is_unloaded(&self) -> bool {
        self.value == "unloaded"
    }

    /// `sleeping` is a loaded model whose weights llama-server released while
    /// idle; the next request wakes it.
    fn is_ready(&self) -> bool {
        matches!(self.value.as_str(), "loaded" | "sleeping")
    }
}

/// A poisoned lock only means another request panicked; the maps behind it are
/// updated in single steps, so they are still usable.
fn lock<T>(m: &StdMutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Passes the router's output on to our stderr, which is where the desktop
/// looks for GPU faults and out-of-memory lines, and keeps the tail of it.
fn forward_output(
    stream: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    log: Arc<StdMutex<RouterLog>>,
    port: mpsc::Sender<u16>,
) {
    tokio::spawn(async move {
        let mut port = Some(port);
        let mut reader = BufReader::new(stream);
        let mut raw = Vec::new();
        loop {
            raw.clear();
            // Bytes, not lines: a model's metadata can put invalid UTF-8 in the
            // log, and an early return here would leave the pipe to fill up.
            match reader.read_until(b'\n', &mut raw).await {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            let line = String::from_utf8_lossy(&raw).trim_end().to_string();
            eprintln!("{line}");
            if let Some(p) = parse_listening(&line) {
                if let Some(tx) = port.take() {
                    let _ = tx.send(p).await;
                }
            }
            lock(&log).push(line);
        }
    });
}

/// The router's own port, never a child's: a child's line starts with its port
/// in brackets.
fn parse_listening(line: &str) -> Option<u16> {
    if line.starts_with('[') {
        return None;
    }
    line.split_once("listening on http://127.0.0.1:")?
        .1
        .trim()
        .parse()
        .ok()
}

/// SIGTERM lets the router stop its children; without one, killing it closes
/// their stdin, which they treat as an exit command.
async fn terminate(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        use nix::sys::signal::{kill, Signal};
        let _ = kill(nix::unistd::Pid::from_raw(pid as i32), Signal::SIGTERM);
        if tokio::time::timeout(ROUTER_EXIT_GRACE, child.wait())
            .await
            .is_ok()
        {
            return;
        }
    }
    let _ = child.start_kill();
}

/// Starts a copy of this program that outlives it just long enough to stop the
/// router. Jan's "force quit" kills this process outright, and on Unix nothing
/// else would then stop a router that is holding the user's GPU memory. Windows
/// needs none: Jan's kill-on-close job already covers grandchildren.
#[cfg(unix)]
fn spawn_reaper(router: u32) -> Option<tokio::process::Child> {
    std::env::current_exe()
        .and_then(|exe| {
            tokio::process::Command::new(exe)
                .args([REAP_FLAG, &router.to_string()])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
        })
        .map_err(|e| eprintln!("jan-llama-sidecar: no reaper for llama-server: {e}"))
        .ok()
}

#[cfg(unix)]
pub const REAP_FLAG: &str = "--reap";

/// The reaper's whole life: wait for the sidecar's end of stdin to close, then
/// stop the router it left behind.
#[cfg(unix)]
pub fn reap(router: i32) {
    use nix::sys::signal::{kill, Signal};
    use std::io::Read;

    let mut sink = [0u8; 16];
    while matches!(std::io::stdin().read(&mut sink), Ok(n) if n > 0) {}

    let pid = nix::unistd::Pid::from_raw(router);
    let _ = kill(pid, Signal::SIGTERM);
    let deadline = std::time::Instant::now() + ROUTER_EXIT_GRACE;
    while std::time::Instant::now() < deadline {
        if kill(pid, None).is_err() {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = kill(pid, Signal::SIGKILL);
}

/// One reading of Jan's preset.
#[derive(Clone)]
struct Preset {
    ini: String,
    specs: HashMap<String, LoadSpec>,
}

impl Preset {
    fn read(path: &str) -> Result<Self, String> {
        let ini =
            std::fs::read_to_string(path).map_err(|e| format!("could not read {path}: {e}"))?;
        Ok(Self {
            specs: preset::specs(path, &ini),
            ini,
        })
    }

    /// Whether `model` means the same thing in both. The preset's path is part
    /// of a spec but not of what the model is started with.
    fn same(&self, other: &Self, model: &str) -> bool {
        let body = |p: &Self| match p.specs.get(model) {
            Some(LoadSpec::Preset { body, .. }) => Some(body.clone()),
            _ => None,
        };
        body(self) == body(other)
    }
}

/// The preset file the router reads. A copy, because Jan rewrites its own file
/// in place: the router must only ever see a version this process has compared
/// with the last one and decided is safe to apply.
struct RouterPreset(PathBuf);

impl RouterPreset {
    fn create(ini: &str) -> Result<Self, String> {
        let name = format!("jan-llama-sidecar-{:032x}.ini", rand::random::<u128>());
        let file = Self(std::env::temp_dir().join(name));
        file.write(ini)?;
        Ok(file)
    }

    fn write(&self, ini: &str) -> Result<(), String> {
        std::fs::write(&self.0, ini)
            .map_err(|e| format!("could not write {}: {e}", self.0.display()))
    }
}

impl Drop for RouterPreset {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

struct State {
    /// What the router is running with.
    applied: Preset,
    /// A newer preset that touches a model with a request in flight. Applying
    /// it would have the router stop that model mid-reply, so it waits.
    pending: Option<Preset>,
    models_max: usize,
    inflight: HashMap<String, usize>,
    /// Monotonic use counter per model, for eviction order.
    last_used: HashMap<String, u64>,
    tick: u64,
    failures: HashMap<String, String>,
}

impl State {
    /// The preset Jan last sent, whether or not the router has it yet.
    fn wanted(&self) -> &Preset {
        self.pending.as_ref().unwrap_or(&self.applied)
    }

    fn is_busy(&self, model: &str) -> bool {
        self.inflight.contains_key(model)
    }
}

/// Holds a model resident. Dropped when the response body ends or the client
/// goes away, so an abandoned request cannot leave a model looking busy.
struct InFlight {
    state: Arc<StdMutex<State>>,
    model: String,
}

impl InFlight {
    fn new(state: &Arc<StdMutex<State>>, model: &str) -> Self {
        let mut s = lock(state);
        *s.inflight.entry(model.to_string()).or_default() += 1;
        s.tick += 1;
        let tick = s.tick;
        s.last_used.insert(model.to_string(), tick);
        Self {
            state: Arc::clone(state),
            model: model.to_string(),
        }
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        let mut s = lock(&self.state);
        if let Some(n) = s.inflight.get_mut(&self.model) {
            *n -= 1;
            if *n == 0 {
                s.inflight.remove(&self.model);
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum LoadError {
    Unknown(String),
    Full(usize),
    /// The model's settings changed while another model is still answering.
    Pending,
    Failed(String),
    Router(String),
}

impl LoadError {
    fn response(self) -> HttpResponse<Body> {
        let (status, message) = match self {
            Self::Unknown(m) => (
                StatusCode::BAD_REQUEST,
                format!("model {m} is not registered"),
            ),
            Self::Full(max) => (
                StatusCode::SERVICE_UNAVAILABLE,
                format!("all {max} model slots are busy; retry shortly"),
            ),
            Self::Pending => (
                StatusCode::SERVICE_UNAVAILABLE,
                "new model settings apply once the current reply finishes; retry shortly".into(),
            ),
            Self::Failed(reason) => (StatusCode::BAD_REQUEST, reason),
            Self::Router(e) => (StatusCode::BAD_GATEWAY, e),
        };
        json_error(status, &message)
    }
}

struct SlotState {
    store: StateStore,
    occupancy: Mutex<SlotOccupancy>,
}

pub struct SidecarConfig<'a> {
    pub server: &'a Path,
    pub preset: Option<&'a str>,
    pub port: u16,
    pub models_max: usize,
    pub slot_cache_mib: u64,
    pub api_key: String,
}

pub struct Sidecar {
    pub port: u16,
    api_key: String,
    router: Router,
    state: Arc<StdMutex<State>>,
    /// Held across every load, unload and reload, so the router's set of
    /// resident models only ever changes one step at a time.
    gate: Mutex<()>,
    slots: Option<SlotState>,
    preset: RouterPreset,
}

impl Sidecar {
    pub async fn start(config: SidecarConfig<'_>) -> Result<(Self, TcpListener), String> {
        let applied = match config.preset {
            Some(path) => Preset::read(path)?,
            None => Preset {
                ini: String::new(),
                specs: HashMap::new(),
            },
        };

        // Before the router starts: llama-server refuses to load a model whose
        // slot-save-path does not exist.
        let slots = match preset::shared_value(&applied.ini, "slot-save-path") {
            Some(dir) => {
                let store = StateStore::new(&dir, config.slot_cache_mib);
                store
                    .ensure_dir()
                    .map_err(|e| format!("could not create {dir}: {e}"))?;
                store.prune();
                Some(SlotState {
                    store,
                    occupancy: Mutex::new(SlotOccupancy::default()),
                })
            }
            None => None,
        };

        let listener = TcpListener::bind(("127.0.0.1", config.port))
            .await
            .map_err(|e| format!("could not bind: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();

        let preset = RouterPreset::create(&applied.ini)?;
        let router = Router::start(config.server, &preset.0, &config.api_key)?;
        match tokio::time::timeout(START_GRACE, router.ready()).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                router.stop().await;
                return Err(e);
            }
            Err(_) => {
                eprintln!("jan-llama-sidecar: llama-server is still starting; requests wait for it")
            }
        }
        Ok((
            Self {
                port,
                api_key: config.api_key,
                router,
                state: Arc::new(StdMutex::new(State {
                    applied,
                    pending: None,
                    models_max: config.models_max,
                    inflight: HashMap::new(),
                    last_used: HashMap::new(),
                    tick: 0,
                    failures: HashMap::new(),
                })),
                gate: Mutex::new(()),
                slots,
                preset,
            },
            listener,
        ))
    }

    /// Registered model ids, sorted.
    pub fn models(&self) -> Vec<String> {
        let mut ids: Vec<String> = lock(&self.state).wanted().specs.keys().cloned().collect();
        ids.sort();
        ids
    }

    /// Resolves with the exit status if llama-server goes away by itself.
    pub async fn router_exited(&self) -> String {
        let status = self.router.exit_status().await;
        // A start given up on ends in a stop of our own, which says nothing.
        match self.router.ready.borrow().as_ref() {
            Some(Err(e)) => e.clone(),
            _ => status,
        }
    }

    pub async fn serve_until(
        self: Arc<Self>,
        listener: TcpListener,
        shutdown: impl std::future::Future<Output = ()>,
        drain: Duration,
    ) {
        serve_connections(listener, shutdown, drain, move |req| {
            let sidecar = Arc::clone(&self);
            async move { sidecar.route(req).await }
        })
        .await
    }

    /// Parks every resident thread's KV cache, then stops llama-server and with
    /// it every model process.
    pub async fn shutdown(&self) {
        let _gate = self.gate.lock().await;
        self.save_slots(None).await;
        self.router.stop().await;
    }

    async fn route(self: Arc<Self>, req: Request<Incoming>) -> HttpResponse<Body> {
        if !authorized(&self.api_key, req.headers()) {
            return json_error(StatusCode::UNAUTHORIZED, "invalid api key");
        }
        if let Err(e) = self.router.ready().await {
            return json_error(StatusCode::SERVICE_UNAVAILABLE, &e);
        }
        let path = req.uri().path().to_string();
        let query = req.uri().query().map(str::to_string);
        let method = req.method().clone();

        if method == Method::GET && path == "/models/sse" {
            return match self
                .router
                .send(Method::GET, "/models/sse", &[], None)
                .await
            {
                Ok(res) => relay(res, None, false),
                Err(e) => json_error(StatusCode::BAD_GATEWAY, &e),
            };
        }

        let body = match req.into_body().collect().await {
            Ok(b) => String::from_utf8_lossy(&b.to_bytes()).into_owned(),
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "could not read the body"),
        };

        if method == Method::POST {
            match path.as_str() {
                "/models/load" | "/models/unload" => {
                    let Some(model) = extract_model(&body) else {
                        return json_error(StatusCode::BAD_REQUEST, "model is required");
                    };
                    return if path.ends_with("/load") {
                        self.load_model(&model).await
                    } else {
                        self.unload_model(&model).await
                    };
                }
                "/models/reload" => return self.reload_models(&body).await,
                "/slots/state/erase" => return self.erase_slot_state(&body).await,
                _ => {}
            }
        }

        match Route::from_http_path(&path) {
            None | Some(Route::SlotsAction) => {
                json_error(StatusCode::NOT_FOUND, &format!("no such route: {path}"))
            }
            Some(Route::Models) => self.list_models().await,
            Some(route) => {
                let model = request_model(&body, query.as_deref());
                self.dispatch(route, &path, model, body).await
            }
        }
    }

    async fn list_models(&self) -> HttpResponse<Body> {
        let statuses = match self.router.statuses(false).await {
            Ok(s) => s,
            Err(e) => return json_error(StatusCode::BAD_GATEWAY, &e),
        };
        // Only Jan's own models: the router also lists whatever it finds in the
        // machine's llama.cpp and Hugging Face caches.
        let ids = self.models();
        let state = lock(&self.state);
        let data: Vec<Value> = ids
            .iter()
            .map(|id| {
                let status = statuses.get(&router_name(id));
                let failed = status.is_some_and(|s| s.failed);
                let error = failed.then(|| {
                    state
                        .failures
                        .get(id)
                        .cloned()
                        .unwrap_or_else(|| exit_reason(status.and_then(|s| s.exit_code)))
                });
                json!({
                    "id": id,
                    "object": "model",
                    "owned_by": "llamacpp",
                    "status": {
                        "value": status.map_or("unloaded", |s| s.value.as_str()),
                        "failed": failed,
                        "error": error,
                        "exit_code": status.and_then(|s| s.exit_code),
                    },
                    "busy": state.is_busy(id),
                })
            })
            .collect();
        drop(state);
        json_ok(&json!({ "object": "list", "data": data }))
    }

    async fn load_model(&self, model: &str) -> HttpResponse<Body> {
        match self.acquire(model).await {
            Ok((_, true)) => json_ok(&json!({ "status": "loaded", "model": model })),
            Ok((_, false)) => json_ok(&json!({ "status": "already loaded", "model": model })),
            Err(e) => e.response(),
        }
    }

    async fn unload_model(&self, model: &str) -> HttpResponse<Body> {
        let _gate = self.gate.lock().await;
        match self.router.status(&router_name(model)).await {
            Ok(s) if !s.is_unloaded() => {}
            _ => return json_ok(&json!({ "status": "already unloaded", "model": model })),
        }
        if lock(&self.state).is_busy(model) {
            return json_error(
                StatusCode::CONFLICT,
                "the model has requests in flight; retry once they finish",
            );
        }
        match self.stop_model(model).await {
            Ok(()) => json_ok(&json!({ "status": "unloaded", "model": model })),
            Err(e) => json_error(StatusCode::BAD_GATEWAY, &e),
        }
    }

    /// Makes `model` resident and keeps it so until the guard is dropped. The
    /// flag says whether this call did the loading.
    async fn acquire(&self, model: &str) -> Result<(InFlight, bool), LoadError> {
        let _gate = self.gate.lock().await;
        self.apply_pending().await.map_err(LoadError::Router)?;
        {
            let state = lock(&self.state);
            if !state.wanted().specs.contains_key(model) {
                return Err(LoadError::Unknown(model.to_string()));
            }
        }
        let name = router_name(model);
        let statuses = self
            .router
            .statuses(false)
            .await
            .map_err(LoadError::Router)?;
        let status = statuses.get(&name);
        if status.is_some_and(RouterStatus::is_ready) {
            return Ok((InFlight::new(&self.state, model), false));
        }

        let mark = self.router.log_mark();
        // Anything but unloaded is a load whose caller hung up: join it.
        if status.map_or(true, RouterStatus::is_unloaded) {
            {
                let state = lock(&self.state);
                if !state.wanted().same(&state.applied, model) {
                    return Err(LoadError::Pending);
                }
            }
            self.make_room(&statuses).await?;
            lock(&self.state).failures.remove(model);
            self.router
                .call(
                    Method::POST,
                    "/models/load",
                    &[],
                    Some(json!({ "model": name })),
                )
                .await
                .map_err(LoadError::Router)?;
        }
        self.wait_loaded(model, &name, mark).await?;
        // A fresh process has empty slots, whoever sat in them before.
        if let Some(slots) = &self.slots {
            slots.occupancy.lock().await.release_model(model);
        }
        Ok((InFlight::new(&self.state, model), true))
    }

    async fn wait_loaded(&self, model: &str, name: &str, mark: u64) -> Result<(), LoadError> {
        loop {
            let status = self.router.status(name).await.map_err(LoadError::Router)?;
            if status.is_ready() {
                return Ok(());
            }
            // The router marks the model as loading before it answers the load
            // request, so unloaded here is this attempt's outcome.
            if status.is_unloaded() {
                // The model's last words and its exit reach us separately.
                tokio::time::sleep(STATUS_POLL).await;
                let reason = lock(&self.router.log)
                    .reason_since(mark)
                    .unwrap_or_else(|| exit_reason(status.exit_code));
                let reason = format!("could not start the llama.cpp engine: {reason}");
                lock(&self.state)
                    .failures
                    .insert(model.to_string(), reason.clone());
                return Err(LoadError::Failed(reason));
            }
            tokio::time::sleep(STATUS_POLL).await;
        }
    }

    /// Unloads the least recently used idle models until one more fits.
    async fn make_room(&self, statuses: &HashMap<String, RouterStatus>) -> Result<(), LoadError> {
        let max = lock(&self.state).models_max;
        if max == 0 {
            return Ok(());
        }
        let mut resident: Vec<String> = self
            .models()
            .into_iter()
            .filter(|id| {
                statuses
                    .get(&router_name(id))
                    .is_some_and(|s| !s.is_unloaded())
            })
            .collect();
        while resident.len() >= max {
            let victim = {
                let state = lock(&self.state);
                resident
                    .iter()
                    .enumerate()
                    .filter(|(_, id)| !state.is_busy(id))
                    .min_by_key(|(_, id)| state.last_used.get(*id).copied().unwrap_or(0))
                    .map(|(i, _)| i)
            };
            let Some(victim) = victim else {
                return Err(LoadError::Full(max));
            };
            self.stop_model(&resident.swap_remove(victim))
                .await
                .map_err(LoadError::Router)?;
        }
        Ok(())
    }

    /// Unloads an idle model, parking its threads first. Needs the gate.
    async fn stop_model(&self, model: &str) -> Result<(), String> {
        self.save_slots(Some(model)).await;
        let name = router_name(model);
        self.router
            .call(
                Method::POST,
                "/models/unload",
                &[],
                Some(json!({ "model": name })),
            )
            .await?;
        tokio::time::timeout(UNLOAD_TIMEOUT, async {
            while !self.router.status(&name).await?.is_unloaded() {
                tokio::time::sleep(STATUS_POLL).await;
            }
            Ok::<_, String>(())
        })
        .await
        .map_err(|_| format!("{model} did not unload in time"))??;
        if let Some(slots) = &self.slots {
            slots.occupancy.lock().await.release_model(model);
        }
        Ok(())
    }

    async fn reload_models(self: &Arc<Self>, body: &str) -> HttpResponse<Body> {
        let request: Value = match serde_json::from_str(body) {
            Ok(v) => v,
            Err(e) => return json_error(StatusCode::BAD_REQUEST, &format!("bad json: {e}")),
        };
        let Some(path) = request["preset_path"].as_str() else {
            return json_error(StatusCode::BAD_REQUEST, "preset_path is required");
        };
        let next = match Preset::read(path) {
            Ok(p) => p,
            Err(e) => return json_error(StatusCode::BAD_REQUEST, &e),
        };

        let _gate = self.gate.lock().await;
        let (report, previous) = {
            let mut state = lock(&self.state);
            if let Some(max) = request["models_max"].as_u64() {
                state.models_max = max as usize;
            }
            let mut report = diff(state.wanted(), &next);
            report["models_max"] = json!(state.models_max);
            (report, state.pending.replace(next))
        };
        if let Err(e) = self.apply_pending().await {
            lock(&self.state).pending = previous;
            return json_error(StatusCode::BAD_REQUEST, &e);
        }
        if lock(&self.state).pending.is_some() {
            self.apply_when_idle();
        }

        let mut report = report;
        report["cache_pruned"] = json!(0);
        if let (Some(slots), Some(mib)) = (&self.slots, request["slot_cache_mib"].as_u64()) {
            report["cache_pruned"] = json!(slots.store.set_budget_mib(mib).len());
        }
        json_ok(&report)
    }

    /// Hands the waiting preset to the router, unless that would stop a model
    /// that is answering. Needs the gate.
    async fn apply_pending(&self) -> Result<(), String> {
        let (next, touched) = {
            let state = lock(&self.state);
            let Some(next) = &state.pending else {
                return Ok(());
            };
            let touched: Vec<String> = state
                .applied
                .specs
                .keys()
                .filter(|id| !state.applied.same(next, id))
                .cloned()
                .collect();
            if touched.iter().any(|id| state.is_busy(id)) {
                return Ok(());
            }
            (next.clone(), touched)
        };

        self.preset.write(&next.ini)?;
        if let Err(e) = self.router.statuses(true).await {
            // The router keeps what it had when a preset does not parse; put
            // back the file that matches.
            let applied = lock(&self.state).applied.ini.clone();
            self.preset.write(&applied)?;
            return Err(e);
        }
        if let Some(slots) = &self.slots {
            let mut occupancy = slots.occupancy.lock().await;
            for id in &touched {
                occupancy.release_model(id);
            }
        }
        let mut state = lock(&self.state);
        for id in &touched {
            state.failures.remove(id);
        }
        state.applied = next;
        state.pending = None;
        Ok(())
    }

    /// Every request retries a waiting preset, but a model that was changed or
    /// removed must also give its memory back when no request follows.
    fn apply_when_idle(self: &Arc<Self>) {
        let sidecar = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let _gate = sidecar.gate.lock().await;
                if let Err(e) = sidecar.apply_pending().await {
                    eprintln!("jan-llama-sidecar: could not apply the new preset: {e}");
                    lock(&sidecar.state).pending = None;
                }
                if lock(&sidecar.state).pending.is_none() {
                    return;
                }
            }
        });
    }

    async fn dispatch(
        &self,
        route: Route,
        path: &str,
        model: Option<String>,
        mut body: String,
    ) -> HttpResponse<Body> {
        let model = match model {
            Some(m) => m,
            None => match self.first_resident().await {
                Ok(Some(m)) => m,
                Ok(None) => {
                    return json_error(StatusCode::SERVICE_UNAVAILABLE, "no model is loaded")
                }
                Err(e) => return json_error(StatusCode::BAD_GATEWAY, &e),
            },
        };
        let (guard, _) = match self.acquire(&model).await {
            Ok(v) => v,
            Err(e) => return e.response(),
        };

        if route.caches_prompt() {
            if let Some(hint) = SlotHint::from_body(&body) {
                self.hand_over_slot(&model, &hint).await;
            }
            body = strip_thread_field(&body);
        }

        let name = router_name(&model);
        let sent = if matches!(route, Route::Health | Route::Props | Route::Slots) {
            self.router
                .send(Method::GET, path, &[("model", &name)], None)
                .await
        } else {
            match with_model(body, &name) {
                Ok(body) => self.router.send(Method::POST, path, &[], Some(body)).await,
                Err(e) => return json_error(StatusCode::BAD_REQUEST, &e),
            }
        };
        match sent {
            Ok(res) => relay(res, Some(guard), route.ends_with_done()),
            Err(e) => json_error(StatusCode::BAD_GATEWAY, &e),
        }
    }

    async fn first_resident(&self) -> Result<Option<String>, String> {
        let statuses = self.router.statuses(false).await?;
        Ok(self.models().into_iter().find(|id| {
            statuses
                .get(&router_name(id))
                .is_some_and(RouterStatus::is_ready)
        }))
    }

    fn identity(&self, model: &str) -> Option<Identity> {
        let state = lock(&self.state);
        state.applied.specs.get(model).map(|s| s.identity(model))
    }

    /// Parks the thread that was in this slot and picks up the incoming one.
    /// llama-server defers a slot action while that slot is generating, so both
    /// calls also wait for a request already running there.
    async fn hand_over_slot(&self, model: &str, hint: &SlotHint) {
        let (Some(slots), Some(identity)) = (&self.slots, self.identity(model)) else {
            return;
        };
        let claim = slots
            .occupancy
            .lock()
            .await
            .claim(model, hint.slot, &hint.thread);
        match claim {
            Claim::Unchanged => return,
            Claim::Evicted(prev) => {
                self.save_slot(slots, model, hint.slot, &prev, &identity)
                    .await
            }
            Claim::Empty => {}
        }
        self.restore_slot(slots, model, hint.slot, &hint.thread, &identity)
            .await;
    }

    async fn save_slots(&self, only: Option<&str>) {
        let Some(slots) = &self.slots else { return };
        let resident = slots.occupancy.lock().await.all();
        for (model, slot, thread) in resident {
            if only.map_or(true, |want| want == model) {
                if let Some(identity) = self.identity(&model) {
                    self.save_slot(slots, &model, slot, &thread, &identity)
                        .await;
                }
            }
        }
    }

    async fn save_slot(
        &self,
        slots: &SlotState,
        model: &str,
        slot: i32,
        thread: &str,
        identity: &Identity,
    ) {
        if !slots.store.saves_enabled() {
            return;
        }
        let n_tokens = self.slot_tokens(model, slot).await;
        if n_tokens < MIN_TOKENS_TO_SAVE {
            return;
        }
        let key = state_key(model, thread);
        let saved = match self.slot_action(model, slot, "save", &key).await {
            Ok(_) => slots
                .store
                .commit(&key, identity.clone(), thread, n_tokens)
                .map_err(|e| e.to_string()),
            Err(e) => Err(e),
        };
        if let Err(e) = saved {
            eprintln!("jan-llama-sidecar: could not save slot {slot} of {model}: {e}");
            slots.store.forget(&key);
        }
    }

    async fn restore_slot(
        &self,
        slots: &SlotState,
        model: &str,
        slot: i32,
        thread: &str,
        identity: &Identity,
    ) {
        let key = state_key(model, thread);
        match slots.store.check(&key, identity) {
            Ok(_) => {}
            Err(Reject::Absent) => return,
            Err(reason) => {
                eprintln!("jan-llama-sidecar: not restoring slot {slot} of {model}: {reason}");
                return;
            }
        }
        if let Err(e) = self.slot_action(model, slot, "restore", &key).await {
            eprintln!("jan-llama-sidecar: could not restore slot {slot} of {model}: {e}");
            slots.store.forget(&key);
        }
    }

    async fn slot_action(
        &self,
        model: &str,
        slot: i32,
        action: &str,
        key: &str,
    ) -> Result<Value, String> {
        self.router
            .call(
                Method::POST,
                &format!("/slots/{slot}"),
                &[("action", action)],
                Some(json!({
                    "model": router_name(model),
                    "filename": StateStore::state_file_name(key),
                })),
            )
            .await
    }

    async fn slot_tokens(&self, model: &str, slot: i32) -> u64 {
        self.router
            .call(
                Method::GET,
                "/slots",
                &[("model", &router_name(model))],
                None,
            )
            .await
            .ok()
            .and_then(|v| {
                v.as_array()?
                    .iter()
                    .find(|s| s["id"].as_i64() == Some(slot as i64))?["n_prompt_tokens"]
                    .as_u64()
            })
            .unwrap_or(0)
    }

    async fn erase_slot_state(&self, body: &str) -> HttpResponse<Body> {
        let Some(slots) = &self.slots else {
            return json_error(
                StatusCode::NOT_IMPLEMENTED,
                "this engine was started without a slot save path",
            );
        };
        let request: Value = match serde_json::from_str(body) {
            Ok(v) => v,
            Err(e) => return json_error(StatusCode::BAD_REQUEST, &format!("bad json: {e}")),
        };
        let mut occupancy = slots.occupancy.lock().await;
        let erased = match (request["thread"].as_str(), request["model"].as_str()) {
            (Some(thread), _) => {
                occupancy.release_thread(thread);
                slots.store.forget_thread(thread)
            }
            (None, Some(model)) => {
                occupancy.release_model(model);
                slots.store.forget_model(model)
            }
            (None, None) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "one of model or thread is required",
                )
            }
        };
        json_ok(&json!({ "erased": erased }))
    }
}

fn exit_reason(exit_code: Option<i64>) -> String {
    match exit_code {
        Some(code) => format!("the model process ended with exit code {code}"),
        None => "the model process ended".to_string(),
    }
}

/// What `next` changes relative to `current`, in the desktop's `ReloadReport`
/// shape.
fn diff(current: &Preset, next: &Preset) -> Value {
    let mut report: BTreeMap<&str, Vec<&String>> = ["added", "changed", "removed", "kept"]
        .into_iter()
        .map(|k| (k, Vec::new()))
        .collect();
    for id in next.specs.keys() {
        let kind = if !current.specs.contains_key(id) {
            "added"
        } else if current.same(next, id) {
            "kept"
        } else {
            "changed"
        };
        report.entry(kind).or_default().push(id);
    }
    for id in current.specs.keys() {
        if !next.specs.contains_key(id) {
            report.entry("removed").or_default().push(id);
        }
    }
    report.values_mut().for_each(|ids| ids.sort());
    json!(report)
}

/// The body with the router's name for its model. Left byte for byte alone when
/// it already carries that name: re-serializing would reorder a tool schema's
/// keys, which changes the prompt.
fn with_model(body: String, name: &str) -> Result<String, String> {
    if extract_model(&body).as_deref() == Some(name) {
        return Ok(body);
    }
    let mut parsed: Value = serde_json::from_str(&body).map_err(|e| format!("bad json: {e}"))?;
    let Some(fields) = parsed.as_object_mut() else {
        return Err("the body must be a json object".to_string());
    };
    fields.insert("model".to_string(), json!(name));
    Ok(parsed.to_string())
}

/// Streams the router's answer through. `guard` lives until the body ends, so
/// the model cannot be evicted under a reply that is still being written.
/// Dropping the body drops the upstream connection, which is how llama-server
/// learns that a generation was cancelled.
///
/// `ends_with_done` is for streams that close with OpenAI's `[DONE]`. When a
/// model process dies mid-reply the router just ends the response, which a
/// client cannot tell from a finished one, so a stream without it gets an
/// error event.
fn relay(
    res: reqwest::Response,
    guard: Option<InFlight>,
    ends_with_done: bool,
) -> HttpResponse<Body> {
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let content_type = res.headers().get(reqwest::header::CONTENT_TYPE).cloned();

    let mut builder = HttpResponse::builder().status(status);
    if let Some(value) = &content_type {
        builder = builder.header(hyper::header::CONTENT_TYPE, value.as_bytes());
    }
    let is_sse = content_type
        .as_ref()
        .is_some_and(|v| v.as_bytes().starts_with(b"text/event-stream"));
    let (tx, rx) = mpsc::channel::<Bytes>(STREAM_BUFFER);
    tokio::spawn(async move {
        let _guard = guard;
        let mut chunks = res.bytes_stream();
        let mut ending = StreamEnding::default();
        loop {
            tokio::select! {
                // Seen even while the model is still reading the prompt and
                // there is no chunk to fail to send.
                _ = tx.closed() => return,
                chunk = chunks.next() => match chunk {
                    Some(Ok(bytes)) => {
                        ending.feed(&bytes);
                        if tx.send(bytes).await.is_err() {
                            return;
                        }
                    }
                    Some(Err(_)) | None => {
                        if is_sse && ends_with_done && !ending.is_complete() {
                            let _ = tx.send(interrupted_frame()).await;
                        }
                        return;
                    }
                }
            }
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|bytes| (bytes, rx))
    })
    .map(Ok::<_, std::convert::Infallible>)
    .map_ok(Frame::data);
    builder
        .body(BodyExt::boxed(StreamBody::new(stream)))
        .unwrap_or_else(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, "bad response"))
}

/// Follows a stream just closely enough to know how it ended.
#[derive(Default)]
struct StreamEnding {
    tail: Vec<u8>,
    failed: bool,
}

impl StreamEnding {
    const DONE: &'static str = "data: [DONE]";

    fn feed(&mut self, chunk: &[u8]) {
        // llama-server reports its own mid-stream errors as an event of their
        // own, and sends no `[DONE]` after one.
        self.failed |= chunk.starts_with(b"data: {\"error\"") || chunk.starts_with(b"error:");
        self.tail.extend_from_slice(chunk);
        let keep = Self::DONE.len() + 8;
        let excess = self.tail.len().saturating_sub(keep);
        self.tail.drain(..excess);
    }

    fn is_complete(&self) -> bool {
        let tail = String::from_utf8_lossy(&self.tail);
        self.failed || tail.trim_end().ends_with(Self::DONE)
    }
}

/// An error event in the shape llama-server itself uses mid-stream.
fn interrupted_frame() -> Bytes {
    let error = json!({ "error": {
        "message": "the model stopped before the reply was complete",
        "type": "server_error",
        "code": 500,
    }});
    // The router writes a bare `proxy error: ...` where the reply broke off.
    // The blank line ends whatever is there, so this event starts clean.
    Bytes::from(format!("\n\ndata: {error}\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preset(ini: &str) -> Preset {
        Preset {
            ini: ini.to_string(),
            specs: preset::specs("/p.ini", ini),
        }
    }

    #[test]
    fn device_lines_are_read_whatever_the_name_holds() {
        let out = "Available devices:\n\
                   \x20 CUDA0: NVIDIA GeForce RTX 3060 (12287 MiB, 11000 MiB free)\n\
                   \x20 Vulkan0: AMD Radeon(TM) Graphics (RADV RENOIR) (8192 MiB, 8000 MiB free)\n";
        assert_eq!(
            parse_devices(out).unwrap(),
            vec![
                json!({"id": "CUDA0", "name": "NVIDIA GeForce RTX 3060", "mem": 12287, "free": 11000}),
                json!({"id": "Vulkan0", "name": "AMD Radeon(TM) Graphics (RADV RENOIR)", "mem": 8192, "free": 8000}),
            ]
        );
        assert_eq!(
            parse_devices("Available devices:\n  (none)\n").unwrap(),
            Vec::<Value>::new()
        );
        assert!(parse_devices("unrelated").is_err());
    }

    #[test]
    fn only_the_pinned_build_is_accepted() {
        assert_eq!(
            check_build(&json!({"build_info": "b12359-b1b770d90"})),
            Ok(())
        );
        for other in [
            json!({"build_info": "b12360-abc"}),
            json!({"build_info": "b123591-abc"}),
            json!({"build_info": "unknown"}),
            json!({}),
        ] {
            assert!(
                check_build(&other).unwrap_err().contains(PINNED_TAG),
                "{other}"
            );
        }
    }

    #[test]
    fn ids_are_renamed_exactly_as_the_router_renames_them() {
        assert_eq!(router_name("unsloth/Qwen3-GGUF"), "unsloth/Qwen3-GGUF");
        assert_eq!(router_name("repo:q4_k_m"), "repo:Q4_K_M");
        assert_eq!(router_name("repo:Qwen3-iq4_xs"), "repo:IQ4_XS");
        assert_eq!(router_name("repo:Q8_0"), "repo:Q8_0");
        assert_eq!(router_name("repo:my model"), "repo:MY MODEL");
    }

    #[test]
    fn a_load_failure_reason_comes_from_the_model_and_not_from_before() {
        let mut log = RouterLog::default();
        log.push("[1] 0.00.001.000 E an older failure".into());
        let mark = log.total;
        log.push("0.00.002.000 E the router's own complaint".into());
        log.push("[2] 0.00.002.000 I srv  loading".into());
        assert_eq!(log.reason_since(mark), None);
        log.push("[2] 0.00.003.000 E invalid magic".into());
        log.push("[2] /src/ggml.c:1: GGML_ASSERT(x) failed".into());
        assert_eq!(
            log.reason_since(mark).as_deref(),
            Some("invalid magic\n/src/ggml.c:1: GGML_ASSERT(x) failed")
        );
    }

    #[test]
    fn a_reason_survives_the_log_wrapping_around() {
        let mut log = RouterLog::default();
        let mark = log.total;
        for i in 0..LOG_LINES * 2 {
            log.push(format!("[2] 0.00.003.000 I line {i}"));
        }
        log.push("[2] 0.00.003.000 E at the end".into());
        assert_eq!(log.reason_since(mark).as_deref(), Some("at the end"));
    }

    #[test]
    fn only_the_routers_own_port_is_taken() {
        assert_eq!(
            parse_listening("0.00.1 I srv  server_on_li: listening on http://127.0.0.1:18080"),
            Some(18080)
        );
        assert_eq!(
            parse_listening("[44601] 0.00.1 I listening on http://127.0.0.1:44601"),
            None
        );
    }

    #[test]
    fn a_reload_report_names_each_model_once() {
        let a = preset("[*]\nx = 1\n[a]\nm = 1\n[b]\nm = 1\n[c]\nm = 1\n");
        let b = preset("[*]\nx = 1\n[b]\nm = 2\n[c]\nm = 1\n[d]\nm = 1\n");
        assert_eq!(
            diff(&a, &b),
            json!({"added": ["d"], "changed": ["b"], "removed": ["a"], "kept": ["c"]})
        );
        // A shared setting belongs to every model.
        let c = preset("[*]\nx = 2\n[a]\nm = 1\n");
        assert_eq!(diff(&a, &c)["changed"], json!(["a"]));
    }

    #[test]
    fn a_stream_is_complete_only_after_done_or_its_own_error() {
        let ending = |chunks: &[&str]| {
            let mut e = StreamEnding::default();
            chunks.iter().for_each(|c| e.feed(c.as_bytes()));
            e.is_complete()
        };
        assert!(ending(&["data: {}\n\n", "data: [DONE]\n\n"]));
        assert!(ending(&["data: {}\n\ndata: [DO", "NE]\n\n"]));
        assert!(ending(&["data: {}\n\n", "data: {\"error\":{}}\n\n"]));
        assert!(!ending(&["data: {}\n\n"]));
        assert!(!ending(&[
            "data: [DONE]\n\n",
            "data: {}\n\n",
            "data: {\"more\":1}\n\n"
        ]));
        assert!(!ending(&[]));
    }

    #[test]
    fn a_body_that_already_names_its_model_is_not_rewritten() {
        let body = r#"{"z":1,"model":"m","a":2}"#.to_string();
        assert_eq!(with_model(body.clone(), "m").unwrap(), body);
        let renamed: Value = serde_json::from_str(&with_model(body, "M").unwrap()).unwrap();
        assert_eq!(renamed, json!({"z": 1, "model": "M", "a": 2}));
        assert!(with_model("[]".into(), "m").is_err());
        assert!(with_model("nope".into(), "m").is_err());
    }
}
