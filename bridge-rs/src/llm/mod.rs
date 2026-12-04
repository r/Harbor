//! LLM module using any-llm for multi-provider support.

mod apple;
mod streams;

#[cfg(test)]
pub use streams::is_known as is_stream_known;
pub use streams::{
    cancel_stream, finish as finish_stream, reserve as reserve_stream, spawn as spawn_stream,
    stream_key,
};
mod config;

pub use config::{LlmConfig, ProviderInstance};

use crate::rpc::RpcError;
use any_llm::{
    check_provider, completion, completion_stream, get_supported_providers, list_models as any_llm_list_models,
    ChatCompletion, CompletionRequest, Message, ProviderConfig, ProviderStatus, Tool, ToolCall, ToolFunction,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::sync::RwLock;
use tokio::sync::mpsc;

// Global configuration store
static CONFIG: RwLock<Option<LlmConfig>> = RwLock::new(None);

/// Initialize or update LLM configuration.
pub fn set_config(config: LlmConfig) {
    let mut cfg = CONFIG.write().unwrap();
    *cfg = Some(config);
}

/// Get current configuration.
pub fn get_config() -> Option<LlmConfig> {
    CONFIG.read().unwrap().clone()
}

/// Check health of LLM providers.
pub async fn health() -> Result<serde_json::Value, RpcError> {
    let providers = supported_provider_types();
    let cfg = get_config();
    let mut statuses = Vec::new();

    for provider in &providers {
        let backend = provider_backend(cfg.as_ref(), provider);
        if backend.turned_off {
            statuses.push(ProviderStatus {
                provider: provider.clone(),
                available: false,
                error: Some(format!("Provider '{}' is turned off", backend.name)),
                version: None,
                models: None,
            });
            continue;
        }
        let mut status = check_provider(&backend.provider, backend.config).await;
        status.provider = provider.clone();
        statuses.push(status);
    }

    if apple::is_available().await {
        statuses.push(ProviderStatus {
            provider: "apple".to_string(),
            available: true,
            error: None,
            version: None,
            models: None,
        });
    }

    Ok(serde_json::json!({
        "status": "ok",
        "providers": statuses
    }))
}

/// List available models from all configured providers.
pub async fn list_models() -> Result<serde_json::Value, RpcError> {
    let mut all_models: Vec<serde_json::Value> = Vec::new();
    if apple::is_available().await {
        all_models.push(serde_json::json!({
            "id": apple::MODEL_ID,
            "name": "Apple Intelligence",
            "provider": "apple",
            "owned_by": "Apple",
            "supportsTools": true,
        }));
    }

    for source in model_sources(get_config().as_ref()) {
        if let Ok(models) = any_llm_list_models(&source.backend.provider, source.backend.config).await {
            for model in models {
                all_models.push(serde_json::json!({
                    "id": format!("{}:{}", source.prefix, model.id),
                    "provider": source.provider_type,
                    "owned_by": model.owned_by,
                }));
            }
        }
    }

    Ok(serde_json::json!({ "models": all_models }))
}

/// Local provider types, listed even when the person hasn't configured them.
const LOCAL_LIST_TYPES: [&str; 3] = ["ollama", "llamafile", "lmstudio"];

/// One place `list_models` asks for models.
#[derive(Debug, Clone)]
struct ModelSource {
    /// Prefix for the listed model IDs, so picking one routes back here.
    prefix: String,
    /// The Harbor provider type, reported as the row's `provider`.
    provider_type: String,
    backend: Backend,
}

/// Where `list_models` looks for models.
///
/// Each enabled instance is listed under its own ID, so picking one of its
/// models runs it on that instance. A local type with no configured instance
/// is listed under the type, at its default server. Remote instances need an
/// API key. Apple Intelligence is listed separately.
fn model_sources(cfg: Option<&LlmConfig>) -> Vec<ModelSource> {
    let mut instances: Vec<&ProviderInstance> = cfg.map_or_else(Vec::new, |c| c.providers.values().collect());
    instances.sort_by(|a, b| a.id.cmp(&b.id));

    let source = |instance: &ProviderInstance| ModelSource {
        prefix: instance.id.clone(),
        provider_type: instance.provider_type.clone(),
        backend: provider_backend(cfg, &instance.id),
    };

    let mut sources = Vec::new();

    // Local providers first (Ollama, llamafile, LM Studio).
    for provider_type in LOCAL_LIST_TYPES {
        let of_type: Vec<_> = instances.iter().filter(|i| i.provider_type == provider_type).collect();
        if of_type.is_empty() {
            sources.push(ModelSource {
                prefix: provider_type.to_string(),
                provider_type: provider_type.to_string(),
                backend: provider_backend(cfg, provider_type),
            });
        }
        sources.extend(of_type.into_iter().filter(|i| i.enabled).map(|i| source(i)));
    }

    // Then remote providers that have a key.
    sources.extend(
        instances
            .iter()
            .filter(|i| !LOCAL_LIST_TYPES.contains(&i.provider_type.as_str()) && i.provider_type != "apple")
            .filter(|i| i.enabled && i.api_key.as_ref().is_some_and(|key| !key.trim().is_empty()))
            .map(|i| source(i)),
    );

    sources
}

/// Chat completion request.
pub async fn chat(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let request: ChatRequest = serde_json::from_value(params).map_err(|e| RpcError {
        code: -32602,
        message: format!("Invalid params: {}", e),
    })?;

    let prepared = prepare_completion_request(request, false).await?;

    let response = complete_prepared(prepared).await?;

    Ok(serde_json::to_value(response).unwrap())
}

/// Run a prepared chat request.
///
/// The response names the provider the person picked. The model library names
/// the client it ran on, which is `llamafile` for LM Studio.
async fn complete_prepared(prepared: PreparedRequest) -> Result<ChatCompletion, RpcError> {
    let mut response = run_completion(prepared.request).await?;
    if prepared.provider.is_some() {
        response.provider = prepared.provider;
    }
    Ok(response)
}

/// Preserve explicit and configured choices before trying an on-device default.
async fn resolve_model(requested: Option<String>) -> Option<String> {
    // The Web Agents API accepts "default" as an explicit request for the current default.
    let requested = requested.filter(|model| model != "default");
    let configured = get_config().and_then(|config| config.effective_default_model());
    let apple_available = requested.is_none() && configured.is_none() && apple::is_available().await;
    choose_model(requested, configured, apple_available)
}

fn choose_model(
    requested: Option<String>,
    configured: Option<String>,
    apple_available: bool,
) -> Option<String> {
    requested
        .or(configured)
        .or_else(|| apple_available.then(|| apple::MODEL_ID.to_string()))
}

async fn run_completion(request: CompletionRequest) -> Result<ChatCompletion, RpcError> {
    if request.model.starts_with("apple:") {
        return apple::complete(request).await;
    }
    completion(request).await.map_err(|error| RpcError {
        code: -32001,
        message: format!("LLM error: {}", error),
    })
}

/// A chat request ready for the model library, with what the person picked.
struct PreparedRequest {
    request: CompletionRequest,
    /// The Harbor model ID the person picked, for example `lmstudio:qwen`.
    model: String,
    /// The picked provider's type, for example `lmstudio`. `None` when the
    /// model ID names no provider.
    provider: Option<String>,
}

/// Build the provider request used by chat and chat_stream.
async fn prepare_completion_request(
    request: ChatRequest,
    stream: bool,
) -> Result<PreparedRequest, RpcError> {
    // Use provided model or fall back to default
    let model = resolve_model(request.model.clone()).await.ok_or_else(|| RpcError {
        code: -32602,
        message: "No model specified and no default model configured".to_string(),
    })?;
    prepare_for_model(get_config().as_ref(), model, request, stream)
}

/// Build the provider request for a resolved Harbor model ID.
fn prepare_for_model(
    cfg: Option<&LlmConfig>,
    model: String,
    request: ChatRequest,
    stream: bool,
) -> Result<PreparedRequest, RpcError> {
    // Build messages, prepending system prompt if provided
    let mut messages: Vec<Message> = Vec::new();

    if let Some(system_prompt) = &request.system_prompt {
        messages.push(Message::system(system_prompt.clone()));
    }

    messages.extend(request.messages.into_iter().map(to_llm_message));

    // Convert tool definitions to any-llm format
    let tools: Option<Vec<Tool>> = request.tools.map(|defs| {
        defs.into_iter()
            .map(|d| Tool {
                tool_type: "function".to_string(),
                function: ToolFunction {
                    name: d.name,
                    description: d.description,
                    parameters: d.input_schema,
                },
            })
            .collect()
    });

    let routed = try_route_model(cfg, &model)?;

    Ok(PreparedRequest {
        request: CompletionRequest {
            model: routed.model,
            messages,
            tools,
            temperature: request.temperature,
            max_tokens: request.max_tokens,
            api_key: routed.api_key,
            api_base: routed.api_base,
            stream: stream.then_some(true),
            ..Default::default()
        },
        provider: picked_provider_type(cfg, &model),
        model,
    })
}

/// The type of the provider a Harbor model ID names: `lmstudio` for
/// `lmstudio:qwen`, and the instance's type for `studio-box:qwen`.
fn picked_provider_type(cfg: Option<&LlmConfig>, model: &str) -> Option<String> {
    let (provider, _) = model.split_once(':')?;
    let provider_type = cfg
        .and_then(|c| c.get_instance(provider))
        .map_or(provider, |instance| instance.provider_type.as_str());
    Some(provider_type.to_string())
}

/// Where a Harbor model ID runs in the model library.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RoutedModel {
    /// `<library provider>:<model>`, as the model library parses it.
    model: String,
    api_key: Option<String>,
    api_base: Option<String>,
}

/// LM Studio's local server address when none is configured.
const LM_STUDIO_DEFAULT_BASE_URL: &str = "http://localhost:1234/v1";

/// Provider types a person can configure.
///
/// LM Studio has no provider of its own in the model library: it serves an
/// OpenAI-compatible API, so `provider_backend` runs it on the library's keyless
/// OpenAI-compatible client (the one llamafile uses).
fn supported_provider_types() -> Vec<String> {
    let mut types = get_supported_providers();
    if !types.iter().any(|t| t == "lmstudio") {
        types.push("lmstudio".to_string());
    }
    types
}

/// Where a Harbor provider type or instance ID runs in the model library.
#[derive(Debug, Clone)]
struct Backend {
    /// The model-library provider, for example `llamafile` for LM Studio.
    provider: String,
    config: Option<ProviderConfig>,
    /// The person turned this instance off. Nothing should run on it or probe it.
    turned_off: bool,
    /// The instance's ID, or the type when no instance is configured.
    name: String,
}

/// Resolve a Harbor provider type or instance ID.
///
/// An instance ID resolves to its type, API key and base URL. A type resolves to
/// that type's default instance, if one is configured. LM Studio without a base
/// URL uses its default local server. An instance that's turned off gets no
/// settings at all, so callers must check `turned_off`.
fn provider_backend(cfg: Option<&LlmConfig>, provider: &str) -> Backend {
    let instance = cfg.and_then(|c| c.resolve_provider(provider));
    let provider_type = instance.map_or(provider, |i| i.provider_type.as_str());
    let backend = match provider_type {
        "lmstudio" => "llamafile",
        other => other,
    }
    .to_string();
    let name = instance.map_or(provider, |i| i.id.as_str()).to_string();

    if instance.is_some_and(|i| !i.enabled) {
        return Backend { provider: backend, config: None, turned_off: true, name };
    }

    let base_url = instance
        .and_then(|i| i.base_url.clone())
        .filter(|url| !url.trim().is_empty())
        .or_else(|| (provider_type == "lmstudio").then(|| LM_STUDIO_DEFAULT_BASE_URL.to_string()));

    let config = match instance {
        Some(i) => Some(ProviderConfig {
            api_key: Some(i.api_key.clone()),
            base_url,
            ..Default::default()
        }),
        None => base_url.map(|url| ProviderConfig {
            base_url: Some(url),
            ..Default::default()
        }),
    };

    Backend { provider: backend, config, turned_off: false, name }
}

/// Rewrite `<type or instance>:<model>` into the provider, key and base URL the
/// model library needs, so a named instance runs on its own settings.
///
/// A prompt to an instance that's turned off is refused. Rewriting it to its
/// type would run it on whatever key the library finds in the environment.
fn try_route_model(cfg: Option<&LlmConfig>, model: &str) -> Result<RoutedModel, RpcError> {
    let Some((provider, model_name)) = model.split_once(':') else {
        return Ok(RoutedModel {
            model: model.to_string(),
            api_key: None,
            api_base: None,
        });
    };
    let backend = provider_backend(cfg, provider);
    if backend.turned_off {
        return Err(RpcError {
            code: -32602,
            message: format!("Provider '{}' is turned off", backend.name),
        });
    }
    let (api_key, api_base) = backend
        .config
        .map(|c| (c.api_key.flatten(), c.base_url))
        .unwrap_or((None, None));
    Ok(RoutedModel {
        model: format!("{}:{}", backend.provider, model_name),
        api_key,
        api_base,
    })
}

/// Get the actual provider type from an instance ID or type string.
fn resolve_provider_type(provider: &str) -> Option<String> {
    let cfg = get_config()?;
    
    // First check if it's an instance ID
    if let Some(instance) = cfg.get_instance(provider) {
        return Some(instance.provider_type.clone());
    }
    
    // Otherwise assume it's a provider type
    Some(provider.to_string())
}

// =============================================================================
// RPC-specific types
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatRequest {
    #[serde(default)]
    pub model: Option<String>,
    pub messages: Vec<ChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    /// System prompt to prepend
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    /// Tools available for the model to call
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ToolDefinition>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    /// For tool responses
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// For assistant messages: the tool calls the model made (as returned in
    /// `choices[0].message.tool_calls`). Providers like OpenAI and Anthropic
    /// require these before any `tool` message that answers them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
}

/// Convert an RPC chat message into an any-llm message.
fn to_llm_message(m: ChatMessage) -> Message {
    match m.role.as_str() {
        "system" => Message::system(m.content),
        "user" => Message::user(m.content),
        "assistant" => match m.tool_calls {
            Some(calls) if !calls.is_empty() => {
                let content = (!m.content.is_empty()).then_some(m.content);
                Message::assistant_with_tool_calls(content, calls)
            }
            _ => Message::assistant(m.content),
        },
        "tool" => Message::tool(m.tool_call_id.unwrap_or_default(), m.content),
        _ => Message::user(m.content),
    }
}

/// Tool definition for the chat API
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default = "default_input_schema")]
    pub input_schema: serde_json::Value,
}

fn default_input_schema() -> serde_json::Value {
    serde_json::json!({ "type": "object", "properties": {} })
}

// =============================================================================
// Configuration RPC handlers
// =============================================================================

/// List supported provider types (for UI dropdown).
pub async fn list_provider_types() -> Result<serde_json::Value, RpcError> {
    let mut types = supported_provider_types();
    if apple::is_available().await {
        types.push("apple".to_string());
    }
    let cfg = get_config();

    let type_info: Vec<serde_json::Value> = types
        .iter()
        .map(|t| {
            let instance_count = cfg
                .as_ref()
                .map(|c| c.get_instances_by_type(t).len())
                .unwrap_or(0);

            let needs_api_key = matches!(t.as_str(), "openai" | "anthropic" | "mistral" | "groq");
            let is_local = config::is_local_provider_type(t);

            serde_json::json!({
                "type": t,
                "needs_api_key": needs_api_key,
                "is_local": is_local,
                "instance_count": instance_count,
                "automatic": t == "apple",
            })
        })
        .collect();

    Ok(serde_json::json!({ "provider_types": type_info }))
}

/// List all configured provider instances.
pub async fn list_providers() -> Result<serde_json::Value, RpcError> {
    let mut supported_types = supported_provider_types();
    let apple_available = apple::is_available().await;
    if apple_available {
        supported_types.push("apple".to_string());
    }
    let cfg = get_config().unwrap_or_default();

    // Check which local providers are actually running
    let mut local_available: std::collections::HashSet<String> = std::collections::HashSet::new();
    for local_type in &["ollama", "llamafile", "lmstudio"] {
        let backend = provider_backend(Some(&cfg), local_type);
        if backend.turned_off {
            continue;
        }
        let status = check_provider(&backend.provider, backend.config).await;
        if status.available {
            local_available.insert(local_type.to_string());
        }
    }

    if apple_available {
        local_available.insert("apple".to_string());
    }

    let mut provider_info: Vec<serde_json::Value> = Vec::new();

    // Add configured instances
    for instance in cfg.providers.values() {
        let needs_api_key = matches!(instance.provider_type.as_str(), "openai" | "anthropic" | "mistral" | "groq");
        let is_local = config::is_local_provider_type(&instance.provider_type);
        let is_global_default = cfg.default_provider.as_deref() == Some(&instance.id);
        let is_available = is_local && local_available.contains(&instance.provider_type);

        provider_info.push(serde_json::json!({
            "id": instance.id,
            "type": instance.provider_type,
            "automatic": instance.provider_type == "apple",
            "name": instance.name,
            "configured": instance.enabled && (is_local || instance.api_key.is_some()),
            "needs_api_key": needs_api_key,
            "is_local": is_local,
            "is_default": is_global_default,
            "is_type_default": instance.is_type_default,
            "has_api_key": instance.api_key.is_some(),
            "base_url": instance.base_url,
            "available": is_available || (!is_local && instance.api_key.is_some()),
        }));
    }

    // Add unconfigured provider types (for backwards compat with old UI)
    // For local providers that are running, mark them as auto-detected
    for ptype in &supported_types {
        let has_instance = cfg.get_instances_by_type(ptype).len() > 0;
        if !has_instance {
            let needs_api_key = matches!(ptype.as_str(), "openai" | "anthropic" | "mistral" | "groq");
            let is_local = config::is_local_provider_type(ptype);
            let is_available = local_available.contains(ptype.as_str());
            
            // Auto-detected local providers show as configured
            let auto_configured = is_local && is_available;

            provider_info.push(serde_json::json!({
                "id": ptype,
                "type": ptype,
                "automatic": ptype == "apple",
                "name": if auto_configured { format!("{} (auto-detected)", get_type_display_name(ptype)) } else { get_type_display_name(ptype) },
                "configured": auto_configured,
                "needs_api_key": needs_api_key,
                "is_local": is_local,
                "is_default": false,
                "is_type_default": false,
                "available": is_available,
                "has_api_key": false,
            }));
        }
    }

    Ok(serde_json::json!({ 
        "providers": provider_info,
        "default_provider": cfg.default_provider,
    }))
}

/// Get display name for a provider type
fn get_type_display_name(provider_type: &str) -> String {
    match provider_type {
        "apple" => "Apple Intelligence".to_string(),
        "ollama" => "Ollama".to_string(),
        "llamafile" => "Llamafile".to_string(),
        "openai" => "OpenAI".to_string(),
        "anthropic" => "Anthropic".to_string(),
        "mistral" => "Mistral".to_string(),
        "groq" => "Groq".to_string(),
        "lmstudio" => "LM Studio".to_string(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(c) => c.to_uppercase().chain(chars).collect(),
                None => other.to_string(),
            }
        }
    }
}

/// Check a specific provider's status.
/// Accepts either an instance ID or a provider type.
pub async fn check_provider_status(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let provider_param = params
        .get("provider")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'provider' parameter".to_string(),
        })?;

    // Resolve to provider type for the check
    let provider_type = resolve_provider_type(provider_param)
        .unwrap_or_else(|| provider_param.to_string());
    
    if provider_type == "apple" {
        let available = apple::is_available().await;
        return Ok(serde_json::json!({ "provider": "apple", "available": available }));
    }
    let backend = provider_backend(get_config().as_ref(), provider_param);
    if backend.turned_off {
        return Ok(serde_json::json!({
            "provider": provider_type,
            "available": false,
            "error": format!("Provider '{}' is turned off", backend.name),
        }));
    }
    let mut status = check_provider(&backend.provider, backend.config).await;
    // Report the provider the person asked about, not the library client behind it.
    status.provider = provider_type;

    Ok(serde_json::to_value(status).unwrap())
}

/// Update or create a provider instance.
/// If 'id' is provided, updates existing instance.
/// If only 'provider' (type) is provided, creates a new instance or updates existing if only one.
pub async fn configure_provider(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let instance_id = params.get("id").and_then(|v| v.as_str());
    let provider_type = params.get("provider").and_then(|v| v.as_str());
    if provider_type == Some("apple") {
        return Err(automatic_provider_error());
    }
    let name = params.get("name").and_then(|v| v.as_str());
    let api_key = params.get("api_key").and_then(|v| v.as_str()).map(String::from);
    let base_url = params.get("base_url").and_then(|v| v.as_str()).map(String::from);
    let enabled = params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);

    let mut cfg = get_config().unwrap_or_default();

    let result_id: String;

    if let Some(id) = instance_id {
        // Update existing instance
        if let Some(instance) = cfg.get_instance_mut(id) {
            if let Some(n) = name {
                instance.name = n.to_string();
            }
            if api_key.is_some() {
                instance.api_key = api_key;
            }
            if base_url.is_some() || params.get("base_url").is_some() {
                instance.base_url = base_url;
            }
            instance.enabled = enabled;
            result_id = id.to_string();
        } else {
            return Err(RpcError {
                code: -32602,
                message: format!("Provider instance '{}' not found", id),
            });
        }
    } else if let Some(ptype) = provider_type {
        // Check if there's already an instance of this type
        let existing = cfg.get_instances_by_type(ptype);
        
        if existing.len() == 1 && instance_id.is_none() {
            // Update the single existing instance
            let existing_id = existing[0].id.clone();
            if let Some(instance) = cfg.get_instance_mut(&existing_id) {
                if let Some(n) = name {
                    instance.name = n.to_string();
                }
                if api_key.is_some() {
                    instance.api_key = api_key;
                }
                if base_url.is_some() || params.get("base_url").is_some() {
                    instance.base_url = base_url;
                }
                instance.enabled = enabled;
            }
            result_id = existing_id;
        } else {
            // Create new instance
            let display_name = name
                .map(String::from)
                .unwrap_or_else(|| get_type_display_name(ptype));
            
            let mut instance = ProviderInstance::new(ptype, &display_name);
            instance.api_key = api_key;
            instance.base_url = base_url;
            instance.enabled = enabled;
            
            result_id = cfg.add_instance(instance);
        }
    } else {
        return Err(RpcError {
            code: -32602,
            message: "Missing 'provider' or 'id' parameter".to_string(),
        });
    }

    set_config(cfg.clone());

    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }

    Ok(serde_json::json!({
        "ok": true,
        "id": result_id,
    }))
}

fn automatic_provider_error() -> RpcError {
    RpcError {
        code: -32602,
        message: "Apple Intelligence is detected automatically and needs no provider configuration"
            .to_string(),
    }
}

/// Add a new provider instance.
pub async fn add_provider(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let provider_type = params
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'type' parameter".to_string(),
        })?;

    if provider_type == "apple" {
        return Err(automatic_provider_error());
    }

    let name = params
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'name' parameter".to_string(),
        })?;

    let api_key = params.get("api_key").and_then(|v| v.as_str()).map(String::from);
    let base_url = params.get("base_url").and_then(|v| v.as_str()).map(String::from);

    // Validate provider type
    let supported = supported_provider_types();
    if !supported.contains(&provider_type.to_string()) {
        return Err(RpcError {
            code: -32602,
            message: format!("Unsupported provider type: {}", provider_type),
        });
    }

    let mut cfg = get_config().unwrap_or_default();
    
    let mut instance = ProviderInstance::new(provider_type, name);
    instance.api_key = api_key;
    instance.base_url = base_url;
    
    let id = cfg.add_instance(instance);
    set_config(cfg.clone());

    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }

    Ok(serde_json::json!({
        "ok": true,
        "id": id,
    }))
}

/// Remove a provider instance.
pub async fn remove_provider(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let instance_id = params
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'id' parameter".to_string(),
        })?;

    let mut cfg = get_config().unwrap_or_default();
    
    let removed = cfg.remove_instance(instance_id);
    if removed.is_none() {
        return Err(RpcError {
            code: -32602,
            message: format!("Provider instance '{}' not found", instance_id),
        });
    }

    set_config(cfg.clone());

    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }

    Ok(serde_json::json!({
        "ok": true,
    }))
}

/// Set the global default provider.
pub async fn set_default_provider(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let instance_id = params
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'id' parameter".to_string(),
        })?;

    let mut cfg = get_config().unwrap_or_default();
    
    if !cfg.set_global_default(instance_id) {
        return Err(RpcError {
            code: -32602,
            message: format!("Provider instance '{}' not found", instance_id),
        });
    }

    set_config(cfg.clone());

    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }

    Ok(serde_json::json!({
        "ok": true,
        "default_provider": instance_id,
    }))
}

/// Set the type default for a provider.
pub async fn set_type_default(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let instance_id = params
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'id' parameter".to_string(),
        })?;

    let mut cfg = get_config().unwrap_or_default();
    
    if !cfg.set_type_default(instance_id) {
        return Err(RpcError {
            code: -32602,
            message: format!("Provider instance '{}' not found", instance_id),
        });
    }

    set_config(cfg.clone());

    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }

    Ok(serde_json::json!({
        "ok": true,
    }))
}

/// Get current configuration (safe version without API keys).
pub async fn get_configuration() -> Result<serde_json::Value, RpcError> {
    let cfg = get_config().unwrap_or_default();

    let providers: serde_json::Map<String, serde_json::Value> = cfg
        .providers
        .iter()
        .map(|(k, v)| {
            (
                k.clone(),
                serde_json::json!({
                    "id": v.id,
                    "type": v.provider_type,
                    "name": v.name,
                    "enabled": v.enabled,
                    "has_api_key": v.api_key.is_some(),
                    "base_url": v.base_url,
                    "is_type_default": v.is_type_default,
                }),
            )
        })
        .collect();

    Ok(serde_json::json!({
        "version": cfg.version,
        "default_model": resolve_model(None).await,
        "default_provider": cfg.default_provider,
        "providers": providers
    }))
}

/// Set default model (legacy - sets the default_model field).
pub async fn set_default_model(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let model = params
        .get("model")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'model' parameter".to_string(),
        })?;

    let mut cfg = get_config().unwrap_or_default();
    cfg.default_model = Some(model.to_string());
    set_config(cfg.clone());

    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }

    Ok(serde_json::json!({
        "ok": true,
        "default_model": model
    }))
}

// =============================================================================
// Configured Models (Named Aliases)
// =============================================================================

/// List all configured models.
pub async fn list_configured_models() -> Result<serde_json::Value, RpcError> {
    let cfg = get_config().unwrap_or_default();
    
    let models = configured_model_rows(&cfg, apple::is_available().await);
    Ok(serde_json::json!({ "models": models }))
}

fn configured_model_rows(cfg: &LlmConfig, apple_available: bool) -> Vec<serde_json::Value> {
    let default_model = cfg.effective_default_model();
    let default_alias = cfg
        .models
        .iter()
        .find(|model| model.is_default && Some(&model.model_id) == default_model.as_ref())
        .or_else(|| {
            cfg.models
                .iter()
                .find(|model| Some(&model.model_id) == default_model.as_ref())
        });
    let mut models: Vec<serde_json::Value> = cfg
        .models
        .iter()
        .map(|model| {
            serde_json::json!({
                "name": model.name,
                "model_id": model.model_id,
                "is_default": default_alias.is_some_and(|default| default.name == model.name),
            })
        })
        .collect();
    if apple_available
        && !cfg
            .models
            .iter()
            .any(|model| model.model_id == apple::MODEL_ID)
    {
        let mut name = "Apple Intelligence".to_string();
        let mut suffix = 1;
        while cfg.models.iter().any(|model| model.name == name) {
            suffix += 1;
            name = format!("Apple Intelligence ({})", suffix);
        }
        models.push(serde_json::json!({
            "name": name,
            "model_id": apple::MODEL_ID,
            "is_default": default_model.is_none() || default_model.as_deref() == Some(apple::MODEL_ID),
            "automatic": true,
        }));
    }
    models
}

/// `llm.model_locality { model }` -> `{ is_local }`: whether a model runs on
/// this machine, by its provider (a named instance resolves to its type).
/// The extension uses this to tell local prompts from remote ones.
pub async fn model_locality(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let model = params
        .get("model")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError::invalid_params("llm.model_locality needs a model"))?;
    let cfg = get_config().unwrap_or_default();
    Ok(serde_json::json!({ "is_local": cfg.is_local_model(model) }))
}

/// Return metadata for each configured model (e.g. local vs remote).
/// Companion to list_configured_models; use model_id to correlate.
pub async fn get_configured_models_metadata() -> Result<serde_json::Value, RpcError> {
    let cfg = get_config().unwrap_or_default();
    Ok(configured_models_metadata(&cfg, apple::is_available().await))
}

fn configured_models_metadata(cfg: &LlmConfig, apple_available: bool) -> serde_json::Value {
    let metadata: Vec<serde_json::Value> = configured_model_rows(cfg, apple_available)
        .iter()
        .map(|model| {
            let model_id = model["model_id"].as_str().unwrap_or_default();
            serde_json::json!({ "model_id": model_id, "is_local": cfg.is_local_model(model_id) })
        })
        .collect();
    serde_json::json!({ "metadata": metadata })
}

/// Add a configured model.
pub async fn add_configured_model(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let model_id = params
        .get("model_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'model_id' parameter".to_string(),
        })?;
    
    let name = params.get("name").and_then(|v| v.as_str());
    
    let mut cfg = get_config().unwrap_or_default();
    let final_name = cfg.add_model(model_id, name);
    set_config(cfg.clone());
    
    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }
    
    Ok(serde_json::json!({
        "ok": true,
        "name": final_name,
        "model_id": model_id,
    }))
}

/// Remove a configured model.
pub async fn remove_configured_model(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let name = params
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'name' parameter".to_string(),
        })?;
    
    let mut cfg = get_config().unwrap_or_default();
    let removed = cfg.remove_model(name);
    
    if !removed {
        return Err(RpcError {
            code: -32602,
            message: format!("Model '{}' not found", name),
        });
    }
    
    set_config(cfg.clone());
    
    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }
    
    Ok(serde_json::json!({
        "ok": true,
    }))
}

/// Set a configured model as default.
pub async fn set_configured_model_default(params: serde_json::Value) -> Result<serde_json::Value, RpcError> {
    let name = params
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| RpcError {
            code: -32602,
            message: "Missing 'name' parameter".to_string(),
        })?;
    
    let mut cfg = get_config().unwrap_or_default();
    
    // Get the model_id before setting as default
    let model_id = cfg.models.iter()
        .find(|m| m.name == name)
        .map(|m| m.model_id.clone());
    
    if !cfg.set_default_model_by_name(name) {
        return Err(RpcError {
            code: -32602,
            message: format!("Model '{}' not found", name),
        });
    }
    
    // Also update the legacy default_model field so chat() picks it up
    if let Some(model_id) = model_id {
        cfg.default_model = Some(model_id);
    }
    
    set_config(cfg.clone());
    
    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config: {}", e);
    }
    
    Ok(serde_json::json!({
        "ok": true,
        "default": name,
    }))
}

// =============================================================================
// Streaming Chat
// =============================================================================

/// Stream event for chat completion
#[derive(Debug, Clone, Serialize)]
pub struct StreamEvent {
    pub id: serde_json::Value,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<serde_json::Value>,
}

/// Streaming chat completion.
/// Sends stream events to the provided channel.
pub async fn chat_stream(
    request_id: serde_json::Value,
    params: serde_json::Value,
    event_tx: mpsc::Sender<StreamEvent>,
) {
    // Parse request
    let request: Result<ChatRequest, _> = serde_json::from_value(params);
    
    match request {
        Ok(request) => {
            let prepared = match prepare_completion_request(request, true).await {
                Ok(prepared) => prepared,
                Err(error) => {
                    let _ = event_tx.send(StreamEvent {
                        id: request_id,
                        event_type: "error".to_string(),
                        token: None,
                        tool_calls: None,
                        finish_reason: None,
                        model: None,
                        error: Some(serde_json::json!({
                            "code": error.code,
                            "message": error.message
                        })),
                    }).await;
                    return;
                }
            };
            stream_prepared(request_id, prepared, event_tx).await;
        }
        Err(e) => {
            let _ = event_tx.send(StreamEvent {
                id: request_id,
                event_type: "error".to_string(),
                token: None,
                tool_calls: None,
                finish_reason: None,
                model: None,
                error: Some(serde_json::json!({
                    "code": -32602,
                    "message": format!("Invalid params: {}", e)
                })),
            }).await;
        }
    }
}

/// Stream a prepared chat request's events to `event_tx`.
async fn stream_prepared(
    request_id: serde_json::Value,
    prepared: PreparedRequest,
    event_tx: mpsc::Sender<StreamEvent>,
) {
    let completion_request = prepared.request;
    // Events name the model the person picked, not the routed library ID
    // (`lmstudio:qwen`, not `llamafile:qwen`).
    let model = prepared.model;

    // Apple's native helper returns a complete response. Emit its text and
    // tool calls together, followed by the normal terminal event.
    if completion_request.model.starts_with("apple:") {
        match apple::complete(completion_request).await {
            Ok(response) => {
                for event in apple_stream_events(request_id, response) {
                    if event_tx.send(event).await.is_err() {
                        break;
                    }
                }
            }
            Err(error) => {
                let _ = event_tx.send(StreamEvent {
                    id: request_id,
                    event_type: "error".to_string(),
                    token: None,
                    tool_calls: None,
                    finish_reason: None,
                    model: Some(model),
                    error: Some(serde_json::json!({ "code": error.code, "message": error.message })),
                }).await;
            }
        }
        return;
    }

    // Try to create stream
    match completion_stream(completion_request).await {
        Ok(mut stream) => {
            while let Some(chunk_result) = stream.next().await {
                let event = match chunk_result {
                    Ok(chunk) => {
                        let content = chunk.choices.get(0)
                            .and_then(|c| c.delta.content.as_ref())
                            .cloned();
                        
                        let finish_reason = chunk.choices.get(0)
                            .and_then(|c| c.finish_reason.as_ref())
                            .map(|r| format!("{:?}", r));
                        
                        StreamEvent {
                            id: request_id.clone(),
                            event_type: if finish_reason.is_some() { "done".to_string() } else { "token".to_string() },
                            token: content,
                            tool_calls: None,
                            finish_reason,
                            model: Some(model.clone()),
                            error: None,
                        }
                    }
                    Err(e) => {
                        StreamEvent {
                            id: request_id.clone(),
                            event_type: "error".to_string(),
                            token: None,
                            tool_calls: None,
                            finish_reason: None,
                            model: Some(model.clone()),
                            error: Some(serde_json::json!({
                                "code": -32001,
                                "message": format!("Stream error: {}", e)
                            })),
                        }
                    }
                };
                
                let is_done = event.event_type == "done" || event.event_type == "error";
                if event_tx.send(event).await.is_err() {
                    break; // Receiver dropped
                }
                if is_done {
                    break;
                }
            }
        }
        Err(e) => {
            let _ = event_tx.send(StreamEvent {
                id: request_id,
                event_type: "error".to_string(),
                token: None,
                tool_calls: None,
                finish_reason: None,
                model: Some(model),
                error: Some(serde_json::json!({
                    "code": -32001,
                    "message": format!("Failed to start stream: {}", e)
                })),
            }).await;
        }
    }
}

fn apple_stream_events(
    request_id: serde_json::Value,
    response: ChatCompletion,
) -> Vec<StreamEvent> {
    let choice = &response.choices[0];
    vec![
        StreamEvent {
            id: request_id.clone(),
            event_type: "token".to_string(),
            token: match &choice.message.content {
                any_llm::MessageContent::Text(text) => Some(text.clone()),
                _ => None,
            },
            tool_calls: choice.message.tool_calls.clone(),
            finish_reason: None,
            model: Some(response.model.clone()),
            error: None,
        },
        StreamEvent {
            id: request_id,
            event_type: "done".to_string(),
            token: None,
            tool_calls: None,
            finish_reason: choice
                .finish_reason
                .as_ref()
                .map(|reason| format!("{:?}", reason)),
            model: Some(response.model),
            error: None,
        },
    ]
}

#[cfg(test)]
mod message_tests {
    use super::*;
    use any_llm::MessageRole;

    fn msg(json: serde_json::Value) -> Message {
        to_llm_message(serde_json::from_value(json).unwrap())
    }

    fn request() -> ChatRequest {
        serde_json::from_value(serde_json::json!({
            "model": "ollama:test",
            "system_prompt": "Answer briefly.",
            "temperature": 0.25,
            "max_tokens": 32,
            "messages": [
                { "role": "user", "content": "What time is it?" },
                { "role": "assistant", "content": "", "tool_calls": [{
                    "id": "call_1", "type": "function",
                    "function": { "name": "time_now", "arguments": "{}" }
                }] },
                { "role": "tool", "content": "12:00", "tool_call_id": "call_1" }
            ],
            "tools": [{ "name": "time_now", "description": "Get time" }]
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn configuration_reports_default_used_by_both_chat_modes() {
        let mut cfg = LlmConfig::default();
        cfg.add_model("ollama:old", Some("old"));
        cfg.add_model("ollama:next", Some("next"));
        cfg.default_model = Some("ollama:old".into());
        cfg.remove_model("old");
        set_config(cfg);
        assert_eq!(
            get_configuration().await.unwrap()["default_model"],
            "ollama:next"
        );
        for stream in [false, true] {
            for model in [None, Some("default".to_string())] {
                let mut req = request();
                req.model = model;
                assert_eq!(prepare_completion_request(req, stream).await.unwrap().request.model, "ollama:next");
            }
        }
        let mut disabled = LlmConfig::default();
        let mut provider = ProviderInstance::with_id("apple-legacy", "apple", "Apple Intelligence");
        provider.enabled = false;
        disabled.add_instance(provider);
        set_config(disabled);
        assert!(!apple::is_available().await);
        set_config(LlmConfig::default());
    }

    #[test]
    fn apple_default_selection_preserves_explicit_and_saved_choices() {
        assert_eq!(
            choose_model(None, None, true).as_deref(),
            Some("apple:system")
        );
        assert_eq!(choose_model(None, None, false), None);
        assert_eq!(
            choose_model(None, Some("ollama:saved".into()), true).as_deref(),
            Some("ollama:saved")
        );
        assert_eq!(
            choose_model(
                Some("openai:explicit".into()),
                Some("ollama:saved".into()),
                true
            )
            .as_deref(),
            Some("openai:explicit")
        );
    }

    #[test]
    fn automatic_apple_rows_track_availability_and_effective_defaults() {
        let mut cfg = LlmConfig::default();
        assert!(configured_model_rows(&cfg, false).is_empty());
        let rows = configured_model_rows(&cfg, true);
        assert_eq!(rows[0]["model_id"], "apple:system");
        assert_eq!(rows[0]["is_default"], true);
        assert_eq!(rows[0]["automatic"], true);
        cfg.default_model = Some("apple:system".into());
        assert_eq!(configured_model_rows(&cfg, true)[0]["is_default"], true);
        cfg.add_model("ollama:saved", Some("Apple Intelligence"));
        cfg.default_model = Some("ollama:saved".into());
        let rows = configured_model_rows(&cfg, true);
        assert_eq!(rows[0]["is_default"], true);
        assert_eq!(rows[1]["is_default"], false);
        assert_ne!(rows[0]["name"], rows[1]["name"]);
        cfg.add_model("apple:system", Some("Saved Apple"));
        assert_eq!(configured_model_rows(&cfg, true).len(), 2);
    }

    #[test]
    fn apple_stream_preserves_tool_calls_and_finishes_once() {
        let response: ChatCompletion = serde_json::from_value(serde_json::json!({
            "id": "apple-test", "object": "chat.completion", "created": 0, "model": "apple:system",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": null,
                "tool_calls": [{"id": "call_time", "type": "function", "function": {"name": "time_now", "arguments": "{}"}}]}, "finish_reason": "tool_calls"}]
        })).unwrap();
        let events = apple_stream_events(serde_json::json!("req-1"), response);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].id, "req-1");
        assert_eq!(events[0].event_type, "token");
        assert_eq!(events[0].tool_calls.as_ref().unwrap()[0].id, "call_time");
        assert_eq!(events[1].event_type, "done");
        assert_eq!(events[1].finish_reason.as_deref(), Some("ToolCalls"));
    }

    #[tokio::test]
    async fn apple_rejects_manual_provider_configuration() {
        assert_eq!(
            add_provider(serde_json::json!({"type": "apple", "name": "Apple"}))
                .await
                .unwrap_err()
                .code,
            -32602
        );
        assert_eq!(
            configure_provider(serde_json::json!({"provider": "apple", "enabled": false}))
                .await
                .unwrap_err()
                .code,
            -32602
        );
    }

    #[test]
    fn configured_models_metadata_marks_lm_studio_and_named_local_instances_local() {
        let mut cfg = config::LlmConfig::default();
        cfg.add_instance(ProviderInstance::with_id("my-ollama", "ollama", "Home"));
        cfg.add_instance(ProviderInstance::with_id("work-openai", "openai", "Work"));
        for model in ["lmstudio:qwen", "my-ollama:llama3", "work-openai:gpt-4o"] {
            cfg.add_model(model, None);
        }
        let metadata = configured_models_metadata(&cfg, false);
        let local: Vec<(String, bool)> = metadata["metadata"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| (m["model_id"].as_str().unwrap().to_string(), m["is_local"].as_bool().unwrap()))
            .collect();
        assert_eq!(
            local,
            vec![
                ("lmstudio:qwen".to_string(), true),
                ("my-ollama:llama3".to_string(), true),
                ("work-openai:gpt-4o".to_string(), false),
            ]
        );
    }

    fn instance(id: &str, provider_type: &str, api_key: Option<&str>, base_url: Option<&str>) -> ProviderInstance {
        let mut instance = ProviderInstance::with_id(id, provider_type, id);
        instance.api_key = api_key.map(String::from);
        instance.base_url = base_url.map(String::from);
        instance
    }

    #[test]
    fn named_instance_prompt_runs_as_its_type_with_its_key_and_base_url() {
        let mut cfg = LlmConfig::default();
        cfg.add_instance(instance("openai-main", "openai", Some("sk-main"), None));
        cfg.add_instance(instance("work-openai", "openai", Some("sk-work"), Some("https://work.example/v1")));
        cfg.add_instance(instance("my-ollama", "ollama", None, Some("http://10.0.0.5:11434")));

        assert_eq!(
            try_route_model(Some(&cfg), "work-openai:gpt-4o").unwrap(),
            RoutedModel {
                model: "openai:gpt-4o".into(),
                api_key: Some("sk-work".into()),
                api_base: Some("https://work.example/v1".into()),
            }
        );
        assert_eq!(
            try_route_model(Some(&cfg), "my-ollama:llama3:8b").unwrap(),
            RoutedModel {
                model: "ollama:llama3:8b".into(),
                api_key: None,
                api_base: Some("http://10.0.0.5:11434".into()),
            }
        );
        // A type prefix still uses that type's default instance.
        assert_eq!(
            try_route_model(Some(&cfg), "openai:gpt-4o").unwrap(),
            RoutedModel {
                model: "openai:gpt-4o".into(),
                api_key: Some("sk-main".into()),
                api_base: None,
            }
        );
    }

    #[test]
    fn unconfigured_provider_prompt_passes_through() {
        assert_eq!(
            try_route_model(None, "ollama:llama3").unwrap(),
            RoutedModel { model: "ollama:llama3".into(), api_key: None, api_base: None }
        );
        assert_eq!(
            try_route_model(Some(&LlmConfig::default()), "llamafile:mistral").unwrap(),
            RoutedModel { model: "llamafile:mistral".into(), api_key: None, api_base: None }
        );
    }

    #[test]
    fn lm_studio_prompt_reaches_lm_studio_without_an_api_key() {
        // Unconfigured: LM Studio's default server, through the keyless OpenAI-compatible client.
        assert_eq!(
            try_route_model(None, "lmstudio:qwen2.5-7b").unwrap(),
            RoutedModel {
                model: "llamafile:qwen2.5-7b".into(),
                api_key: None,
                api_base: Some(LM_STUDIO_DEFAULT_BASE_URL.into()),
            }
        );

        // A configured instance, by type or by its own ID, uses its base URL.
        let mut cfg = LlmConfig::default();
        cfg.add_instance(instance("studio-box", "lmstudio", None, Some("http://studio.local:1234/v1")));
        for model in ["lmstudio:qwen", "studio-box:qwen"] {
            assert_eq!(
                try_route_model(Some(&cfg), model).unwrap(),
                RoutedModel {
                    model: "llamafile:qwen".into(),
                    api_key: None,
                    api_base: Some("http://studio.local:1234/v1".into()),
                },
                "{model}"
            );
        }
    }

    /// Serve one OpenAI-compatible chat completion and return the raw request.
    async fn fake_openai_compatible_server() -> (String, tokio::task::JoinHandle<String>) {
        let body = r#"{"id":"c1","object":"chat.completion","created":1,"model":"qwen","choices":[{"index":0,"message":{"role":"assistant","content":"hi from studio"},"finish_reason":"stop"}]}"#;
        fake_server("application/json", body.to_string()).await
    }

    /// Serve one OpenAI-compatible streamed chat completion.
    async fn fake_openai_compatible_stream_server() -> (String, tokio::task::JoinHandle<String>) {
        let chunk = |delta: &str, finish: &str| {
            format!(
                r#"data: {{"id":"c1","object":"chat.completion.chunk","created":1,"model":"qwen","choices":[{{"index":0,"delta":{delta},"finish_reason":{finish}}}]}}"#
            )
        };
        let body = format!(
            "{}\n\n{}\n\ndata: [DONE]\n\n",
            chunk(r#"{"role":"assistant","content":"hi"}"#, "null"),
            chunk("{}", r#""stop""#),
        );
        fake_server("text/event-stream", body).await
    }

    /// Serve one HTTP response and return the raw request.
    async fn fake_server(content_type: &'static str, body: String) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut received = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = socket.read(&mut buf).await.unwrap();
                received.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&received).into_owned();
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let length = text[..head_end]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    if received.len() >= head_end + 4 + length {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: {}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                content_type,
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&received).into_owned()
        });
        (base_url, handle)
    }

    #[tokio::test]
    async fn lm_studio_prompt_is_sent_to_the_configured_lm_studio_server() {
        let (base_url, server) = fake_openai_compatible_server().await;
        let mut cfg = LlmConfig::default();
        cfg.add_instance(instance("studio-box", "lmstudio", None, Some(&base_url)));

        let routed = try_route_model(Some(&cfg), "studio-box:qwen").unwrap();
        let response = completion(CompletionRequest {
            model: routed.model,
            messages: vec![Message::user("hello")],
            api_key: routed.api_key,
            api_base: routed.api_base,
            ..Default::default()
        })
        .await
        .expect("LM Studio prompt should complete");

        let request = server.await.unwrap();
        assert!(request.starts_with("POST /v1/chat/completions "), "{request}");
        assert!(request.contains(r#""model":"qwen""#), "{request}");
        assert!(
            !request.to_ascii_lowercase().contains("authorization: bearer sk-"),
            "no OpenAI key may reach LM Studio: {request}"
        );
        match &response.choices[0].message.content {
            any_llm::MessageContent::Text(text) => assert_eq!(text, "hi from studio"),
            other => panic!("unexpected content: {other:?}"),
        }
    }

    #[test]
    fn prompt_to_a_turned_off_instance_is_refused_not_rerouted() {
        let mut cfg = LlmConfig::default();
        cfg.add_instance(instance("openai-main", "openai", Some("sk-main"), None));
        let mut work = instance("work-openai", "openai", Some("sk-work"), Some("https://work.example/v1"));
        work.enabled = false;
        cfg.add_instance(work);

        // Rewriting to `openai:` would run it on the library's OPENAI_API_KEY fallback.
        let error = try_route_model(Some(&cfg), "work-openai:gpt-4o").unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("work-openai"), "{}", error.message);
        assert!(error.message.contains("turned off"), "{}", error.message);

        // The enabled instance of the same type still runs.
        assert_eq!(try_route_model(Some(&cfg), "openai:gpt-4o").unwrap().api_key.as_deref(), Some("sk-main"));
    }

    #[test]
    fn turned_off_lm_studio_is_neither_prompted_nor_probed() {
        let mut cfg = LlmConfig::default();
        let mut studio = instance("studio-box", "lmstudio", None, Some("http://studio.local:9999/v1"));
        studio.enabled = false;
        cfg.add_instance(studio);

        assert!(try_route_model(Some(&cfg), "lmstudio:qwen").is_err());
        let backend = provider_backend(Some(&cfg), "lmstudio");
        assert!(backend.turned_off);
        assert!(backend.config.is_none(), "{:?}", backend.config.map(|c| c.base_url));
    }

    #[test]
    fn lm_studio_status_and_models_use_the_lm_studio_server() {
        let backend = provider_backend(None, "lmstudio");
        assert_eq!(backend.provider, "llamafile");
        assert_eq!(
            backend.config.and_then(|c| c.base_url).as_deref(),
            Some(LM_STUDIO_DEFAULT_BASE_URL)
        );

        let mut cfg = LlmConfig::default();
        cfg.add_instance(instance("my-ollama", "ollama", None, Some("http://10.0.0.5:11434")));
        let backend = provider_backend(Some(&cfg), "my-ollama");
        assert_eq!(backend.provider, "ollama");
        assert_eq!(backend.config.and_then(|c| c.base_url).as_deref(), Some("http://10.0.0.5:11434"));
    }

    /// `prefix → (type, base URL, API key)` for each model source.
    fn source_map(cfg: Option<&LlmConfig>) -> std::collections::BTreeMap<String, (String, Option<String>, Option<String>)> {
        let sources = model_sources(cfg);
        let map: std::collections::BTreeMap<_, _> = sources
            .iter()
            .map(|s| {
                let config = s.backend.config.clone().unwrap_or_default();
                (
                    s.prefix.clone(),
                    (s.provider_type.clone(), config.base_url, config.api_key.flatten()),
                )
            })
            .collect();
        assert_eq!(map.len(), sources.len(), "duplicate prefixes: {:?}", sources.iter().map(|s| &s.prefix).collect::<Vec<_>>());
        map
    }

    #[test]
    fn model_list_offers_each_enabled_instance_under_its_own_id() {
        let mut cfg = LlmConfig::default();
        cfg.add_instance(instance("my-ollama", "ollama", None, Some("http://10.0.0.5:11434")));
        cfg.add_instance(instance("home-ollama", "ollama", None, Some("http://10.0.0.6:11434")));
        cfg.add_instance(instance("studio-box", "lmstudio", None, Some("http://studio.local:1234/v1")));
        cfg.add_instance(instance("openai-main", "openai", Some("sk-main"), None));
        cfg.add_instance(instance("work-openai", "openai", Some("sk-work"), Some("https://work.example/v1")));
        let mut off = instance("old-openai", "openai", Some("sk-old"), None);
        off.enabled = false;
        cfg.add_instance(off);
        cfg.add_instance(instance("keyless-anthropic", "anthropic", None, None));
        // An empty key would make the library fall back to OPENAI_API_KEY.
        cfg.add_instance(instance("blank-openai", "openai", Some("  "), None));

        let s = |v: &str| Some(v.to_string());
        let row = |t: &str, base: Option<String>, key: Option<String>| (t.to_string(), base, key);
        assert_eq!(
            source_map(Some(&cfg)),
            [
                ("home-ollama", row("ollama", s("http://10.0.0.6:11434"), None)),
                // No llamafile instance is configured: its default server, under the type.
                ("llamafile", row("llamafile", None, None)),
                ("my-ollama", row("ollama", s("http://10.0.0.5:11434"), None)),
                ("openai-main", row("openai", None, s("sk-main"))),
                ("studio-box", row("lmstudio", s("http://studio.local:1234/v1"), None)),
                ("work-openai", row("openai", s("https://work.example/v1"), s("sk-work"))),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect()
        );

        // Local types first, in a fixed order, then remote instances; instances by ID.
        assert_eq!(
            model_sources(Some(&cfg)).into_iter().map(|s| s.prefix).collect::<Vec<_>>(),
            ["home-ollama", "my-ollama", "llamafile", "studio-box", "openai-main", "work-openai"].map(String::from).to_vec()
        );

        // Picking a listed model runs it on the instance it came from.
        for source in model_sources(Some(&cfg)) {
            let routed = try_route_model(Some(&cfg), &format!("{}:m", source.prefix)).unwrap();
            let config = source.backend.config.unwrap_or_default();
            assert_eq!(routed.api_base, config.base_url, "{}", source.prefix);
            assert_eq!(routed.api_key, config.api_key.flatten(), "{}", source.prefix);
        }
    }

    #[test]
    fn model_list_without_configuration_lists_the_local_defaults() {
        let expected: Vec<String> = ["llamafile", "lmstudio", "ollama"].map(String::from).to_vec();
        assert_eq!(source_map(None).into_keys().collect::<Vec<_>>(), expected);
        assert_eq!(source_map(Some(&LlmConfig::default())).into_keys().collect::<Vec<_>>(), expected);
    }

    #[test]
    fn model_list_leaves_out_a_turned_off_local_instance() {
        let mut cfg = LlmConfig::default();
        let mut studio = instance("studio-box", "lmstudio", None, Some("http://studio.local:1234/v1"));
        studio.enabled = false;
        cfg.add_instance(studio);
        // Neither the instance nor LM Studio's default server.
        assert_eq!(
            source_map(Some(&cfg)).into_keys().collect::<Vec<_>>(),
            ["llamafile", "ollama"].map(String::from).to_vec()
        );
    }

    fn user_request() -> ChatRequest {
        serde_json::from_value(serde_json::json!({
            "messages": [{ "role": "user", "content": "hello" }]
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn lm_studio_chat_response_names_lm_studio_not_its_client() {
        for model in ["lmstudio:qwen", "studio-box:qwen"] {
            let (base_url, server) = fake_openai_compatible_server().await;
            let mut cfg = LlmConfig::default();
            cfg.add_instance(instance("studio-box", "lmstudio", None, Some(&base_url)));

            let prepared = prepare_for_model(Some(&cfg), model.to_string(), user_request(), false).unwrap();
            let response = complete_prepared(prepared).await.expect("chat should complete");
            server.await.unwrap();

            assert_eq!(response.provider.as_deref(), Some("lmstudio"), "{model}");
            assert_eq!(serde_json::to_value(&response).unwrap()["provider"], "lmstudio", "{model}");
        }
    }

    #[tokio::test]
    async fn lm_studio_stream_events_name_the_picked_model() {
        let (base_url, server) = fake_openai_compatible_stream_server().await;
        let mut cfg = LlmConfig::default();
        cfg.add_instance(instance("studio-box", "lmstudio", None, Some(&base_url)));

        let prepared = prepare_for_model(Some(&cfg), "lmstudio:qwen".to_string(), user_request(), true).unwrap();
        let (tx, mut rx) = mpsc::channel(16);
        stream_prepared(serde_json::json!("s1"), prepared, tx).await;
        server.await.unwrap();

        let mut events = Vec::new();
        while let Ok(event) = rx.try_recv() {
            events.push(event);
        }
        assert_eq!(
            events.iter().map(|e| e.event_type.as_str()).collect::<Vec<_>>(),
            ["token", "done"],
            "{events:?}"
        );
        assert_eq!(events[0].token.as_deref(), Some("hi"));
        for event in &events {
            assert_eq!(event.model.as_deref(), Some("lmstudio:qwen"), "{event:?}");
        }
    }

    #[test]
    fn lm_studio_is_a_supported_provider_type() {
        let types = supported_provider_types();
        assert!(types.iter().any(|t| t == "lmstudio"), "{types:?}");
        assert!(types.iter().any(|t| t == "ollama"), "{types:?}");
    }

    #[test]
    fn apple_system_model_is_local() {
        assert!(config::LlmConfig::default().is_local_model("apple:system"));
        assert!(!config::LlmConfig::default().is_local_model("openai:gpt-4o"));
    }

    #[test]
    fn configured_apple_model_needs_no_provider_credentials() {
        let mut config = LlmConfig::default();
        config.add_model("apple:system", Some("Apple Intelligence"));
        assert_eq!(
            config.effective_default_model().as_deref(),
            Some("apple:system")
        );
    }

    #[tokio::test]
    async fn streaming_request_prepends_system_prompt() {
        let prepared = prepare_completion_request(request(), true).await.unwrap().request;
        assert!(matches!(prepared.messages[0].role, MessageRole::System));
        assert_eq!(
            serde_json::to_value(&prepared.messages[0]).unwrap()["content"],
            "Answer briefly."
        );
    }

    #[tokio::test]
    async fn streaming_request_keeps_tool_definitions() {
        let prepared = prepare_completion_request(request(), true).await.unwrap().request;
        let tools = prepared.tools.expect("streaming tools kept");
        assert_eq!(tools[0].tool_type, "function");
        assert_eq!(tools[0].function.name, "time_now");
        assert_eq!(tools[0].function.description.as_deref(), Some("Get time"));
        assert_eq!(tools[0].function.parameters, default_input_schema());
    }

    #[tokio::test]
    async fn chat_modes_prepare_identical_options_and_tool_history() {
        let chat = prepare_completion_request(request(), false).await.unwrap().request;
        let mut stream = prepare_completion_request(request(), true).await.unwrap().request;
        assert_eq!(stream.stream, Some(true));
        assert_eq!(stream.temperature, Some(0.25));
        assert_eq!(stream.max_tokens, Some(32));
        assert_eq!(stream.model, "ollama:test");
        stream.stream = None;
        assert_eq!(
            serde_json::to_value(chat).unwrap(),
            serde_json::to_value(&stream).unwrap()
        );
        assert_eq!(
            stream.messages[2].tool_calls.as_ref().unwrap()[0].id,
            "call_1"
        );
        assert_eq!(stream.messages[3].tool_call_id.as_deref(), Some("call_1"));
    }

    #[tokio::test]
    async fn requests_without_optional_fields_keep_the_user_message() {
        for stream in [false, true] {
            let request = serde_json::from_value(serde_json::json!({
                "model": "ollama:test",
                "messages": [{ "role": "user", "content": "hello" }]
            }))
            .unwrap();
            let prepared = prepare_completion_request(request, stream).await.unwrap().request;
            assert_eq!(prepared.messages.len(), 1);
            assert!(matches!(prepared.messages[0].role, MessageRole::User));
            assert!(prepared.tools.is_none());
            assert_eq!(prepared.stream, stream.then_some(true));
        }
    }

    #[tokio::test]
    async fn chat_modes_reject_invalid_request_fields() {
        let params = serde_json::json!({
            "model": "ollama:test", "messages": "not an array"
        });
        let error = chat(params.clone()).await.unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.starts_with("Invalid params:"));
        let (tx, mut rx) = mpsc::channel(1);
        chat_stream(serde_json::json!("invalid-request"), params, tx).await;
        let event = rx.recv().await.unwrap();
        assert_eq!(event.event_type, "error");
        assert_eq!(event.id, "invalid-request");
        assert_eq!(event.error.unwrap()["code"], -32602);
    }

    #[test]
    fn assistant_tool_calls_are_passed_through() {
        let m = msg(serde_json::json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [{
                "id": "call_1",
                "type": "function",
                "function": { "name": "time_now", "arguments": "{}" }
            }]
        }));
        assert!(matches!(m.role, MessageRole::Assistant));
        let calls = m.tool_calls.expect("tool_calls kept");
        assert_eq!(calls[0].id, "call_1");
        assert_eq!(calls[0].function.name, "time_now");
    }

    #[test]
    fn plain_assistant_message_has_no_tool_calls() {
        let m = msg(serde_json::json!({ "role": "assistant", "content": "hi" }));
        assert!(m.tool_calls.is_none());
    }

    #[test]
    fn tool_message_keeps_role_and_call_id() {
        let m = msg(serde_json::json!({
            "role": "tool", "content": "12:00", "tool_call_id": "call_1"
        }));
        assert!(matches!(m.role, MessageRole::Tool));
        assert_eq!(m.tool_call_id.as_deref(), Some("call_1"));
    }
}
