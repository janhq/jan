//! Translating-gateway support for the proxy.
//!
//! Jan's proxy accepts OpenAI chat/completions and, for OpenAI-compatible
//! upstreams, forwards verbatim. To also front providers with a different
//! native wire API (OpenAI `/v1/responses`, Google `generateContent`,
//! Anthropic `/v1/messages`), each such provider gets a converter that rewrites
//! the request and translates the response back to chat/completions.
//!
//! This module currently provides the shared primitive every converter needs:
//! an [`SseAccumulator`] that reassembles complete Server-Sent Events across
//! network chunk boundaries. The existing inline proxy parser splits each chunk
//! on lines and drops partial lines, which only survives because upstreams tend
//! to flush whole events; a real translator cannot rely on that.

/// One parsed Server-Sent Event.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SseEvent {
    /// The `event:` field value, empty when absent (chat/completions omits it;
    /// OpenAI `/responses` and Anthropic set it).
    pub event: String,
    /// Concatenated `data:` payload (multiple `data:` lines joined by `\n`),
    /// with sentinels like `[DONE]` preserved verbatim.
    pub data: String,
}

/// Accumulates raw response text and yields complete SSE events, buffering any
/// partial trailing event until its terminating blank line arrives in a later
/// chunk.
#[derive(Debug, Default)]
pub struct SseAccumulator {
    buf: String,
}

impl SseAccumulator {
    pub fn new() -> Self {
        Self { buf: String::new() }
    }

    /// Feed a chunk of the response body; returns every event completed by it.
    pub fn push(&mut self, chunk: &str) -> Vec<SseEvent> {
        // Normalize CRLF so boundary detection only has to look for "\n\n".
        self.buf.push_str(&chunk.replace("\r\n", "\n"));
        let mut events = Vec::new();
        while let Some(idx) = self.buf.find("\n\n") {
            let raw: String = self.buf.drain(..idx + 2).collect();
            if let Some(ev) = parse_event(&raw) {
                events.push(ev);
            }
        }
        events
    }

    /// Flush a final event that arrived without a terminating blank line (some
    /// servers omit it before closing the connection).
    pub fn finish(&mut self) -> Option<SseEvent> {
        let raw = std::mem::take(&mut self.buf);
        parse_event(&raw)
    }
}

fn parse_event(raw: &str) -> Option<SseEvent> {
    let mut ev = SseEvent::default();
    let mut data_lines: Vec<&str> = Vec::new();
    let mut has_field = false;
    for line in raw.lines() {
        // Blank lines separate events; lines starting with ':' are comments.
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
            has_field = true;
        } else if let Some(rest) = line.strip_prefix("event:") {
            ev.event = rest.strip_prefix(' ').unwrap_or(rest).to_string();
            has_field = true;
        }
        // `id:`, `retry:`, and unknown fields are irrelevant to translation.
    }
    if !has_field {
        return None;
    }
    ev.data = data_lines.join("\n");
    Some(ev)
}

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};
use std::collections::HashMap;

/// Translates an OpenAI chat/completions request to a provider's native wire
/// API and its response back. Implementors front a provider whose native API is
/// not chat/completions (OpenAI `/v1/responses`, Google `generateContent`,
/// Anthropic `/v1/messages`); the proxy selects one by `ProviderConfig.api_type`
/// and otherwise forwards verbatim.
/// How a provider engages its prompt cache. The gate that decides whether a
/// request carries an explicit cache key: `Implicit` providers (OpenAI, Google,
/// and every plain OpenAI-compatible endpoint) cache a stable prefix on their
/// own, so no key is emitted -- emitting an unknown one risks a strict endpoint
/// rejecting the whole request. `Explicit` providers (Anthropic) only cache when
/// the request marks a breakpoint, which `convert_request` places on the stable
/// system prefix and the tools.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheCapability {
    Implicit,
    Explicit,
}

pub trait UpstreamConverter: Send + Sync {
    /// Path suffix appended to the provider `base_url`. Derived from the request
    /// body because some APIs encode the model and action in the URL (Google:
    /// `/models/{model}:streamGenerateContent?alt=sse`).
    fn upstream_path(&self, body: &Value) -> String;

    /// Whether this provider needs an explicit cache breakpoint in the request.
    /// Defaults to `Implicit` so no converter accidentally emits a cache key a
    /// strict endpoint would reject; Anthropic overrides it.
    fn cache_capability(&self) -> CacheCapability {
        CacheCapability::Implicit
    }

    /// Authorization header for the upstream request. Defaults to OpenAI-style
    /// `Authorization: Bearer`; providers using a different scheme (Google:
    /// `x-goog-api-key`) override this.
    fn auth_header(&self, key: &str) -> (&'static str, String) {
        ("authorization", format!("Bearer {key}"))
    }

    /// Fixed headers the native API requires (Anthropic: `anthropic-version`).
    fn extra_headers(&self) -> Vec<(&'static str, &'static str)> {
        Vec::new()
    }

    /// Additional headers derived from a credential. Most providers need none;
    /// ChatGPT account OAuth needs the account id carried inside its JWT.
    fn credential_headers(&self, _key: &str) -> Vec<(&'static str, String)> {
        Vec::new()
    }

    /// Rewrite the inbound chat/completions body into the native request body.
    fn convert_request(&self, body: &Value) -> Value;

    /// Translate a non-streaming native response into a chat.completion object.
    fn convert_response(&self, upstream: &Value) -> Value;

    /// Translate one native SSE event into zero or more chat/completions SSE
    /// `data:` payloads (each a JSON chunk string, or the literal `[DONE]`).
    fn convert_stream_event(&self, event: &SseEvent, state: &mut StreamState) -> Vec<String>;
}

/// Select the converter for a provider's `api_type`. `None`, `"openai"`, and
/// unknown values keep the verbatim chat/completions passthrough. `oauth`
/// selects the Anthropic OAuth auth scheme (Bearer + beta header) when the
/// credential is an account access token instead of an API key.
pub fn converter_for(
    api_type: Option<&str>,
    oauth: bool,
) -> Option<Box<dyn UpstreamConverter>> {
    match api_type {
        Some("openai-responses") if oauth => {
            Some(Box::new(OpenAIResponsesConverter::new_oauth()))
        }
        Some("openai-responses") => Some(Box::new(OpenAIResponsesConverter::new())),
        Some("google") => Some(Box::new(GoogleGenerateContentConverter::new())),
        Some("anthropic") if oauth => Some(Box::new(AnthropicMessagesConverter::new_oauth())),
        Some("anthropic") => Some(Box::new(AnthropicMessagesConverter::new())),
        _ => None,
    }
}

/// Per-stream translation state threaded across `convert_stream_event` calls.
#[derive(Debug, Default)]
pub struct StreamState {
    pub id: String,
    pub model: String,
    pub created: i64,
    pub role_sent: bool,
    pub saw_tool_call: bool,
    /// native item/call id -> chat tool_calls array index.
    pub tool_index: HashMap<String, usize>,
    pub next_tool_index: usize,
    pub finished: bool,
    /// Prompt tokens captured early (Anthropic sends them in `message_start`).
    pub input_tokens: i64,
    /// Cache read/write tokens, also in `message_start`. Kept beside
    /// `input_tokens` so the terminal `message_delta` can fold them into the
    /// chat-shaped usage. `None` when the upstream has said nothing about
    /// caching so far, `Some(0)` when it reported a cold prefix: the console's
    /// cache readout alarms on that zero, so the two must not collapse here.
    pub cache_read_tokens: Option<i64>,
    pub cache_write_tokens: Option<i64>,
}

/// Fronts OpenAI's `/v1/responses` API, exposing it as chat/completions so the
/// proxy's OpenAI-SDK clients get reasoning summaries (`reasoning_content`)
/// without switching wire formats.
#[derive(Debug, Default, Clone, Copy)]
pub struct OpenAIResponsesConverter {
    oauth: bool,
}

impl OpenAIResponsesConverter {
    pub fn new() -> Self {
        Self { oauth: false }
    }

    pub fn new_oauth() -> Self {
        Self { oauth: true }
    }
}

fn chatgpt_account_id(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let claims: Value = serde_json::from_slice(&decoded).ok()?;
    claims
        .get("https://api.openai.com/auth")?
        .get("chatgpt_account_id")?
        .as_str()
        .map(str::to_string)
}

/// An image carried by an OpenAI `image_url` content part, in the two forms
/// every native API distinguishes: inline bytes, or a URL the provider fetches.
#[derive(Debug, PartialEq)]
enum ImageSource<'a> {
    Base64 { mime: &'a str, data: &'a str },
    Url(&'a str),
}

/// The images of a chat message `content`, in order. A malformed part is
/// skipped, the same way [`message_text`] skips any part it cannot read.
fn message_images(content: &Value) -> Vec<ImageSource<'_>> {
    let Value::Array(parts) = content else {
        return Vec::new();
    };
    parts
        .iter()
        .filter(|p| p.get("type").and_then(|t| t.as_str()) == Some("image_url"))
        .filter_map(|p| p.get("image_url")?.get("url")?.as_str())
        .filter_map(|url| match url.strip_prefix("data:") {
            Some(rest) => {
                let (mime, data) = rest.split_once(";base64,")?;
                (!mime.is_empty() && !data.is_empty()).then_some(ImageSource::Base64 { mime, data })
            }
            None => Some(ImageSource::Url(url)),
        })
        .collect()
}

/// A chat/completions `stop` as the list the native APIs take. OpenAI accepts
/// one string or an array of them; an empty string stops nothing, so it is
/// left out, and `None` means there is nothing to send.
fn stop_sequences(body: &Value) -> Option<Vec<String>> {
    let list: Vec<String> = match body.get("stop")? {
        Value::String(s) => vec![s.clone()],
        Value::Array(items) => items
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        _ => return None,
    };
    let list: Vec<String> = list.into_iter().filter(|s| !s.is_empty()).collect();
    (!list.is_empty()).then_some(list)
}

/// What a chat/completions `response_format` asks of the output.
enum OutputFormat<'a> {
    /// `{"type":"json_object"}`: any JSON object.
    JsonObject,
    /// `{"type":"json_schema","json_schema":{...}}`: JSON matching `schema`.
    JsonSchema {
        name: &'a str,
        schema: &'a Value,
        strict: Option<&'a Value>,
    },
}

/// Read `response_format`. `{"type":"text"}`, an absent field and a shape that
/// cannot be read all mean unconstrained output.
fn output_format(body: &Value) -> Option<OutputFormat<'_>> {
    let format = body.get("response_format")?;
    match format.get("type")?.as_str()? {
        "json_object" => Some(OutputFormat::JsonObject),
        "json_schema" => {
            let spec = format.get("json_schema")?;
            let schema = spec.get("schema")?;
            Some(OutputFormat::JsonSchema {
                name: spec
                    .get("name")
                    .and_then(|n| n.as_str())
                    .filter(|n| !n.is_empty())
                    .unwrap_or("response"),
                schema,
                strict: spec.get("strict").filter(|s| s.is_boolean()),
            })
        }
        _ => None,
    }
}

/// Extract plain text from a chat message `content` (string or content-part array).
fn message_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// A content-part array as Responses input items: the text first, then each
/// image. Responses takes a data URL and a remote URL in the same field.
fn responses_parts(content: &Value, images: Vec<ImageSource<'_>>) -> Vec<Value> {
    let text = message_text(content);
    let mut items = Vec::with_capacity(images.len() + 1);
    if !text.is_empty() {
        items.push(json!({"type": "input_text", "text": text}));
    }
    items.extend(images.into_iter().map(|image| {
        let url = match image {
            ImageSource::Base64 { mime, data } => format!("data:{mime};base64,{data}"),
            ImageSource::Url(url) => url.to_string(),
        };
        json!({"type": "input_image", "image_url": url})
    }));
    items
}

impl UpstreamConverter for OpenAIResponsesConverter {
    fn upstream_path(&self, _body: &Value) -> String {
        if self.oauth {
            "/codex/responses".to_string()
        } else {
            "/responses".to_string()
        }
    }

    fn credential_headers(&self, key: &str) -> Vec<(&'static str, String)> {
        if !self.oauth {
            return Vec::new();
        }
        let mut headers = vec![
            ("OpenAI-Beta", "responses=experimental".to_string()),
            ("originator", "jan".to_string()),
            ("User-Agent", concat!("jan/", env!("CARGO_PKG_VERSION")).to_string()),
        ];
        if let Some(account_id) = chatgpt_account_id(key) {
            headers.push(("chatgpt-account-id", account_id));
        }
        headers
    }

    fn convert_request(&self, body: &Value) -> Value {
        let mut out = json!({});
        if let Some(model) = body.get("model") {
            out["model"] = model.clone();
        }

        // Split system/developer messages into `instructions`; the rest become
        // `input` items (Responses accepts chat-shaped {role, content}).
        let mut instructions: Vec<String> = Vec::new();
        let mut input_items: Vec<Value> = Vec::new();
        if let Some(messages) = body.get("messages").and_then(|m| m.as_array()) {
            for msg in messages {
                let role = msg.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                let content = msg.get("content").cloned().unwrap_or(Value::Null);
                match role {
                    "system" | "developer" => instructions.push(message_text(&content)),
                    "tool" => {
                        // Chat tool result -> Responses function_call_output item.
                        // An output with images is the item-list form, which
                        // is where Responses reads a tool's media; a text-only
                        // one stays a string, as before.
                        let images = message_images(&content);
                        let output = if images.is_empty() {
                            json!(message_text(&content))
                        } else {
                            Value::Array(responses_parts(&content, images))
                        };
                        input_items.push(json!({
                            "type": "function_call_output",
                            "call_id": msg.get("tool_call_id").cloned().unwrap_or(Value::Null),
                            "output": output,
                        }));
                    }
                    "assistant" if msg.get("tool_calls").is_some() => {
                        if let Some(calls) = msg.get("tool_calls").and_then(|c| c.as_array()) {
                            for call in calls {
                                let func = call.get("function");
                                input_items.push(json!({
                                    "type": "function_call",
                                    "call_id": call.get("id").cloned().unwrap_or(Value::Null),
                                    "name": func.and_then(|f| f.get("name")).cloned().unwrap_or(Value::Null),
                                    "arguments": func.and_then(|f| f.get("arguments")).cloned().unwrap_or(Value::String(String::new())),
                                }));
                            }
                        }
                        let text = message_text(&content);
                        if !text.is_empty() {
                            input_items.push(json!({"role": "assistant", "content": text}));
                        }
                    }
                    _ => {
                        let images = message_images(&content);
                        let content = if images.is_empty() {
                            json!(message_text(&content))
                        } else {
                            Value::Array(responses_parts(&content, images))
                        };
                        input_items.push(json!({"role": role, "content": content}));
                    }
                }
            }
        }
        if !instructions.is_empty() {
            out["instructions"] = json!(instructions.join("\n\n"));
        }
        out["input"] = json!(input_items);

        for (src, dst) in [
            ("max_tokens", "max_output_tokens"),
            ("max_completion_tokens", "max_output_tokens"),
        ] {
            if let Some(v) = body.get(src) {
                out[dst] = v.clone();
            }
        }
        for key in ["temperature", "top_p", "stream"] {
            if let Some(v) = body.get(key) {
                out[key] = v.clone();
            }
        }

        if let Some(effort) = body.get("reasoning_effort").and_then(|e| e.as_str()) {
            out["reasoning"] = json!({"effort": effort, "summary": "auto"});
        }

        if let Some(tools) = body.get("tools").and_then(|t| t.as_array()) {
            let flattened: Vec<Value> = tools
                .iter()
                .filter_map(|t| {
                    let func = t.get("function")?;
                    Some(json!({
                        "type": "function",
                        "name": func.get("name").cloned().unwrap_or(Value::Null),
                        "description": func.get("description").cloned().unwrap_or(Value::Null),
                        "parameters": func.get("parameters").cloned().unwrap_or(json!({})),
                    }))
                })
                .collect();
            out["tools"] = json!(flattened);
        }
        if let Some(tc) = body.get("tool_choice") {
            out["tool_choice"] = tc.clone();
        }

        if self.oauth {
            out["store"] = json!(false);
            out["include"] = json!(["reasoning.encrypted_content"]);
            out["text"] = json!({"verbosity": "low"});
            out.as_object_mut().unwrap().remove("max_output_tokens");
        }
        // Responses moved `response_format` into `text.format` and flattened
        // the schema's wrapper. Merged into `text`, which may already carry
        // the OAuth verbosity. Responses has no stop sequences, so `stop` has
        // nowhere to go here.
        if let Some(format) = output_format(body) {
            let format = match format {
                OutputFormat::JsonObject => json!({"type": "json_object"}),
                OutputFormat::JsonSchema {
                    name,
                    schema,
                    strict,
                } => {
                    let mut f = json!({"type": "json_schema", "name": name, "schema": schema});
                    if let Some(strict) = strict {
                        f["strict"] = strict.clone();
                    }
                    f
                }
            };
            if !out.get("text").is_some_and(Value::is_object) {
                out["text"] = json!({});
            }
            out["text"]["format"] = format;
        }
        out
    }

    fn convert_response(&self, upstream: &Value) -> Value {
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut tool_calls: Vec<Value> = Vec::new();

        if let Some(output) = upstream.get("output").and_then(|o| o.as_array()) {
            for item in output {
                match item.get("type").and_then(|t| t.as_str()) {
                    Some("message") => {
                        if let Some(parts) = item.get("content").and_then(|c| c.as_array()) {
                            for part in parts {
                                if let Some(t) = part.get("text").and_then(|t| t.as_str()) {
                                    content.push_str(t);
                                }
                            }
                        }
                    }
                    Some("reasoning") => {
                        if let Some(parts) = item.get("summary").and_then(|s| s.as_array()) {
                            for part in parts {
                                if let Some(t) = part.get("text").and_then(|t| t.as_str()) {
                                    reasoning.push_str(t);
                                }
                            }
                        }
                    }
                    Some("function_call") => {
                        tool_calls.push(json!({
                            "id": item.get("call_id").cloned().unwrap_or(Value::Null),
                            "type": "function",
                            "function": {
                                "name": item.get("name").cloned().unwrap_or(Value::Null),
                                "arguments": item.get("arguments").cloned().unwrap_or(Value::String(String::new())),
                            }
                        }));
                    }
                    _ => {}
                }
            }
        }

        let mut message = json!({"role": "assistant"});
        message["content"] = if content.is_empty() && !tool_calls.is_empty() {
            Value::Null
        } else {
            json!(content)
        };
        if !reasoning.is_empty() {
            message["reasoning_content"] = json!(reasoning);
        }
        let finish_reason = if !tool_calls.is_empty() {
            message["tool_calls"] = json!(tool_calls);
            "tool_calls"
        } else {
            "stop"
        };

        json!({
            "id": upstream.get("id").cloned().unwrap_or_else(|| json!("chatcmpl-proxy")),
            "object": "chat.completion",
            "created": upstream.get("created_at").cloned().unwrap_or_else(|| json!(0)),
            "model": upstream.get("model").cloned().unwrap_or(Value::Null),
            "choices": [{
                "index": 0,
                "message": message,
                "finish_reason": finish_reason,
            }],
            "usage": convert_usage(upstream.get("usage")),
        })
    }

    fn convert_stream_event(&self, event: &SseEvent, state: &mut StreamState) -> Vec<String> {
        if event.data == "[DONE]" || state.finished {
            return Vec::new();
        }
        let data: Value = match serde_json::from_str(&event.data) {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        };
        let kind = if event.event.is_empty() {
            data.get("type").and_then(|t| t.as_str()).unwrap_or("")
        } else {
            event.event.as_str()
        };

        let mut out: Vec<String> = Vec::new();
        match kind {
            "response.created" | "response.in_progress" => {
                if let Some(resp) = data.get("response") {
                    if let Some(id) = resp.get("id").and_then(|v| v.as_str()) {
                        state.id = id.to_string();
                    }
                    if let Some(model) = resp.get("model").and_then(|v| v.as_str()) {
                        state.model = model.to_string();
                    }
                    if let Some(created) = resp.get("created_at").and_then(|v| v.as_i64()) {
                        state.created = created;
                    }
                }
            }
            "response.output_text.delta" => {
                if let Some(text) = data.get("delta").and_then(|d| d.as_str()) {
                    push_role_chunk(state, &mut out);
                    out.push(chunk_str(state, json!({"content": text}), None));
                }
            }
            "response.reasoning_summary_text.delta" => {
                if let Some(text) = data.get("delta").and_then(|d| d.as_str()) {
                    push_role_chunk(state, &mut out);
                    out.push(chunk_str(state, json!({"reasoning_content": text}), None));
                }
            }
            "response.output_item.added" => {
                if let Some(item) = data.get("item") {
                    if item.get("type").and_then(|t| t.as_str()) == Some("function_call") {
                        let key = item
                            .get("id")
                            .and_then(|v| v.as_str())
                            .or_else(|| item.get("call_id").and_then(|v| v.as_str()))
                            .unwrap_or("")
                            .to_string();
                        let idx = state.next_tool_index;
                        state.next_tool_index += 1;
                        state.tool_index.insert(key, idx);
                        state.saw_tool_call = true;
                        push_role_chunk(state, &mut out);
                        out.push(chunk_str(
                            state,
                            json!({"tool_calls": [{
                                "index": idx,
                                "id": item.get("call_id").cloned().unwrap_or(Value::Null),
                                "type": "function",
                                "function": {
                                    "name": item.get("name").cloned().unwrap_or(Value::Null),
                                    "arguments": "",
                                }
                            }]}),
                            None,
                        ));
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                let key = data
                    .get("item_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if let Some(delta) = data.get("delta").and_then(|d| d.as_str()) {
                    let idx = *state.tool_index.get(&key).unwrap_or(&0);
                    out.push(chunk_str(
                        state,
                        json!({"tool_calls": [{
                            "index": idx,
                            "function": {"arguments": delta}
                        }]}),
                        None,
                    ));
                }
            }
            "response.completed" | "response.incomplete" => {
                let finish = if state.saw_tool_call { "tool_calls" } else { "stop" };
                let usage = data
                    .get("response")
                    .and_then(|r| r.get("usage"))
                    .map(|u| convert_usage(Some(u)))
                    .filter(|u| !u.is_null());
                out.push(chunk_str_with_usage(state, json!({}), Some(finish), usage.as_ref()));
                out.push("[DONE]".to_string());
                state.finished = true;
            }
            "response.failed" | "error" => {
                let message = data
                    .get("response")
                    .and_then(|r| r.get("error"))
                    .or_else(|| data.get("error"))
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("upstream error");
                out.push(json!({"error": {"message": message}}).to_string());
                out.push("[DONE]".to_string());
                state.finished = true;
            }
            _ => {}
        }
        out
    }
}

/// Fronts Google's Gemini `generateContent` API. The model and action are
/// encoded in the URL and streaming uses `?alt=sse`; auth is `x-goog-api-key`.
/// The registered provider `base_url` must include the API version, e.g.
/// `https://generativelanguage.googleapis.com/v1beta`.
#[derive(Debug, Default, Clone, Copy)]
pub struct GoogleGenerateContentConverter;

impl GoogleGenerateContentConverter {
    pub fn new() -> Self {
        Self
    }
}

/// Map a Gemini `finishReason` to a chat/completions `finish_reason`.
fn map_gemini_finish(reason: &str, saw_tool: bool) -> &'static str {
    if saw_tool {
        return "tool_calls";
    }
    match reason {
        "MAX_TOKENS" => "length",
        "SAFETY" | "RECITATION" | "PROHIBITED_CONTENT" | "BLOCKLIST" => "content_filter",
        _ => "stop",
    }
}

/// Map Gemini `usageMetadata` to chat/completions usage.
fn convert_gemini_usage(usage: Option<&Value>) -> Value {
    let Some(u) = usage else {
        return Value::Null;
    };
    let prompt = u.get("promptTokenCount").and_then(|v| v.as_i64()).unwrap_or(0);
    let candidates = u
        .get("candidatesTokenCount")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let thoughts = u.get("thoughtsTokenCount").and_then(|v| v.as_i64()).unwrap_or(0);
    let completion = candidates + thoughts;
    let total = u
        .get("totalTokenCount")
        .and_then(|v| v.as_i64())
        .unwrap_or(prompt + completion);
    json!({
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": total,
    })
}

/// Whether the requested model reads media nested in `functionResponse.parts`,
/// which Gemini added with its 3 series. The name is the only signal the
/// converter has, so an unrecognized name gets the sibling-part form that
/// every Gemini model accepts.
fn gemini_reads_function_response_parts(body: &Value) -> bool {
    let Some(model) = body.get("model").and_then(|m| m.as_str()) else {
        return false;
    };
    let name = model.rsplit('/').next().unwrap_or(model);
    name.strip_prefix("gemini-")
        .and_then(|rest| rest.split(['.', '-']).next())
        .and_then(|major| major.parse::<u32>().ok())
        .is_some_and(|major| major >= 3)
}

impl UpstreamConverter for GoogleGenerateContentConverter {
    fn upstream_path(&self, body: &Value) -> String {
        let model = body.get("model").and_then(|m| m.as_str()).unwrap_or("");
        let streaming = body.get("stream").and_then(|s| s.as_bool()).unwrap_or(false);
        if streaming {
            format!("/models/{model}:streamGenerateContent?alt=sse")
        } else {
            format!("/models/{model}:generateContent")
        }
    }

    fn auth_header(&self, key: &str) -> (&'static str, String) {
        ("x-goog-api-key", key.to_string())
    }

    fn convert_request(&self, body: &Value) -> Value {
        // tool_call_id -> function name, so tool results become functionResponse
        // parts (Gemini keys them by name, not call id).
        let mut call_names: HashMap<String, String> = HashMap::new();
        if let Some(messages) = body.get("messages").and_then(|m| m.as_array()) {
            for msg in messages {
                if let Some(calls) = msg.get("tool_calls").and_then(|c| c.as_array()) {
                    for call in calls {
                        if let (Some(id), Some(name)) = (
                            call.get("id").and_then(|v| v.as_str()),
                            call.get("function").and_then(|f| f.get("name")).and_then(|n| n.as_str()),
                        ) {
                            call_names.insert(id.to_string(), name.to_string());
                        }
                    }
                }
            }
        }

        let mut contents: Vec<Value> = Vec::new();
        let mut system_parts: Vec<Value> = Vec::new();
        if let Some(messages) = body.get("messages").and_then(|m| m.as_array()) {
            for msg in messages {
                let role = msg.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                let content = msg.get("content").cloned().unwrap_or(Value::Null);
                match role {
                    "system" | "developer" => {
                        system_parts.push(json!({"text": message_text(&content)}));
                    }
                    "assistant" => {
                        let mut parts: Vec<Value> = Vec::new();
                        let text = message_text(&content);
                        if !text.is_empty() {
                            parts.push(json!({"text": text}));
                        }
                        if let Some(calls) = msg.get("tool_calls").and_then(|c| c.as_array()) {
                            for call in calls {
                                let func = call.get("function");
                                let name = func.and_then(|f| f.get("name")).cloned().unwrap_or(Value::Null);
                                let args_str = func
                                    .and_then(|f| f.get("arguments"))
                                    .and_then(|a| a.as_str())
                                    .unwrap_or("{}");
                                let args: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                                parts.push(json!({"functionCall": {"name": name, "args": args}}));
                            }
                        }
                        if !parts.is_empty() {
                            contents.push(json!({"role": "model", "parts": parts}));
                        }
                    }
                    "tool" => {
                        let call_id = msg.get("tool_call_id").and_then(|v| v.as_str()).unwrap_or("");
                        let name = call_names.get(call_id).cloned().unwrap_or_else(|| call_id.to_string());
                        let text = message_text(&content);
                        // Gemini requires the functionResponse `response` to be an object.
                        let response: Value = serde_json::from_str(&text)
                            .ok()
                            .filter(|v: &Value| v.is_object())
                            .unwrap_or_else(|| json!({"result": text}));
                        let mut function_response = json!({"name": name, "response": response});
                        let mut parts: Vec<Value> = Vec::new();
                        // `functionResponse.parts` takes inline bytes only, and
                        // only Gemini 3+ reads it. Earlier models get the image
                        // as a sibling part of the same turn instead, which is
                        // the form they accept.
                        let images: Vec<Value> = message_images(&content)
                            .into_iter()
                            .filter_map(|image| match image {
                                ImageSource::Base64 { mime, data } => {
                                    Some(json!({"inlineData": {"mimeType": mime, "data": data}}))
                                }
                                ImageSource::Url(_) => None,
                            })
                            .collect();
                        let nested = gemini_reads_function_response_parts(body);
                        if nested && !images.is_empty() {
                            function_response["parts"] = Value::Array(images.clone());
                        }
                        parts.push(json!({"functionResponse": function_response}));
                        if !nested {
                            parts.extend(images);
                        }
                        contents.push(json!({"role": "user", "parts": parts}));
                    }
                    _ => {
                        let mut parts: Vec<Value> = Vec::new();
                        let text = message_text(&content);
                        let images = message_images(&content);
                        if !text.is_empty() || images.is_empty() {
                            parts.push(json!({"text": text}));
                        }
                        parts.extend(images.into_iter().map(|image| match image {
                            ImageSource::Base64 { mime, data } => {
                                json!({"inlineData": {"mimeType": mime, "data": data}})
                            }
                            // A URL carries no MIME type; Gemini requires one,
                            // and JPEG is the common default for photos.
                            ImageSource::Url(url) => json!({"fileData": {
                                "mimeType": "image/jpeg", "fileUri": url,
                            }}),
                        }));
                        contents.push(json!({"role": "user", "parts": parts}));
                    }
                }
            }
        }

        let mut out = json!({"contents": contents});
        if !system_parts.is_empty() {
            out["systemInstruction"] = json!({"parts": system_parts});
        }

        let mut gen_config = json!({});
        if let Some(v) = body.get("temperature") {
            gen_config["temperature"] = v.clone();
        }
        if let Some(v) = body.get("top_p") {
            gen_config["topP"] = v.clone();
        }
        if let Some(v) = body.get("max_tokens").or_else(|| body.get("max_completion_tokens")) {
            gen_config["maxOutputTokens"] = v.clone();
        }
        if body.get("reasoning_effort").and_then(|e| e.as_str()).is_some() {
            gen_config["thinkingConfig"] = json!({"thinkingBudget": -1, "includeThoughts": true});
        }
        if let Some(stops) = stop_sequences(body) {
            gen_config["stopSequences"] = json!(stops);
        }
        // `responseJsonSchema` takes JSON Schema as written, unlike
        // `responseSchema`, which wants Gemini's OpenAPI subset.
        match output_format(body) {
            Some(OutputFormat::JsonObject) => {
                gen_config["responseMimeType"] = json!("application/json");
            }
            Some(OutputFormat::JsonSchema { schema, .. }) => {
                gen_config["responseMimeType"] = json!("application/json");
                gen_config["responseJsonSchema"] = schema.clone();
            }
            None => {}
        }
        if gen_config.as_object().is_some_and(|o| !o.is_empty()) {
            out["generationConfig"] = gen_config;
        }

        if let Some(tools) = body.get("tools").and_then(|t| t.as_array()) {
            let decls: Vec<Value> = tools
                .iter()
                .filter_map(|t| {
                    let func = t.get("function")?;
                    Some(json!({
                        "name": func.get("name").cloned().unwrap_or(Value::Null),
                        "description": func.get("description").cloned().unwrap_or(Value::Null),
                        "parameters": func.get("parameters").cloned().unwrap_or(json!({})),
                    }))
                })
                .collect();
            if !decls.is_empty() {
                out["tools"] = json!([{"functionDeclarations": decls}]);
            }
        }
        if let Some(mode) = body.get("tool_choice").and_then(|c| c.as_str()) {
            let g_mode = match mode {
                "none" => "NONE",
                "required" => "ANY",
                _ => "AUTO",
            };
            out["toolConfig"] = json!({"functionCallingConfig": {"mode": g_mode}});
        }

        out
    }

    fn convert_response(&self, upstream: &Value) -> Value {
        let candidate = upstream
            .get("candidates")
            .and_then(|c| c.as_array())
            .and_then(|c| c.first());
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut tool_calls: Vec<Value> = Vec::new();

        if let Some(parts) = candidate
            .and_then(|c| c.get("content"))
            .and_then(|c| c.get("parts"))
            .and_then(|p| p.as_array())
        {
            for part in parts {
                if let Some(fc) = part.get("functionCall") {
                    let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                    tool_calls.push(json!({
                        "id": format!("call_{}", tool_calls.len()),
                        "type": "function",
                        "function": {
                            "name": fc.get("name").cloned().unwrap_or(Value::Null),
                            "arguments": serde_json::to_string(&args).unwrap_or_default(),
                        }
                    }));
                } else if let Some(text) = part.get("text").and_then(|t| t.as_str()) {
                    if part.get("thought").and_then(|t| t.as_bool()).unwrap_or(false) {
                        reasoning.push_str(text);
                    } else {
                        content.push_str(text);
                    }
                }
            }
        }

        let mut message = json!({"role": "assistant"});
        message["content"] = if content.is_empty() && !tool_calls.is_empty() {
            Value::Null
        } else {
            json!(content)
        };
        if !reasoning.is_empty() {
            message["reasoning_content"] = json!(reasoning);
        }
        let saw_tool = !tool_calls.is_empty();
        if saw_tool {
            message["tool_calls"] = json!(tool_calls);
        }
        let finish_reason = map_gemini_finish(
            candidate
                .and_then(|c| c.get("finishReason"))
                .and_then(|r| r.as_str())
                .unwrap_or("STOP"),
            saw_tool,
        );

        json!({
            "id": upstream.get("responseId").cloned().unwrap_or_else(|| json!("chatcmpl-proxy")),
            "object": "chat.completion",
            "created": 0,
            "model": upstream.get("modelVersion").cloned().unwrap_or(Value::Null),
            "choices": [{
                "index": 0,
                "message": message,
                "finish_reason": finish_reason,
            }],
            "usage": convert_gemini_usage(upstream.get("usageMetadata")),
        })
    }

    fn convert_stream_event(&self, event: &SseEvent, state: &mut StreamState) -> Vec<String> {
        if event.data == "[DONE]" || state.finished {
            return Vec::new();
        }
        let data: Value = match serde_json::from_str(&event.data) {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        };
        if let Some(model) = data.get("modelVersion").and_then(|v| v.as_str()) {
            if state.model.is_empty() {
                state.model = model.to_string();
            }
        }
        if let Some(id) = data.get("responseId").and_then(|v| v.as_str()) {
            if state.id.is_empty() {
                state.id = id.to_string();
            }
        }

        let mut out: Vec<String> = Vec::new();
        let candidate = data
            .get("candidates")
            .and_then(|c| c.as_array())
            .and_then(|c| c.first());

        if let Some(parts) = candidate
            .and_then(|c| c.get("content"))
            .and_then(|c| c.get("parts"))
            .and_then(|p| p.as_array())
        {
            for part in parts {
                if let Some(fc) = part.get("functionCall") {
                    let idx = state.next_tool_index;
                    state.next_tool_index += 1;
                    state.saw_tool_call = true;
                    push_role_chunk(state, &mut out);
                    let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                    out.push(chunk_str(
                        state,
                        json!({"tool_calls": [{
                            "index": idx,
                            "id": format!("call_{idx}"),
                            "type": "function",
                            "function": {
                                "name": fc.get("name").cloned().unwrap_or(Value::Null),
                                "arguments": serde_json::to_string(&args).unwrap_or_default(),
                            }
                        }]}),
                        None,
                    ));
                } else if let Some(text) = part.get("text").and_then(|t| t.as_str()) {
                    push_role_chunk(state, &mut out);
                    let key = if part.get("thought").and_then(|t| t.as_bool()).unwrap_or(false) {
                        "reasoning_content"
                    } else {
                        "content"
                    };
                    out.push(chunk_str(state, json!({ key: text }), None));
                }
            }
        }

        if let Some(reason) = candidate.and_then(|c| c.get("finishReason")).and_then(|r| r.as_str()) {
            let finish = map_gemini_finish(reason, state.saw_tool_call);
            let usage = data
                .get("usageMetadata")
                .map(|u| convert_gemini_usage(Some(u)))
                .filter(|u| !u.is_null());
            out.push(chunk_str_with_usage(state, json!({}), Some(finish), usage.as_ref()));
            out.push("[DONE]".to_string());
            state.finished = true;
        }
        out
    }
}

/// Anthropic requires a `max_tokens`; chat/completions may omit it.
const ANTHROPIC_DEFAULT_MAX_TOKENS: i64 = 4096;

/// Rough lower bound, in characters, on a prefix Anthropic will actually cache
/// (~1024 tokens at 4 chars/token, matching the `estimate_token_count`
/// heuristic used elsewhere). A `cache_control` breakpoint on a block smaller
/// than this is a no-op Anthropic ignores, so the converter skips it -- which
/// also avoids marking the small volatile block promoted to index 0 on a bare
/// child run that has no stable prompt.
const ANTHROPIC_MIN_CACHEABLE_CHARS: usize = 4096;

/// Fronts Anthropic's `/v1/messages` API. Auth is `x-api-key` plus a fixed
/// `anthropic-version` header. The registered provider `base_url` should include
/// the version prefix, e.g. `https://api.anthropic.com/v1`.
#[derive(Debug, Default, Clone, Copy)]
pub struct AnthropicMessagesConverter {
    /// `true` when the credential is an OAuth access token (Account login)
    /// rather than a standard `sk-ant-` API key. Anthropic authenticates an
    /// OAuth token as `Authorization: Bearer` plus the `anthropic-beta` oauth
    /// header; a plain API key goes as `x-api-key`. Defaults to the API-key
    /// scheme, matching the pre-account behaviour.
    oauth: bool,
}

impl AnthropicMessagesConverter {
    pub fn new() -> Self {
        Self { oauth: false }
    }

    pub fn new_oauth() -> Self {
        Self { oauth: true }
    }

    /// Build the `system` field. `Implicit` keeps the joined-string form.
    /// `Explicit` emits an array of text blocks and marks the stable prompt with
    /// a cache breakpoint. The stable prompt is the first system block, except
    /// when an OAuth billing header occupies index 0 -- the agent keeps its long
    /// byte-stable prompt in that first non-header block, while the volatile
    /// per-turn block and any compaction summary follow and are left uncached.
    ///
    /// The `Implicit` guard is defensive only: `AnthropicMessagesConverter`
    /// always reports `Explicit`. It exists so the marker never escapes if a
    /// future converter reuses this helper -- there is no runtime toggle.
    fn system_value(&self, blocks: Vec<String>) -> Value {
        if self.cache_capability() != CacheCapability::Explicit {
            return json!(blocks.join("\n\n"));
        }
        let stable_idx = usize::from(self.oauth && blocks.len() > 1);
        // Only breakpoint a block large enough for Anthropic to cache. When the
        // agent has no stable prompt (a bare child run), the small volatile
        // block is promoted to index 0; marking it would buy a cache *write*
        // every turn at the 1.25x rate with a near-zero hit rate, so skip it.
        let breakpoint = blocks
            .get(stable_idx)
            .is_some_and(|b| b.len() >= ANTHROPIC_MIN_CACHEABLE_CHARS);
        let arr: Vec<Value> = blocks
            .into_iter()
            .enumerate()
            .map(|(i, text)| {
                let mut block = json!({ "type": "text", "text": text });
                if breakpoint && i == stable_idx {
                    block["cache_control"] = json!({ "type": "ephemeral" });
                }
                block
            })
            .collect();
        json!(arr)
    }
}


fn map_anthropic_finish(reason: &str, saw_tool: bool) -> &'static str {
    if saw_tool {
        return "tool_calls";
    }
    match reason {
        "max_tokens" => "length",
        "tool_use" => "tool_calls",
        "refusal" => "content_filter",
        _ => "stop",
    }
}

fn anthropic_usage(
    input_tokens: i64,
    cache_read: Option<i64>,
    cache_write: Option<i64>,
    output_tokens: i64,
) -> Value {
    // Anthropic's `input_tokens` excludes both cache figures, whereas
    // chat/completions `prompt_tokens` includes them (genai normalises the same
    // way). Without this the prompt count silently shrinks by the cached prefix
    // the moment caching is enabled, and the cache read/write never reach
    // `Usage`. Emitted in the chat shape `Usage::from_completion` already reads.
    //
    // Emission is keyed on the upstream *having reported* the counter, not on it
    // being non-zero: `cache_read_input_tokens: 0` is a cold prefix -- the state
    // the console's cache readout draws in red -- and folding it into the same
    // "no field" branch as a provider that never mentions caching is what made
    // that alarm invisible. A response with no cache fields still emits none, so
    // a no-cache provider stays byte-identical to before.
    let prompt = input_tokens + cache_read.unwrap_or(0) + cache_write.unwrap_or(0);
    let mut usage = json!({
        "prompt_tokens": prompt,
        "completion_tokens": output_tokens,
        "total_tokens": prompt + output_tokens,
    });
    if let Some(read) = cache_read {
        usage["prompt_tokens_details"] = json!({ "cached_tokens": read });
    }
    if let Some(write) = cache_write {
        usage["cache_creation_input_tokens"] = json!(write);
    }
    usage
}

/// Read Anthropic's two cache counters from a `usage` object (`message_start`
/// for the stream, the top-level `usage` for a non-stream response). `None` when
/// the field is absent -- keep that apart from a reported `0`, which the
/// readout needs to tell a cold prefix from a silent provider. A negative count
/// is not a report, so it reads as absent and leaves the prompt sum untouched.
fn anthropic_cache_tokens(usage: Option<&Value>) -> (Option<i64>, Option<i64>) {
    let counter = |key: &str| {
        usage
            .and_then(|u| u.get(key))
            .and_then(|v| v.as_i64())
            .filter(|v| *v >= 0)
    };
    (
        counter("cache_read_input_tokens"),
        counter("cache_creation_input_tokens"),
    )
}

/// A content-part array as Anthropic blocks: the text first, then each image.
fn anthropic_blocks(content: &Value, images: Vec<ImageSource<'_>>) -> Vec<Value> {
    let text = message_text(content);
    let mut blocks = Vec::with_capacity(images.len() + 1);
    if !text.is_empty() {
        blocks.push(json!({"type": "text", "text": text}));
    }
    blocks.extend(images.into_iter().map(|image| match image {
        ImageSource::Base64 { mime, data } => json!({
            "type": "image",
            "source": {"type": "base64", "media_type": mime, "data": data},
        }),
        ImageSource::Url(url) => json!({
            "type": "image",
            "source": {"type": "url", "url": url},
        }),
    }));
    blocks
}

/// Append `blocks` to the last message when it shares `role`, else start a new
/// one. Anthropic rejects consecutive same-role messages, so tool results and
/// adjacent turns must be merged.
fn push_merged(messages: &mut Vec<Value>, role: &str, blocks: Vec<Value>) {
    if blocks.is_empty() {
        return;
    }
    if let Some(last) = messages.last_mut() {
        if last.get("role").and_then(|r| r.as_str()) == Some(role) {
            if let Some(arr) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                arr.extend(blocks);
                return;
            }
        }
    }
    messages.push(json!({"role": role, "content": blocks}));
}

impl UpstreamConverter for AnthropicMessagesConverter {
    fn upstream_path(&self, _body: &Value) -> String {
        // An OAuth `sk-ant-oat01` token is billed against the Claude Code /
        // subscription quota only when the request hits the Code endpoint with
        // the `?beta=true` suffix (mirrors the Claude Code CLI and 9router).
        // Without it the token is throttled by the shared API rate limit (429).
        if self.oauth {
            "/messages?beta=true".to_string()
        } else {
            "/messages".to_string()
        }
    }

    fn cache_capability(&self) -> CacheCapability {
        CacheCapability::Explicit
    }

    fn auth_header(&self, key: &str) -> (&'static str, String) {
        if self.oauth {
            ("authorization", format!("Bearer {key}"))
        } else {
            ("x-api-key", key.to_string())
        }
    }

    fn extra_headers(&self) -> Vec<(&'static str, &'static str)> {
        let mut headers = vec![("anthropic-version", "2023-06-01")];
        if self.oauth {
            // The `claude-code` beta marks the request as Claude Code traffic,
            // which is what routes an OAuth token to its Code/subscription
            // quota. The set mirrors the Claude Code CLI (and 9router).
            headers.push((
                "anthropic-beta",
                "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,structured-outputs-2025-12-15,fast-mode-2026-02-01,redact-thinking-2026-02-12,token-efficient-tools-2026-03-28",
            ));
            headers.push(("anthropic-dangerous-direct-browser-access", "true"));
            headers.push(("user-agent", "claude-cli/2.1.92 (external, sdk-cli)"));
            headers.push(("x-app", "cli"));
        }
        headers
    }


    fn convert_request(&self, body: &Value) -> Value {
        let mut out = json!({});
        if let Some(model) = body.get("model") {
            out["model"] = model.clone();
        }
        let max_tokens = body
            .get("max_tokens")
            .or_else(|| body.get("max_completion_tokens"))
            .and_then(|v| v.as_i64())
            .unwrap_or(ANTHROPIC_DEFAULT_MAX_TOKENS);
        out["max_tokens"] = json!(max_tokens);
        for key in ["temperature", "top_p", "stream"] {
            if let Some(v) = body.get(key) {
                out[key] = v.clone();
            }
        }
        // Anthropic rejects the whole request over a stop sequence that is
        // only whitespace (a common `"\n"`), so those are left out rather than
        // turning a working request into a 400.
        if let Some(stops) = stop_sequences(body) {
            let stops: Vec<String> = stops.into_iter().filter(|s| !s.trim().is_empty()).collect();
            if !stops.is_empty() {
                out["stop_sequences"] = json!(stops);
            }
        }

        let mut system: Vec<String> = Vec::new();
        if self.oauth {
            // Anthropic gates heavy-model quota (sonnet/opus) behind this
            // billing marker on the /v1/messages body when the request is an
            // OAuth account token. The Claude Code CLI injects it as the first
            // system block on every request; without it an OAuth token is
            // throttled to the lightweight models (429 on sonnet) regardless
            // of the account's real plan. Mirrors the CLI's
            // `cc_version`/`cc_entrypoint` pair so Jan's subscription is billed
            // against the same quota the user's `claude` CLI uses.
            system.push("x-anthropic-billing-header: cc_version=2.1.92; cc_entrypoint=sdk-cli;".to_string());
        }
        let mut messages: Vec<Value> = Vec::new();
        if let Some(msgs) = body.get("messages").and_then(|m| m.as_array()) {
            for msg in msgs {
                let role = msg.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                let content = msg.get("content").cloned().unwrap_or(Value::Null);
                match role {
                    "system" | "developer" => system.push(message_text(&content)),
                    "assistant" => {
                        let mut blocks: Vec<Value> = Vec::new();
                        let text = message_text(&content);
                        if !text.is_empty() {
                            blocks.push(json!({"type": "text", "text": text}));
                        }
                        if let Some(calls) = msg.get("tool_calls").and_then(|c| c.as_array()) {
                            for call in calls {
                                let func = call.get("function");
                                let args_str = func
                                    .and_then(|f| f.get("arguments"))
                                    .and_then(|a| a.as_str())
                                    .unwrap_or("{}");
                                let input: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                                blocks.push(json!({
                                    "type": "tool_use",
                                    "id": call.get("id").cloned().unwrap_or(Value::Null),
                                    "name": func.and_then(|f| f.get("name")).cloned().unwrap_or(Value::Null),
                                    "input": input,
                                }));
                            }
                        }
                        push_merged(&mut messages, "assistant", blocks);
                    }
                    "tool" => {
                        // A result with images uses the block-list form of
                        // `tool_result.content`, which is where Anthropic reads
                        // a tool's media; a text-only one stays a string.
                        let images = message_images(&content);
                        let result = if images.is_empty() {
                            json!(message_text(&content))
                        } else {
                            Value::Array(anthropic_blocks(&content, images))
                        };
                        push_merged(
                            &mut messages,
                            "user",
                            vec![json!({
                                "type": "tool_result",
                                "tool_use_id": msg.get("tool_call_id").cloned().unwrap_or(Value::Null),
                                "content": result,
                            })],
                        );
                    }
                    _ => {
                        let images = message_images(&content);
                        let blocks = if images.is_empty() {
                            vec![json!({"type": "text", "text": message_text(&content)})]
                        } else {
                            anthropic_blocks(&content, images)
                        };
                        push_merged(&mut messages, "user", blocks);
                    }
                }
            }
        }
        // A rolling breakpoint on the final block caches the conversation so
        // far, so the next turn reads it back instead of paying for it again.
        // Anthropic looks back from each breakpoint for the longest cached
        // prefix, so one marker at the end is enough: earlier turns need none.
        // With the system and last-tool markers that is three of the four
        // Anthropic allows per request.
        if self.cache_capability() == CacheCapability::Explicit {
            if let Some(block) = messages
                .last_mut()
                .and_then(|m| m.get_mut("content"))
                .and_then(|c| c.as_array_mut())
                .and_then(|blocks| blocks.last_mut())
            {
                block["cache_control"] = json!({ "type": "ephemeral" });
            }
        }
        out["messages"] = json!(messages);
        if !system.is_empty() {
            out["system"] = self.system_value(system);
        }

        if let Some(tools) = body.get("tools").and_then(|t| t.as_array()) {
            let mut mapped: Vec<Value> = tools
                .iter()
                .filter_map(|t| {
                    let func = t.get("function")?;
                    Some(json!({
                        "name": func.get("name").cloned().unwrap_or(Value::Null),
                        "description": func.get("description").cloned().unwrap_or(Value::Null),
                        "input_schema": func.get("parameters").cloned().unwrap_or(json!({"type": "object"})),
                    }))
                })
                .collect();
            if !mapped.is_empty() {
                // Tools sit at the head of Anthropic's cache prefix and are
                // stable for the whole session, so a breakpoint on the last one
                // caches the entire tool schema. Guarded by the capability so
                // the marker is emitted only where the provider reads it.
                if self.cache_capability() == CacheCapability::Explicit {
                    if let Some(last) = mapped.last_mut() {
                        last["cache_control"] = json!({ "type": "ephemeral" });
                    }
                }
                out["tools"] = json!(mapped);
            }
        }
        if let Some(tc) = body.get("tool_choice") {
            out["tool_choice"] = match tc.as_str() {
                Some("none") => json!({"type": "none"}),
                Some("required") => json!({"type": "any"}),
                Some("auto") => json!({"type": "auto"}),
                _ => {
                    // {"type":"function","function":{"name":...}} -> {"type":"tool","name":...}
                    match tc.get("function").and_then(|f| f.get("name")) {
                        Some(name) => json!({"type": "tool", "name": name}),
                        None => json!({"type": "auto"}),
                    }
                }
            };
        }

        out
    }

    fn convert_response(&self, upstream: &Value) -> Value {
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut tool_calls: Vec<Value> = Vec::new();

        if let Some(blocks) = upstream.get("content").and_then(|c| c.as_array()) {
            for block in blocks {
                match block.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                            content.push_str(t);
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = block.get("thinking").and_then(|t| t.as_str()) {
                            reasoning.push_str(t);
                        }
                    }
                    Some("tool_use") => {
                        let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                        tool_calls.push(json!({
                            "id": block.get("id").cloned().unwrap_or(Value::Null),
                            "type": "function",
                            "function": {
                                "name": block.get("name").cloned().unwrap_or(Value::Null),
                                "arguments": serde_json::to_string(&input).unwrap_or_default(),
                            }
                        }));
                    }
                    _ => {}
                }
            }
        }

        let mut message = json!({"role": "assistant"});
        let saw_tool = !tool_calls.is_empty();
        message["content"] = if content.is_empty() && saw_tool {
            Value::Null
        } else {
            json!(content)
        };
        if !reasoning.is_empty() {
            message["reasoning_content"] = json!(reasoning);
        }
        if saw_tool {
            message["tool_calls"] = json!(tool_calls);
        }
        let finish_reason = map_anthropic_finish(
            upstream.get("stop_reason").and_then(|r| r.as_str()).unwrap_or("end_turn"),
            saw_tool,
        );
        let usage = upstream.get("usage");
        let input_tokens = usage.and_then(|u| u.get("input_tokens")).and_then(|v| v.as_i64()).unwrap_or(0);
        let output_tokens = usage.and_then(|u| u.get("output_tokens")).and_then(|v| v.as_i64()).unwrap_or(0);
        let (cache_read, cache_write) = anthropic_cache_tokens(usage);

        json!({
            "id": upstream.get("id").cloned().unwrap_or_else(|| json!("chatcmpl-proxy")),
            "object": "chat.completion",
            "created": 0,
            "model": upstream.get("model").cloned().unwrap_or(Value::Null),
            "choices": [{
                "index": 0,
                "message": message,
                "finish_reason": finish_reason,
            }],
            "usage": anthropic_usage(input_tokens, cache_read, cache_write, output_tokens),
        })
    }

    fn convert_stream_event(&self, event: &SseEvent, state: &mut StreamState) -> Vec<String> {
        if event.data == "[DONE]" || state.finished {
            return Vec::new();
        }
        let data: Value = match serde_json::from_str(&event.data) {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        };
        let kind = if event.event.is_empty() {
            data.get("type").and_then(|t| t.as_str()).unwrap_or("")
        } else {
            event.event.as_str()
        };

        let mut out: Vec<String> = Vec::new();
        match kind {
            "message_start" => {
                if let Some(msg) = data.get("message") {
                    if let Some(id) = msg.get("id").and_then(|v| v.as_str()) {
                        state.id = id.to_string();
                    }
                    if let Some(model) = msg.get("model").and_then(|v| v.as_str()) {
                        state.model = model.to_string();
                    }
                    if let Some(t) = msg.get("usage").and_then(|u| u.get("input_tokens")).and_then(|v| v.as_i64()) {
                        state.input_tokens = t;
                    }
                    let (read, write) = anthropic_cache_tokens(msg.get("usage"));
                    state.cache_read_tokens = read;
                    state.cache_write_tokens = write;
                }
            }
            "content_block_start" => {
                let block = data.get("content_block");
                let block_type = block.and_then(|b| b.get("type")).and_then(|t| t.as_str());
                push_role_chunk(state, &mut out);
                if block_type == Some("tool_use") {
                    let block_index = data.get("index").and_then(|v| v.as_i64()).unwrap_or(0).to_string();
                    let idx = state.next_tool_index;
                    state.next_tool_index += 1;
                    state.tool_index.insert(block_index, idx);
                    state.saw_tool_call = true;
                    out.push(chunk_str(
                        state,
                        json!({"tool_calls": [{
                            "index": idx,
                            "id": block.and_then(|b| b.get("id")).cloned().unwrap_or(Value::Null),
                            "type": "function",
                            "function": {
                                "name": block.and_then(|b| b.get("name")).cloned().unwrap_or(Value::Null),
                                "arguments": "",
                            }
                        }]}),
                        None,
                    ));
                }
            }
            "content_block_delta" => {
                let delta = data.get("delta");
                match delta.and_then(|d| d.get("type")).and_then(|t| t.as_str()) {
                    Some("text_delta") => {
                        if let Some(text) = delta.and_then(|d| d.get("text")).and_then(|t| t.as_str()) {
                            push_role_chunk(state, &mut out);
                            out.push(chunk_str(state, json!({"content": text}), None));
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(text) = delta.and_then(|d| d.get("thinking")).and_then(|t| t.as_str()) {
                            push_role_chunk(state, &mut out);
                            out.push(chunk_str(state, json!({"reasoning_content": text}), None));
                        }
                    }
                    Some("input_json_delta") => {
                        let block_index = data.get("index").and_then(|v| v.as_i64()).unwrap_or(0).to_string();
                        let idx = *state.tool_index.get(&block_index).unwrap_or(&0);
                        if let Some(partial) = delta.and_then(|d| d.get("partial_json")).and_then(|t| t.as_str()) {
                            out.push(chunk_str(
                                state,
                                json!({"tool_calls": [{"index": idx, "function": {"arguments": partial}}]}),
                                None,
                            ));
                        }
                    }
                    _ => {}
                }
            }
            "message_delta" => {
                // Carries the terminal stop_reason + cumulative output tokens.
                let reason = data
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|r| r.as_str())
                    .unwrap_or("end_turn");
                let finish = map_anthropic_finish(reason, state.saw_tool_call);
                let output_tokens = data
                    .get("usage")
                    .and_then(|u| u.get("output_tokens"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let usage = anthropic_usage(
                    state.input_tokens,
                    state.cache_read_tokens,
                    state.cache_write_tokens,
                    output_tokens,
                );
                out.push(chunk_str_with_usage(state, json!({}), Some(finish), Some(&usage)));
                out.push("[DONE]".to_string());
                state.finished = true;
            }
            _ => {}
        }
        out
    }
}

fn push_role_chunk(state: &mut StreamState, out: &mut Vec<String>) {
    if !state.role_sent {
        state.role_sent = true;
        out.push(chunk_str(state, json!({"role": "assistant"}), None));
    }
}

fn chunk_str(state: &StreamState, delta: Value, finish: Option<&str>) -> String {
    json!({
        "id": non_empty(&state.id, "chatcmpl-proxy"),
        "object": "chat.completion.chunk",
        "created": state.created,
        "model": state.model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    })
    .to_string()
}

/// Build a finish chunk. `usage` is already chat-shaped (`prompt_tokens` etc.).
fn chunk_str_with_usage(
    state: &StreamState,
    delta: Value,
    finish: Option<&str>,
    usage: Option<&Value>,
) -> String {
    let mut chunk = json!({
        "id": non_empty(&state.id, "chatcmpl-proxy"),
        "object": "chat.completion.chunk",
        "created": state.created,
        "model": state.model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    });
    if let Some(u) = usage {
        chunk["usage"] = u.clone();
    }
    chunk.to_string()
}

fn non_empty(s: &str, fallback: &str) -> String {
    if s.is_empty() {
        fallback.to_string()
    } else {
        s.to_string()
    }
}

/// Map Responses `usage` (`input_tokens`/`output_tokens`) to chat/completions
/// (`prompt_tokens`/`completion_tokens`).
fn convert_usage(usage: Option<&Value>) -> Value {
    let Some(u) = usage else {
        return Value::Null;
    };
    let prompt = u.get("input_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
    let completion = u.get("output_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
    let total = u
        .get("total_tokens")
        .and_then(|v| v.as_i64())
        .unwrap_or(prompt + completion);
    let mut out = json!({
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": total,
    });
    // Responses reports cache reads under `input_tokens_details.cached_tokens`,
    // and unlike Anthropic its `input_tokens` already includes them, so only the
    // detail is forwarded (no compensation). Surfaced in the chat shape
    // `Usage::from_completion` reads, so `/context` shows the cache line here too.
    //
    // Forwarded whenever the field is present, a reported `0` included: that is a
    // cold prefix, the state the readout exists to alarm on, and filtering it out
    // left it indistinguishable from a response that never mentions caching. A
    // response with no `input_tokens_details` still emits nothing, so a no-cache
    // provider stays byte-identical.
    if let Some(cached) = u
        .get("input_tokens_details")
        .and_then(|d| d.get("cached_tokens"))
        .and_then(|v| v.as_i64())
        .filter(|c| *c >= 0)
    {
        out["prompt_tokens_details"] = json!({ "cached_tokens": cached });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_images_reads_inline_and_remote_images_and_skips_the_rest() {
        let content = json!([
            {"type": "text", "text": "a"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
            {"type": "image_url", "image_url": {"url": "https://x.test/a.jpg"}},
            {"type": "image_url", "image_url": {"url": "data:image/png,notbase64"}},
            {"type": "image_url"},
            {"type": "input_audio"}
        ]);
        assert_eq!(
            message_images(&content),
            vec![
                ImageSource::Base64 { mime: "image/png", data: "AAAA" },
                ImageSource::Url("https://x.test/a.jpg"),
            ]
        );
        assert!(message_images(&json!("plain")).is_empty());
    }

    #[test]
    fn parses_a_single_event_in_one_chunk() {
        let mut acc = SseAccumulator::new();
        let events = acc.push("data: {\"a\":1}\n\n");
        assert_eq!(
            events,
            vec![SseEvent {
                event: String::new(),
                data: "{\"a\":1}".to_string()
            }]
        );
    }

    #[test]
    fn buffers_an_event_split_across_chunks() {
        let mut acc = SseAccumulator::new();
        assert!(acc.push("data: {\"a\":").is_empty());
        assert!(acc.push("1}").is_empty());
        let events = acc.push("\n\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "{\"a\":1}");
    }

    #[test]
    fn yields_multiple_events_from_one_chunk() {
        let mut acc = SseAccumulator::new();
        let events = acc.push("data: 1\n\ndata: 2\n\n");
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data, "1");
        assert_eq!(events[1].data, "2");
    }

    #[test]
    fn joins_multiline_data_and_reads_event_field() {
        let mut acc = SseAccumulator::new();
        let events = acc.push("event: response.delta\ndata: line1\ndata: line2\n\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event, "response.delta");
        assert_eq!(events[0].data, "line1\nline2");
    }

    #[test]
    fn normalizes_crlf_boundaries() {
        let mut acc = SseAccumulator::new();
        let events = acc.push("data: x\r\n\r\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "x");
    }

    #[test]
    fn ignores_comment_lines_and_preserves_done_sentinel() {
        let mut acc = SseAccumulator::new();
        let events = acc.push(": keep-alive\n\ndata: [DONE]\n\n");
        // The comment-only block yields no event; [DONE] is preserved verbatim.
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "[DONE]");
    }

    #[test]
    fn finish_flushes_a_trailing_event_without_blank_line() {
        let mut acc = SseAccumulator::new();
        assert!(acc.push("data: tail").is_empty());
        let last = acc.finish();
        assert_eq!(last.map(|e| e.data), Some("tail".to_string()));
    }

    #[test]
    fn finish_is_empty_when_buffer_has_no_fields() {
        let mut acc = SseAccumulator::new();
        acc.push("data: done\n\n");
        assert_eq!(acc.finish(), None);
    }
}

#[cfg(test)]
mod openai_responses_tests {
    use super::*;

    fn conv() -> OpenAIResponsesConverter {
        OpenAIResponsesConverter::new()
    }

    /// `response_format` moved to `text.format` in Responses, with the schema
    /// wrapper flattened; sent as-is, Responses rejects it, and dropped, the
    /// output is no longer held to the schema.
    #[test]
    fn request_maps_response_format_to_text_format() {
        let schema = json!({"type": "object", "properties": {"a": {"type": "string"}}});
        let body = json!({
            "model": "gpt-5",
            "messages": [{"role": "user", "content": "hi"}],
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "answer", "schema": schema, "strict": true}
            }
        });
        let out = conv().convert_request(&body);
        assert_eq!(
            out["text"]["format"],
            json!({"type": "json_schema", "name": "answer", "schema": schema, "strict": true})
        );
        assert!(out.get("response_format").is_none());

        let body = json!({
            "messages": [{"role": "user", "content": "hi"}],
            "response_format": {"type": "json_object"}
        });
        assert_eq!(
            conv().convert_request(&body)["text"]["format"],
            json!({"type": "json_object"})
        );

        let body = json!({
            "messages": [{"role": "user", "content": "hi"}],
            "response_format": {"type": "text"}
        });
        assert!(conv().convert_request(&body).get("text").is_none());
    }

    /// The OAuth path already sets `text.verbosity`; the format joins it.
    #[test]
    fn oauth_request_keeps_verbosity_beside_the_format() {
        let body = json!({
            "messages": [{"role": "user", "content": "hi"}],
            "response_format": {"type": "json_object"}
        });
        let out = OpenAIResponsesConverter::new_oauth().convert_request(&body);
        assert_eq!(
            out["text"],
            json!({"verbosity": "low", "format": {"type": "json_object"}})
        );
    }

    #[test]
    fn request_splits_system_into_instructions_and_maps_input() {
        let body = json!({
            "model": "gpt-5",
            "messages": [
                {"role": "system", "content": "be brief"},
                {"role": "user", "content": "hi"}
            ],
            "max_tokens": 128,
            "temperature": 0.4,
            "stream": true,
            "reasoning_effort": "high"
        });
        let out = conv().convert_request(&body);
        assert_eq!(out["model"], json!("gpt-5"));
        assert_eq!(out["instructions"], json!("be brief"));
        assert_eq!(out["input"], json!([{"role": "user", "content": "hi"}]));
        assert_eq!(out["max_output_tokens"], json!(128));
        assert_eq!(out["temperature"], json!(0.4));
        assert_eq!(out["stream"], json!(true));
        assert_eq!(out["reasoning"], json!({"effort": "high", "summary": "auto"}));
    }

    /// A camera frame from a tool, and a pasted image from the user, both
    /// reach Responses in its own item forms; text-only content is unchanged.
    #[test]
    fn request_carries_tool_and_user_images() {
        let body = json!({
            "model": "gpt-5",
            "messages": [
                {"role": "user", "content": [
                    {"type": "text", "text": "what is this"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,BBBB"}}
                ]},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "call_1", "type": "function", "function": {"name": "cam", "arguments": "{}"}}
                ]},
                {"role": "tool", "tool_call_id": "call_1", "content": [
                    {"type": "text", "text": "front camera"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}
                ]}
            ]
        });
        let input = conv().convert_request(&body)["input"].clone();
        assert_eq!(
            input[0]["content"],
            json!([
                {"type": "input_text", "text": "what is this"},
                {"type": "input_image", "image_url": "data:image/png;base64,BBBB"}
            ])
        );
        assert_eq!(
            input[2]["output"],
            json!([
                {"type": "input_text", "text": "front camera"},
                {"type": "input_image", "image_url": "data:image/png;base64,AAAA"}
            ])
        );
    }

    #[test]
    fn request_flattens_tools_and_maps_tool_messages() {
        let body = json!({
            "model": "gpt-5",
            "messages": [
                {"role": "user", "content": "weather?"},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "call_1", "type": "function", "function": {"name": "getw", "arguments": "{}"}}
                ]},
                {"role": "tool", "tool_call_id": "call_1", "content": "sunny"}
            ],
            "tools": [
                {"type": "function", "function": {"name": "getw", "description": "d", "parameters": {"type": "object"}}}
            ]
        });
        let out = conv().convert_request(&body);
        assert_eq!(
            out["tools"],
            json!([{"type": "function", "name": "getw", "description": "d", "parameters": {"type": "object"}}])
        );
        let input = out["input"].as_array().unwrap();
        assert_eq!(input[0], json!({"role": "user", "content": "weather?"}));
        assert_eq!(
            input[1],
            json!({"type": "function_call", "call_id": "call_1", "name": "getw", "arguments": "{}"})
        );
        assert_eq!(
            input[2],
            json!({"type": "function_call_output", "call_id": "call_1", "output": "sunny"})
        );
    }

    #[test]
    fn response_maps_text_reasoning_and_usage() {
        let upstream = json!({
            "id": "resp_1",
            "model": "gpt-5",
            "created_at": 123,
            "output": [
                {"type": "reasoning", "summary": [{"type": "summary_text", "text": "thinking"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "hello"}]}
            ],
            "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}
        });
        let out = conv().convert_response(&upstream);
        assert_eq!(out["object"], json!("chat.completion"));
        assert_eq!(out["id"], json!("resp_1"));
        assert_eq!(out["created"], json!(123));
        let choice = &out["choices"][0];
        assert_eq!(choice["message"]["content"], json!("hello"));
        assert_eq!(choice["message"]["reasoning_content"], json!("thinking"));
        assert_eq!(choice["finish_reason"], json!("stop"));
        assert_eq!(out["usage"], json!({"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}));
    }

    #[test]
    fn response_keeps_a_reported_cold_prefix_and_omits_an_absent_one() {
        // `cached_tokens: 0` is Responses saying the prefix was not reused --
        // the state the console draws as a red `0%`. Dropping it here left that
        // indistinguishable from a response that never mentions caching, which
        // the readout can only render as "no hits reported".
        let reported =
            convert_usage(Some(&json!({"input_tokens": 100, "output_tokens": 5, "input_tokens_details": {"cached_tokens": 0}})));
        assert_eq!(reported["prompt_tokens_details"]["cached_tokens"], json!(0));
        let parsed =
            crate::core::agent::events::Usage::from_completion(&json!({"usage": reported})).unwrap();
        assert_eq!(parsed.cached_tokens, Some(0), "a cold prefix is a report");

        let silent = convert_usage(Some(&json!({"input_tokens": 100, "output_tokens": 5})));
        assert!(silent.get("prompt_tokens_details").is_none(), "{silent}");
        let parsed =
            crate::core::agent::events::Usage::from_completion(&json!({"usage": silent})).unwrap();
        assert_eq!(parsed.cached_tokens, None, "silence stays silence");
    }

    #[test]
    fn response_maps_function_call_to_tool_calls() {
        let upstream = json!({
            "id": "resp_2",
            "model": "gpt-5",
            "output": [
                {"type": "function_call", "call_id": "c1", "name": "getw", "arguments": "{\"x\":1}"}
            ]
        });
        let out = conv().convert_response(&upstream);
        let choice = &out["choices"][0];
        assert_eq!(choice["finish_reason"], json!("tool_calls"));
        assert_eq!(choice["message"]["content"], Value::Null);
        assert_eq!(
            choice["message"]["tool_calls"],
            json!([{"id": "c1", "type": "function", "function": {"name": "getw", "arguments": "{\"x\":1}"}}])
        );
    }

    fn ev(event: &str, data: Value) -> SseEvent {
        SseEvent {
            event: event.to_string(),
            data: data.to_string(),
        }
    }

    #[test]
    fn stream_text_deltas_emit_role_then_content() {
        let c = conv();
        let mut state = StreamState::default();
        assert!(c
            .convert_stream_event(
                &ev("response.created", json!({"response": {"id": "r1", "model": "gpt-5", "created_at": 9}})),
                &mut state
            )
            .is_empty());
        let first = c.convert_stream_event(&ev("response.output_text.delta", json!({"delta": "he"})), &mut state);
        assert_eq!(first.len(), 2);
        let role: Value = serde_json::from_str(&first[0]).unwrap();
        assert_eq!(role["choices"][0]["delta"]["role"], json!("assistant"));
        assert_eq!(role["id"], json!("r1"));
        assert_eq!(role["model"], json!("gpt-5"));
        let content: Value = serde_json::from_str(&first[1]).unwrap();
        assert_eq!(content["choices"][0]["delta"]["content"], json!("he"));

        let second = c.convert_stream_event(&ev("response.output_text.delta", json!({"delta": "llo"})), &mut state);
        assert_eq!(second.len(), 1);
        let content2: Value = serde_json::from_str(&second[0]).unwrap();
        assert_eq!(content2["choices"][0]["delta"]["content"], json!("llo"));
    }

    #[test]
    fn stream_reasoning_delta_maps_to_reasoning_content() {
        let c = conv();
        let mut state = StreamState::default();
        let out = c.convert_stream_event(
            &ev("response.reasoning_summary_text.delta", json!({"delta": "hmm"})),
            &mut state,
        );
        // role chunk + reasoning chunk
        assert_eq!(out.len(), 2);
        let reasoning: Value = serde_json::from_str(&out[1]).unwrap();
        assert_eq!(reasoning["choices"][0]["delta"]["reasoning_content"], json!("hmm"));
    }

    #[test]
    fn stream_function_call_emits_header_and_argument_deltas() {
        let c = conv();
        let mut state = StreamState::default();
        let added = c.convert_stream_event(
            &ev(
                "response.output_item.added",
                json!({"item": {"id": "fc_1", "type": "function_call", "call_id": "c1", "name": "getw"}}),
            ),
            &mut state,
        );
        // role chunk + tool header
        assert_eq!(added.len(), 2);
        let header: Value = serde_json::from_str(&added[1]).unwrap();
        let tc = &header["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(tc["index"], json!(0));
        assert_eq!(tc["id"], json!("c1"));
        assert_eq!(tc["function"]["name"], json!("getw"));

        let arg = c.convert_stream_event(
            &ev("response.function_call_arguments.delta", json!({"item_id": "fc_1", "delta": "{\"x\""})),
            &mut state,
        );
        assert_eq!(arg.len(), 1);
        let arg_chunk: Value = serde_json::from_str(&arg[0]).unwrap();
        let atc = &arg_chunk["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(atc["index"], json!(0));
        assert_eq!(atc["function"]["arguments"], json!("{\"x\""));
    }

    #[test]
    fn stream_completed_emits_finish_usage_and_done() {
        let c = conv();
        let mut state = StreamState {
            saw_tool_call: true,
            ..Default::default()
        };
        let out = c.convert_stream_event(
            &ev(
                "response.completed",
                json!({"response": {"usage": {"input_tokens": 3, "output_tokens": 4, "total_tokens": 7}}}),
            ),
            &mut state,
        );
        assert_eq!(out.len(), 2);
        let finish: Value = serde_json::from_str(&out[0]).unwrap();
        assert_eq!(finish["choices"][0]["finish_reason"], json!("tool_calls"));
        assert_eq!(finish["usage"]["prompt_tokens"], json!(3));
        assert_eq!(out[1], "[DONE]");
        assert!(state.finished);
        // Events after completion are ignored.
        assert!(c
            .convert_stream_event(&ev("response.output_text.delta", json!({"delta": "x"})), &mut state)
            .is_empty());
    }

    #[test]
    fn stream_dispatches_on_data_type_when_event_field_absent() {
        let c = conv();
        let mut state = StreamState::default();
        let out = c.convert_stream_event(
            &ev("", json!({"type": "response.output_text.delta", "delta": "hi"})),
            &mut state,
        );
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn stream_ignores_done_sentinel_and_bad_json() {
        let c = conv();
        let mut state = StreamState::default();
        assert!(c
            .convert_stream_event(&SseEvent { event: String::new(), data: "[DONE]".into() }, &mut state)
            .is_empty());
        assert!(c
            .convert_stream_event(&SseEvent { event: String::new(), data: "not json".into() }, &mut state)
            .is_empty());
    }
}

#[cfg(test)]
mod google_generate_content_tests {
    use super::*;

    fn conv() -> GoogleGenerateContentConverter {
        GoogleGenerateContentConverter::new()
    }

    #[test]
    fn request_maps_stop_to_stop_sequences() {
        let body = json!({
            "messages": [{"role": "user", "content": "hi"}],
            "stop": ["END", "", "###"]
        });
        let out = conv().convert_request(&body);
        assert_eq!(
            out["generationConfig"]["stopSequences"],
            json!(["END", "###"])
        );

        let body = json!({"messages": [{"role": "user", "content": "hi"}], "stop": "END"});
        let out = conv().convert_request(&body);
        assert_eq!(out["generationConfig"]["stopSequences"], json!(["END"]));
    }

    #[test]
    fn request_maps_response_format_to_json_output() {
        let schema = json!({"type": "object", "properties": {"a": {"type": "string"}}});
        let body = json!({
            "messages": [{"role": "user", "content": "hi"}],
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "answer", "schema": schema}
            }
        });
        let out = conv().convert_request(&body);
        assert_eq!(
            out["generationConfig"]["responseMimeType"],
            json!("application/json")
        );
        assert_eq!(out["generationConfig"]["responseJsonSchema"], schema);

        let body = json!({
            "messages": [{"role": "user", "content": "hi"}],
            "response_format": {"type": "json_object"}
        });
        let out = conv().convert_request(&body);
        assert_eq!(
            out["generationConfig"]["responseMimeType"],
            json!("application/json")
        );
        assert!(out["generationConfig"].get("responseJsonSchema").is_none());
    }

    #[test]
    fn path_encodes_model_and_action() {
        let c = conv();
        assert_eq!(
            c.upstream_path(&json!({"model": "gemini-2.5-pro"})),
            "/models/gemini-2.5-pro:generateContent"
        );
        assert_eq!(
            c.upstream_path(&json!({"model": "gemini-2.5-pro", "stream": true})),
            "/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
        );
    }

    #[test]
    fn auth_uses_goog_api_key() {
        assert_eq!(conv().auth_header("k"), ("x-goog-api-key", "k".to_string()));
    }

    #[test]
    fn request_maps_roles_system_and_thinking() {
        let body = json!({
            "model": "gemini-2.5-pro",
            "messages": [
                {"role": "system", "content": "be brief"},
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": "hello"}
            ],
            "temperature": 0.5,
            "top_p": 0.9,
            "max_tokens": 100,
            "reasoning_effort": "high"
        });
        let out = conv().convert_request(&body);
        assert_eq!(out["systemInstruction"], json!({"parts": [{"text": "be brief"}]}));
        assert_eq!(
            out["contents"],
            json!([
                {"role": "user", "parts": [{"text": "hi"}]},
                {"role": "model", "parts": [{"text": "hello"}]}
            ])
        );
        assert_eq!(out["generationConfig"]["temperature"], json!(0.5));
        assert_eq!(out["generationConfig"]["topP"], json!(0.9));
        assert_eq!(out["generationConfig"]["maxOutputTokens"], json!(100));
        assert_eq!(
            out["generationConfig"]["thinkingConfig"],
            json!({"thinkingBudget": -1, "includeThoughts": true})
        );
    }

    #[test]
    fn request_maps_tool_calls_and_results() {
        let body = json!({
            "model": "gemini-2.5-pro",
            "messages": [
                {"role": "user", "content": "weather?"},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "call_1", "type": "function", "function": {"name": "getw", "arguments": "{\"city\":\"NYC\"}"}}
                ]},
                {"role": "tool", "tool_call_id": "call_1", "content": "{\"temp\":20}"}
            ],
            "tools": [
                {"type": "function", "function": {"name": "getw", "description": "d", "parameters": {"type": "object"}}}
            ],
            "tool_choice": "required"
        });
        let out = conv().convert_request(&body);
        let contents = out["contents"].as_array().unwrap();
        assert_eq!(
            contents[1],
            json!({"role": "model", "parts": [{"functionCall": {"name": "getw", "args": {"city": "NYC"}}}]})
        );
        assert_eq!(
            contents[2],
            json!({"role": "user", "parts": [{"functionResponse": {"name": "getw", "response": {"temp": 20}}}]})
        );
        assert_eq!(
            out["tools"],
            json!([{"functionDeclarations": [{"name": "getw", "description": "d", "parameters": {"type": "object"}}]}])
        );
        assert_eq!(out["toolConfig"], json!({"functionCallingConfig": {"mode": "ANY"}}));
    }

    fn image_tool_body(model: &str) -> Value {
        json!({
            "model": model,
            "messages": [
                {"role": "user", "content": [
                    {"type": "text", "text": "what is this"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,BBBB"}}
                ]},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "c1", "type": "function", "function": {"name": "cam", "arguments": "{}"}}
                ]},
                {"role": "tool", "tool_call_id": "c1", "content": [
                    {"type": "text", "text": "front camera"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}
                ]}
            ]
        })
    }

    #[test]
    fn a_user_image_becomes_inline_data() {
        let out = conv().convert_request(&image_tool_body("gemini-2.5-pro"));
        assert_eq!(
            out["contents"][0]["parts"],
            json!([
                {"text": "what is this"},
                {"inlineData": {"mimeType": "image/png", "data": "BBBB"}}
            ])
        );
    }

    /// Gemini 3 reads a tool's media nested in its `functionResponse`.
    #[test]
    fn a_gemini_3_tool_image_nests_in_the_function_response() {
        let out = conv().convert_request(&image_tool_body("models/gemini-3-flash-preview"));
        let parts = out["contents"][2]["parts"].as_array().unwrap();
        assert_eq!(parts.len(), 1, "{parts:?}");
        assert_eq!(parts[0]["functionResponse"]["name"], json!("cam"));
        assert_eq!(parts[0]["functionResponse"]["response"], json!({"result": "front camera"}));
        assert_eq!(
            parts[0]["functionResponse"]["parts"],
            json!([{"inlineData": {"mimeType": "image/png", "data": "AAAA"}}])
        );
    }

    /// Earlier models ignore nested parts, so the image rides beside the
    /// response in the same turn.
    #[test]
    fn an_older_gemini_tool_image_is_a_sibling_part() {
        let out = conv().convert_request(&image_tool_body("gemini-2.5-pro"));
        let parts = out["contents"][2]["parts"].as_array().unwrap();
        assert!(parts[0]["functionResponse"].get("parts").is_none(), "{parts:?}");
        assert_eq!(parts[1], json!({"inlineData": {"mimeType": "image/png", "data": "AAAA"}}));
    }

    #[test]
    fn gemini_generation_is_read_from_the_model_name() {
        let reads = |m: &str| gemini_reads_function_response_parts(&json!({"model": m}));
        assert!(reads("gemini-3-pro"));
        assert!(reads("gemini-3.1-flash"));
        assert!(reads("models/gemini-3.8-flash"));
        assert!(!reads("gemini-2.5-pro"));
        assert!(!reads("gemini-1.5-flash"));
        assert!(!reads("gemma-3-27b"));
        assert!(!reads("some-alias"));
    }

    #[test]
    fn tool_result_wraps_non_json_content() {
        let body = json!({
            "model": "g",
            "messages": [{"role": "tool", "tool_call_id": "x", "content": "plain text"}]
        });
        let out = conv().convert_request(&body);
        assert_eq!(
            out["contents"][0]["parts"][0]["functionResponse"]["response"],
            json!({"result": "plain text"})
        );
    }

    #[test]
    fn response_maps_text_thought_and_usage() {
        let upstream = json!({
            "responseId": "r1",
            "modelVersion": "gemini-2.5-pro",
            "candidates": [{
                "content": {"role": "model", "parts": [
                    {"text": "thinking...", "thought": true},
                    {"text": "answer"}
                ]},
                "finishReason": "STOP"
            }],
            "usageMetadata": {"promptTokenCount": 8, "candidatesTokenCount": 4, "thoughtsTokenCount": 2, "totalTokenCount": 14}
        });
        let out = conv().convert_response(&upstream);
        let choice = &out["choices"][0];
        assert_eq!(choice["message"]["content"], json!("answer"));
        assert_eq!(choice["message"]["reasoning_content"], json!("thinking..."));
        assert_eq!(choice["finish_reason"], json!("stop"));
        assert_eq!(out["id"], json!("r1"));
        assert_eq!(out["model"], json!("gemini-2.5-pro"));
        assert_eq!(out["usage"], json!({"prompt_tokens": 8, "completion_tokens": 6, "total_tokens": 14}));
    }

    #[test]
    fn response_maps_function_call() {
        let upstream = json!({
            "candidates": [{
                "content": {"parts": [{"functionCall": {"name": "getw", "args": {"city": "NYC"}}}]},
                "finishReason": "STOP"
            }]
        });
        let out = conv().convert_response(&upstream);
        let choice = &out["choices"][0];
        assert_eq!(choice["finish_reason"], json!("tool_calls"));
        assert_eq!(choice["message"]["content"], Value::Null);
        let tc = &choice["message"]["tool_calls"][0];
        assert_eq!(tc["id"], json!("call_0"));
        assert_eq!(tc["function"]["name"], json!("getw"));
        assert_eq!(tc["function"]["arguments"], json!("{\"city\":\"NYC\"}"));
    }

    fn ev(data: Value) -> SseEvent {
        SseEvent { event: String::new(), data: data.to_string() }
    }

    #[test]
    fn stream_emits_role_reasoning_content_and_finish() {
        let c = conv();
        let mut state = StreamState::default();
        let first = c.convert_stream_event(
            &ev(json!({
                "modelVersion": "gemini-2.5-pro",
                "candidates": [{"content": {"parts": [{"text": "hmm", "thought": true}]}}]
            })),
            &mut state,
        );
        assert_eq!(first.len(), 2);
        let role: Value = serde_json::from_str(&first[0]).unwrap();
        assert_eq!(role["choices"][0]["delta"]["role"], json!("assistant"));
        assert_eq!(role["model"], json!("gemini-2.5-pro"));
        let reason: Value = serde_json::from_str(&first[1]).unwrap();
        assert_eq!(reason["choices"][0]["delta"]["reasoning_content"], json!("hmm"));

        let second = c.convert_stream_event(
            &ev(json!({"candidates": [{"content": {"parts": [{"text": "hello"}]}}]})),
            &mut state,
        );
        assert_eq!(second.len(), 1);
        let content: Value = serde_json::from_str(&second[0]).unwrap();
        assert_eq!(content["choices"][0]["delta"]["content"], json!("hello"));

        let last = c.convert_stream_event(
            &ev(json!({
                "candidates": [{"finishReason": "STOP"}],
                "usageMetadata": {"promptTokenCount": 3, "candidatesTokenCount": 2, "totalTokenCount": 5}
            })),
            &mut state,
        );
        assert_eq!(last.len(), 2);
        let finish: Value = serde_json::from_str(&last[0]).unwrap();
        assert_eq!(finish["choices"][0]["finish_reason"], json!("stop"));
        assert_eq!(finish["usage"]["prompt_tokens"], json!(3));
        assert_eq!(last[1], "[DONE]");
        assert!(state.finished);
    }

    #[test]
    fn stream_function_call_emits_full_tool_call() {
        let c = conv();
        let mut state = StreamState::default();
        let out = c.convert_stream_event(
            &ev(json!({
                "candidates": [{
                    "content": {"parts": [{"functionCall": {"name": "getw", "args": {"x": 1}}}]},
                    "finishReason": "STOP"
                }]
            })),
            &mut state,
        );
        // role chunk + tool_calls chunk + finish + [DONE]
        assert_eq!(out.len(), 4);
        let tool: Value = serde_json::from_str(&out[1]).unwrap();
        let tc = &tool["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(tc["index"], json!(0));
        assert_eq!(tc["id"], json!("call_0"));
        assert_eq!(tc["function"]["name"], json!("getw"));
        assert_eq!(tc["function"]["arguments"], json!("{\"x\":1}"));
        let finish: Value = serde_json::from_str(&out[2]).unwrap();
        assert_eq!(finish["choices"][0]["finish_reason"], json!("tool_calls"));
        assert_eq!(out[3], "[DONE]");
    }
}

#[cfg(test)]
mod anthropic_messages_tests {
    use super::*;

    fn conv() -> AnthropicMessagesConverter {
        AnthropicMessagesConverter::new()
    }

    #[test]
    fn request_maps_stop_to_stop_sequences() {
        let body = json!({
            "messages": [{"role": "user", "content": "hi"}],
            "stop": ["Observation:", "\n", ""]
        });
        let out = conv().convert_request(&body);
        // A whitespace-only sequence would make Anthropic reject the request.
        assert_eq!(out["stop_sequences"], json!(["Observation:"]));

        let body = json!({"messages": [{"role": "user", "content": "hi"}], "stop": "\n"});
        assert!(conv()
            .convert_request(&body)
            .get("stop_sequences")
            .is_none());
    }

    /// A stable system prompt large enough to clear `ANTHROPIC_MIN_CACHEABLE_CHARS`
    /// so the cache breakpoint is actually placed.
    fn big_system() -> String {
        "S".repeat(ANTHROPIC_MIN_CACHEABLE_CHARS + 100)
    }

    #[test]
    fn oauth_auth_and_headers_use_bearer_plus_code_beta() {
        let c = AnthropicMessagesConverter::new_oauth();
        assert_eq!(c.auth_header("k"), ("authorization", "Bearer k".to_string()));
        assert_eq!(
            c.extra_headers(),
            vec![
                ("anthropic-version", "2023-06-01"),
                (
                    "anthropic-beta",
                    "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advanced-tool-use-2025-11-20,effort-2025-11-24,structured-outputs-2025-12-15,fast-mode-2026-02-01,redact-thinking-2026-02-12,token-efficient-tools-2026-03-28",
                ),
                ("anthropic-dangerous-direct-browser-access", "true"),
                ("user-agent", "claude-cli/2.1.92 (external, sdk-cli)"),
                ("x-app", "cli"),
            ]
        );
        // The Code `?beta=true` suffix routes the OAuth token to its Code quota.
        assert_eq!(c.upstream_path(&json!({})), "/messages?beta=true");
    }


    #[test]
    fn converter_for_selects_oauth_scheme_only_for_anthropic_accounts() {
        assert!(matches!(
            converter_for(Some("anthropic"), true),
            Some(c) if {
                let (name, _) = c.auth_header("k");
                name == "authorization"
            }
        ));
        // Non-account Anthropic keeps the API-key scheme, and unknown
        // api_types keep the verbatim passthrough regardless of `oauth`.
        assert!(matches!(
            converter_for(Some("anthropic"), false),
            Some(c) if c.auth_header("k").0 == "x-api-key"
        ));
        assert!(converter_for(Some("openai"), true).is_none());
        assert!(converter_for(None, true).is_none());
    }

    #[test]
    fn request_maps_system_messages_and_default_max_tokens() {
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "system", "content": "be brief"},
                {"role": "user", "content": "hi"}
            ]
        });
        let out = conv().convert_request(&body);
        assert_eq!(out["model"], json!("claude-sonnet-4"));
        // A tiny system prompt is below Anthropic's min cacheable size, so it is
        // emitted as a block array with no breakpoint.
        assert_eq!(out["system"], json!([{"type": "text", "text": "be brief"}]));
        assert_eq!(out["max_tokens"], json!(ANTHROPIC_DEFAULT_MAX_TOKENS));
        assert_eq!(
            out["messages"],
            json!([{"role": "user", "content": [
                {"type": "text", "text": "hi", "cache_control": {"type": "ephemeral"}}
            ]}])
        );
    }

    #[test]
    fn oauth_request_prepends_billing_header_to_system() {
        // The Claude Code CLI injects an `x-anthropic-billing-header` system
        // block on every /v1/messages request; without it Anthropic gates an
        // OAuth account token to lightweight models (429 on sonnet) regardless
        // of the account's real plan. The oauth converter must mirror that or
        // heavy models fail under the Claude Code alias.
        let prompt = big_system();
        let body = json!({
            "model": "claude-sonnet-5",
            "messages": [
                {"role": "system", "content": prompt},
                {"role": "user", "content": "hi"}
            ]
        });
        let plain = conv().convert_request(&body);
        assert_eq!(plain["system"][0]["text"], json!(prompt));
        assert_eq!(plain["system"][0]["cache_control"], json!({"type": "ephemeral"}));

        let oauth_body = AnthropicMessagesConverter::new_oauth().convert_request(&body);
        let sys = oauth_body["system"].as_array().unwrap();
        // The billing header is block 0 and stays uncached; the real system
        // prompt is block 1 and carries the cache breakpoint.
        assert!(sys[0]["text"]
            .as_str()
            .unwrap()
            .starts_with("x-anthropic-billing-header: cc_version="));
        assert!(sys[0].get("cache_control").is_none());
        assert_eq!(sys[1]["text"], json!(prompt));
        assert_eq!(sys[1]["cache_control"], json!({"type": "ephemeral"}));
    }

    /// The reviewer's probe, inverted: a tool's image lands inside its
    /// `tool_result`, a user image as an `image` block, and the tool and user
    /// turns still coalesce into one user message.
    #[test]
    fn request_carries_tool_and_user_images() {
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "user", "content": "go"},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "call_1", "type": "function", "function": {"name": "host__camera", "arguments": "{}"}}
                ]},
                {"role": "tool", "tool_call_id": "call_1", "content": [
                    {"type": "text", "text": "front camera"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}
                ]},
                {"role": "user", "content": [
                    {"type": "text", "text": "what is this"},
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,BBBB"}}
                ]}
            ]
        });
        let msgs = conv().convert_request(&body)["messages"].clone();
        assert_eq!(msgs.as_array().unwrap().len(), 3, "{msgs}");
        assert_eq!(
            msgs[2]["content"],
            json!([
                {"type": "tool_result", "tool_use_id": "call_1", "content": [
                    {"type": "text", "text": "front camera"},
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}}
                ]},
                {"type": "text", "text": "what is this"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": "BBBB"},
                 "cache_control": {"type": "ephemeral"}}
            ])
        );
    }

    #[test]
    fn a_remote_image_is_a_url_source() {
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": "https://x.test/a.jpg"}}
            ]}]
        });
        let msgs = conv().convert_request(&body)["messages"].clone();
        assert_eq!(
            msgs[0]["content"],
            json!([{"type": "image", "source": {"type": "url", "url": "https://x.test/a.jpg"},
                    "cache_control": {"type": "ephemeral"}}])
        );
    }

    #[test]
    fn request_merges_consecutive_tool_results_into_one_user_message() {
        let body = json!({
            "model": "claude-sonnet-4",
            "max_tokens": 256,
            "messages": [
                {"role": "user", "content": "go"},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "a", "type": "function", "function": {"name": "f1", "arguments": "{\"x\":1}"}},
                    {"id": "b", "type": "function", "function": {"name": "f2", "arguments": "{}"}}
                ]},
                {"role": "tool", "tool_call_id": "a", "content": "r1"},
                {"role": "tool", "tool_call_id": "b", "content": "r2"}
            ]
        });
        let out = conv().convert_request(&body);
        assert_eq!(out["max_tokens"], json!(256));
        let msgs = out["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[1]["role"], json!("assistant"));
        assert_eq!(
            msgs[1]["content"],
            json!([
                {"type": "tool_use", "id": "a", "name": "f1", "input": {"x": 1}},
                {"type": "tool_use", "id": "b", "name": "f2", "input": {}}
            ])
        );
        // Both tool results merged into a single user message.
        assert_eq!(msgs[2]["role"], json!("user"));
        assert_eq!(
            msgs[2]["content"],
            json!([
                {"type": "tool_result", "tool_use_id": "a", "content": "r1"},
                {"type": "tool_result", "tool_use_id": "b", "content": "r2",
                 "cache_control": {"type": "ephemeral"}}
            ])
        );
    }

    #[test]
    fn request_maps_tools_and_tool_choice() {
        let body = json!({
            "model": "c",
            "messages": [],
            "tools": [{"type": "function", "function": {"name": "f", "description": "d", "parameters": {"type": "object"}}}],
            "tool_choice": "required"
        });
        let out = conv().convert_request(&body);
        assert_eq!(
            out["tools"],
            json!([{
                "name": "f",
                "description": "d",
                "input_schema": {"type": "object"},
                "cache_control": {"type": "ephemeral"}
            }])
        );
        assert_eq!(out["tool_choice"], json!({"type": "any"}));
    }

    #[test]
    fn cache_breakpoint_lands_on_the_stable_block_only() {
        // The agent's shape after #340/#343: stable prompt, volatile per-turn
        // block, compaction summary -- all system messages. Only the stable
        // first block may carry the breakpoint; volatile and summary change and
        // must stay uncached.
        let stable = big_system();
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "system", "content": stable},
                {"role": "system", "content": "Today's date is 2026-09-16."},
                {"role": "system", "content": "[Summary of earlier conversation, condensed to save context]\n\nx"},
                {"role": "user", "content": "hi"}
            ]
        });
        let sys = conv().convert_request(&body)["system"].as_array().unwrap().clone();
        assert_eq!(sys.len(), 3);
        assert_eq!(sys[0]["text"], json!(stable));
        assert_eq!(sys[0]["cache_control"], json!({"type": "ephemeral"}));
        assert!(sys[1].get("cache_control").is_none());
        assert!(sys[2].get("cache_control").is_none());
    }

    #[test]
    fn anthropic_cached_system_block_is_byte_identical_across_turns() {
        // #344: the cached block (system[0], carrying cache_control) must be
        // byte-for-byte identical across turns for Anthropic's cache to hit,
        // even as the volatile block and conversation change.
        let stable = big_system();
        let turn1 = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "system", "content": stable},
                {"role": "system", "content": "Today's date is 2026-09-16."},
                {"role": "user", "content": "first"}
            ]
        });
        let turn2 = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "system", "content": stable},
                {"role": "system", "content": "Today's date is 2026-09-17.\n\nrecalled note"},
                {"role": "user", "content": "first"},
                {"role": "assistant", "content": "reply"},
                {"role": "user", "content": "second"}
            ]
        });
        let block1 = conv().convert_request(&turn1)["system"][0].clone();
        let block2 = conv().convert_request(&turn2)["system"][0].clone();
        assert_eq!(
            serde_json::to_string(&block1).unwrap(),
            serde_json::to_string(&block2).unwrap()
        );
        assert_eq!(block1["cache_control"], json!({"type": "ephemeral"}));
    }

    /// Every `cache_control` marker anywhere in a converted request: Anthropic
    /// rejects a request with more than four.
    fn breakpoints(out: &Value) -> usize {
        match out {
            Value::Object(map) => {
                usize::from(map.contains_key("cache_control"))
                    + map.values().map(breakpoints).sum::<usize>()
            }
            Value::Array(items) => items.iter().map(breakpoints).sum(),
            _ => 0,
        }
    }

    #[test]
    fn the_last_message_carries_a_rolling_breakpoint() {
        // Without it only the system prompt and tools are cached, and every
        // turn re-reads the whole conversation at full price.
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "user", "content": "first"},
                {"role": "assistant", "content": "reply"},
                {"role": "user", "content": "second"}
            ]
        });
        let msgs = conv().convert_request(&body)["messages"].clone();
        let msgs = msgs.as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[2]["content"][0]["text"], json!("second"));
        assert_eq!(msgs[2]["content"][0]["cache_control"], json!({"type": "ephemeral"}));
        assert!(msgs[0]["content"][0].get("cache_control").is_none());
        assert!(msgs[1]["content"][0].get("cache_control").is_none());
    }

    #[test]
    fn the_rolling_breakpoint_lands_on_the_last_block_of_merged_tool_results() {
        let body = json!({
            "model": "claude-sonnet-4",
            "messages": [
                {"role": "user", "content": "go"},
                {"role": "assistant", "content": null, "tool_calls": [
                    {"id": "a", "type": "function", "function": {"name": "f", "arguments": "{}"}},
                    {"id": "b", "type": "function", "function": {"name": "f", "arguments": "{}"}}
                ]},
                {"role": "tool", "tool_call_id": "a", "content": "one"},
                {"role": "tool", "tool_call_id": "b", "content": "two"}
            ]
        });
        let msgs = conv().convert_request(&body)["messages"].clone();
        let last = msgs.as_array().unwrap().last().unwrap().clone();
        let blocks = last["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert!(blocks[0].get("cache_control").is_none());
        assert_eq!(blocks[1]["tool_use_id"], json!("b"));
        assert_eq!(blocks[1]["cache_control"], json!({"type": "ephemeral"}));
    }

    #[test]
    fn a_long_conversation_stays_within_four_breakpoints() {
        let mut messages = vec![
            json!({"role": "system", "content": big_system()}),
            json!({"role": "system", "content": "volatile"}),
        ];
        for i in 0..60 {
            messages.push(json!({"role": "user", "content": format!("turn {i}")}));
            messages.push(json!({"role": "assistant", "content": "ok", "tool_calls": [
                {"id": format!("c{i}"), "type": "function", "function": {"name": "f", "arguments": "{}"}}
            ]}));
            messages.push(json!({"role": "tool", "tool_call_id": format!("c{i}"), "content": "out"}));
            messages.push(json!({"role": "assistant", "content": "done"}));
        }
        messages.push(json!({"role": "user", "content": "last"}));
        let tools: Vec<Value> = (0..30)
            .map(|i| json!({"type": "function", "function": {"name": format!("t{i}"), "parameters": {"type": "object"}}}))
            .collect();
        let body = json!({"model": "claude-sonnet-4", "messages": messages, "tools": tools});
        for c in [conv(), AnthropicMessagesConverter::new_oauth()] {
            let out = c.convert_request(&body);
            // System, last tool, and the rolling one: all three, never more.
            assert_eq!(breakpoints(&out), 3);
            assert!(breakpoints(&out) <= 4);
        }
    }

    #[test]
    fn an_empty_conversation_gets_no_rolling_breakpoint() {
        let body = json!({"model": "c", "messages": []});
        let out = conv().convert_request(&body);
        assert_eq!(breakpoints(&out), 0);
    }

    #[test]
    fn implicit_converters_emit_no_cache_control() {
        assert_eq!(conv().cache_capability(), CacheCapability::Explicit);
        assert_eq!(
            OpenAIResponsesConverter::new().cache_capability(),
            CacheCapability::Implicit
        );
        assert_eq!(
            GoogleGenerateContentConverter::new().cache_capability(),
            CacheCapability::Implicit
        );
    }

    #[test]
    fn request_maps_named_tool_choice() {
        let body = json!({
            "model": "c",
            "messages": [],
            "tool_choice": {"type": "function", "function": {"name": "pick"}}
        });
        let out = conv().convert_request(&body);
        assert_eq!(out["tool_choice"], json!({"type": "tool", "name": "pick"}));
    }

    #[test]
    fn response_maps_text_thinking_tool_use_and_usage() {
        let upstream = json!({
            "id": "msg_1",
            "model": "claude-sonnet-4",
            "content": [
                {"type": "thinking", "thinking": "hmm"},
                {"type": "text", "text": "hello"},
                {"type": "tool_use", "id": "tu_1", "name": "f", "input": {"a": 1}}
            ],
            "stop_reason": "tool_use",
            "usage": {"input_tokens": 12, "output_tokens": 6}
        });
        let out = conv().convert_response(&upstream);
        let choice = &out["choices"][0];
        assert_eq!(choice["message"]["content"], json!("hello"));
        assert_eq!(choice["message"]["reasoning_content"], json!("hmm"));
        assert_eq!(choice["finish_reason"], json!("tool_calls"));
        let tc = &choice["message"]["tool_calls"][0];
        assert_eq!(tc["id"], json!("tu_1"));
        assert_eq!(tc["function"]["arguments"], json!("{\"a\":1}"));
        assert_eq!(out["usage"], json!({"prompt_tokens": 12, "completion_tokens": 6, "total_tokens": 18}));
    }

    fn ev(event: &str, data: Value) -> SseEvent {
        SseEvent { event: event.to_string(), data: data.to_string() }
    }

    #[test]
    fn stream_full_sequence() {
        let c = conv();
        let mut state = StreamState::default();
        c.convert_stream_event(
            &ev("message_start", json!({"message": {"id": "msg_1", "model": "claude-sonnet-4", "usage": {"input_tokens": 10}}})),
            &mut state,
        );
        let block = c.convert_stream_event(
            &ev("content_block_start", json!({"index": 0, "content_block": {"type": "text"}})),
            &mut state,
        );
        // role chunk on first content block
        assert_eq!(block.len(), 1);
        let role: Value = serde_json::from_str(&block[0]).unwrap();
        assert_eq!(role["choices"][0]["delta"]["role"], json!("assistant"));
        assert_eq!(role["id"], json!("msg_1"));

        let text = c.convert_stream_event(
            &ev("content_block_delta", json!({"index": 0, "delta": {"type": "text_delta", "text": "hi"}})),
            &mut state,
        );
        assert_eq!(text.len(), 1);
        let content: Value = serde_json::from_str(&text[0]).unwrap();
        assert_eq!(content["choices"][0]["delta"]["content"], json!("hi"));

        let reasoning = c.convert_stream_event(
            &ev("content_block_delta", json!({"index": 0, "delta": {"type": "thinking_delta", "thinking": "why"}})),
            &mut state,
        );
        let r: Value = serde_json::from_str(&reasoning[0]).unwrap();
        assert_eq!(r["choices"][0]["delta"]["reasoning_content"], json!("why"));

        let done = c.convert_stream_event(
            &ev("message_delta", json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            &mut state,
        );
        assert_eq!(done.len(), 2);
        let finish: Value = serde_json::from_str(&done[0]).unwrap();
        assert_eq!(finish["choices"][0]["finish_reason"], json!("stop"));
        assert_eq!(finish["usage"], json!({"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}));
        assert_eq!(done[1], "[DONE]");
        assert!(state.finished);
    }

    #[test]
    fn stream_folds_cache_tokens_into_prompt_tokens() {
        // Anthropic reports cache read/write in message_start, excluded from
        // input_tokens. The chat-shaped usage must add them back into
        // prompt_tokens and expose them where `Usage::from_completion` reads.
        let c = conv();
        let mut state = StreamState::default();
        c.convert_stream_event(
            &ev(
                "message_start",
                json!({"message": {"id": "m", "model": "claude-sonnet-4", "usage": {
                    "input_tokens": 10,
                    "cache_read_input_tokens": 80,
                    "cache_creation_input_tokens": 40
                }}}),
            ),
            &mut state,
        );
        let done = c.convert_stream_event(
            &ev("message_delta", json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            &mut state,
        );
        let usage: Value = serde_json::from_str(&done[0]).unwrap();
        let usage = &usage["usage"];
        assert_eq!(usage["prompt_tokens"], json!(130));
        assert_eq!(usage["total_tokens"], json!(135));
        assert_eq!(usage["prompt_tokens_details"]["cached_tokens"], json!(80));
        assert_eq!(usage["cache_creation_input_tokens"], json!(40));

        let parsed =
            crate::core::agent::events::Usage::from_completion(&json!({"usage": usage})).unwrap();
        assert_eq!(parsed.cached_tokens, Some(80));
        assert_eq!(parsed.cache_write_tokens, Some(40));
        assert_eq!(parsed.prompt_tokens, Some(130));
    }

    #[test]
    fn stream_reports_a_cold_prefix_as_a_zero_read() {
        // `cache_read_input_tokens: 0` is Anthropic saying the prefix was not
        // reused. Folded into the "no cache field" branch it rendered as "not
        // reported", hiding the one state the console's readout alarms on.
        let c = conv();
        let mut state = StreamState::default();
        c.convert_stream_event(
            &ev(
                "message_start",
                json!({"message": {"id": "m", "model": "claude-sonnet-4", "usage": {
                    "input_tokens": 100,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 40
                }}}),
            ),
            &mut state,
        );
        let done = c.convert_stream_event(
            &ev("message_delta", json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            &mut state,
        );
        let usage: Value = serde_json::from_str(&done[0]).unwrap();
        let usage = &usage["usage"];
        assert_eq!(usage["prompt_tokens"], json!(140));
        assert_eq!(usage["prompt_tokens_details"]["cached_tokens"], json!(0));

        let parsed =
            crate::core::agent::events::Usage::from_completion(&json!({"usage": usage})).unwrap();
        assert_eq!(parsed.cached_tokens, Some(0), "an honest zero survives to Usage");
        assert_eq!(parsed.cache_write_tokens, Some(40));
    }

    #[test]
    fn stream_omits_cache_fields_the_upstream_never_reported() {
        // The other half of the pair: an upstream that says nothing about
        // caching must yield `None`, not a fabricated zero.
        let c = conv();
        let mut state = StreamState::default();
        c.convert_stream_event(
            &ev(
                "message_start",
                json!({"message": {"id": "m", "model": "claude-sonnet-4", "usage": {"input_tokens": 100}}}),
            ),
            &mut state,
        );
        let done = c.convert_stream_event(
            &ev("message_delta", json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}})),
            &mut state,
        );
        let usage: Value = serde_json::from_str(&done[0]).unwrap();
        let usage = &usage["usage"];
        assert_eq!(usage["prompt_tokens"], json!(100), "no cache figures to add back");
        assert!(usage.get("prompt_tokens_details").is_none(), "{usage}");
        assert!(usage.get("cache_creation_input_tokens").is_none(), "{usage}");

        let parsed =
            crate::core::agent::events::Usage::from_completion(&json!({"usage": usage})).unwrap();
        assert_eq!(parsed.cached_tokens, None);
        assert_eq!(parsed.cache_write_tokens, None);
    }

    #[test]
    fn stream_tool_use_emits_header_and_argument_deltas() {
        let c = conv();
        let mut state = StreamState::default();
        let start = c.convert_stream_event(
            &ev("content_block_start", json!({"index": 1, "content_block": {"type": "tool_use", "id": "tu_1", "name": "f"}})),
            &mut state,
        );
        // role chunk + tool header
        assert_eq!(start.len(), 2);
        let header: Value = serde_json::from_str(&start[1]).unwrap();
        let tc = &header["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(tc["index"], json!(0));
        assert_eq!(tc["id"], json!("tu_1"));
        assert_eq!(tc["function"]["name"], json!("f"));

        let arg = c.convert_stream_event(
            &ev("content_block_delta", json!({"index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"a\""}})),
            &mut state,
        );
        let arg_chunk: Value = serde_json::from_str(&arg[0]).unwrap();
        let atc = &arg_chunk["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(atc["index"], json!(0));
        assert_eq!(atc["function"]["arguments"], json!("{\"a\""));
    }
}
