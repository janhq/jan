//! `jan-llama-sidecar` against llama.cpp's real released `llama-server`,
//! started by the same supervisor the desktop uses and spoken to the way the
//! desktop and the extension speak to it.
//!
//! Ignored by default because they need that download, so a run without it says
//! "ignored" rather than passing without having tested anything:
//!
//!   make test-llama-sidecar
//!
//! or, with a server already unpacked:
//!
//!   JAN_LLAMA_SERVER_BIN=/path/to/llama-server \
//!     cargo test --test sidecar -- --ignored

mod support;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tauri_plugin_llamacpp::engine::slots::state_key;
use tauri_plugin_llamacpp::engine::worker::{self, WorkerError, WorkerHandle};

const KEY: &str = "sidecar-test-key";
const PATIENCE: Duration = Duration::from_secs(30);

fn sidecar_exe() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_jan-llama-sidecar"))
}

/// A data folder with one tiny model in it and a preset in the shape Jan's
/// `preset.ts` writes.
struct Fixture {
    dir: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        support::write_tiny_gguf(&dir.path().join("tiny.gguf"));
        Self { dir }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn preset(&self) -> PathBuf {
        self.path("router.preset.ini")
    }

    fn cache(&self) -> PathBuf {
        self.path("thread-cache")
    }

    /// Writes the preset: `[*]`, then one section per `(id, extra lines)`.
    fn write_preset(&self, models: &[(&str, &str)]) {
        let mut ini = format!(
            "[*]\nfit = off\nctx-size = 4096\nparallel = 1\nthreads = 2\nn-gpu-layers = 0\n\
             slot-save-path = {}\n",
            self.cache().display()
        );
        for (id, extra) in models {
            let model = if extra.contains("model =") {
                String::new()
            } else {
                format!("model = {}\n", self.path("tiny.gguf").display())
            };
            ini.push_str(&format!(
                "\n[{id}]\n{model}{extra}\nload-on-startup = false\n"
            ));
        }
        std::fs::write(self.preset(), ini).unwrap();
    }

    async fn start(&self, models_max: u32) -> Engine {
        self.start_with_cache(models_max, 1024).await
    }

    async fn start_with_cache(&self, models_max: u32, slot_cache_mib: u64) -> Engine {
        let handle = spawn(&self.preset(), models_max, slot_cache_mib)
            .await
            .expect("the sidecar should come up; is JAN_LLAMA_SERVER_BIN set?");
        Engine::new(handle)
    }

    fn saved_states(&self) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(self.cache())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".bin"))
            .collect();
        v.sort();
        v
    }
}

async fn spawn(
    preset: &Path,
    models_max: u32,
    slot_cache_mib: u64,
) -> Result<WorkerHandle, WorkerError> {
    spawn_with(preset, models_max, slot_cache_mib, HashMap::new()).await
}

async fn spawn_with(
    preset: &Path,
    models_max: u32,
    slot_cache_mib: u64,
    envs: HashMap<String, String>,
) -> Result<WorkerHandle, WorkerError> {
    worker::spawn(
        &sidecar_exe(),
        preset,
        0,
        KEY,
        models_max,
        slot_cache_mib,
        envs,
        None,
    )
    .await
}

struct Engine {
    base: String,
    pid: u32,
    handle: Option<WorkerHandle>,
    http: reqwest::Client,
}

impl Engine {
    fn new(handle: WorkerHandle) -> Self {
        Self {
            base: format!("http://127.0.0.1:{}", handle.port),
            pid: handle.pid,
            handle: Some(handle),
            http: reqwest::Client::builder().no_proxy().build().unwrap(),
        }
    }

    async fn post(&self, path: &str, body: Value) -> (u16, String) {
        let res = self
            .http
            .post(format!("{}{path}", self.base))
            .bearer_auth(KEY)
            .json(&body)
            .send()
            .await
            .expect("the sidecar should answer");
        (res.status().as_u16(), res.text().await.unwrap())
    }

    async fn ok(&self, path: &str, body: Value) -> Value {
        let (status, text) = self.post(path, body).await;
        assert_eq!(status, 200, "{path}: {text}");
        serde_json::from_str(&text).unwrap()
    }

    async fn load(&self, model: &str) {
        self.ok("/models/load", json!({ "model": model })).await;
    }

    async fn chat(&self, model: &str) -> Value {
        self.ok(
            "/v1/chat/completions",
            json!({
                "model": model,
                "messages": [{ "role": "user", "content": "Say hello" }],
                "max_tokens": 8,
            }),
        )
        .await
    }

    /// A turn long enough to be worth saving, tagged with its thread the way
    /// the extension tags it.
    async fn thread_turn(&self, model: &str, thread: &str) -> Value {
        let filler = format!("{thread}: the quick brown fox jumps over the lazy dog ").repeat(12);
        self.ok(
            "/v1/chat/completions",
            json!({
                "model": model,
                "thread_id": thread,
                "id_slot": 0,
                "max_tokens": 1,
                "messages": [{ "role": "user", "content": filler }],
            }),
        )
        .await
    }

    /// Starts a reply that will not end by itself, and returns once its first
    /// bytes have arrived.
    async fn endless_reply(
        &self,
        model: &str,
    ) -> impl futures_util::Stream<Item = reqwest::Result<bytes::Bytes>> + Unpin {
        let res = self
            .http
            .post(format!("{}/v1/chat/completions", self.base))
            .bearer_auth(KEY)
            .json(&json!({
                "model": model,
                "messages": [{ "role": "user", "content": "Talk" }],
                "max_tokens": support::CONTEXT / 2,
                "ignore_eos": true,
                "stream": true,
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        let mut stream = Box::pin(res.bytes_stream());
        stream.next().await.expect("a first chunk").unwrap();
        stream
    }

    async fn models(&self) -> Vec<Value> {
        let res = self
            .http
            .get(format!("{}/models", self.base))
            .bearer_auth(KEY)
            .send()
            .await
            .unwrap();
        let v: Value = res.json().await.unwrap();
        v["data"].as_array().unwrap().clone()
    }

    async fn entry(&self, model: &str) -> Value {
        self.models()
            .await
            .into_iter()
            .find(|m| m["id"] == model)
            .unwrap_or_else(|| panic!("{model} is not listed"))
    }

    async fn status(&self, model: &str) -> String {
        self.entry(model).await["status"]["value"]
            .as_str()
            .unwrap()
            .to_string()
    }

    async fn stop(mut self) {
        self.handle.take().unwrap().stop().await;
    }
}

/// How much of the prompt came out of the KV cache instead of being read again.
fn cached_tokens(reply: &Value) -> u64 {
    reply["usage"]["prompt_tokens_details"]["cached_tokens"]
        .as_u64()
        .unwrap_or_else(|| panic!("no cached token count in {reply}"))
}

/// Every descendant of `pid`, as `(pid, command line)`.
fn descendants(pid: u32) -> Vec<(u32, Vec<String>)> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_cmd(UpdateKind::Always)
            .without_tasks(),
    );
    let mut found = Vec::new();
    let mut parents = vec![pid];
    while let Some(parent) = parents.pop() {
        for (id, p) in system.processes() {
            if p.parent().map(|p| p.as_u32()) == Some(parent) {
                parents.push(id.as_u32());
                let cmd = p.cmd().iter().map(|a| a.to_string_lossy().into_owned());
                found.push((id.as_u32(), cmd.collect()));
            }
        }
    }
    found
}

/// The model's own process, by the alias the router starts it under.
fn model_process(engine: &Engine, model: &str) -> (u32, Vec<String>) {
    descendants(engine.pid)
        .into_iter()
        .find(|(_, cmd)| cmd.windows(2).any(|w| w[0] == "--alias" && w[1] == model))
        .unwrap_or_else(|| panic!("no process for {model}"))
}

fn router_process(engine: &Engine) -> u32 {
    descendants(engine.pid)
        .into_iter()
        .find(|(_, cmd)| cmd.iter().any(|a| a == "--models-preset"))
        .expect("no router process")
        .0
}

fn with_process(pid: u32, f: impl FnOnce(&sysinfo::Process)) -> bool {
    use sysinfo::{Pid, ProcessStatus, ProcessesToUpdate, System};
    let pid = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes(ProcessesToUpdate::Some(&[pid]), true);
    match system.process(pid) {
        // A zombie has exited; it is only waiting to be collected.
        Some(p) if !matches!(p.status(), ProcessStatus::Zombie | ProcessStatus::Dead) => {
            f(p);
            true
        }
        _ => false,
    }
}

fn is_alive(pid: u32) -> bool {
    with_process(pid, |_| {})
}

fn kill(pid: u32) {
    assert!(
        with_process(pid, |p| assert!(p.kill())),
        "{pid} is not running"
    );
}

async fn eventually(what: &str, mut check: impl AsyncFnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    while !check().await {
        assert!(
            tokio::time::Instant::now() < deadline,
            "never happened: {what}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

// ---------------------------------------------------------------- the basics

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn it_reports_for_duty_and_leaves_nothing_behind() {
    let fx = Fixture::new();
    fx.write_preset(&[("beta", ""), ("alpha", "")]);
    let engine = fx.start(2).await;

    let handle = engine.handle.as_ref().unwrap();
    assert_eq!(handle.models, ["alpha", "beta"]);
    assert!(handle.devices.is_some(), "the devices should be reported");

    engine.load("alpha").await;
    let started: Vec<u32> = descendants(engine.pid).into_iter().map(|p| p.0).collect();
    assert!(
        started.len() >= 2,
        "expected a router and a model: {started:?}"
    );

    engine.stop().await;
    eventually("every llama-server is gone", async || {
        !started.iter().any(|p| is_alive(*p))
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn the_key_guards_every_port_and_shows_in_no_command_line() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let engine = fx.start(1).await;
    engine.load("m").await;

    for path in [
        "/models",
        "/v1/models",
        "/models/sse",
        "/slots?model=m",
        "/nope",
    ] {
        let res = engine
            .http
            .get(format!("{}{path}", engine.base))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 401, "{path}");
    }

    // The model has a port of its own, which any program on the machine could
    // try. It has to refuse too.
    let (_, cmd) = model_process(&engine, "m");
    let port = cmd
        .windows(2)
        .find(|w| w[0] == "--port")
        .map(|w| w[1].clone())
        .unwrap();
    let res = engine
        .http
        .get(format!("http://127.0.0.1:{port}/slots"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401, "the model's own port answers anyone");

    for (pid, cmd) in descendants(engine.pid) {
        assert!(!cmd.join(" ").contains(KEY), "{pid} shows the key: {cmd:?}");
    }
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn chat_works_whole_and_streamed_and_loads_the_model_on_demand() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let engine = fx.start(1).await;

    assert_eq!(engine.status("m").await, "unloaded");
    let reply = engine.chat("m").await;
    assert_eq!(reply["choices"][0]["message"]["role"], "assistant");
    assert!(reply["usage"]["completion_tokens"].as_u64().unwrap() > 0);
    assert_eq!(reply["model"], "m");

    let res = engine
        .http
        .post(format!("{}/v1/chat/completions", engine.base))
        .bearer_auth(KEY)
        .json(&json!({
            "model": "m",
            "messages": [{ "role": "user", "content": "Count" }],
            "max_tokens": 16,
            "ignore_eos": true,
            "stream": true,
            "timings_per_token": true,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    assert!(res.headers()["content-type"]
        .to_str()
        .unwrap()
        .starts_with("text/event-stream"));
    let text = res.text().await.unwrap();
    let frames: Vec<&str> = text
        .lines()
        .filter_map(|l| l.strip_prefix("data: "))
        .collect();
    assert!(frames.len() > 2, "{text}");
    assert_eq!(*frames.last().unwrap(), "[DONE]");
    assert!(text.contains("\"timings\""), "no live token counts: {text}");
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn the_other_routes_jan_uses_answer() {
    let fx = Fixture::new();
    fx.write_preset(&[
        ("chat", ""),
        ("embedder", "embeddings = true\npooling = mean"),
    ]);
    let engine = fx.start(2).await;

    // Nothing resident, and the request does not say which model it means.
    let (status, _) = engine.post("/tokenize", json!({ "content": "hi" })).await;
    assert_eq!(status, 503);
    engine.load("chat").await;
    let v = engine.ok("/tokenize", json!({ "content": "hi" })).await;
    assert!(!v["tokens"].as_array().unwrap().is_empty());

    let v = engine
        .ok(
            "/v1/embeddings",
            json!({ "model": "embedder", "input": ["one", "two"] }),
        )
        .await;
    assert_eq!(v["data"].as_array().unwrap().len(), 2);

    let props: Value = engine
        .http
        .get(format!("{}/props?model=chat", engine.base))
        .bearer_auth(KEY)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(props["chat_template"]
        .as_str()
        .unwrap()
        .contains("messages"));
    assert_eq!(props["default_generation_settings"]["n_ctx"], 4096);

    let (status, text) = engine.post("/v1/nonsense", json!({})).await;
    assert_eq!(status, 404, "{text}");
    let (status, text) = engine
        .post(
            "/v1/chat/completions",
            json!({ "model": "nobody", "messages": [] }),
        )
        .await;
    assert_eq!(status, 400, "{text}");
    engine.stop().await;
}

/// Jan's ids are folder paths, and an imported one can hold almost anything.
/// llama-server renames an id with a lower-case tag, which must not show.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn unusual_model_ids_are_reachable() {
    let ids = [
        "unsloth/Qwen3-0.6B-GGUF",
        "My Model (v2)",
        "repo:q4_k_m",
        "repo:Qwen3-iq4_xs",
        "模型",
    ];
    let fx = Fixture::new();
    fx.write_preset(&ids.map(|id| (id, "")));
    let engine = fx.start(1).await;
    for id in ids {
        engine.load(id).await;
        assert_eq!(engine.status(id).await, "loaded", "{id}");
        engine.chat(id).await;
    }
    engine.stop().await;
}

// ------------------------------------------------------- loading and evicting

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn load_answers_when_loaded_and_unload_when_gone() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let engine = fx.start(1).await;

    engine.load("m").await;
    assert_eq!(engine.status("m").await, "loaded");
    // The desktop reads an "already" answer as success.
    let v = engine.ok("/models/load", json!({ "model": "m" })).await;
    assert_eq!(v["status"], "already loaded");

    let (pid, _) = model_process(&engine, "m");
    engine.ok("/models/unload", json!({ "model": "m" })).await;
    assert_eq!(engine.status("m").await, "unloaded");
    eventually("the model's process is gone", async || !is_alive(pid)).await;
    let entry = engine.entry("m").await;
    assert_eq!(entry["status"]["failed"], false, "{entry}");
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_failed_load_says_why_in_all_three_places_jan_looks() {
    let fx = Fixture::new();
    std::fs::write(fx.path("bad.gguf"), b"this is not a model").unwrap();
    let bad = format!("model = {}", fx.path("bad.gguf").display());
    fx.write_preset(&[("bad", &bad), ("good", "")]);
    let engine = fx.start(1).await;

    let feed = engine
        .http
        .get(format!("{}/models/sse", engine.base))
        .bearer_auth(KEY)
        .send()
        .await
        .unwrap();
    assert_eq!(feed.status(), 200);

    let (status, text) = engine.post("/models/load", json!({ "model": "bad" })).await;
    assert_eq!(status, 400, "{text}");
    assert!(text.contains("invalid magic"), "no reason given: {text}");

    // The feed: loading, then unloaded with a nonzero exit code.
    let mut stream = feed.bytes_stream();
    let mut seen = String::new();
    tokio::time::timeout(PATIENCE, async {
        while !seen.contains("exit_code") {
            seen.push_str(&String::from_utf8_lossy(
                &stream.next().await.unwrap().unwrap(),
            ));
        }
    })
    .await
    .expect("the feed should announce the failure");
    let events: Vec<Value> = seen
        .lines()
        .filter_map(|l| serde_json::from_str(l.strip_prefix("data: ")?).ok())
        .filter(|e: &Value| e["model"] == "bad" && e["event"] == "status_change")
        .collect();
    assert_eq!(
        events.first().unwrap()["data"]["status"],
        "loading",
        "{seen}"
    );
    let last = &events.last().unwrap()["data"];
    assert_eq!(last["status"], "unloaded", "{seen}");
    assert_ne!(last["exit_code"], 0, "{seen}");

    let entry = engine.entry("bad").await;
    assert_eq!(entry["status"]["failed"], true);
    assert!(entry["status"]["error"]
        .as_str()
        .unwrap()
        .contains("invalid magic"));

    // And it costs the user nothing else.
    engine.chat("good").await;
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn the_least_recently_used_model_makes_room() {
    let fx = Fixture::new();
    fx.write_preset(&[("a", ""), ("b", ""), ("c", "")]);
    let engine = fx.start(2).await;
    engine.load("a").await;
    engine.load("b").await;
    engine.chat("a").await;

    engine.chat("c").await;
    assert_eq!(engine.status("a").await, "loaded");
    assert_eq!(engine.status("b").await, "unloaded");
    assert_eq!(engine.status("c").await, "loaded");
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_model_that_is_answering_is_never_taken_away() {
    let fx = Fixture::new();
    fx.write_preset(&[("a", "ctx-size = 65536"), ("b", "")]);
    let engine = fx.start(1).await;
    let reply = engine.endless_reply("a").await;

    assert_eq!(engine.entry("a").await["busy"], true);
    let (status, text) = engine.post("/models/load", json!({ "model": "b" })).await;
    assert_eq!(status, 503, "{text}");
    let (status, text) = engine.post("/models/unload", json!({ "model": "a" })).await;
    assert_eq!(status, 409, "{text}");
    assert_eq!(engine.status("a").await, "loaded");

    // Hanging up is how a user stops a reply. It has to stop the work, not
    // just the listening.
    drop(reply);
    eventually("the model is idle", async || {
        engine.entry("a").await["busy"] == false
    })
    .await;
    eventually("the slot stopped generating", async || {
        let slots: Value = engine
            .http
            .get(format!("{}/slots?model=a", engine.base))
            .bearer_auth(KEY)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        slots[0]["is_processing"] == false
    })
    .await;
    engine.load("b").await;
    assert_eq!(engine.status("a").await, "unloaded");
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn many_requests_at_once_share_one_load() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let engine = fx.start(1).await;
    futures_util::future::join_all((0..8).map(|_| engine.chat("m"))).await;
    assert_eq!(engine.entry("m").await["busy"], false);
    engine.stop().await;
}

// ------------------------------------------------------ settings changes

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_reload_touches_only_what_changed() {
    let fx = Fixture::new();
    fx.write_preset(&[("changes", ""), ("goes", ""), ("stays", "")]);
    let engine = fx.start(3).await;
    for id in ["changes", "goes", "stays"] {
        engine.load(id).await;
    }
    let (kept_process, _) = model_process(&engine, "stays");

    fx.write_preset(&[("changes", "ctx-size = 1024"), ("new", ""), ("stays", "")]);
    let report = engine
        .ok("/models/reload", json!({ "preset_path": fx.preset() }))
        .await;
    assert_eq!(report["added"], json!(["new"]));
    assert_eq!(report["changed"], json!(["changes"]));
    assert_eq!(report["removed"], json!(["goes"]));
    assert_eq!(report["kept"], json!(["stays"]));
    assert_eq!(report["models_max"], 3);

    assert_eq!(model_process(&engine, "stays").0, kept_process);
    assert_eq!(engine.status("changes").await, "unloaded");
    let ids: Vec<Value> = engine
        .models()
        .await
        .iter()
        .map(|m| m["id"].clone())
        .collect();
    assert_eq!(ids, ["changes", "new", "stays"]);

    engine.chat("new").await;
    engine.load("changes").await;
    let (_, cmd) = model_process(&engine, "changes");
    assert!(
        cmd.windows(2).any(|w| w == ["--ctx-size", "1024"]),
        "{cmd:?}"
    );
    engine.stop().await;
}

/// The limit moves without disturbing the model in memory. llama-server fixes
/// its own limit at start, which used to cost the user their loaded model.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn the_model_limit_changes_without_a_restart() {
    let fx = Fixture::new();
    fx.write_preset(&[("a", ""), ("b", "")]);
    let engine = fx.start(1).await;
    engine.load("a").await;
    let (process, _) = model_process(&engine, "a");

    let report = engine
        .ok(
            "/models/reload",
            json!({ "preset_path": fx.preset(), "models_max": 2 }),
        )
        .await;
    assert_eq!(report["models_max"], 2);
    engine.load("b").await;
    assert_eq!(model_process(&engine, "a").0, process);
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn new_settings_wait_for_the_reply_in_progress() {
    let fx = Fixture::new();
    fx.write_preset(&[("a", "ctx-size = 65536")]);
    let engine = fx.start(1).await;
    let mut reply = engine.endless_reply("a").await;

    fx.write_preset(&[("a", "ctx-size = 2048")]);
    let report = engine
        .ok("/models/reload", json!({ "preset_path": fx.preset() }))
        .await;
    assert_eq!(report["changed"], json!(["a"]));
    let next = reply
        .next()
        .await
        .expect("the reply should carry on")
        .unwrap();
    assert!(
        !String::from_utf8_lossy(&next).contains("\"error\""),
        "{next:?}"
    );

    // Then they apply by themselves, giving the old memory back.
    drop(reply);
    eventually("the old settings are dropped", async || {
        engine.status("a").await == "unloaded"
    })
    .await;
    engine.load("a").await;
    let (_, cmd) = model_process(&engine, "a");
    assert!(
        cmd.windows(2).any(|w| w == ["--ctx-size", "2048"]),
        "{cmd:?}"
    );
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_preset_that_cannot_be_used_changes_nothing() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let engine = fx.start(1).await;
    engine.load("m").await;

    let missing = json!({ "preset_path": fx.path("missing.ini") });
    assert_eq!(engine.post("/models/reload", missing).await.0, 400);

    fx.write_preset(&[("m", ""), ("n", "not-a-llama-setting = 1")]);
    let broken = json!({ "preset_path": fx.preset() });
    let (status, text) = engine.post("/models/reload", broken).await;
    assert_eq!(status, 400, "{text}");
    assert!(text.contains("not-a-llama-setting"), "{text}");

    assert_eq!(engine.models().await.len(), 1);
    assert_eq!(engine.status("m").await, "loaded");
    engine.chat("m").await;
    engine.stop().await;
}

// ---------------------------------------------------- saved conversations

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn switching_threads_keeps_each_ones_cache() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let engine = fx.start(1).await;

    assert_eq!(cached_tokens(&engine.thread_turn("m", "one").await), 0);
    engine.thread_turn("m", "one").await;
    assert!(fx.saved_states().is_empty(), "nobody else wanted the slot");

    engine.thread_turn("m", "two").await;
    assert_eq!(
        fx.saved_states(),
        [format!("{}.bin", state_key("m", "one"))]
    );

    let back = engine.thread_turn("m", "one").await;
    let prompt = back["usage"]["prompt_tokens"].as_u64().unwrap();
    assert!(
        cached_tokens(&back) >= prompt - 1,
        "the whole prompt should come from the saved cache: {back}"
    );
    engine.stop().await;
}

/// Closing Jan, or needing the memory for another model, must not cost the user
/// the conversation they were in.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_thread_survives_an_eviction_and_a_restart() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", ""), ("other", "")]);
    let engine = fx.start(1).await;
    engine.thread_turn("m", "one").await;

    engine.load("other").await;
    assert_eq!(engine.status("m").await, "unloaded");
    assert!(cached_tokens(&engine.thread_turn("m", "one").await) > 0);

    std::fs::remove_file(fx.cache().join(format!("{}.bin", state_key("m", "one")))).unwrap();
    engine.stop().await;
    assert_eq!(
        fx.saved_states().len(),
        1,
        "stopping should save the thread"
    );

    let engine = fx.start(1).await;
    assert!(cached_tokens(&engine.thread_turn("m", "one").await) > 0);
    engine.stop().await;
}

/// A cache is only valid for the model file and settings that produced it.
/// Restoring any other one would feed the model someone else's memory.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_cache_from_other_settings_is_refused_and_deleted() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let engine = fx.start(1).await;
    engine.thread_turn("m", "one").await;
    engine.stop().await;
    assert_eq!(fx.saved_states().len(), 1);

    fx.write_preset(&[("m", "ctx-size = 2048")]);
    let engine = fx.start(1).await;
    assert_eq!(cached_tokens(&engine.thread_turn("m", "one").await), 0);
    assert!(fx.saved_states().is_empty());
    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn deleting_a_thread_deletes_its_cache_and_the_budget_is_kept() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let engine = fx.start(1).await;
    for thread in ["one", "two", "three"] {
        engine.thread_turn("m", thread).await;
    }
    assert_eq!(fx.saved_states().len(), 2);

    let v = engine
        .ok("/slots/state/erase", json!({ "thread": "one" }))
        .await;
    assert_eq!(v["erased"], 1);
    assert_eq!(
        fx.saved_states(),
        [format!("{}.bin", state_key("m", "two"))]
    );

    // Turning the feature off reclaims the disk and stops further saves.
    let report = engine
        .ok(
            "/models/reload",
            json!({ "preset_path": fx.preset(), "slot_cache_mib": 0 }),
        )
        .await;
    assert_eq!(report["cache_pruned"], 1);
    engine.thread_turn("m", "four").await;
    engine.stop().await;
    assert!(fx.saved_states().is_empty());
}

// --------------------------------------------------------------- crashes

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_crashed_model_takes_nothing_else_down() {
    let fx = Fixture::new();
    fx.write_preset(&[("a", "ctx-size = 65536"), ("b", "")]);
    let engine = fx.start(2).await;
    engine.load("b").await;
    let mut reply = engine.endless_reply("a").await;

    kill(model_process(&engine, "a").0);

    // The user must see an error, not a reply that just stops.
    let mut rest = String::new();
    tokio::time::timeout(PATIENCE, async {
        while let Some(Ok(chunk)) = reply.next().await {
            rest.push_str(&String::from_utf8_lossy(&chunk));
        }
    })
    .await
    .expect("the reply should end");
    assert!(!rest.contains("[DONE]"));
    let last = rest.lines().rev().find_map(|l| l.strip_prefix("data: "));
    let last: Value = serde_json::from_str(last.unwrap()).unwrap();
    assert!(last["error"]["message"].is_string(), "{rest}");

    engine.chat("b").await;
    eventually("the crash is noticed", async || {
        engine.status("a").await == "unloaded"
    })
    .await;
    assert_eq!(engine.entry("a").await["status"]["failed"], true);
    engine.chat("a").await;

    // The same for a client that asked for the reply in one piece.
    let whole = engine.post(
        "/v1/chat/completions",
        json!({
            "model": "a",
            "messages": [{ "role": "user", "content": "Talk" }],
            "max_tokens": support::CONTEXT / 2,
            "ignore_eos": true,
        }),
    );
    let crash = async {
        eventually("the model is answering again", async || {
            engine.entry("a").await["busy"] == true
        })
        .await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        kill(model_process(&engine, "a").0);
    };
    let ((status, text), ()) = tokio::join!(whole, crash);
    assert!(status >= 500, "{status}: {text}");

    engine.stop().await;
}

/// The desktop recovers from an engine that exited. One that lingers with
/// nothing behind it would only ever answer with errors.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn losing_llama_server_ends_the_sidecar() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let mut engine = fx.start(1).await;
    engine.load("m").await;
    let (model, _) = model_process(&engine, "m");

    kill(router_process(&engine));
    let mut handle = engine.handle.take().unwrap();
    eventually("the sidecar exits", async || handle.exited().is_some()).await;
    eventually("the model exits", async || !is_alive(model)).await;
}

/// Jan's "force quit" kills this process outright, and so does the system when
/// memory runs out. A model left running would hold the user's GPU.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn killing_the_sidecar_leaves_no_llama_server_running() {
    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let mut engine = fx.start(1).await;
    engine.load("m").await;
    let started: Vec<u32> = descendants(engine.pid).into_iter().map(|p| p.0).collect();
    assert!(started.len() >= 2, "{started:?}");

    engine.handle.take().unwrap().kill().await;
    eventually("every llama-server is gone", async || {
        !started.iter().any(|p| is_alive(*p))
    })
    .await;
}

// ------------------------------------------------------- refusing to start

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_missing_preset_is_a_clear_start_error() {
    let err = spawn(Path::new("/definitely/not/a/preset.ini"), 1, 0)
        .await
        .expect_err("it should not start");
    assert!(err.to_string().contains("could not read"), "{err}");
}

/// The first start on a Mac: longer than the desktop waits for the handshake,
/// because macOS compiles the Metal kernels before llama-server can listen.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the released llama-server"]
async fn a_slow_first_start_delays_the_first_request_and_fails_nothing() {
    use std::os::unix::fs::PermissionsExt;

    let fx = Fixture::new();
    fx.write_preset(&[("m", "")]);
    let slow = fx.path("slow-server.sh");
    let real = std::env::var("JAN_LLAMA_SERVER_BIN").expect("JAN_LLAMA_SERVER_BIN");
    std::fs::write(
        &slow,
        format!("#!/bin/sh\nsleep 32\nexec '{real}' \"$@\"\n"),
    )
    .unwrap();
    std::fs::set_permissions(&slow, std::fs::Permissions::from_mode(0o755)).unwrap();

    let started = std::time::Instant::now();
    let envs = HashMap::from([(
        "JAN_LLAMA_SERVER_BIN".to_string(),
        slow.display().to_string(),
    )]);
    let handle = spawn_with(&fx.preset(), 1, 1024, envs)
        .await
        .expect("it reports for duty without llama-server");
    assert!(started.elapsed() < std::time::Duration::from_secs(29));

    let engine = Engine::new(handle);
    engine.load("m").await;
    assert!(started.elapsed() > std::time::Duration::from_secs(32));
    assert_eq!(engine.status("m").await, "loaded");
}
