use super::helpers::*;
use super::models::*;
use crate::core::filesystem::helpers::resolve_path_within_jan_data_folder;
use reqwest::header::HeaderMap;
use std::collections::HashMap;

// Helper function to create a minimal proxy config for testing
fn create_test_proxy_config(url: &str) -> ProxyConfig {
    ProxyConfig {
        url: url.to_string(),
        username: None,
        password: None,
        no_proxy: None,
        ignore_ssl: None,
    }
}

#[test]
fn test_validate_proxy_config() {
    // Valid HTTP proxy
    let config = ProxyConfig {
        url: "http://proxy.example.com:8080".to_string(),
        username: Some("user".to_string()),
        password: Some("pass".to_string()),
        no_proxy: Some(vec!["localhost".to_string(), "*.example.com".to_string()]),
        ignore_ssl: Some(true),
    };
    assert!(validate_proxy_config(&config).is_ok());

    // Valid HTTPS proxy
    let config = ProxyConfig {
        url: "https://proxy.example.com:8080".to_string(),
        username: None,
        password: None,
        no_proxy: None,
        ignore_ssl: None,
    };
    assert!(validate_proxy_config(&config).is_ok());

    // Valid SOCKS5 proxy
    let config = ProxyConfig {
        url: "socks5://proxy.example.com:1080".to_string(),
        username: None,
        password: None,
        no_proxy: None,
        ignore_ssl: None,
    };
    assert!(validate_proxy_config(&config).is_ok());

    // Invalid URL
    let config = create_test_proxy_config("invalid-url");
    assert!(validate_proxy_config(&config).is_err());

    // Unsupported scheme
    let config = create_test_proxy_config("ftp://proxy.example.com:21");
    assert!(validate_proxy_config(&config).is_err());

    // Username without password
    let mut config = create_test_proxy_config("http://proxy.example.com:8080");
    config.username = Some("user".to_string());
    assert!(validate_proxy_config(&config).is_err());

    // Password without username
    let mut config = create_test_proxy_config("http://proxy.example.com:8080");
    config.password = Some("pass".to_string());
    assert!(validate_proxy_config(&config).is_err());

    // Empty no_proxy entry
    let mut config = create_test_proxy_config("http://proxy.example.com:8080");
    config.no_proxy = Some(vec!["".to_string()]);
    assert!(validate_proxy_config(&config).is_err());

    // Invalid wildcard pattern
    let mut config = create_test_proxy_config("http://proxy.example.com:8080");
    config.no_proxy = Some(vec!["*.".to_string()]);
    assert!(validate_proxy_config(&config).is_err());
}

#[test]
fn test_should_bypass_proxy() {
    let no_proxy = vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "*.example.com".to_string(),
        "specific.domain.com".to_string(),
    ];

    // Should bypass for localhost
    assert!(should_bypass_proxy("http://localhost:8080/path", &no_proxy));

    // Should bypass for 127.0.0.1
    assert!(should_bypass_proxy("https://127.0.0.1:3000/api", &no_proxy));

    // Should bypass for wildcard match
    assert!(should_bypass_proxy(
        "http://sub.example.com/path",
        &no_proxy
    ));
    assert!(should_bypass_proxy("https://api.example.com/v1", &no_proxy));

    // Should bypass for specific domain
    assert!(should_bypass_proxy(
        "http://specific.domain.com/test",
        &no_proxy
    ));

    // Should NOT bypass for other domains
    assert!(!should_bypass_proxy("http://other.com/path", &no_proxy));
    assert!(!should_bypass_proxy("https://example.org/api", &no_proxy));

    // Should bypass everything with "*"
    let wildcard_no_proxy = vec!["*".to_string()];
    assert!(should_bypass_proxy(
        "http://any.domain.com/path",
        &wildcard_no_proxy
    ));

    // Empty no_proxy should not bypass anything
    let empty_no_proxy = vec![];
    assert!(!should_bypass_proxy(
        "http://any.domain.com/path",
        &empty_no_proxy
    ));
}

#[test]
fn test_create_proxy_from_config() {
    // Valid configuration should work
    let mut config = create_test_proxy_config("http://proxy.example.com:8080");
    config.username = Some("user".to_string());
    config.password = Some("pass".to_string());
    assert!(create_proxy_from_config(&config).is_ok());

    // Invalid configuration should fail
    let config = create_test_proxy_config("invalid-url");
    assert!(create_proxy_from_config(&config).is_err());
}

#[test]
fn test_convert_headers() {
    let mut headers = HashMap::new();
    headers.insert("User-Agent".to_string(), "test-agent".to_string());
    headers.insert("Authorization".to_string(), "Bearer token".to_string());

    let header_map = _convert_headers(&headers).unwrap();
    assert_eq!(header_map.len(), 2);
    assert_eq!(header_map.get("User-Agent").unwrap(), "test-agent");
    assert_eq!(header_map.get("Authorization").unwrap(), "Bearer token");
}

#[test]
fn test_proxy_ssl_verification_settings() {
    // Test proxy config with SSL verification settings
    let mut config = create_test_proxy_config("https://proxy.example.com:8080");
    config.ignore_ssl = Some(true);

    // Should validate successfully
    assert!(validate_proxy_config(&config).is_ok());

    // Test with all SSL settings as false
    config.ignore_ssl = Some(false);

    // Should still validate successfully
    assert!(validate_proxy_config(&config).is_ok());
}

#[test]
fn test_proxy_config_with_mixed_ssl_settings() {
    // Test with mixed SSL settings - ignore_ssl true, others false
    let mut config = create_test_proxy_config("https://proxy.example.com:8080");
    config.ignore_ssl = Some(true);

    assert!(validate_proxy_config(&config).is_ok());
    assert!(create_proxy_from_config(&config).is_ok());
}

#[test]
fn test_proxy_config_ssl_defaults() {
    // Test with no SSL settings (should use None defaults)
    let config = create_test_proxy_config("https://proxy.example.com:8080");

    assert_eq!(config.ignore_ssl, None);

    assert!(validate_proxy_config(&config).is_ok());
    assert!(create_proxy_from_config(&config).is_ok());
}

#[test]
fn test_download_item_with_ssl_proxy() {
    // Test that DownloadItem can be created with SSL proxy configuration
    let mut proxy_config = create_test_proxy_config("https://proxy.example.com:8080");
    proxy_config.ignore_ssl = Some(true);

    let download_item = DownloadItem {
        url: "https://example.com/file.zip".to_string(),
        save_path: "downloads/file.zip".to_string(),
        proxy: Some(proxy_config),
        sha256: None,
        size: None,
        model_id: None,
    };

    assert!(download_item.proxy.is_some());
    let proxy = download_item.proxy.unwrap();
    assert_eq!(proxy.ignore_ssl, Some(true));
}

#[test]
fn test_client_creation_with_ssl_settings() {
    // Test client creation with SSL settings
    let mut proxy_config = create_test_proxy_config("https://proxy.example.com:8080");
    proxy_config.ignore_ssl = Some(true);

    let download_item = DownloadItem {
        url: "https://example.com/file.zip".to_string(),
        save_path: "downloads/file.zip".to_string(),
        proxy: Some(proxy_config),
        sha256: None,
        size: None,
        model_id: None,
    };

    let header_map = HeaderMap::new();
    let result = _get_client_for_item(&download_item, &header_map);

    // Should create client successfully even with SSL settings
    assert!(result.is_ok());
}

#[test]
fn test_proxy_config_with_http_and_ssl_settings() {
    // Test that SSL settings work with HTTP proxy (though not typically used)
    let mut config = create_test_proxy_config("http://proxy.example.com:8080");
    config.ignore_ssl = Some(true);

    assert!(validate_proxy_config(&config).is_ok());
    assert!(create_proxy_from_config(&config).is_ok());
}

#[test]
fn test_proxy_config_with_socks_and_ssl_settings() {
    // Test that SSL settings work with SOCKS proxy
    let mut config = create_test_proxy_config("socks5://proxy.example.com:1080");
    config.ignore_ssl = Some(false);

    assert!(validate_proxy_config(&config).is_ok());

    // reqwest 0.12 accepts socks5:// schemes in Proxy::all() (0.11 rejected them).
    let result = create_proxy_from_config(&config);
    assert!(result.is_ok());

    // HTTP proxy is likewise supported
    let mut http_config = create_test_proxy_config("http://proxy.example.com:8080");
    http_config.ignore_ssl = Some(false);
    assert!(validate_proxy_config(&http_config).is_ok());
    assert!(create_proxy_from_config(&http_config).is_ok());
}

#[test]
fn test_download_item_creation() {
    let item = DownloadItem {
        url: "https://example.com/file.tar.gz".to_string(),
        save_path: "models/test.tar.gz".to_string(),
        proxy: None,
        sha256: None,
        size: None,
        model_id: None,
    };

    assert_eq!(item.url, "https://example.com/file.tar.gz");
    assert_eq!(item.save_path, "models/test.tar.gz");
}

#[cfg(unix)]
#[test]
fn test_download_scope_accepts_absolute_path_inside_canonical_root() {
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::time::{SystemTime, UNIX_EPOCH};

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base_dir = std::env::temp_dir().join(format!("jan-download-scope-{unique}"));
    let configured_root = base_dir.join("home").join("user").join("jan-data");
    let canonical_root = base_dir
        .join("var")
        .join("home")
        .join("user")
        .join("jan-data");
    fs::create_dir_all(&canonical_root).unwrap();
    fs::create_dir_all(configured_root.parent().unwrap()).unwrap();
    symlink(&canonical_root, &configured_root).unwrap();

    let candidate = canonical_root.join("llamacpp/backends/v1/backend.tar.gz");
    let (_, resolved_path) =
        resolve_path_within_jan_data_folder(&configured_root, candidate.to_string_lossy().as_ref())
            .unwrap();

    let expected_path = canonical_root
        .canonicalize()
        .unwrap()
        .join("llamacpp/backends/v1/backend.tar.gz");
    assert_eq!(resolved_path, expected_path);

    let _ = fs::remove_dir_all(&base_dir);
}

#[test]
fn test_download_event_creation() {
    let event = DownloadEvent {
        transferred: 1024,
        total: 2048,
    };

    assert_eq!(event.transferred, 1024);
    assert_eq!(event.total, 2048);
}

#[test]
fn test_err_to_string() {
    let error = "Test error";
    let result = err_to_string(error);
    assert_eq!(result, "Error: Test error");
}

#[test]
fn test_convert_headers_valid() {
    let mut headers = HashMap::new();
    headers.insert("Content-Type".to_string(), "application/json".to_string());
    headers.insert("Authorization".to_string(), "Bearer token123".to_string());

    let result = _convert_headers(&headers);
    assert!(result.is_ok());

    let header_map = result.unwrap();
    assert_eq!(header_map.len(), 2);
    assert_eq!(header_map.get("Content-Type").unwrap(), "application/json");
    assert_eq!(header_map.get("Authorization").unwrap(), "Bearer token123");
}

#[test]
fn test_convert_headers_invalid_header_name() {
    let mut headers = HashMap::new();
    headers.insert("Invalid\nHeader".to_string(), "value".to_string());

    let result = _convert_headers(&headers);
    assert!(result.is_err());
}

#[test]
fn test_convert_headers_invalid_header_value() {
    let mut headers = HashMap::new();
    headers.insert("Content-Type".to_string(), "invalid\nvalue".to_string());

    let result = _convert_headers(&headers);
    assert!(result.is_err());
}

#[test]
fn test_download_manager_state_default() {
    let state = DownloadManagerState::default();
    assert!(state.cancel_tokens.is_empty());
    assert!(state.paused_tasks.is_empty());
}

#[test]
fn test_download_event_serialization() {
    let event = DownloadEvent {
        transferred: 512,
        total: 1024,
    };

    let json = serde_json::to_string(&event).unwrap();
    assert!(json.contains("\"transferred\":512"));
    assert!(json.contains("\"total\":1024"));
}

#[test]
fn test_download_item_deserialization() {
    let json = r#"{"url":"https://example.com/file.zip","save_path":"downloads/file.zip"}"#;
    let item: DownloadItem = serde_json::from_str(json).unwrap();

    assert_eq!(item.url, "https://example.com/file.zip");
    assert_eq!(item.save_path, "downloads/file.zip");
}

// ===== convert_to_mirror_url =====

#[test]
fn test_convert_to_mirror_url_huggingface() {
    let url = "https://huggingface.co/some/repo/resolve/main/model.gguf";
    let mirror = convert_to_mirror_url(url).expect("should produce a mirror url");
    assert!(mirror.starts_with("https://apps") && mirror.contains(".jan.ai/"));
    assert!(mirror.ends_with("huggingface.co/some/repo/resolve/main/model.gguf"));
}

#[test]
fn test_convert_to_mirror_url_huggingface_subdomain() {
    // Subdomains of mirror domains should also be mirrored
    let url = "https://cdn.huggingface.co/file.bin";
    let mirror = convert_to_mirror_url(url).expect("subdomain should mirror");
    assert!(mirror.ends_with("cdn.huggingface.co/file.bin"));
}

#[test]
fn test_convert_to_mirror_url_http_scheme() {
    let url = "http://huggingface.co/file";
    let mirror = convert_to_mirror_url(url).expect("http should be stripped too");
    assert!(mirror.ends_with("huggingface.co/file"));
    assert!(!mirror.contains("http://huggingface.co"));
}

#[test]
fn test_convert_to_mirror_url_non_mirror_domain() {
    assert!(convert_to_mirror_url("https://example.com/file.bin").is_none());
    assert!(convert_to_mirror_url("https://github.com/x/y").is_none());
}

#[test]
fn test_convert_to_mirror_url_invalid_url() {
    assert!(convert_to_mirror_url("not a url").is_none());
    assert!(convert_to_mirror_url("").is_none());
}

#[test]
fn test_convert_to_mirror_url_not_substring_match() {
    // A domain that merely contains "huggingface.co" as substring (not as suffix) must NOT match
    let url = "https://huggingface.co.evil.com/file";
    assert!(convert_to_mirror_url(url).is_none());
}

// ===== err_to_string =====

#[test]
fn test_err_to_string_with_io_error() {
    let io_err = std::io::Error::new(std::io::ErrorKind::NotFound, "missing");
    let s = err_to_string(io_err);
    assert!(s.starts_with("Error: "));
    assert!(s.contains("missing"));
}

#[derive(Debug)]
struct Layered(&'static str, Option<Box<dyn std::error::Error + 'static>>);

impl std::fmt::Display for Layered {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for Layered {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.1.as_deref()
    }
}

#[test]
fn err_chain_keeps_the_cause_err_to_string_drops() {
    // reqwest's Display is only the outer layer; the reason is two sources down.
    let io = std::io::Error::other("connection refused (os error 10061)");
    let connect = Layered("tcp connect error", Some(Box::new(io)));
    let outer = Layered("error sending request for url (https://huggingface.co/x.gguf)", Some(Box::new(connect)));

    assert_eq!(
        err_to_string(&outer),
        "Error: error sending request for url (https://huggingface.co/x.gguf)"
    );
    assert_eq!(
        err_chain_to_string(&outer),
        "Error: error sending request for url (https://huggingface.co/x.gguf): tcp connect error: connection refused (os error 10061)"
    );
}

#[tokio::test]
async fn a_refused_connection_surfaces_its_cause_through_reqwest() {
    // Bind then drop, so the port is closed and the connect is refused rather than timing out.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let err = reqwest::Client::new()
        .get(format!("http://127.0.0.1:{port}/model.gguf"))
        .send()
        .await
        .unwrap_err();

    let plain = err_to_string(&err);
    let chain = err_chain_to_string(&err);
    assert!(plain.starts_with("Error: error sending request for url"));
    assert!(chain.len() > plain.len(), "no cause appended: {chain}");
    assert!(chain.starts_with(&plain));
}

#[test]
fn err_chain_does_not_repeat_a_cause_the_parent_already_prints() {
    let inner = Layered("timed out", None);
    let outer = Layered("request failed: timed out", Some(Box::new(inner)));
    assert_eq!(err_chain_to_string(&outer), "Error: request failed: timed out");
}

#[test]
fn err_chain_of_a_plain_error_matches_err_to_string() {
    let e = std::io::Error::new(std::io::ErrorKind::NotFound, "missing");
    assert_eq!(err_chain_to_string(&e), err_to_string(&e));
}

// ===== _convert_headers edge cases =====

#[test]
fn test_convert_headers_empty() {
    let headers: HashMap<String, String> = HashMap::new();
    let result = _convert_headers(&headers).unwrap();
    assert!(result.is_empty());
}

#[test]
fn test_convert_headers_empty_value_is_ok() {
    // Empty header values are valid per HTTP spec
    let mut headers = HashMap::new();
    headers.insert("X-Empty".to_string(), "".to_string());
    let result = _convert_headers(&headers).unwrap();
    assert_eq!(result.get("X-Empty").unwrap(), "");
}

#[test]
fn test_convert_headers_invalid_name_with_space() {
    let mut headers = HashMap::new();
    headers.insert("Bad Header".to_string(), "v".to_string());
    assert!(_convert_headers(&headers).is_err());
}

// ===== validate_proxy_config additional cases =====

#[test]
fn test_validate_proxy_config_socks4() {
    let cfg = create_test_proxy_config("socks4://proxy.example.com:1080");
    assert!(validate_proxy_config(&cfg).is_ok());
}

#[test]
fn test_validate_proxy_config_empty_url() {
    let cfg = create_test_proxy_config("");
    assert!(validate_proxy_config(&cfg).is_err());
}

#[test]
fn test_validate_proxy_config_empty_no_proxy_list_ok() {
    let mut cfg = create_test_proxy_config("http://proxy.example.com:8080");
    cfg.no_proxy = Some(vec![]);
    assert!(validate_proxy_config(&cfg).is_ok());
}

#[test]
fn test_validate_proxy_config_valid_wildcard_min_length() {
    let mut cfg = create_test_proxy_config("http://proxy.example.com:8080");
    cfg.no_proxy = Some(vec!["*.a".to_string()]); // length 3, should pass
    assert!(validate_proxy_config(&cfg).is_ok());
}

// ===== should_bypass_proxy edge cases =====

#[test]
fn test_should_bypass_proxy_invalid_url() {
    let no_proxy = vec!["localhost".to_string()];
    assert!(!should_bypass_proxy("not a url", &no_proxy));
}

#[test]
fn test_should_bypass_proxy_url_without_host() {
    let no_proxy = vec!["localhost".to_string()];
    // file:// URLs technically have no host
    assert!(!should_bypass_proxy("file:///tmp/x", &no_proxy));
}

#[test]
fn test_should_bypass_proxy_wildcard_does_not_match_root() {
    // "*.example.com" should match sub.example.com but not example.com
    let no_proxy = vec!["*.example.com".to_string()];
    assert!(should_bypass_proxy("http://x.example.com/", &no_proxy));
    // root "example.com" technically ends_with "example.com" — current impl matches it.
    // Pin existing behavior:
    assert!(should_bypass_proxy("http://example.com/", &no_proxy));
}

#[test]
fn test_should_bypass_proxy_case_sensitive_host() {
    // url crate lowercases hosts; entries are matched case-sensitively against lowercased host
    let no_proxy = vec!["LocalHost".to_string()];
    // host becomes "localhost"; entry "LocalHost" != "localhost" -> not bypassed
    assert!(!should_bypass_proxy("http://localhost/", &no_proxy));
}

// ===== _get_client_for_item =====

#[test]
fn test_get_client_for_item_no_proxy() {
    let item = DownloadItem {
        url: "https://example.com/file".to_string(),
        save_path: "x".to_string(),
        proxy: None,
        sha256: None,
        size: None,
        model_id: None,
    };
    assert!(_get_client_for_item(&item, &HeaderMap::new()).is_ok());
}

#[test]
fn test_get_client_for_item_with_bypassed_proxy() {
    // Proxy configured but URL is in no_proxy list → still builds client without contacting proxy
    let mut proxy = create_test_proxy_config("http://proxy.example.com:8080");
    proxy.no_proxy = Some(vec!["example.com".to_string()]);
    let item = DownloadItem {
        url: "https://example.com/file".to_string(),
        save_path: "x".to_string(),
        proxy: Some(proxy),
        sha256: None,
        size: None,
        model_id: None,
    };
    assert!(_get_client_for_item(&item, &HeaderMap::new()).is_ok());
}

#[test]
fn test_get_client_for_item_invalid_proxy_url() {
    let item = DownloadItem {
        url: "https://example.com/file".to_string(),
        save_path: "x".to_string(),
        proxy: Some(create_test_proxy_config("not-a-url")),
        sha256: None,
        size: None,
        model_id: None,
    };
    assert!(_get_client_for_item(&item, &HeaderMap::new()).is_err());
}

// ===== ProgressTracker =====

#[tokio::test]
async fn test_progress_tracker_initial_total() {
    let mut sizes = HashMap::new();
    sizes.insert("a".to_string(), 100u64);
    sizes.insert("b".to_string(), 250u64);
    let tracker = ProgressTracker::new(&[], sizes);
    let (transferred, total) = tracker.get_total_progress().await;
    assert_eq!(transferred, 0);
    assert_eq!(total, 350);
}

#[tokio::test]
async fn test_progress_tracker_update_and_sum() {
    let mut sizes = HashMap::new();
    sizes.insert("u1".to_string(), 1000u64);
    let tracker = ProgressTracker::new(&[], sizes);

    tracker.update_progress("file-0", 200).await;
    tracker.update_progress("file-1", 300).await;
    let (transferred, total) = tracker.get_total_progress().await;
    assert_eq!(transferred, 500);
    assert_eq!(total, 1000);

    // Update overwrites previous value for the same file id
    tracker.update_progress("file-0", 400).await;
    let (transferred, _) = tracker.get_total_progress().await;
    assert_eq!(transferred, 700);
}

#[tokio::test]
async fn test_progress_tracker_add_to_total() {
    let tracker = ProgressTracker::new(&[], HashMap::new());
    let (_, total0) = tracker.get_total_progress().await;
    assert_eq!(total0, 0);

    tracker.add_to_total(1024);
    tracker.add_to_total(2048);
    let (_, total) = tracker.get_total_progress().await;
    assert_eq!(total, 3072);
}

#[tokio::test]
async fn test_progress_tracker_clone_shares_state() {
    let mut sizes = HashMap::new();
    sizes.insert("x".to_string(), 500u64);
    let tracker = ProgressTracker::new(&[], sizes);
    let clone = tracker.clone();

    clone.update_progress("f", 123).await;
    clone.add_to_total(100);

    let (transferred, total) = tracker.get_total_progress().await;
    assert_eq!(transferred, 123);
    assert_eq!(total, 600);
}

// ===== DownloadEvent / DownloadItem serde =====

#[test]
fn test_download_item_full_deserialization() {
    let json = r#"{
        "url": "https://huggingface.co/m/file.gguf",
        "save_path": "models/m/file.gguf",
        "sha256": "abc123",
        "size": 4096,
        "model_id": "m"
    }"#;
    let item: DownloadItem = serde_json::from_str(json).unwrap();
    assert_eq!(item.sha256.as_deref(), Some("abc123"));
    assert_eq!(item.size, Some(4096));
    assert_eq!(item.model_id.as_deref(), Some("m"));
    assert!(item.proxy.is_none());
}

#[test]
fn test_download_event_zero_values() {
    let evt = DownloadEvent {
        transferred: 0,
        total: 0,
    };
    let json = serde_json::to_string(&evt).unwrap();
    assert_eq!(json, r#"{"transferred":0,"total":0}"#);
}

#[test]
fn test_download_manager_state_default_is_empty() {
    let s = DownloadManagerState::default();
    assert_eq!(s.cancel_tokens.len(), 0);
    assert_eq!(s.paused_tasks.len(), 0);
}

// ===== task-level failure and cancellation =====

/// A local server for the download loop. `/fail` answers 404 at once,
/// `/slow` trickles bytes until the client goes away (which sets the returned
/// flag), and `/stall` sends its headers and then nothing at all.
async fn spawn_download_server() -> (String, std::sync::Arc<std::sync::atomic::AtomicBool>) {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let slow_client_gone = Arc::new(AtomicBool::new(false));
    let flag = slow_client_gone.clone();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let flag = flag.clone();
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut buf = [0u8; 4096];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => request.extend_from_slice(&buf[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&request).to_string();
                if head.contains(" /fail ") {
                    let _ = sock
                        .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                        .await;
                    return;
                }
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 1000000000\r\nconnection: close\r\n\r\n")
                    .await;
                if head.starts_with("HEAD ") {
                    return;
                }
                if head.contains(" /stall ") {
                    tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                    return;
                }
                let chunk = [0u8; 1024];
                loop {
                    if sock.write_all(&chunk).await.is_err() {
                        flag.store(true, Ordering::SeqCst);
                        return;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            });
        }
    });
    (format!("http://{addr}"), slow_client_gone)
}

fn local_item(url: String, save_path: &str) -> DownloadItem {
    DownloadItem {
        url,
        save_path: save_path.to_string(),
        proxy: None,
        sha256: None,
        size: None,
        model_id: None,
    }
}

#[tokio::test]
async fn a_failed_file_stops_the_other_files_of_its_task() {
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    let (base, slow_client_gone) = spawn_download_server().await;
    let app = tauri::test::mock_app();
    let data_dir = crate::core::app::commands::get_jan_data_folder_path(app.handle().clone());
    // The model fails while its mmproj is still downloading.
    let items = vec![
        local_item(format!("{base}/fail"), "orphan-test/model.gguf"),
        local_item(format!("{base}/slow"), "orphan-test/mmproj.gguf"),
    ];
    let cancel_token = tokio_util::sync::CancellationToken::new();

    let result = tokio::time::timeout(
        Duration::from_secs(20),
        _download_files_internal(
            app.handle().clone(),
            &items,
            &HashMap::new(),
            "orphan-test",
            true,
            cancel_token.clone(),
        ),
    )
    .await
    .expect("a failed file ends the task");
    let error = result.expect_err("the task fails with its file");
    assert!(
        error.contains("404"),
        "the real failure is reported, got: {error}"
    );
    assert!(
        !cancel_token.is_cancelled(),
        "stopping the siblings is not a user cancel, which would delete their partial files"
    );

    // Nothing of the task may still be downloading once it has returned.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !slow_client_gone.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        slow_client_gone.load(Ordering::SeqCst),
        "the mmproj kept downloading after its task failed"
    );
    // Its partial file stays for the retry to resume.
    assert!(data_dir.join("orphan-test/mmproj.gguf.tmp").exists());

    let _ = std::fs::remove_dir_all(&data_dir);
}

#[tokio::test]
async fn cancel_stops_a_download_whose_connection_has_stalled() {
    use std::time::Duration;

    let (base, _) = spawn_download_server().await;
    let app = tauri::test::mock_app();
    let data_dir = crate::core::app::commands::get_jan_data_folder_path(app.handle().clone());
    let items = vec![local_item(format!("{base}/stall"), "stall-test/model.gguf")];
    let cancel_token = tokio_util::sync::CancellationToken::new();

    let canceller = cancel_token.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        canceller.cancel();
    });
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        _download_files_internal(
            app.handle().clone(),
            &items,
            &HashMap::new(),
            "stall-test",
            true,
            cancel_token,
        ),
    )
    .await
    .expect("a cancel ends a stalled download");
    assert_eq!(result.unwrap_err(), "Download cancelled");

    let _ = std::fs::remove_dir_all(&data_dir);
}
