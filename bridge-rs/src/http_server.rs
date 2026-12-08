//! HTTP and WebSocket server for Safari extension communication.
//!
//! Safari extensions can't use native messaging reliably due to sandbox restrictions.
//! This server provides alternative communication channels:
//! - HTTP POST /rpc for request/response
//! - WebSocket /ws for persistent bidirectional communication (preferred)

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Request, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::rpc;

/// Default port for the HTTP server
pub const DEFAULT_PORT: u16 = 8766;

/// RPC request from extension
#[derive(Debug, Deserialize)]
pub struct HttpRpcRequest {
    pub id: serde_json::Value,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

/// RPC response to extension
#[derive(Debug, Serialize)]
pub struct HttpRpcResponse {
    pub id: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<HttpRpcErrorResponse>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpRpcErrorResponse {
    pub code: i64,
    pub message: String,
}

/// WebSocket message types (bidirectional)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WsMessage {
    /// RPC request from client
    #[serde(rename = "rpc")]
    Rpc {
        id: serde_json::Value,
        method: String,
        #[serde(default)]
        params: serde_json::Value,
    },
    /// RPC response to client
    #[serde(rename = "rpc_response")]
    RpcResponse {
        id: serde_json::Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<HttpRpcErrorResponse>,
    },
    /// Streaming token from LLM
    #[serde(rename = "stream")]
    Stream {
        id: serde_json::Value,
        event: StreamEvent,
    },
    /// Server-initiated status message
    #[serde(rename = "status")]
    Status { status: String, message: String },
    /// Console log from JS server
    #[serde(rename = "console")]
    Console {
        server_id: String,
        level: String,
        message: String,
    },
    /// Ping/pong for keepalive
    #[serde(rename = "ping")]
    Ping,
    #[serde(rename = "pong")]
    Pong,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamEvent {
    pub id: String,
    #[serde(rename = "type")]
    pub event_type: String, // "token", "done", "error"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<HttpRpcErrorResponse>,
}

/// Server state shared across handlers
struct ServerState {
    /// Broadcast channel for server-initiated messages (logs, status updates)
    broadcast_tx: broadcast::Sender<WsMessage>,
}

impl ServerState {
    fn new() -> Self {
        let (broadcast_tx, _) = broadcast::channel(100);
        Self { broadcast_tx }
    }
}

/// Run the HTTP/WebSocket server for Safari extension communication
pub async fn run_http_server(port: u16) -> Result<(), String> {
    let state = Arc::new(RwLock::new(ServerState::new()));

    // CORS grants read access only to the Safari extension. The guard below
    // refuses everyone else before any handler runs, so this is a second
    // line, not the check itself.
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _| {
            is_allowed_origin(origin)
        }))
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE, header::ACCEPT]);

    let app = Router::new()
        .route("/health", get(health_handler))
        .route("/rpc", post(rpc_handler))
        .route("/ws", get(ws_handler))
        .layer(cors)
        // Added last, so it runs first: refused requests never reach CORS
        // handling or a route.
        .layer(middleware::from_fn_with_state(port, guard_caller))
        .with_state(state);

    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("Failed to bind to port {}: {}", port, e))?;

    tracing::info!(
        "Harbor HTTP/WebSocket server listening on http://127.0.0.1:{}",
        port
    );

    axum::serve(listener, app)
        .await
        .map_err(|e| format!("HTTP server error: {}", e))
}

/// The Safari extension's origin is `safari-web-extension://<UUID>`, and
/// Safari picks the UUID, so only the scheme can be matched.
const SAFARI_EXTENSION_SCHEME: &str = "safari-web-extension://";

/// Whether a caller with this `Origin` may use the bridge: only a Safari
/// web extension. Web pages (and the `null` origin of sandboxed frames and
/// some redirects) are refused, because this server hands out OAuth tokens,
/// spends API keys and runs code.
fn is_allowed_origin(origin: &HeaderValue) -> bool {
    origin
        .to_str()
        .ok()
        .and_then(|o| o.strip_prefix(SAFARI_EXTENSION_SCHEME))
        .is_some_and(|host| !host.is_empty() && !host.contains('/'))
}

/// Whether `Host` names this server by a loopback name. A page that
/// rebinds its own hostname to 127.0.0.1 sends its own name here.
fn is_allowed_host(host: Option<&HeaderValue>, port: u16) -> bool {
    let Some(host) = host.and_then(|h| h.to_str().ok()) else {
        return false;
    };
    host == format!("127.0.0.1:{}", port) || host == format!("localhost:{}", port)
}

/// Refuses any request that isn't from the Safari extension or a local
/// program. A browser sends `Origin` on every POST, every CORS request and
/// every WebSocket upgrade, so a POST or upgrade without one comes from a
/// non-browser program such as curl, which already runs as the person.
///
/// A browser does leave `Origin` off a plain GET or HEAD (an `<img>`, a
/// `no-cors` fetch, a navigation), so any web page can reach a GET route.
/// Keep every GET route free of side effects and secrets: today that's
/// only `/health`, plus `/ws`, whose upgrade always carries `Origin`.
fn caller_allowed(headers: &HeaderMap, port: u16) -> bool {
    if !is_allowed_host(headers.get(header::HOST), port) {
        return false;
    }
    match headers.get(header::ORIGIN) {
        None => true,
        Some(origin) => is_allowed_origin(origin),
    }
}

async fn guard_caller(State(port): State<u16>, request: Request, next: Next) -> Response {
    if caller_allowed(request.headers(), port) {
        return next.run(request).await;
    }
    tracing::warn!(
        "Refused HTTP bridge request to {} from origin {:?}, host {:?}",
        request.uri().path(),
        request.headers().get(header::ORIGIN),
        request.headers().get(header::HOST),
    );
    (StatusCode::FORBIDDEN, "Forbidden").into_response()
}

/// ACP (`acp.*`) methods are only reachable over native messaging, never
/// over the HTTP/WebSocket (Safari) surface: the bridge spawns and owns the
/// agent process end to end, and that surface has no equivalent of native
/// messaging's single long-lived, single-extension connection to hold a
/// per-process relay stream on. Checked ahead of `rpc::handle` in both the
/// HTTP and WebSocket RPC paths below.
fn is_acp_method(method: &str) -> bool {
    method.starts_with("acp.")
}

/// `page_tools.*` methods are refused over HTTP/WebSocket for the same
/// reason `acp.*` is (see `is_acp_method` above): the page-tools endpoint
/// that `page_tools.open` starts is tracked only for the native messaging
/// connection's lifetime, which this surface has no equivalent of. Checked
/// alongside `is_acp_method` in both the HTTP and WebSocket RPC paths below.
fn is_page_tools_method(method: &str) -> bool {
    method.starts_with("page_tools.")
}

/// `agent_tabs.*` is refused over HTTP/WebSocket for the same reason
/// `page_tools.*` is: `agent_tabs.info` exists to hand the sidebar a
/// connect snippet for native messaging's single long-lived connection
/// (see `agent_tabs::info`), and the relay it describes
/// (`~/.harbor/agent.sock`) is started only from
/// `native_messaging::run_native_messaging`, never from this surface.
fn is_agent_tabs_method(method: &str) -> bool {
    method.starts_with("agent_tabs.")
}

/// Every bridge-only method family refused over this surface.
fn is_rejected_over_http(method: &str) -> bool {
    is_acp_method(method) || is_page_tools_method(method) || is_agent_tabs_method(method)
}

fn acp_rejected_over_http(method: &str) -> HttpRpcErrorResponse {
    HttpRpcErrorResponse {
        code: -32601,
        message: format!("{} is not available over HTTP/WebSocket", method),
    }
}

/// Health check endpoint
async fn health_handler() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "status": "ok",
        "type": "status",
        "message": "Harbor bridge HTTP server running",
        "websocket": "/ws"
    }))
}

/// HTTP RPC endpoint - handles the same RPC calls as native messaging
async fn rpc_handler(
    State(_state): State<Arc<RwLock<ServerState>>>,
    Json(request): Json<HttpRpcRequest>,
) -> (StatusCode, Json<HttpRpcResponse>) {
    tracing::info!(
        "HTTP RPC request: {} (id: {:?})",
        request.method,
        request.id
    );

    if is_rejected_over_http(&request.method) {
        return (
            StatusCode::OK,
            Json(HttpRpcResponse {
                id: request.id.clone(),
                result: None,
                error: Some(acp_rejected_over_http(&request.method)),
            }),
        );
    }

    // Convert to internal RPC request format
    let internal_request = rpc::RpcRequest {
        id: request.id.clone(),
        method: request.method,
        params: request.params,
    };

    // Handle the request using the same RPC handler as native messaging
    let result = rpc::handle(internal_request).await;

    let response = HttpRpcResponse {
        id: request.id,
        result: result.result,
        error: result.error.map(|e| HttpRpcErrorResponse {
            code: e.code,
            message: e.message,
        }),
    };

    (StatusCode::OK, Json(response))
}

/// WebSocket upgrade handler
async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<RwLock<ServerState>>>,
) -> impl IntoResponse {
    tracing::info!("WebSocket connection request");
    ws.on_upgrade(move |socket| handle_websocket(socket, state))
}

/// Handle a WebSocket connection
async fn handle_websocket(socket: WebSocket, state: Arc<RwLock<ServerState>>) {
    tracing::info!("WebSocket client connected");

    let (mut sender, mut receiver) = socket.split();

    // Subscribe to broadcast channel for server-initiated messages
    let mut broadcast_rx = {
        let state_read = state.read().await;
        state_read.broadcast_tx.subscribe()
    };

    // Send initial status message
    let welcome = WsMessage::Status {
        status: "ready".to_string(),
        message: "Harbor bridge WebSocket connected".to_string(),
    };
    if let Ok(json) = serde_json::to_string(&welcome) {
        let _ = sender.send(Message::Text(json)).await;
    }

    // Spawn task to forward broadcast messages to this client
    let mut send_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                // Forward broadcast messages
                result = broadcast_rx.recv() => {
                    match result {
                        Ok(msg) => {
                            if let Ok(json) = serde_json::to_string(&msg) {
                                if sender.send(Message::Text(json)).await.is_err() {
                                    break;
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    }
                }
            }
        }
        sender
    });

    // Handle incoming messages
    let state_clone = state.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(result) = receiver.next().await {
            match result {
                Ok(Message::Text(text)) => {
                    match serde_json::from_str::<WsMessage>(&text) {
                        Ok(msg) => {
                            handle_ws_message(msg, &state_clone).await;
                        }
                        Err(e) => {
                            tracing::warn!("Invalid WebSocket message: {}", e);
                        }
                    }
                }
                Ok(Message::Ping(data)) => {
                    tracing::debug!("WebSocket ping received");
                    // Pong is sent automatically by axum
                    let _ = data; // suppress unused warning
                }
                Ok(Message::Close(_)) => {
                    tracing::info!("WebSocket client requested close");
                    break;
                }
                Err(e) => {
                    tracing::warn!("WebSocket error: {}", e);
                    break;
                }
                _ => {}
            }
        }
    });

    // Wait for either task to finish
    tokio::select! {
        _ = &mut send_task => {
            recv_task.abort();
        }
        _ = &mut recv_task => {
            send_task.abort();
        }
    }

    tracing::info!("WebSocket client disconnected");
}

/// Handle an incoming WebSocket message
async fn handle_ws_message(msg: WsMessage, state: &Arc<RwLock<ServerState>>) {
    match msg {
        WsMessage::Rpc { id, method, params } => {
            tracing::info!("WebSocket RPC request: {} (id: {:?})", method, id);

            if is_rejected_over_http(&method) {
                let response = WsMessage::RpcResponse {
                    id,
                    result: None,
                    error: Some(acp_rejected_over_http(&method)),
                };
                let state_read = state.read().await;
                let _ = state_read.broadcast_tx.send(response);
                return;
            }

            // Handle streaming requests differently
            let is_stream = method == "llm.chat" && !params.get("safari_no_stream").is_some_and(|v| v == true);

            if is_stream {
                // For streaming, we'll send multiple messages
                handle_streaming_rpc(id, method, params, state).await;
            } else {
                // Standard request/response
                let internal_request = rpc::RpcRequest {
                    id: id.clone(),
                    method,
                    params,
                };

                let result = rpc::handle(internal_request).await;

                let response = WsMessage::RpcResponse {
                    id,
                    result: result.result,
                    error: result.error.map(|e| HttpRpcErrorResponse {
                        code: e.code,
                        message: e.message,
                    }),
                };

                // Broadcast response
                let state_read = state.read().await;
                let _ = state_read.broadcast_tx.send(response);
            }
        }
        WsMessage::Ping => {
            let state_read = state.read().await;
            let _ = state_read.broadcast_tx.send(WsMessage::Pong);
        }
        _ => {
            tracing::debug!("Ignoring unexpected WebSocket message type");
        }
    }
}

/// Handle a streaming RPC request (like LLM chat)
async fn handle_streaming_rpc(
    id: serde_json::Value,
    method: String,
    params: serde_json::Value,
    state: &Arc<RwLock<ServerState>>,
) {
    let request_id = id.as_str().unwrap_or("unknown").to_string();
    
    // For now, handle streaming by making the request and sending tokens as they arrive
    // The actual streaming implementation depends on the RPC handler supporting it
    
    // First, try to handle as a streaming request if the method supports it
    let internal_request = rpc::RpcRequest {
        id: id.clone(),
        method: method.clone(),
        params: params.clone(),
    };

    // Get the result (for now, this is non-streaming, we'll enhance later)
    let result = rpc::handle(internal_request).await;

    // If it's an LLM response with content, simulate streaming by sending the content
    if let Some(ref result_value) = result.result {
        if let Some(content) = result_value.get("content").and_then(|c| c.as_str()) {
            // Send the content as a single token (could be chunked for larger responses)
            let token_event = WsMessage::Stream {
                id: id.clone(),
                event: StreamEvent {
                    id: request_id.clone(),
                    event_type: "token".to_string(),
                    token: Some(content.to_string()),
                    finish_reason: None,
                    model: result_value.get("model").and_then(|m| m.as_str()).map(|s| s.to_string()),
                    error: None,
                },
            };

            let state_read = state.read().await;
            let _ = state_read.broadcast_tx.send(token_event);

            // Send done event
            let done_event = WsMessage::Stream {
                id: id.clone(),
                event: StreamEvent {
                    id: request_id,
                    event_type: "done".to_string(),
                    token: None,
                    finish_reason: result_value.get("finish_reason").and_then(|f| f.as_str()).map(|s| s.to_string()),
                    model: result_value.get("model").and_then(|m| m.as_str()).map(|s| s.to_string()),
                    error: None,
                },
            };
            let _ = state_read.broadcast_tx.send(done_event);
            return;
        }
    }

    // Fall back to regular response
    let response = WsMessage::RpcResponse {
        id,
        result: result.result,
        error: result.error.map(|e| HttpRpcErrorResponse {
            code: e.code,
            message: e.message,
        }),
    };

    let state_read = state.read().await;
    let _ = state_read.broadcast_tx.send(response);
}

/// Broadcast a message to all connected WebSocket clients.
/// Can be called from other parts of the codebase to push updates.
#[allow(dead_code)]
async fn broadcast_message(_state: &Arc<RwLock<ServerState>>, _msg: WsMessage) {
    // This function can be used by other modules to push messages
    // For now, it's a placeholder for future use (e.g., console log forwarding)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acp_methods_are_recognized_for_rejection() {
        assert!(is_acp_method("acp.list_agents"));
        assert!(is_acp_method("acp.open"));
        assert!(is_acp_method("acp.send"));
        assert!(is_acp_method("acp.close"));
        assert!(is_acp_method("acp.get_agents"));
        assert!(is_acp_method("acp.save_agents"));
        assert!(is_acp_method("acp.resolve_command"));
        assert!(!is_acp_method("llm.chat"));
        assert!(!is_acp_method("acplike.notreally"));
    }

    #[test]
    fn page_tools_methods_are_recognized_for_rejection() {
        assert!(is_page_tools_method("page_tools.open"));
        assert!(is_page_tools_method("page_tools.close"));
        assert!(!is_page_tools_method("llm.chat"));
        assert!(!is_page_tools_method("page_toolslike.notreally"));
        assert!(is_rejected_over_http("page_tools.open"));
        assert!(is_rejected_over_http("acp.open"));
        assert!(!is_rejected_over_http("llm.chat"));
    }

    #[test]
    fn agent_tabs_methods_are_recognized_for_rejection() {
        assert!(is_agent_tabs_method("agent_tabs.info"));
        assert!(is_agent_tabs_method("agent_tabs.request"));
        assert!(!is_agent_tabs_method("llm.chat"));
        assert!(!is_agent_tabs_method("agent_tabslike.notreally"));
        assert!(is_rejected_over_http("agent_tabs.info"));
    }

    /// Finds a free port by briefly binding to port 0, matching the pattern
    /// `run_http_server` itself uses (a fixed, OS-caller-chosen port) - this
    /// is only for the test's own ephemeral server, not for anything shipped.
    async fn free_port() -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn http_rejects_acp_methods() {
        let port = free_port().await;
        tokio::spawn(async move {
            let _ = run_http_server(port).await;
        });
        // Give the server a moment to bind before hitting it.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;

        let client = reqwest::Client::new();
        let resp = client
            .post(format!("http://127.0.0.1:{}/rpc", port))
            .json(&serde_json::json!({ "id": 1, "method": "acp.list_agents", "params": {} }))
            .send()
            .await
            .expect("request should succeed");
        let body: serde_json::Value = resp.json().await.expect("valid JSON response");

        assert!(body.get("result").is_none(), "acp.list_agents must not run over HTTP");
        let error = body.get("error").expect("error field");
        assert_eq!(error["code"], -32601);
        assert!(error["message"].as_str().unwrap().contains("acp.list_agents"));

        // The three new ACP methods are rejected the same way: never run
        // over HTTP, whatever their params.
        for method in ["acp.get_agents", "acp.save_agents", "acp.resolve_command"] {
            let resp = client
                .post(format!("http://127.0.0.1:{}/rpc", port))
                .json(&serde_json::json!({ "id": 1, "method": method, "params": {} }))
                .send()
                .await
                .expect("request should succeed");
            let body: serde_json::Value = resp.json().await.expect("valid JSON response");
            assert!(body.get("result").is_none(), "{} must not run over HTTP", method);
            let error = body.get("error").expect("error field");
            assert_eq!(error["code"], -32601);
            assert!(error["message"].as_str().unwrap().contains(method));
        }

        // A non-acp method still works over HTTP, proving the rejection is
        // specific to `acp.*` and not a general breakage.
        let resp = client
            .post(format!("http://127.0.0.1:{}/rpc", port))
            .json(&serde_json::json!({ "id": 2, "method": "system.health", "params": {} }))
            .send()
            .await
            .expect("request should succeed");
        let body: serde_json::Value = resp.json().await.expect("valid JSON response");
        assert_eq!(body["result"]["status"], "ok");
    }

    #[tokio::test]
    async fn http_rejects_page_tools_methods() {
        let port = free_port().await;
        tokio::spawn(async move {
            let _ = run_http_server(port).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;

        let client = reqwest::Client::new();
        for method in ["page_tools.open", "page_tools.close"] {
            let resp = client
                .post(format!("http://127.0.0.1:{}/rpc", port))
                .json(&serde_json::json!({ "id": 1, "method": method, "params": {} }))
                .send()
                .await
                .expect("request should succeed");
            let body: serde_json::Value = resp.json().await.expect("valid JSON response");
            assert!(body.get("result").is_none(), "{} must not run over HTTP", method);
            let error = body.get("error").expect("error field");
            assert_eq!(error["code"], -32601);
            assert!(error["message"].as_str().unwrap().contains(method));
        }
    }

    #[tokio::test]
    async fn http_rejects_agent_tabs_methods() {
        let port = free_port().await;
        tokio::spawn(async move {
            let _ = run_http_server(port).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;

        let client = reqwest::Client::new();
        for method in ["agent_tabs.info", "agent_tabs.request"] {
            let resp = client
                .post(format!("http://127.0.0.1:{}/rpc", port))
                .json(&serde_json::json!({ "id": 1, "method": method, "params": {} }))
                .send()
                .await
                .expect("request should succeed");
            let body: serde_json::Value = resp.json().await.expect("valid JSON response");
            assert!(body.get("result").is_none(), "{} must not run over HTTP", method);
            let error = body.get("error").expect("error field");
            assert_eq!(error["code"], -32601);
            assert!(error["message"].as_str().unwrap().contains(method));
        }
    }

    #[test]
    fn only_safari_extension_origins_are_allowed() {
        let ok = |o: &str| is_allowed_origin(&HeaderValue::from_str(o).unwrap());
        assert!(ok("safari-web-extension://8C3A6C1E-1B2D-4F5A-9E0B-123456789ABC"));
        assert!(!ok("safari-web-extension://"));
        assert!(!ok("safari-web-extension://abc/path"));
        assert!(!ok("https://safari-web-extension.example"));
        assert!(!ok("moz-extension://abc"));
        assert!(!ok("chrome-extension://abc"));
        assert!(!ok("null"));
        assert!(!ok("http://127.0.0.1:8766"));
    }

    #[test]
    fn only_loopback_hosts_on_our_port_are_allowed() {
        let h = |v: &str| Some(HeaderValue::from_str(v).unwrap());
        assert!(is_allowed_host(h("127.0.0.1:8766").as_ref(), 8766));
        assert!(is_allowed_host(h("localhost:8766").as_ref(), 8766));
        assert!(!is_allowed_host(h("127.0.0.1:9999").as_ref(), 8766));
        assert!(!is_allowed_host(h("evil.example:8766").as_ref(), 8766));
        assert!(!is_allowed_host(h("127.0.0.1").as_ref(), 8766));
        assert!(!is_allowed_host(None, 8766));
    }

    /// Starts the HTTP server on a free port and waits for it to bind.
    async fn spawn_server() -> u16 {
        let port = free_port().await;
        tokio::spawn(async move {
            let _ = run_http_server(port).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        port
    }

    async fn rpc_with_headers(
        port: u16,
        method: &str,
        headers: &[(&str, &str)],
    ) -> reqwest::Response {
        let mut req = reqwest::Client::new()
            .post(format!("http://127.0.0.1:{}/rpc", port))
            .json(&serde_json::json!({ "id": 1, "method": method, "params": {} }));
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        req.send().await.expect("request should reach the server")
    }

    const SAFARI_ORIGIN: &str = "safari-web-extension://8C3A6C1E-1B2D-4F5A-9E0B-123456789ABC";

    /// A web page's origin must never get an answer from any method: not a
    /// token, not a health check, not even an error body it could read.
    #[tokio::test]
    async fn http_refuses_web_origins_for_every_method() {
        let port = spawn_server().await;
        for origin in ["https://evil.example", "http://localhost:3000", "null"] {
            for method in ["oauth.get_tokens", "system.health", "llm.list_providers", "js.start_server"] {
                let resp = rpc_with_headers(port, method, &[("Origin", origin)]).await;
                assert_eq!(
                    resp.status(),
                    reqwest::StatusCode::FORBIDDEN,
                    "{} from Origin {} must be refused",
                    method,
                    origin
                );
                assert!(
                    resp.headers().get("access-control-allow-origin").is_none(),
                    "a refused origin must not be granted CORS read access"
                );
                let body = resp.text().await.unwrap();
                assert!(!body.contains("\"result\""), "no result may leak to {}", origin);
            }
        }
    }

    /// The CORS preflight a page's JSON fetch triggers must fail too.
    #[tokio::test]
    async fn http_refuses_preflight_from_web_origins() {
        let port = spawn_server().await;
        let resp = reqwest::Client::new()
            .request(reqwest::Method::OPTIONS, format!("http://127.0.0.1:{}/rpc", port))
            .header("Origin", "https://evil.example")
            .header("Access-Control-Request-Method", "POST")
            .header("Access-Control-Request-Headers", "content-type")
            .send()
            .await
            .unwrap();
        assert!(resp.headers().get("access-control-allow-origin").is_none());
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);
    }

    /// A page that rebinds its own hostname to 127.0.0.1 sends its own name
    /// as Host; only the loopback names Harbor serves on are accepted.
    #[tokio::test]
    async fn http_refuses_rebound_host() {
        let port = spawn_server().await;
        let host = format!("evil.example:{}", port);
        let resp = rpc_with_headers(port, "system.health", &[("Host", host.as_str())]).await;
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);
    }

    /// The Safari extension's origin, and local tools that send no Origin
    /// (curl), still work.
    #[tokio::test]
    async fn http_allows_safari_extension_and_local_tools() {
        let port = spawn_server().await;

        let resp = rpc_with_headers(port, "system.health", &[("Origin", SAFARI_ORIGIN)]).await;
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        assert_eq!(
            resp.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok()),
            Some(SAFARI_ORIGIN)
        );
        let body: serde_json::Value = resp.json().await.unwrap();
        assert_eq!(body["result"]["status"], "ok");

        let preflight = reqwest::Client::new()
            .request(reqwest::Method::OPTIONS, format!("http://127.0.0.1:{}/rpc", port))
            .header("Origin", SAFARI_ORIGIN)
            .header("Access-Control-Request-Method", "POST")
            .header("Access-Control-Request-Headers", "content-type")
            .send()
            .await
            .unwrap();
        assert!(preflight.status().is_success());

        let resp = rpc_with_headers(port, "system.health", &[]).await;
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let body: serde_json::Value = resp.json().await.unwrap();
        assert_eq!(body["result"]["status"], "ok");

        let host = format!("localhost:{}", port);
        let resp = rpc_with_headers(port, "system.health", &[("Host", host.as_str())]).await;
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
    }

    /// Browsers always send Origin on a WebSocket upgrade, and CORS doesn't
    /// apply to WebSockets, so the upgrade itself must check it.
    #[tokio::test]
    async fn ws_upgrade_checks_origin() {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let port = spawn_server().await;
        let url = format!("ws://127.0.0.1:{}/ws", port);

        let mut evil = url.as_str().into_client_request().unwrap();
        evil.headers_mut().insert("Origin", "https://evil.example".parse().unwrap());
        assert!(
            tokio_tungstenite::connect_async(evil).await.is_err(),
            "a web page must not open the bridge's WebSocket"
        );

        let mut safari = url.as_str().into_client_request().unwrap();
        safari.headers_mut().insert("Origin", SAFARI_ORIGIN.parse().unwrap());
        let (mut ws, _) = tokio_tungstenite::connect_async(safari)
            .await
            .expect("the Safari extension's origin must be able to connect");
        let _ = ws.close(None).await;
    }

    /// The health endpoint refuses web origins too. (A page can still tell
    /// the bridge is running from a `no-cors` GET, which sends no Origin;
    /// it just can't read the answer.)
    #[tokio::test]
    async fn health_refuses_web_origins() {
        let port = spawn_server().await;
        let resp = reqwest::Client::new()
            .get(format!("http://127.0.0.1:{}/health", port))
            .header("Origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);
    }
}
