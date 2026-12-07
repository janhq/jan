use super::models::{DownloadEvent, DownloadItem, ProgressTracker, ProxyConfig};
use crate::core::app::commands::get_jan_data_folder_path;
use crate::core::filesystem::helpers::resolve_path_within_jan_data_folder;
use crate::core::updater::hmac_client::SignedRequestHeaders;
use crate::core::updater::session::get_session_id;
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;
use tauri::{Emitter, Runtime};
use tokio::fs::File;
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;
use url::Url;

// ===== CONSTANTS =====

/// Jan mirror prefix for HuggingFace downloads
/// - Stable builds: https://apps.jan.ai/
/// - Nightly builds: https://apps-nightly.jan.ai/
const JAN_MIRROR_PREFIX_STABLE: &str = "https://apps.jan.ai/";
const JAN_MIRROR_PREFIX_NIGHTLY: &str = "https://apps-nightly.jan.ai/";

/// Domains that should use mirror download with fallback
const MIRROR_DOMAINS: &[&str] = &["huggingface.co"];

/// Check if this is a nightly build based on package name
fn is_nightly_build() -> bool {
    let pkg_name = env!("CARGO_PKG_NAME");
    pkg_name.to_lowercase().contains("nightly")
}

/// Get the appropriate mirror prefix based on build type
fn get_mirror_prefix() -> &'static str {
    if is_nightly_build() {
        JAN_MIRROR_PREFIX_NIGHTLY
    } else {
        JAN_MIRROR_PREFIX_STABLE
    }
}

/// Secret key for HMAC request authentication
/// - In CI: Set JAN_SIGNING_KEY environment variable at build time
/// - In local dev: Falls back to a test key
const SECRET_KEY: &str = match option_env!("JAN_SIGNING_KEY") {
    Some(key) => key,
    None => "local-dev-test-key-not-for-production",
};

// ===== UTILITY FUNCTIONS =====

pub fn err_to_string<E: std::fmt::Display>(e: E) -> String {
    format!("Error: {e}")
}

/// Like `err_to_string` but keeps the whole `source()` chain. reqwest's `Display` stops at
/// "error sending request for url (...)"; the part that says why (DNS, refused, TLS, timeout) is
/// only in the sources, and the download toast needs it to tell a firewall from a bad proxy.
pub fn err_chain_to_string(e: &(dyn std::error::Error + 'static)) -> String {
    let mut out = format!("Error: {e}");
    let mut source = e.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !out.ends_with(&text) {
            out.push_str(": ");
            out.push_str(&text);
        }
        source = cause.source();
    }
    out
}

/// Converts a URL to Jan mirror URL if applicable
/// e.g., https://huggingface.co/... -> https://apps.jan.ai/huggingface.co/...
/// or for nightly: https://huggingface.co/... -> https://apps-nightly.jan.ai/huggingface.co/...
pub fn convert_to_mirror_url(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str()?;

    // Check if the domain should use mirror
    if MIRROR_DOMAINS
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{}", domain)))
    {
        // Remove the scheme (https://) and prepend mirror prefix
        let url_without_scheme = url
            .strip_prefix("https://")
            .or_else(|| url.strip_prefix("http://"))?;
        Some(format!("{}{}", get_mirror_prefix(), url_without_scheme))
    } else {
        None
    }
}

/// Get session identifier for request signing
fn get_download_nonce_seed() -> String {
    get_session_id()
}

/// Get current app version from Cargo.toml
fn get_app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

// ===== VALIDATION FUNCTIONS =====

/// Validates a downloaded file against expected hash and size
async fn validate_downloaded_file(
    item: &DownloadItem,
    save_path: &Path,
    app: &tauri::AppHandle<impl Runtime>,
    cancel_token: &CancellationToken,
    emit_event: bool,
) -> Result<(), String> {
    // Skip validation if no verification data is provided
    if item.sha256.is_none() && item.size.is_none() {
        log::debug!(
            "No validation data provided for {}, skipping validation",
            item.url
        );
        return Ok(());
    }

    // Use model_id from item if available, otherwise extract from save path
    // Path structure: llamacpp/models/{modelId}/model.gguf or llamacpp/models/{modelId}/mmproj.gguf
    let model_id = item.model_id.as_deref().unwrap_or_else(|| {
        save_path
            .parent() // get parent directory (modelId folder)
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .unwrap_or("unknown")
    });

    if emit_event {
        if let Err(e) = app.emit(
            "onModelValidationStarted",
            serde_json::json!({
                "modelId": model_id,
                "downloadType": "Model",
            }),
        ) {
            log::warn!("Failed to emit onModelValidationStarted for {model_id}: {e}");
        }
        log::info!("Starting validation for model: {model_id}");
    }

    // Validate size if provided (fast check first)
    if let Some(expected_size) = &item.size {
        log::info!("Starting size verification for {}", item.url);

        match tokio::fs::metadata(save_path).await {
            Ok(metadata) => {
                let actual_size = metadata.len();

                if actual_size != *expected_size {
                    log::error!(
                        "Size verification failed for {}. Expected: {} bytes, Actual: {} bytes",
                        item.url,
                        expected_size,
                        actual_size
                    );
                    return Err(format!(
                        "Size verification failed. Expected {expected_size} bytes but got {actual_size} bytes."
                    ));
                }

                log::info!(
                    "Size verification successful for {} ({} bytes)",
                    item.url,
                    actual_size
                );
            }
            Err(e) => {
                log::error!(
                    "Failed to get file metadata for {}: {}",
                    save_path.display(),
                    e
                );
                return Err(format!("Failed to verify file size: {e}"));
            }
        }
    }

    // Check for cancellation before expensive hash computation
    if cancel_token.is_cancelled() {
        log::info!("Validation cancelled for {}", item.url);
        return Err("Validation cancelled".to_string());
    }

    // Validate hash if provided (expensive check second)
    if let Some(expected_sha256) = &item.sha256 {
        log::info!("Starting Hash verification for {}", item.url);

        match jan_utils::crypto::compute_file_sha256_with_cancellation(save_path, cancel_token)
            .await
        {
            Ok(computed_sha256) => {
                if computed_sha256 != *expected_sha256 {
                    log::error!(
                        "Hash verification failed for {}. Expected: {}, Computed: {}",
                        item.url,
                        expected_sha256,
                        computed_sha256
                    );

                    return Err("Hash verification failed. The downloaded file is corrupted or has been tampered with.".to_string());
                }

                log::info!("Hash verification successful for {}", item.url);
            }
            Err(e) => {
                log::error!(
                    "Failed to compute SHA256 for {}: {}",
                    save_path.display(),
                    e
                );
                return Err(format!("Failed to verify file integrity: {e}"));
            }
        }
    }

    log::info!("All validations passed for {}", item.url);
    Ok(())
}

pub fn validate_proxy_config(config: &ProxyConfig) -> Result<(), String> {
    // Validate proxy URL format
    if let Err(e) = Url::parse(&config.url) {
        return Err(format!("Invalid proxy URL '{}': {e}", config.url));
    }

    // Check if proxy URL has valid scheme
    let url = Url::parse(&config.url).unwrap(); // Safe to unwrap as we just validated it
    match url.scheme() {
        "http" | "https" | "socks4" | "socks5" => {}
        scheme => return Err(format!("Unsupported proxy scheme: {scheme}")),
    }

    // Validate authentication credentials
    if config.username.is_some() && config.password.is_none() {
        return Err("Username provided without password".to_string());
    }

    if config.password.is_some() && config.username.is_none() {
        return Err("Password provided without username".to_string());
    }

    // Validate no_proxy entries
    if let Some(no_proxy) = &config.no_proxy {
        for entry in no_proxy {
            if entry.is_empty() {
                return Err("Empty no_proxy entry".to_string());
            }
            // Basic validation for wildcard patterns
            if entry.starts_with("*.") && entry.len() < 3 {
                return Err(format!("Invalid wildcard pattern: {entry}"));
            }
        }
    }

    // SSL verification settings are all optional booleans, no validation needed

    Ok(())
}

pub fn create_proxy_from_config(config: &ProxyConfig) -> Result<reqwest::Proxy, String> {
    // Validate the configuration first
    validate_proxy_config(config)?;

    let mut proxy = reqwest::Proxy::all(&config.url).map_err(err_to_string)?;

    // Add authentication if provided
    if let (Some(username), Some(password)) = (&config.username, &config.password) {
        proxy = proxy.basic_auth(username, password);
    }

    Ok(proxy)
}

pub fn should_bypass_proxy(url: &str, no_proxy: &[String]) -> bool {
    if no_proxy.is_empty() {
        return false;
    }

    // Parse the URL to get the host
    let parsed_url = match Url::parse(url) {
        Ok(u) => u,
        Err(_) => return false,
    };

    let host = match parsed_url.host_str() {
        Some(h) => h,
        None => return false,
    };

    // Check if host matches any no_proxy entry
    for entry in no_proxy {
        if entry == "*" {
            return true;
        }

        // Simple wildcard matching
        if let Some(domain) = entry.strip_prefix("*.") {
            if host.ends_with(domain) {
                return true;
            }
        } else if host == entry {
            return true;
        }
    }

    false
}

pub fn _get_client_for_item(
    item: &DownloadItem,
    header_map: &HeaderMap,
) -> Result<reqwest::Client, String> {
    let mut client_builder = reqwest::Client::builder()
        .http2_keep_alive_timeout(Duration::from_secs(15))
        .default_headers(header_map.clone());

    // Add proxy configuration if provided
    if let Some(proxy_config) = &item.proxy {
        // Handle SSL verification settings
        if proxy_config.ignore_ssl.unwrap_or(false) {
            client_builder = client_builder.danger_accept_invalid_certs(true);
            log::info!("SSL certificate verification disabled for URL {}", item.url);
        }

        // Note: reqwest doesn't have fine-grained SSL verification controls
        // for verify_proxy_ssl, verify_proxy_host_ssl, verify_peer_ssl, verify_host_ssl
        // These settings are handled by the underlying TLS implementation

        // Check if this URL should bypass proxy
        let no_proxy = proxy_config.no_proxy.as_deref().unwrap_or(&[]);
        if !should_bypass_proxy(&item.url, no_proxy) {
            let proxy = create_proxy_from_config(proxy_config)?;
            client_builder = client_builder.proxy(proxy);
            log::info!("Using proxy {} for URL {}", proxy_config.url, item.url);
        } else {
            log::info!("Bypassing proxy for URL {}", item.url);
        }
    }

    client_builder.build().map_err(err_to_string)
}

pub fn _convert_headers(
    headers: &HashMap<String, String>,
) -> Result<HeaderMap, Box<dyn std::error::Error>> {
    let mut header_map = HeaderMap::new();
    for (k, v) in headers {
        let key = HeaderName::from_bytes(k.as_bytes())?;
        let value = HeaderValue::from_str(v)?;
        header_map.insert(key, value);
    }
    Ok(header_map)
}

/// Best-effort file size probe via HEAD. Returns 0 when the server blocks HEAD,
/// times out, omits Content-Length, or otherwise misbehaves — the actual GET
/// request will surface any real URL/auth errors.
pub async fn _get_file_size(client: &reqwest::Client, url: &str) -> u64 {
    const HEAD_TIMEOUT: Duration = Duration::from_secs(10);

    let resp = match tokio::time::timeout(HEAD_TIMEOUT, client.head(url).send()).await {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => {
            log::warn!("HEAD {url} failed ({e}); proceeding without known size");
            return 0;
        }
        Err(_) => {
            log::warn!(
                "HEAD {url} timed out after {}s; proceeding without known size",
                HEAD_TIMEOUT.as_secs()
            );
            return 0;
        }
    };

    if !resp.status().is_success() {
        log::warn!(
            "HEAD {url} returned HTTP {}; proceeding without known size",
            resp.status()
        );
        return 0;
    }

    resp.headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
}

// ===== MAIN DOWNLOAD FUNCTIONS =====

// Context passed to `download_single_file` to reduce the number of arguments
struct DownloadCtx {
    header_map: HeaderMap,
    resume: bool,
    cancel_token: CancellationToken,
    evt_name: String,
    progress_tracker: ProgressTracker,
}

/// Downloads multiple files in parallel with individual progress tracking
pub async fn _download_files_internal(
    app: tauri::AppHandle<impl Runtime>,
    items: &[DownloadItem],
    headers: &HashMap<String, String>,
    task_id: &str,
    resume: bool,
    cancel_token: CancellationToken,
) -> Result<(), String> {
    log::info!("Start download task: {task_id}");

    let header_map = _convert_headers(headers).map_err(err_to_string)?;

    // Calculate sizes for each file
    let mut file_sizes: HashMap<String, u64> = HashMap::new();
    for item in items.iter() {
        let client = _get_client_for_item(item, &header_map).map_err(err_to_string)?;
        let size = _get_file_size(&client, &item.url).await;
        file_sizes.insert(item.url.clone(), size);
    }

    let total_size: u64 = file_sizes.values().sum();
    log::info!("Total download size: {total_size}");

    let evt_name = format!("download-{task_id}");

    // Create progress tracker
    let progress_tracker = ProgressTracker::new(items, file_sizes.clone());

    // save file under Jan data folder
    let jan_data_folder = get_jan_data_folder_path(app.clone());

    // The files of one task succeed or fail together, so the first failure
    // stops the rest. A child of `cancel_token`, so the user's own pause or
    // cancel still reaches every file, while stopping siblings after a failure
    // does not look like a cancel to `download_files`: their partial `.tmp`
    // files are kept for the retry to resume. Without this, the remaining
    // files kept downloading as detached tasks after the error was returned,
    // with no cancel token left to stop them, and a retry appended to the same
    // `.tmp` files they were still writing.
    let abort_token = cancel_token.child_token();

    // Collect download tasks for parallel execution
    let mut download_tasks = Vec::new();

    for (index, item) in items.iter().enumerate() {
        let (canonical_data, save_path) =
            resolve_path_within_jan_data_folder(&jan_data_folder, &item.save_path)?;

        // Spawn download task for each file
        let item_clone = item.clone();
        let app_clone = app.clone();
        let file_id = format!("{task_id}-{index}");
        let file_size = file_sizes.get(&item.url).copied().unwrap_or(0);

        let ctx = DownloadCtx {
            header_map: header_map.clone(),
            resume,
            cancel_token: abort_token.clone(),
            evt_name: evt_name.clone(),
            progress_tracker: progress_tracker.clone(),
        };

        let task = tokio::spawn(async move {
            log::debug!(
                "Downloading {} into Jan data folder {}",
                item_clone.url,
                canonical_data.display()
            );
            download_single_file(app_clone, &item_clone, &save_path, file_id, file_size, ctx).await
        });

        download_tasks.push(task);
    }

    // Wait for all downloads to complete, in completion order so a failure is
    // seen as soon as it happens rather than after every file listed before it
    // has finished. Every task is awaited even after a failure, so none is
    // still writing when this returns.
    let downloaded_paths = join_all_or_abort(download_tasks, &abort_token).await?;

    let mut validation_tasks = Vec::new();
    for (downloaded_path, item) in downloaded_paths.into_iter().zip(items.iter()) {
        // Spawn validation task in parallel
        let item_clone = item.clone();
        let app_clone = app.clone();
        let path_clone = downloaded_path.clone();
        let cancel_token_clone = abort_token.clone();
        let validation_task = tokio::spawn(async move {
            validate_downloaded_file(
                &item_clone,
                &path_clone,
                &app_clone,
                &cancel_token_clone,
                false,
            )
            .await
        });
        validation_tasks.push((validation_task, downloaded_path, item.clone()));
    }

    let model_id = items
        .iter()
        .find_map(|item| item.model_id.as_ref())
        .map(|s| s.as_str())
        .or_else(|| {
            items.first().and_then(|item| {
                std::path::Path::new(&item.save_path)
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|n| n.to_str())
            })
        })
        .unwrap_or("unknown");

    if !validation_tasks.is_empty()
        && items
            .iter()
            .any(|item| item.sha256.is_some() || item.size.is_some())
    {
        if let Err(e) = app.emit(
            "onModelValidationStarted",
            serde_json::json!({
                "modelId": model_id,
                "downloadType": "Model",
            }),
        ) {
            log::warn!("Failed to emit onModelValidationStarted for {model_id}: {e}");
        }
        log::info!("Starting validation for model: {model_id}");
    }

    // Wait for all validations to complete. A failed one stops the hashing of
    // the rest instead of leaving it running after the error is returned.
    let mut first_validation_error: Option<String> = None;
    for (validation_task, save_path, _item) in validation_tasks {
        let validation_result = validation_task
            .await
            .map_err(|e| format!("Validation task join error: {e}"))
            .and_then(|result| result);

        if let Err(validation_error) = validation_result {
            if first_validation_error.is_some() {
                // A sibling stopped by the failure below; that file is fine.
                continue;
            }
            abort_token.cancel();

            // Clean up the file if validation fails
            let _ = tokio::fs::remove_file(&save_path).await;

            // Try to clean up the parent directory if it's empty
            if let Some(parent) = save_path.parent() {
                let _ = tokio::fs::remove_dir(parent).await;
            }

            first_validation_error = Some(validation_error);
        }
    }
    if let Some(validation_error) = first_validation_error {
        return Err(validation_error);
    }

    // Emit final progress
    let (transferred, total) = progress_tracker.get_total_progress().await;
    let final_evt = DownloadEvent { transferred, total };
    if let Err(e) = app.emit(&evt_name, final_evt) {
        log::warn!("Failed to emit final {evt_name} progress: {e}");
    }
    Ok(())
}

/// Awaits every download task and returns their paths in task order, or the
/// first error.
///
/// Tasks are taken in completion order. On the first failure `abort_token` is
/// cancelled, which stops the others at their next chunk, and they are still
/// awaited: dropping a `JoinHandle` does not stop its task, so returning early
/// would leave them downloading in the background.
async fn join_all_or_abort(
    tasks: Vec<tokio::task::JoinHandle<Result<std::path::PathBuf, String>>>,
    abort_token: &CancellationToken,
) -> Result<Vec<std::path::PathBuf>, String> {
    let mut paths: Vec<Option<std::path::PathBuf>> = vec![None; tasks.len()];
    let mut pending: futures_util::stream::FuturesUnordered<_> = tasks
        .into_iter()
        .enumerate()
        .map(|(index, task)| async move { (index, task.await) })
        .collect();

    let mut first_error: Option<String> = None;
    while let Some((index, joined)) = pending.next().await {
        let result = joined
            .map_err(|e| format!("Task join error: {e}"))
            .and_then(|result| result);
        match result {
            Ok(path) => paths[index] = Some(path),
            Err(e) => {
                if first_error.is_none() {
                    abort_token.cancel();
                    first_error = Some(e);
                }
            }
        }
    }

    match first_error {
        Some(e) => Err(e),
        None => Ok(paths.into_iter().flatten().collect()),
    }
}

/// Downloads a single file without blocking other downloads
async fn download_single_file(
    app: tauri::AppHandle<impl Runtime>,
    item: &DownloadItem,
    save_path: &std::path::Path,
    file_id: String,
    file_size: u64,
    ctx: DownloadCtx,
) -> Result<std::path::PathBuf, String> {
    let DownloadCtx {
        header_map,
        resume,
        cancel_token,
        evt_name,
        progress_tracker,
    } = ctx;
    // Create parent directories if they don't exist
    if let Some(parent) = save_path.parent() {
        if !parent.exists() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(err_to_string)?;
        }
    }

    let current_extension = save_path.extension().unwrap_or_default().to_string_lossy();
    let append_extension = |ext: &str| {
        if current_extension.is_empty() {
            ext.to_string()
        } else {
            format!("{current_extension}.{ext}")
        }
    };
    let tmp_save_path = save_path.with_extension(append_extension("tmp"));
    let url_save_path = save_path.with_extension(append_extension("url"));

    let mut should_resume = resume
        && tmp_save_path.exists()
        && tokio::fs::read_to_string(&url_save_path)
            .await
            .map(|url| url == item.url) // check if we resume the same URL
            .unwrap_or(false);

    tokio::fs::write(&url_save_path, item.url.clone())
        .await
        .map_err(err_to_string)?;

    // Decode URL for better readability in logs
    let decoded_url = url::Url::parse(&item.url)
        .map(|u| u.to_string())
        .unwrap_or_else(|_| item.url.clone());
    log::info!("Started downloading: {decoded_url}");
    let client = _get_client_for_item(item, &header_map).map_err(err_to_string)?;
    let mut download_delta = 0u64;
    let mut initial_progress = 0u64;

    let (resp, actual_url) = if should_resume {
        let downloaded_size = tmp_save_path.metadata().map_err(err_to_string)?.len();
        match _get_maybe_resume(&client, &item.url, downloaded_size).await {
            Ok(resp) => {
                log::info!(
                    "Resume download: {}, already downloaded {} bytes",
                    item.url,
                    downloaded_size
                );
                initial_progress = downloaded_size;

                // Initialize progress for resumed download
                progress_tracker
                    .update_progress(&file_id, downloaded_size)
                    .await;

                // Emit initial combined progress
                let (combined_transferred, combined_total) =
                    progress_tracker.get_total_progress().await;
                let evt = DownloadEvent {
                    transferred: combined_transferred,
                    total: combined_total,
                };
                if let Err(e) = app.emit(&evt_name, evt) {
                    log::warn!("Failed to emit resume progress for {evt_name}: {e}");
                }

                (resp, item.url.clone())
            }
            Err(e) => {
                // fallback to normal download with proxy support
                log::warn!("Failed to resume download: {e}");
                should_resume = false;
                _get_maybe_resume_with_fallback(&client, &item.url, 0).await?
            }
        }
    } else {
        // Use mirror fallback for new downloads
        _get_maybe_resume_with_fallback(&client, &item.url, 0).await?
    };

    // Log which URL is being used for download
    if actual_url != item.url {
        log::info!("Downloading via Jan mirror: {}", actual_url);
    }

    // If HEAD gave us no size, refine the running total from the GET response
    // so the UI can progress past "Initializing" and show a real percentage.
    if file_size == 0 {
        if let Some(content_length) = resp.content_length() {
            progress_tracker.add_to_total(initial_progress + content_length);
        }
    }

    let mut stream = resp.bytes_stream();

    let file = if should_resume {
        // resume download, append to existing file
        tokio::fs::OpenOptions::new()
            .write(true)
            .append(true)
            .open(&tmp_save_path)
            .await
            .map_err(err_to_string)?
    } else {
        // start new download, create a new file
        File::create(&tmp_save_path).await.map_err(err_to_string)?
    };
    let mut writer = tokio::io::BufWriter::new(file);
    let mut total_transferred = initial_progress;

    // write chunk to file
    loop {
        // Wait on the token as well as the stream: checking it only when a
        // chunk arrives leaves a stalled connection unstoppable.
        let next = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => None,
            next = stream.next() => Some(next),
        };
        let chunk = match next {
            Some(Some(chunk)) if !cancel_token.is_cancelled() => chunk,
            Some(None) => break,
            _ => {
                // Keep the partial .tmp on disk so the download can be resumed;
                // a true cancel deletes it in the download_files command.
                writer.flush().await.ok();
                log::info!("Download cancelled: {}", item.url);
                return Err("Download cancelled".to_string());
            }
        };

        let chunk = chunk.map_err(|e| err_chain_to_string(&e))?;
        writer.write_all(&chunk).await.map_err(err_to_string)?;
        download_delta += chunk.len() as u64;
        total_transferred += chunk.len() as u64;

        // Update progress every 10 MB
        if download_delta >= 10 * 1024 * 1024 {
            // Update individual file progress
            progress_tracker
                .update_progress(&file_id, total_transferred)
                .await;

            // Emit combined progress event
            let (combined_transferred, combined_total) =
                progress_tracker.get_total_progress().await;
            let evt = DownloadEvent {
                transferred: combined_transferred,
                total: combined_total,
            };
            if let Err(e) = app.emit(&evt_name, evt) {
                log::warn!("Failed to emit progress for {evt_name}: {e}");
            }

            download_delta = 0u64;
        }
    }

    writer.flush().await.map_err(err_to_string)?;

    // Final progress update for this file
    progress_tracker
        .update_progress(&file_id, total_transferred)
        .await;

    // Emit final combined progress
    let (combined_transferred, combined_total) = progress_tracker.get_total_progress().await;
    let evt = DownloadEvent {
        transferred: combined_transferred,
        total: combined_total,
    };
    if let Err(e) = app.emit(&evt_name, evt) {
        log::warn!("Failed to emit final per-file progress for {evt_name}: {e}");
    }

    // rename tmp file to final file
    tokio::fs::rename(&tmp_save_path, &save_path)
        .await
        .map_err(err_to_string)?;
    tokio::fs::remove_file(&url_save_path)
        .await
        .map_err(err_to_string)?;

    // Decode URL for better readability in logs
    let decoded_url = url::Url::parse(&item.url)
        .map(|u| u.to_string())
        .unwrap_or_else(|_| item.url.clone());
    log::info!("Finished downloading: {decoded_url}");
    Ok(save_path.to_path_buf())
}

// ===== HTTP CLIENT HELPER FUNCTIONS =====

/// Attempts to download from mirror URL first, falls back to original URL if mirror fails
/// When using mirror URL, adds HMAC headers for request authentication
pub async fn _get_maybe_resume_with_fallback(
    client: &reqwest::Client,
    url: &str,
    start_bytes: u64,
) -> Result<(reqwest::Response, String), String> {
    // Try mirror URL first if applicable
    if let Some(mirror_url) = convert_to_mirror_url(url) {
        log::info!("Attempting download from Jan mirror: {}", mirror_url);
        match _get_maybe_resume_with_hmac(client, &mirror_url, start_bytes).await {
            Ok(resp) => {
                log::info!("Successfully connected to Jan mirror");
                return Ok((resp, mirror_url));
            }
            Err(e) => {
                log::warn!(
                    "Jan mirror download failed: {}. Falling back to original URL...",
                    e
                );
            }
        }
    }

    // Fallback to original URL (no HMAC headers needed)
    log::info!("Downloading from original URL: {}", url);
    let resp = _get_maybe_resume_internal(client, url, start_bytes).await?;
    Ok((resp, url.to_string()))
}

/// Download from URL with HMAC headers for Jan mirror authentication
async fn _get_maybe_resume_with_hmac(
    client: &reqwest::Client,
    url: &str,
    start_bytes: u64,
) -> Result<reqwest::Response, String> {
    // Generate HMAC headers for request authentication
    let nonce_seed = get_download_nonce_seed();
    let app_version = get_app_version();
    let signed_headers = SignedRequestHeaders::new(SECRET_KEY, &nonce_seed, app_version);

    let mut request = if start_bytes > 0 {
        client
            .get(url)
            .header("Range", format!("bytes={start_bytes}-"))
    } else {
        client.get(url)
    };

    // Add HMAC headers
    for (key, value) in signed_headers.to_header_pairs() {
        request = request.header(key, value);
    }

    let resp = request.send().await.map_err(|e| err_chain_to_string(&e))?;

    if start_bytes > 0 {
        if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(format!(
                "Failed to resume download: HTTP status {}, {}",
                resp.status(),
                resp.text().await.unwrap_or_default()
            ));
        }
    } else if !resp.status().is_success() {
        return Err(format!(
            "Failed to download: HTTP status {}, {}",
            resp.status(),
            resp.text().await.unwrap_or_default()
        ));
    }

    Ok(resp)
}

/// Internal function to attempt download from a single URL (without HMAC)
async fn _get_maybe_resume_internal(
    client: &reqwest::Client,
    url: &str,
    start_bytes: u64,
) -> Result<reqwest::Response, String> {
    if start_bytes > 0 {
        let resp = client
            .get(url)
            .header("Range", format!("bytes={start_bytes}-"))
            .send()
            .await
            .map_err(|e| err_chain_to_string(&e))?;
        if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(format!(
                "Failed to resume download: HTTP status {}, {}",
                resp.status(),
                resp.text().await.unwrap_or_default()
            ));
        }
        Ok(resp)
    } else {
        let resp = client
            .get(url)
            .send()
            .await
            .map_err(|e| err_chain_to_string(&e))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Failed to download: HTTP status {}, {}",
                resp.status(),
                resp.text().await.unwrap_or_default()
            ));
        }
        Ok(resp)
    }
}

pub async fn _get_maybe_resume(
    client: &reqwest::Client,
    url: &str,
    start_bytes: u64,
) -> Result<reqwest::Response, String> {
    if start_bytes > 0 {
        let resp = client
            .get(url)
            .header("Range", format!("bytes={start_bytes}-"))
            .send()
            .await
            .map_err(|e| err_chain_to_string(&e))?;
        if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(format!(
                "Failed to resume download: HTTP status {}, {}",
                resp.status(),
                resp.text().await.unwrap_or_default()
            ));
        }
        Ok(resp)
    } else {
        let resp = client
            .get(url)
            .send()
            .await
            .map_err(|e| err_chain_to_string(&e))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Failed to download: HTTP status {}, {}",
                resp.status(),
                resp.text().await.unwrap_or_default()
            ));
        }
        Ok(resp)
    }
}
