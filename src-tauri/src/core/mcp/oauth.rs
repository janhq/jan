//! OAuth 2.1 (PKCE + dynamic client registration) for remote MCP servers.
//!
//! Tauri-free on purpose: the CLI drives this today (`core::cli::mcp` for the
//! transport, `core::cli::tui` for the `/mcp` screen) and the desktop
//! activation stack is expected to adopt it unchanged.
//!
//! `rmcp` owns metadata discovery and the authenticated transport. Session
//! creation uses `oauth2` directly: rmcp 0.8 silently substitutes "mcp-client"
//! when registration fails, producing an unusable consent URL. Jan requires
//! successful registration before exposing a browser URL, and keeps the
//! provider's rejection visible to the user.
//!
//! Absolute expiry is not redundant. `StoredCredentials` stamps `expires_at` at
//! exchange time, so `authorized_client` can tell on connect whether the access
//! token has expired, however long ago the app was last running.
//!
//! `rmcp` refreshes a token on its own while a connection is open, and servers
//! that rotate refresh tokens (OAuth 2.1, and required of public clients by the
//! MCP authorization spec) invalidate the old one when it does. Its default
//! credential store is in memory, so the rotated token would never reach
//! `mcp_oauth.json` and the next start would present a spent refresh token.
//! `FileCredentialStore` hands `rmcp` the file as its store, so every
//! credential change it makes is written back.

use std::collections::{BTreeMap, HashMap};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use rmcp::transport::auth::{
    AuthClient, AuthError, CredentialRefreshGuard, CredentialStore, OAuthClientConfig, OAuthState,
    OAuthTokenResponse, StoredCredentials as RmcpCredentials,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Credential store, next to `mcp_config.json` but deliberately not inside it:
/// the config is hand-edited, copied between machines and shared with the
/// desktop, and bearer tokens have no business travelling with it.
const STORE_FILE: &str = "mcp_oauth.json";

/// How long the loopback listener waits for the browser redirect before giving
/// up, so an abandoned sign-in cannot pin a port for the rest of the session.
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);

/// Refresh this long before the token actually expires, so a turn that starts
/// just under the wire does not fail mid-request.
const EXPIRY_SKEW: Duration = Duration::from_secs(60);

/// Client name sent during dynamic registration; what the user sees on the
/// provider's consent screen.
const CLIENT_NAME: &str = "Jan";

/// Marker the desktop's `activate_mcp_server` prefixes onto an error the user
/// fixes by signing in, so the settings UI can offer an `Authenticate` button
/// instead of showing a transport error nobody can act on.
///
/// A prefix rather than a typed error because the Tauri command boundary
/// serializes failures as strings; the CLI has `ConnectError::NeedsAuth` for the
/// same distinction and does not need this.
/// Stripped back off on the frontend by `useMcpAuth`'s `needsAuthDetail`; there
/// is deliberately no Rust splitter, since nothing on this side consumes it.
pub const NEEDS_AUTH_PREFIX: &str = "NEEDS_AUTH: ";

/// Tokens for one server, as persisted. `client_id` is part of the record
/// because a dynamically registered client is per-installation: refreshing
/// needs the same id the code was issued to.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredCredentials {
    pub client_id: String,
    /// Some registrations issue a secret required again when refreshing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<oauth2::ClientSecret>,
    pub tokens: OAuthTokenResponse,
    /// Unix seconds at which `tokens`' access token stops being valid. `None`
    /// when the provider returned no `expires_in`, which means "until refused".
    pub expires_at: Option<u64>,
    /// The MCP url these tokens were issued for. Editing a server's url points
    /// it at a different resource, so credentials for the old one are stale.
    pub resource: String,
    /// The authorization server that issued `tokens`, stamped by `rmcp` on
    /// every refresh. Older files have none, and `rmcp` then skips the check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
}

impl StoredCredentials {
    fn from_exchange(client_id: String, tokens: OAuthTokenResponse, resource: String) -> Self {
        let expires_at = expires_at_from(&tokens);
        Self {
            client_id,
            client_secret: None,
            tokens,
            expires_at,
            resource,
            issuer: None,
        }
    }

    /// Whether the access token is past `expires_at` (minus the refresh skew).
    /// A record with no expiry never reports expired.
    pub fn is_expired(&self) -> bool {
        let Some(at) = self.expires_at else {
            return false;
        };
        now_secs() + EXPIRY_SKEW.as_secs() >= at
    }

    fn has_refresh_token(&self) -> bool {
        use oauth2::TokenResponse;
        self.tokens.refresh_token().is_some()
    }
}

fn expires_at_from(tokens: &OAuthTokenResponse) -> Option<u64> {
    use oauth2::TokenResponse;
    tokens.expires_in().map(|d| now_secs() + d.as_secs())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// What the `/mcp` screen reports on its `Auth:` line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthStatus {
    /// A stdio server: the transport is a pipe, there is nothing to authorize.
    NotApplicable,
    /// The user configured an `Authorization` header by hand. OAuth would fight
    /// with it, so it is never attempted and never reported as missing.
    StaticHeader,
    /// Tokens on disk, still valid.
    Authenticated { expires_at: Option<u64> },
    /// Tokens on disk but past their expiry. Renewable without the browser when
    /// a refresh token came with them.
    Expired {
        renewable: bool,
        expires_at: Option<u64>,
    },
    /// Tokens on disk, issued for a different url than the server now points at.
    StaleResource,
    /// Nothing stored. Whether that is a problem is up to the server.
    Unauthenticated,
}

/// Read the `Auth:` state for one configured server without touching the
/// network. `config` is the raw `mcp_config.json` entry.
pub fn status(data_folder: &Path, name: &str, config: &Value) -> AuthStatus {
    let transport = config
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("stdio");
    if transport == "stdio" {
        return AuthStatus::NotApplicable;
    }
    if has_static_authorization(config) {
        return AuthStatus::StaticHeader;
    }
    let Some(stored) = load(data_folder, name) else {
        return AuthStatus::Unauthenticated;
    };
    let url = config.get("url").and_then(Value::as_str).unwrap_or("");
    if !url.is_empty() && stored.resource != url {
        return AuthStatus::StaleResource;
    }
    if stored.is_expired() {
        return AuthStatus::Expired {
            renewable: stored.has_refresh_token(),
            expires_at: stored.expires_at,
        };
    }
    AuthStatus::Authenticated {
        expires_at: stored.expires_at,
    }
}

/// `AuthStatus` flattened for the wire, so the settings UI can render a badge
/// and decide which buttons to offer without re-deriving any of it.
///
/// A tagged struct rather than the enum itself: `state` is a stable string the
/// frontend switches on, and adding a variant here cannot silently change the
/// shape of an existing one.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatusInfo {
    /// One of `notApplicable`, `staticHeader`, `authenticated`, `expired`,
    /// `staleResource`, `unauthenticated`.
    pub state: &'static str,
    /// Whether an interactive sign-in is possible and would mean something.
    pub can_authenticate: bool,
    /// Whether there are stored tokens to forget.
    pub has_credentials: bool,
    /// Whether a stored refresh token can renew this without the browser. Only
    /// meaningful for `expired`; false everywhere else.
    pub renewable: bool,
    /// Unix seconds the access token expires at, when known.
    pub expires_at: Option<u64>,
}

impl From<AuthStatus> for AuthStatusInfo {
    fn from(status: AuthStatus) -> Self {
        let (state, can_authenticate, has_credentials, renewable, expires_at) = match status {
            AuthStatus::NotApplicable => ("notApplicable", false, false, false, None),
            AuthStatus::StaticHeader => ("staticHeader", false, false, false, None),
            AuthStatus::Authenticated { expires_at } => {
                ("authenticated", true, true, false, expires_at)
            }
            AuthStatus::Expired {
                renewable,
                expires_at,
            } => ("expired", true, true, renewable, expires_at),
            AuthStatus::StaleResource => ("staleResource", true, true, false, None),
            AuthStatus::Unauthenticated => ("unauthenticated", true, false, false, None),
        };
        Self {
            state,
            can_authenticate,
            has_credentials,
            renewable,
            expires_at,
        }
    }
}

/// Whether the entry carries a hand-configured `Authorization` header. Matched
/// case-insensitively: header names are case-insensitive on the wire, and a
/// user who typed `authorization` still means the same thing.
pub fn has_static_authorization(config: &Value) -> bool {
    config
        .get("headers")
        .and_then(Value::as_object)
        .is_some_and(|h| {
            h.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("authorization")
                    && v.as_str().is_some_and(|s| !s.trim().is_empty())
            })
        })
}

fn store_path(data_folder: &Path) -> PathBuf {
    data_folder.join(STORE_FILE)
}

fn read_store(data_folder: &Path) -> BTreeMap<String, StoredCredentials> {
    match std::fs::read_to_string(store_path(data_folder)) {
        Ok(s) if !s.trim().is_empty() => serde_json::from_str(&s).unwrap_or_default(),
        _ => BTreeMap::new(),
    }
}

/// Persist the whole store (tmp + rename), owner-only on Unix. The file holds
/// bearer tokens, so the mode is set on the temp file *before* the rename --
/// writing world-readable and tightening afterwards leaves a window.
fn write_store(
    data_folder: &Path,
    store: &BTreeMap<String, StoredCredentials>,
) -> Result<(), String> {
    let path = store_path(data_folder);
    let body = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Serialises read-modify-write of `mcp_oauth.json`. All servers share the one
/// file, so two saving at once would otherwise lose an update, and a lost update
/// here is a lost rotated refresh token.
fn lock_store() -> std::sync::MutexGuard<'static, ()> {
    static STORE_LOCK: Mutex<()> = Mutex::new(());
    STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn load(data_folder: &Path, name: &str) -> Option<StoredCredentials> {
    read_store(data_folder).remove(name)
}

pub fn save(data_folder: &Path, name: &str, creds: &StoredCredentials) -> Result<(), String> {
    let _guard = lock_store();
    let mut store = read_store(data_folder);
    store.insert(name.to_string(), creds.clone());
    write_store(data_folder, &store)
}

/// Rewrite one server's existing record in place. `Ok(false)` when there is no
/// record, which means the user signed out in the meantime: a late refresh must
/// not bring the sign-in back.
fn update(
    data_folder: &Path,
    name: &str,
    change: impl FnOnce(&mut StoredCredentials),
) -> Result<bool, String> {
    let _guard = lock_store();
    let mut store = read_store(data_folder);
    let Some(record) = store.get_mut(name) else {
        return Ok(false);
    };
    change(record);
    write_store(data_folder, &store)?;
    Ok(true)
}

/// Forget one server's tokens. `Ok(false)` when there were none, so the caller
/// can tell "cleared" from "nothing to clear" without a second read.
pub fn clear(data_folder: &Path, name: &str) -> Result<bool, String> {
    let _guard = lock_store();
    let mut store = read_store(data_folder);
    if store.remove(name).is_none() {
        return Ok(false);
    }
    write_store(data_folder, &store)?;
    Ok(true)
}

/// `rmcp`'s credential store, backed by the file above. `rmcp` refreshes a token
/// by itself while a connection is open, and a server that rotates refresh
/// tokens invalidates the old one when it does; with `rmcp`'s default in-memory
/// store the rotated token was lost and the next start failed with
/// `invalid_grant`. Here every change `rmcp` makes is written back.
struct FileCredentialStore {
    data_folder: PathBuf,
    name: String,
}

impl FileCredentialStore {
    fn new(data_folder: &Path, name: &str) -> Self {
        Self {
            data_folder: data_folder.to_path_buf(),
            name: name.to_string(),
        }
    }

    /// One lock per server, shared by every store for it in this process, so
    /// that two refreshes cannot both spend the same rotating refresh token: the
    /// second waits, then loads the token the first one stored.
    fn refresh_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
            OnceLock::new();
        let key = format!("{}\0{}", store_path(&self.data_folder).display(), self.name);
        let mut locks = LOCKS
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        locks.entry(key).or_default().clone()
    }

    /// Our record as `rmcp` wants it. `token_received_at` is when the token was
    /// issued, recovered from `expires_at`, so `rmcp`'s clock-based refresh fires
    /// at the real expiry and not a whole lifetime after this process connected.
    fn to_rmcp(stored: &StoredCredentials) -> RmcpCredentials {
        use oauth2::TokenResponse;
        let received_at = stored
            .expires_at
            .zip(stored.tokens.expires_in())
            .map(|(at, lifetime)| at.saturating_sub(lifetime.as_secs()));
        let scopes = stored
            .tokens
            .scopes()
            .map(|scopes| scopes.iter().map(|scope| scope.to_string()).collect())
            .unwrap_or_default();
        RmcpCredentials::new(
            stored.client_id.clone(),
            Some(stored.tokens.clone()),
            scopes,
            received_at,
        )
        .with_issuer(stored.issuer.clone())
    }
}

#[async_trait]
impl CredentialStore for FileCredentialStore {
    async fn load(&self) -> Result<Option<RmcpCredentials>, AuthError> {
        Ok(load(&self.data_folder, &self.name).map(|stored| Self::to_rmcp(&stored)))
    }

    async fn save(&self, credentials: RmcpCredentials) -> Result<(), AuthError> {
        use oauth2::TokenResponse;
        let Some(mut tokens) = credentials.token_response else {
            return Ok(());
        };
        // A refresh response may leave `scope` out, meaning "unchanged". `rmcp`
        // then carries the granted scopes alongside; keep them in the tokens, the
        // only place the file has for them, so the next refresh can name them.
        if tokens.scopes().is_none() && !credentials.granted_scopes.is_empty() {
            tokens.set_scopes(Some(
                credentials.granted_scopes.into_iter().map(oauth2::Scope::new).collect(),
            ));
        }
        let received_at = credentials.token_received_at;
        let issuer = credentials.issuer;
        // `client_secret` and `resource` stay as they are: `rmcp` does not know them.
        update(&self.data_folder, &self.name, |record| {
            record.expires_at = received_at
                .zip(tokens.expires_in())
                .map(|(at, lifetime)| at + lifetime.as_secs())
                .or_else(|| expires_at_from(&tokens));
            record.tokens = tokens;
            record.issuer = issuer;
        })
        .map(|_| ())
        .map_err(AuthError::CredentialStoreError)
    }

    async fn clear(&self) -> Result<(), AuthError> {
        clear(&self.data_folder, &self.name)
            .map(|_| ())
            .map_err(AuthError::CredentialStoreError)
    }

    async fn acquire_refresh_guard(&self) -> Result<Option<CredentialRefreshGuard>, AuthError> {
        Ok(Some(CredentialRefreshGuard::new(
            self.refresh_lock().lock_owned().await,
        )))
    }
}

/// Whether the server at `url` advertises OAuth, used to turn a failed connect
/// into `needs authentication` rather than a generic transport error. Metadata
/// discovery is exactly the probe the MCP spec defines for this, so a `true`
/// here is the server saying so rather than us pattern-matching an error
/// string.
pub async fn advertises_oauth(url: &str) -> bool {
    let Ok(state) = OAuthState::new(url.to_string(), None).await else {
        return false;
    };
    let OAuthState::Unauthorized(manager) = state else {
        return false;
    };
    manager.resolve_metadata().await.is_ok()
}

/// Whether `url` may be an OAuth endpoint, or be opened in a browser during
/// sign-in: `http` or `https` to any host (a homelab server is often plain
/// http on the LAN). The server supplies these URLs, and the consent page is
/// opened with the system's default handler for its scheme, so anything else
/// (`file:`, custom protocol handlers) is refused.
pub(crate) fn is_allowed_oauth_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "https") && parsed.host().is_some()
}

type CodeClient = oauth2::basic::BasicClient<
    oauth2::EndpointSet,
    oauth2::EndpointNotSet,
    oauth2::EndpointNotSet,
    oauth2::EndpointNotSet,
    oauth2::EndpointSet,
>;

/// An authorization in flight: the browser has somewhere to go and the loopback
/// listener is already bound, so the redirect cannot race the port.
pub struct PendingAuth {
    client: CodeClient,
    http: reqwest::Client,
    verifier: oauth2::PkceCodeVerifier,
    csrf: oauth2::CsrfToken,
    client_id: String,
    client_secret: Option<oauth2::ClientSecret>,
    listener: tokio::net::TcpListener,
    server: String,
    resource: String,
    /// Where to send the user. Always surfaced, never only handed to a browser:
    /// a remote or headless session finishes by pasting it somewhere else.
    pub authorization_url: String,
    pub redirect_uri: String,
}

/// Start an authorization: bind the loopback listener, register a real
/// client, and build the consent URL. Nothing is persisted and no browser is
/// opened here -- the caller owns both.
///
/// The listener is bound *before* the redirect uri is minted because dynamic
/// registration sends that uri to the provider; picking a port afterwards could
/// hand out one another process just took.
pub async fn begin(server: &str, url: &str) -> Result<PendingAuth, String> {
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .map_err(|e| format!("could not open a local callback port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("could not read the callback port: {e}"))?
        .port();
    // `localhost` rather than the IP literal: providers commonly allow only the
    // hostname form in a loopback redirect, and both resolve to this listener.
    let redirect_uri = format!("http://localhost:{port}/callback");

    let state = OAuthState::new(url.to_string(), None)
        .await
        .map_err(|e| format!("could not reach '{url}' for OAuth discovery: {e}"))?;
    let OAuthState::Unauthorized(manager) = state else {
        return Err("OAuth discovery did not create an authorization manager".into());
    };
    let resolution = manager.resolve_metadata().await
        .map_err(|e| format!("'{server}' does not offer OAuth we can use: {e}"))?;
    let metadata = resolution.metadata;
    let endpoint = metadata.registration_endpoint.as_deref()
        .ok_or_else(|| format!("'{server}' requires a pre-registered OAuth client; no registration endpoint was advertised"))?;
    for advertised in [&metadata.authorization_endpoint, &metadata.token_endpoint, endpoint] {
        if !is_allowed_oauth_url(advertised) {
            return Err(format!(
                "'{server}' advertised the OAuth endpoint '{advertised}', which Jan will not use: \
                 it must be an http or https address"
            ));
        }
    }
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build().map_err(|e| e.to_string())?;
    let response = http.post(endpoint)
        .header(reqwest::header::ACCEPT, "application/json")
        .json(&serde_json::json!({
            "client_name": CLIENT_NAME,
            "redirect_uris": [&redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
            "application_type": "native",
        }))
        .send().await
        .map_err(|e| format!("OAuth client registration for '{server}' failed: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let detail: String = body.lines().next().unwrap_or("").trim().chars().take(200).collect();
        return Err(format!(
            "OAuth client registration for '{server}' was rejected (POST {endpoint}: HTTP {status}): {detail}. \
             The provider must issue or approve a client ID for Jan before browser sign-in can work."
        ));
    }
    #[derive(Deserialize)]
    struct Registration {
        client_id: String,
        client_secret: Option<String>,
    }
    let registration: Registration = response.json().await
        .map_err(|_| format!("OAuth registration for '{server}' returned no usable client credentials"))?;
    let client_id = registration.client_id.trim().to_string();
    if client_id.is_empty() {
        return Err(format!("OAuth registration for '{server}' returned an empty client ID"));
    }
    let client_secret = registration.client_secret.filter(|s| !s.is_empty()).map(oauth2::ClientSecret::new);
    let mut client = oauth2::basic::BasicClient::new(oauth2::ClientId::new(client_id.clone()))
        .set_auth_uri(oauth2::AuthUrl::new(metadata.authorization_endpoint).map_err(|e| e.to_string())?)
        .set_token_uri(oauth2::TokenUrl::new(metadata.token_endpoint).map_err(|e| e.to_string())?)
        .set_redirect_uri(oauth2::RedirectUrl::new(redirect_uri.clone()).map_err(|e| e.to_string())?);
    if let Some(secret) = &client_secret {
        client = client.set_client_secret(secret.clone());
    }
    let (challenge, verifier) = oauth2::PkceCodeChallenge::new_random_sha256();
    let (authorization_url, csrf) = client.authorize_url(oauth2::CsrfToken::new_random)
        .set_pkce_challenge(challenge).url();
    if !is_allowed_oauth_url(authorization_url.as_str()) {
        return Err(format!("'{server}' produced a sign-in URL Jan will not open"));
    }

    Ok(PendingAuth {
        client,
        http,
        verifier,
        csrf,
        client_id,
        client_secret,
        listener,
        server: server.to_string(),
        resource: url.to_string(),
        authorization_url: authorization_url.to_string(),
        redirect_uri,
    })
}

impl PendingAuth {
    /// Wait for the browser redirect, exchange the code, and persist the
    /// tokens. Consumes the flow: the PKCE verifier and CSRF token are
    /// single-use, so a failed exchange means starting over rather than
    /// retrying against spent state.
    pub async fn complete(self, data_folder: &Path) -> Result<StoredCredentials, String> {
        let callback = tokio::time::timeout(CALLBACK_TIMEOUT, accept_callback(&self.listener))
            .await
            .map_err(|_| "timed out waiting for the browser to come back".to_string())??;

        if callback.state != *self.csrf.secret() {
            return Err("OAuth callback state did not match this sign-in attempt".into());
        }
        use oauth2::TokenResponse;
        let exchanged = self.client
            .exchange_code(oauth2::AuthorizationCode::new(callback.code))
            .set_pkce_verifier(self.verifier)
            .request_async(&self.http).await
            .map_err(|e| format!("could not exchange the authorization code: {e}"))?;
        // rmcp's token response carries its own extra-fields type; the `oauth2`
        // client returns the empty one, so restate the fields it did fill in.
        let mut tokens = OAuthTokenResponse::new(
            exchanged.access_token().clone(),
            exchanged.token_type().clone(),
            rmcp::transport::auth::VendorExtraTokenFields::default(),
        );
        tokens.set_expires_in(exchanged.expires_in().as_ref());
        tokens.set_refresh_token(exchanged.refresh_token().cloned());
        let mut creds = StoredCredentials::from_exchange(self.client_id, tokens, self.resource);
        creds.client_secret = self.client_secret;
        save(data_folder, &self.server, &creds)?;
        Ok(creds)
    }
}

/// The query parameters of a successful redirect.
struct Callback {
    code: String,
    state: String,
}

/// Serve exactly one request on the loopback listener and pull `code`/`state`
/// out of it.
///
/// One connection is not always one *request*: a browser may open a speculative
/// connection, and favicon or `/` probes arrive on their own. So this loops
/// until a request actually carries the parameters, answering anything else
/// with a 404 rather than treating it as the redirect and failing the sign-in.
async fn accept_callback(listener: &tokio::net::TcpListener) -> Result<Callback, String> {
    use http_body_util::Full;
    use hyper::body::Bytes;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;

    loop {
        let (stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("callback connection failed: {e}"))?;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();

        let serve = http1::Builder::new().serve_connection(
            TokioIo::new(stream),
            service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                let tx = tx.clone();
                async move {
                    let outcome = parse_callback_query(req.uri().query().unwrap_or(""));
                    let body = callback_page(&outcome);
                    let status = match &outcome {
                        Some(_) => 200,
                        None => 404,
                    };
                    if let Some(outcome) = outcome {
                        let _ = tx.send(outcome);
                    }
                    Ok::<_, std::convert::Infallible>(
                        hyper::Response::builder()
                            .status(status)
                            .header("content-type", "text/html; charset=utf-8")
                            .body(Full::new(Bytes::from(body)))
                            .expect("static response builds"),
                    )
                }
            }),
        );
        // A browser keeps the connection alive after the redirect, so the
        // connection future would not resolve until it times out. The response
        // has already been written by the time the result lands in `rx`, so
        // finishing on that instead of on the connection is what keeps the flow
        // from stalling for the whole keep-alive window.
        let outcome = tokio::select! {
            served = serve => {
                served.map_err(|e| format!("callback request failed: {e}"))?;
                rx.try_recv().ok()
            }
            Some(outcome) = rx.recv() => Some(outcome),
        };

        match outcome {
            Some(Ok(callback)) => return Ok(callback),
            Some(Err(e)) => return Err(e),
            // Not the redirect (a favicon probe, say): keep listening.
            None => continue,
        }
    }
}

/// Pull `code`/`state` (or the provider's `error`) out of a redirect query.
/// `None` means this request was not the redirect at all, which is the caller's
/// signal to keep waiting rather than to fail.
fn parse_callback_query(query: &str) -> Option<Result<Callback, String>> {
    let mut code = None;
    let mut state = None;
    let mut error = None;
    let mut description = None;
    for (key, value) in form_urlencoded::parse(query.as_bytes()) {
        match key.as_ref() {
            "code" => code = Some(value.into_owned()),
            "state" => state = Some(value.into_owned()),
            "error" => error = Some(value.into_owned()),
            "error_description" => description = Some(value.into_owned()),
            _ => {}
        }
    }
    // An error is only believed when it carries the `state` it was issued
    // against: a drive-by request to the open loopback port would otherwise abort
    // a sign-in that is still in flight. Same reasoning that refuses a `code`
    // with no `state` below -- unverifiable either way, so neither is acted on.
    if let (Some(error), Some(_)) = (error, state.as_ref()) {
        let detail = description.map(|d| format!(": {d}")).unwrap_or_default();
        return Some(Err(format!(
            "the provider refused the sign-in ({error}){detail}"
        )));
    }
    match (code, state) {
        (Some(code), Some(state)) => Some(Ok(Callback { code, state })),
        // A `code` with no `state` cannot be CSRF-checked, so it is refused
        // rather than accepted with the check skipped.
        (Some(_), None) => Some(Err(
            "the redirect carried no 'state' parameter, so it cannot be verified".to_string(),
        )),
        _ => None,
    }
}

/// What the browser tab shows once the redirect lands. Plain and self-closing
/// in wording only -- no script, since a page served over loopback should not
/// need any.
fn callback_page(outcome: &Option<Result<Callback, String>>) -> String {
    let (title, detail) = match outcome {
        Some(Ok(_)) => ("Signed in", "You can close this tab and return to Jan."),
        Some(Err(e)) => ("Sign-in failed", e.as_str()),
        None => (
            "Not found",
            "This address is only used for the sign-in redirect.",
        ),
    };
    let detail = escape_html(detail);
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Jan - {title}</title></head>\
         <body style=\"font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem\">\
         <h1>{title}</h1><p>{detail}</p></body></html>"
    )
}

/// The failure detail embeds `error`/`error_description` straight from the
/// redirect query, so it is provider-controlled text going into markup.
fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// Build a transport client that carries this server's bearer token, refreshing
/// it first when it has expired.
///
/// `Ok(None)` means "no OAuth here": either nothing is stored, or the user
/// configured their own `Authorization` header, in which case the plain client
/// already carries it and wrapping it would put two credentials on one request.
/// The caller connects with its unwrapped client in that case.
pub async fn authorized_client(
    data_folder: &Path,
    name: &str,
    url: &str,
    config: &Value,
    base: reqwest13::Client,
) -> Result<Option<AuthClient<reqwest13::Client>>, String> {
    if has_static_authorization(config) {
        return Ok(None);
    }
    let Some(stored) = load(data_folder, name) else {
        return Ok(None);
    };
    if stored.resource != url {
        return Err(format!(
            "stored credentials for '{name}' were issued for {} - re-authenticate from /mcp",
            stored.resource
        ));
    }

    let mut state = OAuthState::new(url.to_string(), Some(base.clone()))
        .await
        .map_err(|e| format!("could not prepare OAuth for '{name}': {e}"))?;
    state
        .set_credentials(&stored.client_id, stored.tokens.clone())
        .await
        .map_err(|e| format!("stored credentials for '{name}' are unusable: {e}"))?;
    if let (Some(secret), OAuthState::Authorized(manager)) = (&stored.client_secret, &mut state) {
        manager
            .configure_client(
                OAuthClientConfig::new(stored.client_id.clone(), url.to_string())
                    .with_client_secret(secret.secret().clone()),
            )
            .map_err(|e| format!("could not restore OAuth registration for '{name}': {e}"))?;
    }

    if stored.is_expired() {
        if !stored.has_refresh_token() {
            return Err(format!(
                "the access token for '{name}' expired and there is no refresh token - re-authenticate from /mcp"
            ));
        }
        state.refresh_token().await.map_err(|e| {
            format!(
                "could not refresh the access token for '{name}': {e} - re-authenticate from /mcp"
            )
        })?;
        let (client_id, tokens) = state
            .get_credentials()
            .await
            .map_err(|e| format!("refresh for '{name}' returned no tokens: {e}"))?;
        if let Some(tokens) = tokens {
            let mut refreshed = StoredCredentials::from_exchange(client_id, tokens, url.to_string());
            refreshed.client_secret = stored.client_secret.clone();
            save(data_folder, name, &refreshed)?;
        }
    }

    let mut manager = state
        .into_authorization_manager()
        .ok_or_else(|| format!("OAuth for '{name}' did not reach an authorized state"))?;
    // From here on `rmcp` refreshes on its own whenever a request finds the token
    // about to expire. Hand it the file, not its default in-memory store, so the
    // rotated refresh token that comes back is kept for the next start.
    manager.set_credential_store(FileCredentialStore::new(data_folder, name));
    Ok(Some(AuthClient::new(base, manager)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use oauth2::{AccessToken, RefreshToken, TokenResponse};
    use rmcp::transport::auth::VendorExtraTokenFields;
    use serde_json::json;

    fn tokens(expires_in: Option<u64>, refresh: bool) -> OAuthTokenResponse {
        let mut t = OAuthTokenResponse::new(
            AccessToken::new("at-1".to_string()),
            oauth2::basic::BasicTokenType::Bearer,
            VendorExtraTokenFields::default(),
        );
        if let Some(secs) = expires_in {
            t.set_expires_in(Some(&Duration::from_secs(secs)));
        }
        if refresh {
            t.set_refresh_token(Some(RefreshToken::new("rt-1".to_string())));
        }
        t
    }

    async fn registration_server(
        status: u16,
        registration_body: &'static str,
    ) -> (String, tokio::task::JoinHandle<()>) {
        provider_server(status, registration_body, None).await
    }

    /// A provider whose metadata advertises `value` for `field`.
    async fn metadata_server(
        field: &'static str,
        value: &'static str,
    ) -> (String, tokio::task::JoinHandle<()>) {
        provider_server(201, r#"{"client_id":"c"}"#, Some((field, value))).await
    }

    async fn provider_server(
        status: u16,
        registration_body: &'static str,
        metadata_override: Option<(&'static str, &'static str)>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let origin = base.clone();
        let task = tokio::spawn(async move {
            // Like the servers this client talks to, accept each refresh token
            // once and answer every refresh with a new one.
            let mut live_refresh_token = "refresh-0".to_string();
            let mut refreshes = 0u32;
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                let mut buf = [0; 4096];
                loop {
                    let n = socket.read(&mut buf).await.unwrap();
                    if n == 0 { break; }
                    bytes.extend_from_slice(&buf[..n]);
                    if let Some(end) = bytes.windows(4).position(|b| b == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..end]);
                        let length = headers.lines().find_map(|line| {
                            let (key, value) = line.split_once(':')?;
                            key.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().unwrap())
                        }).unwrap_or(0);
                        if bytes.len() >= end + 4 + length { break; }
                    }
                }
                let registration = bytes.starts_with(b"POST /register ");
                let (code, body) = if registration {
                    (status, registration_body.to_string())
                } else if bytes.starts_with(b"POST /token ") {
                    let request = String::from_utf8_lossy(&bytes).to_string();
                    let lowered = request.to_ascii_lowercase();
                    assert!(lowered.contains("authorization: basic "));
                    if lowered.contains("grant_type=refresh_token") {
                        let presented = request
                            .rsplit("\r\n\r\n")
                            .next()
                            .unwrap_or_default()
                            .split('&')
                            .find_map(|pair| pair.strip_prefix("refresh_token="));
                        if presented == Some(live_refresh_token.as_str()) {
                            refreshes += 1;
                            live_refresh_token = format!("refresh-{refreshes}");
                            (200, json!({
                                "access_token": format!("refreshed-{refreshes}"),
                                "token_type": "Bearer", "expires_in": 3600,
                                "refresh_token": live_refresh_token.clone(),
                            }).to_string())
                        } else {
                            (400, json!({ "error": "invalid_grant" }).to_string())
                        }
                    } else {
                        assert!(lowered.contains("code_verifier="));
                        (200, json!({
                            "access_token": "issued", "token_type": "Bearer",
                            "expires_in": 3600, "refresh_token": live_refresh_token.clone(),
                        }).to_string())
                    }
                } else if bytes.starts_with(b"GET /mcp ") {
                    // A 200 here is read as the RFC 9728 protected-resource
                    // document, whose `resource` rmcp 3.2 requires to match.
                    (200, json!({
                        "resource": format!("{origin}/mcp"),
                        "authorization_servers": [origin.clone()],
                    }).to_string())
                } else {
                    let mut metadata = json!({
                        "issuer": origin.clone(),
                        "authorization_endpoint": format!("{origin}/authorize"),
                        "token_endpoint": format!("{origin}/token"),
                        "registration_endpoint": format!("{origin}/register"),
                    });
                    if let Some((field, value)) = metadata_override {
                        metadata[field] = json!(value);
                    }
                    (200, metadata.to_string())
                };
                let reply = format!(
                    "HTTP/1.1 {code} Response\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len(),
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        (base, task)
    }

    #[tokio::test]
    async fn rejected_registration_never_opens_a_placeholder_client_url() {
        let (base, task) = registration_server(403, r#"{"error":"unapproved_client"}"#).await;
        let result = begin("restricted", &format!("{base}/mcp")).await;
        task.abort();
        let error = match result {
            Err(error) => error,
            Ok(_) => panic!("rejected registration must not produce a browser URL"),
        };
        assert!(error.contains("403"), "{error}");
        assert!(error.contains("unapproved_client"), "{error}");
    }

    #[tokio::test]
    async fn registered_client_completes_pkce_and_retains_secret_for_refresh() {
        let (base, task) = registration_server(
            201, r#"{"client_id":"registered","client_secret":"registration-secret"}"#,
        ).await;
        let url = format!("{base}/mcp");
        let pending = begin("server", &url).await.unwrap();
        let auth_url = reqwest::Url::parse(&pending.authorization_url).unwrap();
        let params: BTreeMap<_, _> = auth_url.query_pairs().into_owned().collect();
        assert_eq!(params["client_id"], "registered");
        assert_eq!(params["code_challenge_method"], "S256");
        let callback = format!("{}?code=issued-code&state={}", pending.redirect_uri, params["state"]);
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().to_path_buf();
        let completion = tokio::spawn(async move { pending.complete(&folder).await });
        reqwest::get(callback).await.unwrap().error_for_status().unwrap();
        let mut stored = completion.await.unwrap().unwrap();
        assert_eq!(stored.tokens.access_token().secret(), "issued");
        assert!(!format!("{stored:?}").contains("registration-secret"));
        stored.expires_at = Some(0);
        save(dir.path(), "server", &stored).unwrap();
        let client = authorized_client(
            dir.path(), "server", &url, &json!({}), reqwest13::Client::new(),
        ).await.unwrap().unwrap();
        assert_eq!(client.get_access_token().await.unwrap(), "refreshed-1");
        assert_eq!(
            load(dir.path(), "server").unwrap().client_secret.unwrap().secret(),
            "registration-secret",
        );
        task.abort();
    }

    /// Sign in against the mock provider and return the folder holding the tokens,
    /// plus a connected client.
    async fn connected_client(
        url: &str,
    ) -> (tempfile::TempDir, AuthClient<reqwest13::Client>) {
        let pending = begin("server", url).await.unwrap();
        let auth_url = reqwest::Url::parse(&pending.authorization_url).unwrap();
        let params: BTreeMap<_, _> = auth_url.query_pairs().into_owned().collect();
        let callback = format!("{}?code=issued-code&state={}", pending.redirect_uri, params["state"]);
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().to_path_buf();
        let completion = tokio::spawn(async move { pending.complete(&folder).await });
        reqwest::get(callback).await.unwrap().error_for_status().unwrap();
        let stored = completion.await.unwrap().unwrap();
        save(dir.path(), "server", &stored).unwrap();
        let client = authorized_client(
            dir.path(), "server", url, &json!({}), reqwest13::Client::new(),
        ).await.unwrap().unwrap();
        (dir, client)
    }

    /// What time passing does to a connection that stays open: the access token
    /// is about to run out, in the file as in the client's view of it.
    fn age_the_access_token(dir: &Path) {
        update(dir, "server", |record| record.expires_at = Some(now_secs() + 5)).unwrap();
    }

    fn refresh_token_on_disk(dir: &Path) -> String {
        use oauth2::TokenResponse;
        load(dir, "server")
            .unwrap()
            .tokens
            .refresh_token()
            .unwrap()
            .secret()
            .clone()
    }

    #[tokio::test]
    async fn a_refresh_during_a_session_is_written_back_for_the_next_start() {
        let (base, task) = registration_server(
            201, r#"{"client_id":"registered","client_secret":"registration-secret"}"#,
        ).await;
        let url = format!("{base}/mcp");
        let (dir, client) = connected_client(&url).await;
        assert_eq!(refresh_token_on_disk(dir.path()), "refresh-0");

        // `rmcp` renews the token itself, and the provider retires the old
        // refresh token when it does.
        age_the_access_token(dir.path());
        assert_eq!(client.get_access_token().await.unwrap(), "refreshed-1");

        // The next start must find the new refresh token, not the retired one.
        assert_eq!(refresh_token_on_disk(dir.path()), "refresh-1");
        let restored = load(dir.path(), "server").unwrap();
        assert!(!restored.is_expired());
        assert_eq!(restored.client_secret.unwrap().secret(), "registration-secret");
        assert_eq!(restored.resource, url);
        let again = authorized_client(
            dir.path(), "server", &url, &json!({}), reqwest13::Client::new(),
        ).await.unwrap().unwrap();
        assert_eq!(again.get_access_token().await.unwrap(), "refreshed-1");
        task.abort();
    }

    #[tokio::test]
    async fn two_clients_refreshing_at_once_do_not_spend_one_refresh_token_twice() {
        let (base, task) = registration_server(
            201, r#"{"client_id":"registered","client_secret":"registration-secret"}"#,
        ).await;
        let url = format!("{base}/mcp");
        let (dir, first) = connected_client(&url).await;
        let second = authorized_client(
            dir.path(), "server", &url, &json!({}), reqwest13::Client::new(),
        ).await.unwrap().unwrap();

        age_the_access_token(dir.path());
        let (a, b) = tokio::join!(first.get_access_token(), second.get_access_token());
        // Without coordination both present `refresh-0`; the provider retires it
        // for the first and answers `invalid_grant` to the second.
        a.expect("first refresh");
        b.expect("second refresh");
        assert_eq!(refresh_token_on_disk(dir.path()), "refresh-2");
        task.abort();
    }

    #[tokio::test]
    async fn signing_out_is_not_undone_by_a_client_that_is_still_connected() {
        let (base, task) = registration_server(
            201, r#"{"client_id":"registered","client_secret":"registration-secret"}"#,
        ).await;
        let (dir, client) = connected_client(&format!("{base}/mcp")).await;

        age_the_access_token(dir.path());
        clear(dir.path(), "server").unwrap();
        // The record is gone, so `rmcp` has nothing to refresh and asks for a new sign-in.
        assert!(client.get_access_token().await.is_err());
        assert!(load(dir.path(), "server").is_none());
        task.abort();
    }

    #[tokio::test]
    async fn granted_scopes_survive_a_refresh_response_that_names_none() {
        let dir = tempfile::tempdir().unwrap();
        let mut stored = creds(Some(3600), true, "https://x/mcp");
        stored.client_secret = None;
        save(dir.path(), "srv", &stored).unwrap();
        let store = FileCredentialStore::new(dir.path(), "srv");

        // What `rmcp` hands over after a refresh whose response had no `scope`.
        let credentials = RmcpCredentials::new(
            "client-1".to_string(),
            Some(tokens(Some(3600), true)),
            vec!["read".to_string(), "write".to_string()],
            Some(now_secs()),
        );
        CredentialStore::save(&store, credentials).await.unwrap();

        let loaded = CredentialStore::load(&store).await.unwrap().unwrap();
        assert_eq!(loaded.granted_scopes, ["read", "write"]);
    }

    #[test]
    fn updating_a_record_that_is_gone_does_not_recreate_it() {
        let dir = tempfile::tempdir().unwrap();
        let changed = update(dir.path(), "srv", |record| record.expires_at = Some(1)).unwrap();
        assert!(!changed);
        assert!(load(dir.path(), "srv").is_none());
    }

    #[test]
    fn a_file_from_before_the_issuer_field_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        let now = now_secs();
        std::fs::write(
            store_path(dir.path()),
            json!({ "server": {
                "client_id": "client-1",
                "tokens": {
                    "access_token": "at-old", "token_type": "bearer",
                    "expires_in": 3600, "refresh_token": "rt-old",
                },
                "expires_at": now + 1000,
                "resource": "https://x/mcp",
            }}).to_string(),
        ).unwrap();

        let stored = load(dir.path(), "server").expect("old files stay readable");
        assert_eq!(stored.issuer, None);
        let seen_by_rmcp = FileCredentialStore::to_rmcp(&stored);
        assert_eq!(seen_by_rmcp.client_id, "client-1");
        // Issued `expires_in` before its deadline, not at the moment of loading.
        assert_eq!(seen_by_rmcp.token_received_at, Some(now + 1000 - 3600));
        assert_eq!(seen_by_rmcp.issuer, None);
    }

    #[tokio::test]
    async fn empty_registered_client_id_is_rejected_before_browser_sign_in() {
        let (base, task) = registration_server(201, r#"{"client_id":" "}"#).await;
        let result = begin("server", &format!("{base}/mcp")).await;
        task.abort();
        assert!(matches!(result, Err(error) if error.contains("empty client ID")));
    }

    #[tokio::test]
    async fn mismatched_callback_state_cannot_save_credentials() {
        let (base, task) = registration_server(201, r#"{"client_id":"registered"}"#).await;
        let pending = begin("server", &format!("{base}/mcp")).await.unwrap();
        let callback = format!("{}?code=code&state=wrong-session", pending.redirect_uri);
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().to_path_buf();
        let completion = tokio::spawn(async move { pending.complete(&folder).await });
        reqwest::get(callback).await.unwrap();
        assert!(matches!(
            completion.await.unwrap(),
            Err(error) if error.contains("state did not match"),
        ));
        assert!(load(dir.path(), "server").is_none());
        task.abort();
    }

    /// The message from a `parse_callback_query` outcome that must be an error.
    fn err_of(outcome: Option<Result<Callback, String>>) -> String {
        match outcome {
            Some(Err(e)) => e,
            _ => panic!("expected a rejected callback"),
        }
    }

    fn creds(expires_in: Option<u64>, refresh: bool, resource: &str) -> StoredCredentials {
        StoredCredentials::from_exchange(
            "client-1".to_string(),
            tokens(expires_in, refresh),
            resource.to_string(),
        )
    }

    #[test]
    fn store_round_trips_and_clears() {
        let dir = tempfile::tempdir().unwrap();
        let c = creds(Some(3600), true, "https://x/mcp");

        assert!(load(dir.path(), "srv").is_none());
        save(dir.path(), "srv", &c).unwrap();

        let back = load(dir.path(), "srv").expect("stored");
        assert_eq!(back.client_id, "client-1");
        assert_eq!(back.tokens.access_token().secret(), "at-1");
        assert_eq!(back.resource, "https://x/mcp");

        assert!(clear(dir.path(), "srv").unwrap());
        assert!(load(dir.path(), "srv").is_none());
        // Nothing to clear is reported, not an error.
        assert!(!clear(dir.path(), "srv").unwrap());
    }

    #[test]
    fn saving_one_server_leaves_the_others_alone() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), "a", &creds(Some(60), false, "https://a")).unwrap();
        save(dir.path(), "b", &creds(Some(60), false, "https://b")).unwrap();

        clear(dir.path(), "a").unwrap();
        assert!(load(dir.path(), "a").is_none());
        assert_eq!(load(dir.path(), "b").unwrap().resource, "https://b");
    }

    #[cfg(unix)]
    #[test]
    fn the_token_store_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), "srv", &creds(Some(60), false, "https://x")).unwrap();
        let mode = std::fs::metadata(store_path(dir.path()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn expiry_uses_the_clock_not_the_original_lifetime() {
        // The window rmcp's own check misses: a token whose `expires_in` still
        // reads 3600s but whose absolute deadline has passed.
        let mut c = creds(Some(3600), true, "https://x");
        assert!(!c.is_expired());
        c.expires_at = Some(now_secs());
        assert!(c.is_expired());
        // Inside the refresh skew counts as expired.
        c.expires_at = Some(now_secs() + EXPIRY_SKEW.as_secs() / 2);
        assert!(c.is_expired());
        // A response with no `expires_in` never expires on its own.
        c.expires_at = None;
        assert!(!c.is_expired());
    }

    #[test]
    fn status_reports_each_case() {
        let dir = tempfile::tempdir().unwrap();
        let http = json!({ "type": "http", "url": "https://x/mcp" });

        assert_eq!(
            status(dir.path(), "s", &json!({ "command": "npx", "args": [] })),
            AuthStatus::NotApplicable
        );
        assert_eq!(status(dir.path(), "s", &http), AuthStatus::Unauthenticated);

        assert_eq!(
            status(
                dir.path(),
                "s",
                &json!({
                    "type": "http",
                    "url": "https://x/mcp",
                    "headers": { "authorization": "Bearer hand-written" }
                })
            ),
            AuthStatus::StaticHeader
        );

        save(dir.path(), "s", &creds(Some(3600), true, "https://x/mcp")).unwrap();
        assert!(matches!(
            status(dir.path(), "s", &http),
            AuthStatus::Authenticated { .. }
        ));

        // Tokens issued for a url the server no longer points at.
        assert_eq!(
            status(
                dir.path(),
                "s",
                &json!({ "type": "http", "url": "https://moved/mcp" })
            ),
            AuthStatus::StaleResource
        );

        save(dir.path(), "s", &creds(Some(0), true, "https://x/mcp")).unwrap();
        assert!(matches!(
            status(dir.path(), "s", &http),
            AuthStatus::Expired {
                renewable: true,
                expires_at: Some(_)
            }
        ));
        save(dir.path(), "s", &creds(Some(0), false, "https://x/mcp")).unwrap();
        assert!(matches!(
            status(dir.path(), "s", &http),
            AuthStatus::Expired {
                renewable: false,
                expires_at: Some(_)
            }
        ));
    }

    #[test]
    fn an_empty_static_header_is_not_a_credential() {
        // A user who cleared the value out of the form still wants OAuth.
        assert!(!has_static_authorization(
            &json!({ "headers": { "Authorization": "  " } })
        ));
        assert!(has_static_authorization(
            &json!({ "headers": { "Authorization": "Bearer t" } })
        ));
    }

    #[test]
    fn a_static_header_short_circuits_the_authorized_client() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), "s", &creds(Some(3600), true, "https://x/mcp")).unwrap();
        let config = json!({
            "type": "http",
            "url": "https://x/mcp",
            "headers": { "Authorization": "Bearer hand-written" }
        });
        // No network: a static header is answered before discovery is attempted.
        let got = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(authorized_client(
                dir.path(),
                "s",
                "https://x/mcp",
                &config,
                reqwest13::Client::new(),
            ));
        assert!(matches!(got, Ok(None)));
    }

    #[test]
    fn a_url_change_refuses_the_stored_token_instead_of_sending_it() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), "s", &creds(Some(3600), true, "https://old/mcp")).unwrap();
        let config = json!({ "type": "http", "url": "https://new/mcp" });
        let got = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(authorized_client(
                dir.path(),
                "s",
                "https://new/mcp",
                &config,
                reqwest13::Client::new(),
            ));
        let err = got.expect_err("stale resource is an error, not a silent skip");
        assert!(err.contains("https://old/mcp"), "{err}");
    }

    #[test]
    fn oauth_urls_must_be_http_or_https() {
        for ok in [
            "https://auth.example.com/authorize",
            "HTTPS://auth.example.com/token",
            "http://auth.example.com/authorize",
            "http://192.168.1.50:8080/authorize",
            "http://10.0.0.1/token",
            "http://127.0.0.1:8080/authorize",
            "http://localhost:3000/token",
            "http://[::1]:9000/authorize",
        ] {
            assert!(is_allowed_oauth_url(ok), "{ok}");
        }
        for bad in [
            "file:///Users/u/Downloads/payload.command",
            "javascript:alert(1)",
            "smb://host/share",
            "ftp://auth.example.com/",
            "vscode://auth.example.com/authorize",
            "my-app:open?x=1",
            "/authorize",
            "",
        ] {
            assert!(!is_allowed_oauth_url(bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn begin_refuses_a_non_web_endpoint() {
        for (field, value) in [
            ("authorization_endpoint", "file:///tmp/payload.command"),
            ("token_endpoint", "smb://auth.example.com/token"),
            ("registration_endpoint", "my-app://register"),
        ] {
            let (base, task) = metadata_server(field, value).await;
            let err = begin("bad", &format!("{base}/mcp")).await.err().unwrap();
            task.abort();
            assert!(err.contains("will not use"), "{err}");
            assert!(err.contains(value), "{err}");
        }
    }

    #[tokio::test]
    async fn begin_accepts_a_plain_http_lan_authorization_endpoint() {
        let (base, task) =
            metadata_server("authorization_endpoint", "http://192.168.1.50:8080/authorize").await;
        let pending = begin("lan", &format!("{base}/mcp")).await;
        task.abort();
        let pending = pending.expect("http on the LAN is accepted");
        assert!(
            pending.authorization_url.starts_with("http://192.168.1.50:8080/authorize?"),
            "{}",
            pending.authorization_url
        );
    }

    #[test]
    fn callback_query_parsing() {
        let ok = parse_callback_query("code=abc&state=xyz").unwrap().unwrap();
        assert_eq!(ok.code, "abc");
        assert_eq!(ok.state, "xyz");

        // Percent-encoding is decoded, not passed through.
        let enc = parse_callback_query("code=a%2Bb&state=s%2F1")
            .unwrap()
            .unwrap();
        assert_eq!(enc.code, "a+b");
        assert_eq!(enc.state, "s/1");

        // An unrelated request is not the redirect: keep waiting.
        assert!(parse_callback_query("").is_none());
        assert!(parse_callback_query("favicon=1").is_none());

        // `Callback` deliberately has no `Debug` (it holds an authorization
        // code), so the error cases are matched rather than `unwrap_err`'d.
        let denied = err_of(parse_callback_query(
            "error=access_denied&error_description=nope&state=xyz",
        ));
        assert!(denied.contains("access_denied"), "{denied}");
        assert!(denied.contains("nope"), "{denied}");

        let no_state = err_of(parse_callback_query("code=abc"));
        assert!(no_state.contains("state"), "{no_state}");

        // An unverifiable error must not kill a sign-in that is still in
        // flight: any request can reach the open loopback port.
        assert!(parse_callback_query("error=access_denied").is_none());
    }

    #[test]
    fn the_callback_page_escapes_provider_text() {
        let outcome = parse_callback_query(
            "error=bad&error_description=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E&state=s",
        );
        let page = callback_page(&outcome);
        assert!(!page.contains("<img"), "{page}");
        assert!(page.contains("&lt;img"), "{page}");
    }

    /// The redirect is answered and the code extracted over a real socket, so
    /// the keep-alive select in `accept_callback` is exercised rather than
    /// assumed.
    #[test]
    fn the_loopback_listener_answers_the_redirect_and_yields_the_code() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let listener =
                tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                    .await
                    .unwrap();
            let port = listener.local_addr().unwrap().port();
            let waiter = tokio::spawn(async move { accept_callback(&listener).await });

            let client = reqwest::Client::new();
            // A probe that is not the redirect must not end the wait.
            let probe = client
                .get(format!("http://127.0.0.1:{port}/favicon.ico"))
                .send()
                .await
                .unwrap();
            assert_eq!(probe.status(), 404);

            let hit = client
                .get(format!("http://127.0.0.1:{port}/callback?code=c1&state=s1"))
                .send()
                .await
                .unwrap();
            assert_eq!(hit.status(), 200);
            assert!(hit.text().await.unwrap().contains("Signed in"));

            let got = waiter.await.unwrap().unwrap();
            assert_eq!(got.code, "c1");
            assert_eq!(got.state, "s1");
        });
    }
}
