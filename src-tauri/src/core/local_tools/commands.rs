use super::{can_install, locate, parse_version, LocalTool, LocalToolStatus};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Event carrying installer output, one line (or one progress-bar redraw) each.
pub const INSTALL_EVENT: &str = "local-tool-install";

#[derive(Clone, Serialize)]
struct InstallEvent {
    id: LocalTool,
    line: String,
}

static INSTALLING: Mutex<Option<HashSet<LocalTool>>> = Mutex::new(None);

fn home() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "Could not find the home folder".to_string())
}

/// The `uv` shipped next to Jane's executable (externalBin).
fn bundled_uv() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let uv = exe
        .parent()?
        .join(if cfg!(windows) { "uv.exe" } else { "uv" });
    uv.is_file().then_some(uv)
}

/// PATH for installer shells: a GUI app on macOS starts with a minimal one.
fn installer_path(home: &Path) -> String {
    let mut dirs: Vec<PathBuf> = vec![
        home.join(".local/bin"),
        home.join(".lmstudio/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
        PathBuf::from("/usr/sbin"),
        PathBuf::from("/sbin"),
    ];
    if let Some(current) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&current));
    }
    std::env::join_paths(dirs)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

async fn tool_version(tool: LocalTool, path: &Path) -> Option<String> {
    let mut cmd = Command::new(path);
    cmd.args(tool.version_args())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let out = tokio::time::timeout(Duration::from_secs(5), cmd.output())
        .await
        .ok()?
        .ok()?;
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    parse_version(&text)
}

#[tauri::command]
pub async fn detect_local_tools() -> Result<Vec<LocalToolStatus>, String> {
    let home = home()?;
    let mut out = Vec::new();
    for tool in LocalTool::ALL {
        let path = locate(tool, &home);
        let version = match &path {
            Some(p) => tool_version(tool, p).await,
            None => None,
        };
        out.push(LocalToolStatus {
            id: tool,
            installed: path.is_some(),
            path: path.map(|p| p.to_string_lossy().into_owned()),
            version,
            can_install: can_install(tool),
        });
    }
    Ok(out)
}

/// The command that installs `tool`, and starts it where it is a server.
fn install_command(tool: LocalTool, home: &Path) -> Result<Command, String> {
    match tool {
        LocalTool::Hf => {
            let uv = bundled_uv().ok_or("Jane's bundled uv was not found")?;
            let mut cmd = Command::new(uv);
            cmd.args(["tool", "install", "--force", "huggingface_hub"]);
            Ok(cmd)
        }
        _ if cfg!(windows) => {
            let script = match tool {
                LocalTool::Ollama => "irm https://ollama.com/install.ps1 | iex".to_string(),
                _ => {
                    let lms = home.join(".lmstudio").join("bin").join("lms.exe");
                    format!(
                        "irm https://lmstudio.ai/install.ps1 | iex; & '{0}' daemon up; & '{0}' server start",
                        lms.display()
                    )
                }
            };
            let mut cmd = Command::new("powershell");
            cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &script]);
            Ok(cmd)
        }
        LocalTool::Ollama if cfg!(target_os = "macos") => {
            let script = r#"set -euo pipefail
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
echo "Downloading Ollama for macOS..."
curl -fL --progress-bar -o "$T/Ollama.zip" https://ollama.com/download/Ollama-darwin.zip
ditto -x -k "$T/Ollama.zip" "$T"
DEST=/Applications
if [ ! -w "$DEST" ]; then DEST="$HOME/Applications"; mkdir -p "$DEST"; fi
pkill -x Ollama 2>/dev/null || true
rm -rf "$DEST/Ollama.app"
mv "$T/Ollama.app" "$DEST/"
echo "Installed to $DEST/Ollama.app, starting it..."
open -a "$DEST/Ollama.app" --args hidden
"#;
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", script]);
            Ok(cmd)
        }
        LocalTool::Ollama => {
            // Linux: the official script installs a systemd service as root.
            let mut cmd = Command::new("pkexec");
            cmd.args([
                "sh",
                "-c",
                "curl -fsSL https://ollama.com/install.sh | sh",
            ]);
            Ok(cmd)
        }
        LocalTool::Lmstudio => {
            let script = r#"set -euo pipefail
curl -fsSL https://lmstudio.ai/install.sh | bash
LMS="$HOME/.lmstudio/bin/lms"
[ -x "$LMS" ] || LMS="$HOME/.cache/lm-studio/bin/lms"
"$LMS" daemon up
"$LMS" server start
"#;
            let mut cmd = Command::new("/bin/bash");
            cmd.args(["-c", script]);
            Ok(cmd)
        }
    }
}

/// Splits installer output on newlines and on the carriage returns progress
/// bars redraw with, so each redraw arrives as its own line.
fn split_output(buf: &mut String, chunk: &str) -> Vec<String> {
    buf.push_str(chunk);
    let mut lines = Vec::new();
    while let Some(i) = buf.find(['\n', '\r']) {
        let line: String = buf.drain(..=i).collect();
        let line = line.trim_end_matches(['\n', '\r']).trim().to_string();
        if !line.is_empty() {
            lines.push(line);
        }
    }
    lines
}

async fn pump<R: tokio::io::AsyncRead + Unpin, Rt: Runtime>(
    mut reader: R,
    app: AppHandle<Rt>,
    id: LocalTool,
) -> Vec<String> {
    let mut chunk = [0u8; 4096];
    let mut buf = String::new();
    let mut tail = Vec::new();
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                for line in split_output(&mut buf, &String::from_utf8_lossy(&chunk[..n])) {
                    if !line.contains('%') {
                        log::info!("local tools [{id:?}] {line}");
                    }
                    let _ = app.emit(INSTALL_EVENT, InstallEvent { id, line: line.clone() });
                    tail.push(line);
                    if tail.len() > 20 {
                        tail.remove(0);
                    }
                }
            }
        }
    }
    if !buf.trim().is_empty() {
        tail.push(buf.trim().to_string());
    }
    tail
}

#[tauri::command]
pub async fn install_local_tool<R: Runtime>(app: AppHandle<R>, tool: LocalTool) -> Result<(), String> {
    if !can_install(tool) {
        return Err("This tool cannot be installed automatically on this system".into());
    }
    {
        let mut guard = INSTALLING.lock().map_err(|e| e.to_string())?;
        let set = guard.get_or_insert_with(HashSet::new);
        if !set.insert(tool) {
            return Err("Already installing".into());
        }
    }
    log::info!("local tools: installing {tool:?}");
    let result = run_install(&app, tool).await;
    match &result {
        Ok(()) => log::info!("local tools: {tool:?} installer finished"),
        Err(e) => log::warn!("local tools: {tool:?} install failed: {e}"),
    }
    if let Ok(mut guard) = INSTALLING.lock() {
        if let Some(set) = guard.as_mut() {
            set.remove(&tool);
        }
    }
    result
}

async fn run_install<R: Runtime>(app: &AppHandle<R>, tool: LocalTool) -> Result<(), String> {
    let home = home()?;
    let mut cmd = install_command(tool, &home)?;
    cmd.env("PATH", installer_path(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = cmd.spawn().map_err(|e| format!("Could not start the installer: {e}"))?;
    let out = pump(child.stdout.take().expect("piped"), app.clone(), tool);
    let err = pump(child.stderr.take().expect("piped"), app.clone(), tool);
    // Downloads plus a Python/venv set-up stay well under this on any link
    // fast enough to then download models.
    let waited = tokio::time::timeout(Duration::from_secs(30 * 60), async {
        let (_, err_tail, status) = tokio::join!(out, err, child.wait());
        (err_tail, status)
    })
    .await
    .map_err(|_| "The installer took more than 30 minutes and was stopped".to_string())?;
    let (err_tail, status) = waited;
    let status = status.map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        let detail = err_tail.last().cloned().unwrap_or_default();
        Err(format!(
            "The installer exited with {}{}",
            status.code().map(|c| format!("code {c}")).unwrap_or_else(|| "a signal".into()),
            if detail.is_empty() { String::new() } else { format!(": {detail}") }
        ))
    }
}

/// Starts an installed runtime's server (Ollama's app, LM Studio's daemon).
#[tauri::command]
pub async fn start_local_tool(tool: LocalTool) -> Result<(), String> {
    let home = home()?;
    let path = locate(tool, &home).ok_or("Not installed")?;
    let mut cmd = match tool {
        LocalTool::Hf => return Ok(()),
        LocalTool::Ollama if cfg!(target_os = "macos") => {
            // .../Ollama.app/Contents/Resources/ollama -> .../Ollama.app
            let app = path
                .ancestors()
                .find(|p| p.extension().is_some_and(|e| e == "app"))
                .map(Path::to_path_buf);
            let mut cmd = Command::new("open");
            match app {
                Some(app) => cmd.arg("-a").arg(app).args(["--args", "hidden"]),
                None => cmd.args(["-a", "Ollama", "--args", "hidden"]),
            };
            cmd
        }
        LocalTool::Ollama if cfg!(windows) => {
            let tray = path.with_file_name("ollama app.exe");
            if tray.is_file() {
                Command::new(tray)
            } else {
                let mut cmd = Command::new(&path);
                cmd.arg("serve");
                cmd
            }
        }
        LocalTool::Ollama => {
            let mut cmd = Command::new(&path);
            cmd.arg("serve");
            cmd
        }
        LocalTool::Lmstudio => {
            // `server start` boots the daemon first when it is not up.
            let mut cmd = Command::new(&path);
            cmd.args(["server", "start"]);
            cmd
        }
    };
    cmd.env("PATH", installer_path(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    log::info!("local tools: starting {tool:?}");
    let mut child = cmd.spawn().map_err(|e| format!("Could not start: {e}"))?;
    // Short-lived launchers (open, lms) exit on their own; a long-running
    // `ollama serve` is left running when this future is dropped.
    if !matches!(tool, LocalTool::Ollama) || cfg!(target_os = "macos") {
        let _ = tokio::time::timeout(Duration::from_secs(60), child.wait()).await;
    }
    Ok(())
}

/// LM Studio's model folder: `downloadsFolder` from its settings, else the default.
fn lmstudio_models_root(home: &Path) -> PathBuf {
    let lm_home = super::lmstudio_home(home);
    std::fs::read_to_string(lm_home.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v["downloadsFolder"].as_str().map(PathBuf::from))
        .unwrap_or_else(|| lm_home.join("models"))
}

/// Where the `lms ls --json` entry for `key` lives under `root`. Rejects
/// anything that would resolve outside it.
pub(crate) fn lmstudio_model_path(ls_json: &str, key: &str, root: &Path) -> Result<PathBuf, String> {
    let entries: Vec<serde_json::Value> =
        serde_json::from_str(ls_json).map_err(|e| format!("Unexpected `lms ls` output: {e}"))?;
    let entry = entries
        .iter()
        .find(|e| e["modelKey"].as_str() == Some(key))
        .ok_or_else(|| format!("LM Studio does not list {key}"))?;
    let rel = Path::new(entry["path"].as_str().ok_or("LM Studio gave no path for the model")?);
    let safe = rel.components().all(|c| matches!(c, std::path::Component::Normal(_)));
    if !safe || rel.components().count() < 2 {
        return Err(format!("Refusing to delete {}", rel.display()));
    }
    Ok(root.join(rel))
}

/// Deletes a model LM Studio downloaded. LM Studio's CLI has no delete
/// command, so Jane removes the files, confined to LM Studio's model folder.
#[tauri::command]
pub async fn delete_lmstudio_model(model_key: String) -> Result<(), String> {
    let home = home()?;
    let lms = locate(LocalTool::Lmstudio, &home).ok_or("LM Studio CLI is not installed")?;
    let run = |args: &[&str]| {
        let mut cmd = Command::new(&lms);
        cmd.args(args)
            .env("PATH", installer_path(&home))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);
        cmd
    };
    // A loaded model keeps its file open on Windows; unload it first.
    let _ = tokio::time::timeout(
        Duration::from_secs(20),
        run(&["unload", model_key.as_str()]).output(),
    )
    .await;
    let out = tokio::time::timeout(Duration::from_secs(30), run(&["ls", "--json"]).output())
        .await
        .map_err(|_| "LM Studio did not answer".to_string())?
        .map_err(|e| format!("Could not run lms: {e}"))?;
    let root = lmstudio_models_root(&home);
    let target = lmstudio_model_path(&String::from_utf8_lossy(&out.stdout), &model_key, &root)?;

    let root = root.canonicalize().map_err(|e| format!("LM Studio model folder: {e}"))?;
    let target = target.canonicalize().map_err(|e| format!("Model file: {e}"))?;
    if !target.starts_with(&root) || target == root {
        return Err("Refusing to delete outside LM Studio's model folder".into());
    }
    log::info!("local tools: deleting LM Studio model {model_key} at {}", target.display());
    if target.is_dir() {
        // MLX models are folders.
        std::fs::remove_dir_all(&target).map_err(|e| format!("Could not delete: {e}"))?;
    } else {
        std::fs::remove_file(&target).map_err(|e| format!("Could not delete: {e}"))?;
        // Drop the repo folder when only sidecars (projector, readme) remain.
        if let Some(dir) = target.parent().filter(|d| *d != root && d.starts_with(&root)) {
            let other_weights = std::fs::read_dir(dir)
                .map(|rd| {
                    rd.flatten().any(|e| {
                        let name = e.file_name().to_string_lossy().to_lowercase();
                        (name.ends_with(".gguf") || name.ends_with(".safetensors"))
                            && !name.starts_with("mmproj")
                    })
                })
                .unwrap_or(true);
            if !other_weights {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {

    #[test]
    fn lmstudio_model_path_stays_inside_the_model_folder() {
        let root = Path::new("/m");
        let ls = r#"[{"modelKey":"nomic","path":"nomic-ai/nomic-GGUF/nomic.Q4_K_M.gguf"},
                     {"modelKey":"evil","path":"../../etc/passwd"},
                     {"modelKey":"abs","path":"/etc/passwd"},
                     {"modelKey":"shallow","path":"nomic-ai"}]"#;
        assert_eq!(
            lmstudio_model_path(ls, "nomic", root).unwrap(),
            root.join("nomic-ai/nomic-GGUF/nomic.Q4_K_M.gguf")
        );
        assert!(lmstudio_model_path(ls, "evil", root).is_err());
        assert!(lmstudio_model_path(ls, "abs", root).is_err());
        assert!(lmstudio_model_path(ls, "shallow", root).is_err());
        assert!(lmstudio_model_path(ls, "missing", root).is_err());
    }
    use super::*;

    #[test]
    fn splits_progress_redraws_and_lines() {
        let mut buf = String::new();
        assert_eq!(split_output(&mut buf, "Downloading\n###  10.0%\r"), vec!["Downloading", "###  10.0%"]);
        assert_eq!(split_output(&mut buf, "####  2"), Vec::<String>::new());
        assert_eq!(split_output(&mut buf, "0.0%\r\n"), vec!["####  20.0%"]);
        assert!(buf.is_empty());
    }
}
