//! Detects and installs the local AI tools Jane works with: Ollama, the LM
//! Studio command-line daemon (llmster + `lms`) and the Hugging Face CLI.
//!
//! Every installer is the vendor's official one, run as the current user:
//!
//! | tool     | macOS                                  | Linux                     | Windows                     |
//! |----------|----------------------------------------|---------------------------|-----------------------------|
//! | Ollama   | Ollama-darwin.zip -> /Applications     | install.sh via pkexec     | install.ps1                 |
//! | LM Studio| lmstudio.ai/install.sh (llmster)       | lmstudio.ai/install.sh    | lmstudio.ai/install.ps1     |
//! | hf       | bundled `uv tool install huggingface_hub` (all platforms)                                  |
//!
//! Ollama's own macOS script ends with `sudo ln -s` into /usr/local/bin, which
//! cannot prompt from a GUI app, so on macOS the app bundle is installed
//! directly and the symlink skipped; Jane talks to Ollama over HTTP anyway.
//! `hf` goes through the `uv` Jane already ships, which fetches its own Python,
//! so it works on a Mac without Xcode tools and on Windows without Python.

pub mod commands;

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalTool {
    Ollama,
    Lmstudio,
    Hf,
}

impl LocalTool {
    pub const ALL: [LocalTool; 3] = [LocalTool::Ollama, LocalTool::Lmstudio, LocalTool::Hf];

    fn exe_name(self) -> &'static str {
        match self {
            LocalTool::Ollama => "ollama",
            LocalTool::Lmstudio => "lms",
            LocalTool::Hf => "hf",
        }
    }

    fn version_args(self) -> &'static [&'static str] {
        match self {
            LocalTool::Ollama => &["--version"],
            LocalTool::Lmstudio => &["version"],
            LocalTool::Hf => &["version"],
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalToolStatus {
    pub id: LocalTool,
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    /// Whether Jane can install it on this OS without a terminal.
    pub can_install: bool,
}

fn with_exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// LM Studio's home folder: `~/.lmstudio`, unless the user moved it, in which
/// case `~/.lmstudio-home-pointer` holds the new location.
pub(crate) fn lmstudio_home(home: &Path) -> PathBuf {
    std::fs::read_to_string(home.join(".lmstudio-home-pointer"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".lmstudio"))
}

/// Well-known install locations, checked before PATH: an app started from the
/// Dock or Start menu does not inherit the PATH a shell profile sets up.
pub(crate) fn known_locations(tool: LocalTool, home: &Path) -> Vec<PathBuf> {
    let exe = with_exe(tool.exe_name());
    let mut out = Vec::new();
    match tool {
        LocalTool::Ollama => {
            if cfg!(target_os = "macos") {
                out.push(PathBuf::from("/Applications/Ollama.app/Contents/Resources/ollama"));
                out.push(home.join("Applications/Ollama.app/Contents/Resources/ollama"));
                out.push(PathBuf::from("/opt/homebrew/bin/ollama"));
            }
            if cfg!(windows) {
                if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                    out.push(PathBuf::from(local).join("Programs").join("Ollama").join(&exe));
                }
            }
            out.push(PathBuf::from("/usr/local/bin").join(&exe));
            out.push(PathBuf::from("/usr/bin").join(&exe));
        }
        LocalTool::Lmstudio => {
            out.push(lmstudio_home(home).join("bin").join(&exe));
            out.push(home.join(".lmstudio").join("bin").join(&exe));
            out.push(home.join(".cache").join("lm-studio").join("bin").join(&exe));
            if cfg!(windows) {
                if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                    out.push(PathBuf::from(local).join("lm-studio").join("bin").join(&exe));
                }
            }
        }
        LocalTool::Hf => {
            out.push(home.join(".local").join("bin").join(&exe));
            out.push(home.join(".hf-cli").join("venv").join("bin").join(&exe));
            out.push(PathBuf::from("/opt/homebrew/bin").join(&exe));
            out.push(PathBuf::from("/usr/local/bin").join(&exe));
        }
    }
    out
}

fn search_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(exe))
        .find(|candidate| candidate.is_file())
}

pub(crate) fn locate(tool: LocalTool, home: &Path) -> Option<PathBuf> {
    known_locations(tool, home)
        .into_iter()
        .find(|p| p.is_file())
        .or_else(|| search_path(&with_exe(tool.exe_name())))
}

/// First `x.y` or `x.y.z` in a tool's version output.
pub(crate) fn parse_version(output: &str) -> Option<String> {
    let re = regex::Regex::new(r"\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?").ok()?;
    re.find(output).map(|m| m.as_str().to_string())
}

pub(crate) fn can_install(tool: LocalTool) -> bool {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        return false;
    }
    match tool {
        // The Linux script needs root; without pkexec there is no GUI prompt.
        LocalTool::Ollama if cfg!(target_os = "linux") => search_path("pkexec").is_some(),
        _ => true,
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn follows_a_moved_lmstudio_home() {
        let dir = std::env::temp_dir().join(format!("jane-lms-home-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(lmstudio_home(&dir), dir.join(".lmstudio"));
        std::fs::write(dir.join(".lmstudio-home-pointer"), "/Volumes/Big/lmstudio\n").unwrap();
        assert_eq!(lmstudio_home(&dir), PathBuf::from("/Volumes/Big/lmstudio"));
        let _ = std::fs::remove_dir_all(&dir);
    }
    use super::*;

    #[test]
    fn parses_versions_from_tool_output() {
        assert_eq!(parse_version("ollama version is 0.12.3").as_deref(), Some("0.12.3"));
        assert_eq!(
            parse_version("Warning: could not connect\nclient version is 0.13.0").as_deref(),
            Some("0.13.0")
        );
        assert_eq!(parse_version("huggingface_hub version: 1.2.3").as_deref(), Some("1.2.3"));
        assert_eq!(parse_version("CLI commit: abc").as_deref(), None);
    }

    #[test]
    fn looks_in_the_vendor_install_dirs() {
        let home = Path::new("/home/u");
        let lms = known_locations(LocalTool::Lmstudio, home);
        assert!(lms[0].ends_with(Path::new(".lmstudio/bin").join(with_exe("lms"))));
        let hf = known_locations(LocalTool::Hf, home);
        assert!(hf[0].ends_with(Path::new(".local/bin").join(with_exe("hf"))));
    }

    #[test]
    fn finds_an_executable_in_a_known_location() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join(".lmstudio").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(with_exe("lms")), b"").unwrap();
        assert_eq!(locate(LocalTool::Lmstudio, dir.path()), Some(bin.join(with_exe("lms"))));
    }
}
