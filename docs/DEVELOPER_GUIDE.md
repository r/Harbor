# Harbor Developer Guide

**Build web applications using the Web Agent API.**

This guide is for developers who want to build web applications using the **[Web Agent API](../spec/)** — the JavaScript APIs (`LanguageModel`, the Prompt API, and `window.agent`) that enable AI agent capabilities in web pages.

Harbor is an implementation of the Web Agent API. If you're looking to install Harbor as an end user, see [User Guide](USER_GUIDE.md). If you're contributing to Harbor itself, see [Contributing](../CONTRIBUTING.md).

---

## Quick Links

| Resource | Description |
|----------|-------------|
| [Web Agent API Spec](../spec/) | The specification this guide helps you use |
| [Web Agent API Docs](./WEB_AGENTS_API.md) | Complete injected API documentation with examples |
| **[Testing your app](./TESTING_YOUR_APP.md)** | Unit tests (mock) and E2E (Playwright + Harbor) — generate harness from `scripts/generate-test-harness.mjs` |
| **[LLMS.txt](./LLMS.txt)** | **AI-optimized reference for Claude, Cursor, Copilot** |
| [Sessions Guide](./SESSIONS_GUIDE.md) | When to use `LanguageModel` vs `agent.sessions` |
| [Demo Code](../demo/) | Working examples you can run locally |
| [Architecture](../ARCHITECTURE.md) | Harbor's system design |

> **Using an AI coding assistant?** Point it to **[LLMS.txt](./LLMS.txt)** — it contains everything an AI needs to rapidly build with the Web Agent API.

---

## What You Can Build

With the Web Agent API, your web application can:

- **Generate text** with local AI models (Ollama, llamafile)
- **Call MCP tools** like file access, GitHub, databases, web search
- **Run autonomous agent tasks** that use tools to accomplish goals
- **Read the active tab** for page summarization or context
- **Bring Your Own Chatbot (BYOC)** — integrate with the user's own AI while providing site-specific tools

All with user consent and local-first privacy.

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Getting Started](#getting-started)
3. [Web Page APIs](#web-page-apis)
   - [LanguageModel API](#languagemodel-api)
   - [window.agent API](#windowagent-api)
4. [Permission System](#permission-system)
5. [Bridge Protocol](#bridge-protocol)
6. [MCP Host](#mcp-host)
7. [LLM Integration](#llm-integration)
8. [Installer](#installer)
9. [Error Handling](#error-handling)
10. [TypeScript Definitions](#typescript-definitions)
11. [Bring Your Own Chatbot (BYOC)](#bring-your-own-chatbot-byoc)

---

## Architecture Overview

Harbor has a hybrid architecture with two execution paths:

```
┌─────────────────────────┐   postMessage    ┌──────────────────────────┐
│      Web Page           │ ◄───────────────► │  Page-world script       │
│  LanguageModel / agent  │                   │  (injected.ts)           │
└─────────────────────────┘                   └───────────┬──────────────┘
                                                          │ content-script.ts,
                                                          │ then chrome.runtime
                                                          ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                     Browser Extension (Chrome/Firefox)                   │
│  ┌────────────────────────┐    ┌────────────────────────────────────┐  │
│  │ In-Browser MCP Runtime │    │ Native Bridge Communication        │  │
│  │ • WASM servers         │    │ • LLM requests                     │  │
│  │ • Remote/site servers  │    │ • JS servers (bridge's QuickJS)    │  │
│  └────────────────────────┘    └────────────────┬───────────────────┘  │
└─────────────────────────────────────────────────┼───────────────────────┘
                                                  │ Native Messaging (JSON)
                                                  ▼
                                      ┌──────────────────────────┐
                                      │     Rust Bridge          │
                                      │     (bridge-rs)          │
                                      └───────────┬──────────────┘
                                                  │
                                                  ┌───────────────┴──────────────┐
                                                  ▼                               ▼
                                          ┌──────────────┐              ┌──────────────┐
                                          │ LLM Provider │              │ QuickJS      │
                                          │ (Ollama...)  │              │ Runtime (JS  │
                                          │              │              │ MCP servers) │
                                          └──────────────┘              └──────────────┘
```

A WASM or remote/site MCP server never reaches the bridge at all — it's hosted entirely in the extension's own in-browser runtime (`extension/src/wasm/`, `extension/src/mcp/`). Prompts to an LLM provider and calls to a **JS** MCP server cross native messaging into the Rust bridge; the JS server itself then runs sandboxed in the bridge's QuickJS runtime (`bridge-rs/src/js/`), not as an `npx`/`uvx` subprocess. So do several other things this diagram leaves out: the person's own ACP agent (`acp.*`, the primary path for a site's model/tool calls once one is configured — see [ACP_BACKEND_DESIGN.md](ACP_BACKEND_DESIGN.md)), OAuth flows (`oauth.*`), and the person's outside agent reaching into page tools (`page_tools.*`, `agent_tabs.*`, `host_request`). See the [Method Registry](#bridge-protocol) below for the full list, and [MCP_HOST.md](MCP_HOST.md) for the MCP picture.

### Data Flow

**In-Browser Path (WASM and remote/site MCP servers):**
1. **Web Page** → Starts `window.agent.run()`, which may use the person's installed tools, or calls `agent.mcp.register()` for its own server
2. **Content Script** → Routes to background script
3. **Background Script** → Executes via the in-browser WASM runtime, or connects directly to the remote/site server (SSE, WebSocket or streamable HTTP)
4. **Response** → Flows back through the same chain

**Native Bridge Path (LLM / JS MCP servers):**
1. **Web Page** → Calls `LanguageModel.create()` then `.prompt()`, or `agent.run()` with a JS-runtime tool
2. **Content Script** → Routes to background script
3. **Background Script** → Sends a native message (`llm.*` or `js.*`) to the Rust bridge
4. **Rust Bridge** → Executes via the configured LLM provider, or the QuickJS sandbox running the JS server's code
5. **Response** → Flows back through the same chain

This is the path a page's own calls take. The person's own ACP agent, OAuth flows, and the person's outside agent reaching into page tools cross the same native messaging channel by other methods (`acp.*`, `oauth.*`, `page_tools.*`/`agent_tabs.*`) — see the [Method Registry](#bridge-protocol) below.

---

## Getting Started

### Prerequisites

- **Node.js** 18+ and npm (for building extension)
- **Rust** toolchain (for building bridge)
- **Firefox** 128+ or **Chrome** 120+
- An LLM provider (Ollama or llamafile) - optional, for AI features

### Development Setup

Harbor is a single browser extension: core platform (MCP servers, native bridge, chat) and page API (injects `LanguageModel` and `window.agent` into web pages) in one.

```bash
# 1. Clone with submodules
git clone --recurse-submodules https://github.com/r/harbor.git
cd harbor

# 2. Build the Harbor extension
cd extension
npm install
npm run build          # Firefox
npm run build:chrome   # Chrome
cd ..

# 3. Build the Rust bridge
cd bridge-rs
cargo build --release
./install.sh
cd ..

# 4. Load the extension in your browser
# Firefox: about:debugging → Load Temporary Add-on
#   - extension/dist-firefox/manifest.json
# Chrome: chrome://extensions → Developer mode → Load unpacked
#   - extension/dist-chrome/
#   - Run bridge-rs/install.sh to register the stable Harbor extension ID
```

→ See [Firefox Setup](QUICKSTART_FIREFOX.md) or [Chrome Setup](QUICKSTART_CHROME.md) for detailed instructions.

On macOS with Homebrew's libvips installed, sharp may try to build from source
and fail with `Please add node-addon-api to your dependencies`. Retry the
extension install using sharp's prebuilt binaries:

```bash
SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm install --prefix extension
```

Run these from the repository root, then retry `npm run build`.
See [sharp's installation guide](https://sharp.pixelplumbing.com/install/#building-from-source).

The Harbor extension's build puts every bundle and page at the root of
`dist-firefox/` or `dist-chrome/`. So at runtime, load `permission-prompt.html`,
not `dist/permission-prompt.html`. If you add a page or script, add it to
`entryPoints` or the copy steps in `extension/build.mjs`. The test
`extension/src/__tests__/runtime-paths.test.ts` fails when a runtime path, or a
script or stylesheet a page loads, isn't something the build produces.

### Quick Test

```javascript
// In browser console on any page
if (window.agent) {
  const result = await window.agent.requestPermissions({
    scopes: ['model:prompt'],
    reason: 'Test Harbor installation'
  });
  console.log('Granted:', result.granted);
}
```

---

## Web Page APIs

The Web Agent API exposes two global objects to web pages: `LanguageModel` for text generation and `window.agent` for tools and agent capabilities.

### Detecting the Web Agent API

```javascript
// Check if Web Agent API is available
if (typeof window.agent !== 'undefined') {
  console.log('Web Agent API is available');
}

// Wait for provider to be ready (Harbor-specific event)
window.addEventListener('agent-ready', () => {
  console.log('Harbor is ready to use');
});
```

---

### LanguageModel API

Harbor implements the [Prompt API](https://webmachinelearning.github.io/prompt-api/)'s `LanguageModel` for text generation, rather than a Harbor-specific API. See [spec/explainer.md](../spec/explainer.md#languagemodel-prompt-api) for the full Web IDL and where Harbor differs from the spec.

#### LanguageModel.create(options?)

Create a new text generation session with conversation history. **`create()` asks the person for the `model:prompt` grant itself** if the page doesn't already have it, and rejects with `NotAllowedError` on Deny — there's no separate `requestPermissions()` step for this one scope.

**Signature:**
```typescript
LanguageModel.create(options?: LanguageModelCreateOptions): Promise<LanguageModel>
```

There's no `model` or `provider` option: the person picks what answers, in Harbor, not your code.

**Example:**
```javascript
// create() asks for the model:prompt grant itself, if this page doesn't have it yet
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are a helpful coding assistant.' }],
});

// Simple prompt
const response = await session.prompt('Explain async/await in JavaScript');
console.log(response);

// Follow-up (session maintains context)
const followUp = await session.prompt('Show me an example');
console.log(followUp);

// Streaming — a ReadableStream of string deltas, readable with for-await
for await (const chunk of session.promptStreaming('Write a haiku')) {
  process.stdout.write(chunk);
}

// Clean up
session.destroy();
```

---

### window.agent API

The `window.agent` API provides permission management, MCP tools, and agent capabilities.

#### agent.requestPermissions(options)

Request permission scopes from the user. Shows a permission prompt if needed.

**Signature:**
```typescript
agent.requestPermissions(options: {
  scopes: PermissionScope[];
  reason?: string;
  tools?: string[];  // Specific tools needed (for mcp:tools.call)
}): Promise<PermissionGrantResult>
```

**Permission Scopes:**

| Scope | Description |
|-------|-------------|
| `model:prompt` | Generate text using AI models |
| `model:tools` | Use AI with tool calling |
| `mcp:tools.list` | List available MCP tools |
| `mcp:tools.call` | Execute MCP tools |
| `mcp:servers.register` | Register a site's own MCP server (BYOC) |
| `browser:activeTab.read` | Read content from active tab |
| `browser:activeTab.interact` | Click, fill, scroll, select on the active tab |
| `browser:activeTab.screenshot` | Capture a screenshot of the active tab |
| `browser:navigate` | Navigate the active tab |
| `browser:tabs.read` | See open tabs' URLs and titles |
| `browser:tabs.create` | Open and control new tabs |
| `web:fetch` | CORS-bypassing fetch via the extension |
| `chat:open` | Open the browser's chat UI |

All 13 scopes, their prompt text, grant lifetimes and the typed actions and policy tiers behind them are in [PERMISSIONS.md](./PERMISSIONS.md).

**Grant Types:**

| Grant | Meaning |
|-------|---------|
| `granted-always` | Persisted permission for this origin |
| `granted-once` | Temporary (expires after ~10 minutes or tab close) |
| `denied` | User explicitly denied |
| `not-granted` | Never requested |

**Example:**
```javascript
const result = await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  reason: 'This app uses AI to help you with tasks.',
});

if (result.granted) {
  console.log('All permissions granted');
} else {
  // Check individual scopes
  for (const [scope, grant] of Object.entries(result.scopes)) {
    console.log(`${scope}: ${grant}`);
  }
}
```

---

#### agent.permissions.list()

Get current permission status for this origin.

```typescript
const status = await window.agent.permissions.list();
console.log('Origin:', status.origin);
console.log('Scopes:', status.scopes);
```

---

#### Tools

There is no `agent.tools.list()` or `agent.tools.call()`. A page reaches
its own tools through WebMCP (`document.modelContext.registerTool()`,
`getTools()`, `executeTool()`, below). A page cannot list or call the
person's installed MCP tools directly — only the person's agent does,
inside `agent.run()` (gated by `mcp:tools.list` and `mcp:tools.call`, plus
the origin's tool allowlist) or `agent.chat.open()` on the person's own
agent.

---

#### agent.browser.activeTab.readability()

Extract readable text content from the currently active browser tab.

**Requires:** `browser:activeTab.read` permission

```typescript
const tab = await window.agent.browser.activeTab.readability();
console.log('URL:', tab.url);
console.log('Title:', tab.title);
console.log('Content:', tab.text.slice(0, 500));
```

---

#### agent.run(options)

Run an autonomous agent task with access to tools. Returns an async iterator of events.

The agent is offered every tool the site may use: the installed tools it was granted, plus the site's own tools. A page can't narrow that list for a single run.

**Requires:** both `model:prompt` and `model:tools` permissions, plus `mcp:tools.list` and `mcp:tools.call` for tool access

**Signature:**
```typescript
agent.run(options: {
  task: string;
  maxToolCalls?: number;   // Default: 5
  systemPrompt?: string;
}): AsyncIterable<RunEvent>
```

**Event Types:**
```typescript
type RunEvent =
  | { type: 'thinking'; content: string }
  | { type: 'tool_call'; tool: string; args: Record<string, unknown> }
  | { type: 'tool_result'; tool: string; result: unknown }
  | { type: 'final'; output: string }
  | { type: 'error'; error: ApiError };
```

**Example:**
```javascript
// Basic agent run
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['github/list_repos'],
  reason: 'List your GitHub repos',
});

for await (const event of window.agent.run({
  task: 'What GitHub repos do I have?'
})) {
  switch (event.type) {
    case 'thinking':
      console.log('Thinking:', event.content);
      break;
    case 'tool_call':
      console.log('Calling:', event.tool);
      break;
    case 'tool_result':
      console.log('Result:', event.result);
      break;
    case 'final':
      console.log('\n\nFinal:', event.output);
      break;
    case 'error':
      console.error('Error:', event.error.message);
      break;
  }
}

// With a smaller tool-call budget
for await (const event of window.agent.run({
  task: 'Save a note about this meeting',
  maxToolCalls: 3
})) {
  // handle events...
}

// return() on the run's iterator stops it at once, even while it
// waits on the model or a tool. Leaving a for-await loop calls it too,
// but only when the next event arrives.
const run = window.agent.run({ task: 'Research this topic thoroughly' })[Symbol.asyncIterator]();
setTimeout(() => run.return(), 30000);   // or from a Stop button

for (let r = await run.next(); !r.done; r = await run.next()) {
  // handle r.value...
}
```

---

## Permission System

Harbor uses a layered, capability-based permission system. The
canonical reference is [`docs/PERMISSIONS.md`](./PERMISSIONS.md); the
short version below is what you need when reading or modifying the
extension code.

### Security Model

1. **Single chokepoint.** Every page-facing handler routes through
   `requireAction(...)` in
   `extension/src/agents/handlers/helpers.ts`, which calls into the
   `PolicyEngine`. There is no other path from the page to a tool,
   model, or browser primitive.
2. **Typed actions.** Each call is described by an action like
   `model.prompt.local`, `tool.call`, `browser.read.activeTab`, or
   `network.egress.cross_origin`. Actions carry metadata (effect tier,
   locality, reversibility, default labels) that drive the engine's
   defaults.
3. **Tiered ladder.** The engine evaluates each action through a
   fixed ladder: Ambient → Managed Deny → Sensitivity Gate →
   Information-Flow Check → Watchdog Containment
   → Policy Allow Rule → Policy Ask Rule → Per-Origin Grant →
   Default-for-Effect. Tiers 1–4 are a safety floor that user policy
   cannot override.
4. **Sessions.** Every active agent session is origin-bound state:
   the capabilities it asked for (LLM and browser only; no tool
   capability), its limits (TTL), its history, and its usage. The
   engine checks origin grants, not sessions. Tool budgets live on
   `agent.run()`'s own `maxToolCalls`, not on a session.
5. **Audit.** Every decision lands in
   `extension/src/policy/audit.ts` and shows up in the sidebar's
   Activity panel, with a "Why?" trace.
6. **Per-origin grants** remain a first-class concept and are
   resolved at Tier 8 (`extension/src/policy/origin-grants.ts`).
   `requestPermissions` on the page side maps to this tier.

### Storage

| Surface | Where it lives | Notes |
|---|---|---|
| Per-origin grants | `browser.storage.local` (`harbor_origin_permissions`) | Resolved at Tier 8. Same storage `requestPermissions` writes to. |
| Audit ring buffer | In-memory in `extension/src/policy/audit.ts` | ~5,000 records. Wiped on extension restart. |
| Watchdog state | In-memory in `extension/src/policy/watchdog.ts` | Per-origin, reset from the sidebar. |
| Policy documents | `browser.storage.managed` (managed) + `browser.storage.local` (user, under `harbor_policy_v2`) | Loaded by `extension/src/policy/store.ts`. |

---

## Bridge Protocol

The extension talks to `bridge-rs` over native messaging: length-prefixed JSON on the bridge's stdin/stdout. Most calls are a JSON-RPC-shaped request/response (`native_messaging.rs`, `rpc/mod.rs`); a few other message shapes also appear on the same channel, below.

### Message Format

```typescript
interface RpcMessage {
  type: 'rpc';
  id: string | number;
  method: string;       // e.g. "llm.chat", "js.call", "oauth.start_flow"
  params?: unknown;
}

// The bridge's actual reply carries type: 'rpc_response'
interface RpcResponse {
  type: 'rpc_response';
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string };
}
```

`llm.chat_stream` and `acp.open` are streaming methods: the bridge answers with a series of `{ type: 'stream', id, event }` messages instead of one `RpcResponse`. A `host_request`/`host_response` pair (not an extension-initiated RPC) is how the bridge asks the extension to do something on its behalf — opening or reading a tab the person's outside agent asked for (`agent_tabs.rs`). The bridge also emits `{ type: 'console', server_id, level, message }` for a JS server's console calls, and `{ type: 'status', status, message }` on its own startup — neither is a reply to any request.

### Method Registry

The full, current list is the handler registry in `bridge-rs/src/rpc/mod.rs` — this is the ground truth; each method name below runs the matching module function.

| Namespace | Methods |
|---|---|
| `llm.*` | `health`, `chat`, `chat_stream`, `cancel_stream`, `list_providers`, `list_provider_types`, `check_provider`, `configure_provider`, `add_provider`, `remove_provider`, `set_default_provider`, `set_type_default`, `get_config`, `set_default_model`, `list_models`, `list_configured_models`, `get_configured_models_metadata`, `model_locality`, `add_configured_model`, `remove_configured_model`, `set_configured_model_default` |
| `js.*` | `start_server`, `stop_server`, `call` (one call into a running JS server), `list_servers` — the QuickJS sandbox; see [MCP_HOST.md](MCP_HOST.md) |
| `oauth.*` | `start_flow`, `get_tokens`, `status`, `revoke`, `list_providers`, `get_credentials_status`, `set_credentials`, `remove_credentials` — see [OAUTH_GUIDE.md](OAUTH_GUIDE.md) |
| `mcp.*` | `register_tools`, `unregister_tools`, `list_tools`, `call_tool`, `poll_pending_calls`, `submit_call_result` — the tool registry sync built for Safari (where the extension's WASM/remote servers can't reach Web Agents directly over HTTP), but it runs in any browser whenever the bridge is up, not just Safari; not a bridge-side MCP client |
| `fs.*` | `read`, `write`, `list` — registered stubs; each one currently answers `-32002 "Filesystem access not implemented"`. JS servers have no filesystem access today. |
| `acp.*` | `list_agents`, `get_agents`, `resolve_command`, `close`, plus the streaming `open` and the inline-dispatched `send`/`save_agents` — never answered over the Safari HTTP/WebSocket surface |
| `page_tools.*` | `open`, `close` — the person's outside agent opening/using a page's tools (`AGENT_REACHES_TABS.md`); also never over HTTP |
| `agent_tabs.*` | `info` (the relay itself is a `host_request`, not a method the extension calls) |

There is no `catalog.*` or `install_server`/`check_runtimes`-style installer namespace: the Directory's bundled-server list is static data in the extension (`extension/src/directory.ts`), not a bridge-hosted catalog. See [Installer](#installer) below.

---

## MCP Host

See [MCP_HOST.md](MCP_HOST.md) for the full picture. In short: a WASM server runs in the extension's own sandbox; a JS server runs in the bridge's QuickJS sandbox, reached over native messaging (`js.*`); and a remote or site-registered server (SSE, WebSocket or streamable HTTP) is connected to directly from the extension (`extension/src/mcp/remote-transport.ts`). There's no separate `host/*.ts` permission or rate-limit layer — every tool list and tool call goes through the same `requireAction` chokepoint described in [Permission System](#permission-system) above, under `tool.list`/`tool.call`. Tool identity is `{serverId}/{toolName}` either way (`extension/src/page-api/tool-id.ts`).

There's no curated "Directory" catalog service, either: the bundled-server list the sidebar's Directory page shows is static data in `extension/src/directory.ts`.

---

## LLM Integration

### Internal bridge chat contract

The native bridge accepts `llm.chat` and `llm.chat_stream` requests with
`messages`, optional `model`, `system_prompt`, `tools`, `temperature`, and
`max_tokens`. Both modes use the same request preparation: `system_prompt`
is prepended as a system message, and tool definitions use
`{ name, description?, input_schema }`. Existing assistant tool calls and tool
response IDs are preserved. Streaming forwards tools to the provider; its
existing token/done/error events do not expose tool-call deltas.

`llm.model_locality { model }` answers `{ is_local }`: whether the model's provider runs on this machine. The part of the model ID before the first `:` names a provider instance, resolved to its type, or a provider type; `ollama`, `llamafile`, `lmstudio` and `apple` are local. Harbor's policy check uses it to classify a page's prompt as local or remote.

`llm.chat` and `llm.chat_stream` resolve the model ID's prefix the same way before calling the provider: an instance ID runs as its type, with that instance's API key and base URL, and `lmstudio` runs on an OpenAI-compatible client at `http://localhost:1234/v1` unless the instance sets another base URL. A prompt to a provider instance that's turned off fails with `-32602` and "Provider '<id>' is turned off".

An `llm.chat` response's `provider` is the type of the provider the model ID names (`lmstudio`, or an instance's type), not the model library's client (`llamafile` for LM Studio). `llm.chat_stream` events carry the model ID as requested (`lmstudio:qwen`, `my-ollama:llama3`), not the ID the bridge routed it to.

`llm.list_models` asks each configured, enabled provider instance for its models and lists them as `<instance id>:<model>`, with `provider` set to the instance's type, so picking one runs it on the instance it came from. A local type (`ollama`, `llamafile`, `lmstudio`) with no configured instance is listed under the type, at its default local server. Instances that are turned off, and remote instances without an API key, aren't listed. Apple Intelligence, when available, is listed as `apple:system`.

`llm.cancel_stream { id }` stops a running `llm.chat_stream` by its request
id: the bridge aborts the stream's task, which drops the request to the
provider, and answers `{ cancelled }` (`false` if the stream had already
ended). The extension sends it when the caller of a stream stops reading,
for example when a page breaks out of `promptStreaming()` or closes its tab.

Ollama history includes assistant tool calls with structured JSON arguments in
both chat modes. Tool-only assistant turns keep empty text; the page agent loop
uses the structured calls followed by tool results without a synthetic text
summary. Ollama tool-call arguments must encode a JSON object; malformed or
non-object arguments fail as an invalid request before inference.

Harbor's extension API (`extension-api.ts`) keeps its `system` field and maps
it to the bridge's `system_prompt`. Non-streaming bridge replies are
OpenAI-compatible `{ choices, model, ... }` completions. Harbor consumers use
the shared `llm/chat-response.ts` normalizer, directly or through
`bridgeChat`, for text, message/tool calls, model and finish reason. Null
content in a tool-only reply becomes empty text while the message and
original choices are preserved; malformed completions fail instead of
appearing to succeed with no reply. Extension pages keep their background RPC
transport and share only the parser.

Harbor has no cross-extension entry point: it registers no
`onMessageExternal`/`onConnectExternal` listener, so no other extension can
reach it. A page's call reaches Harbor through `page-api/harbor-core.ts`,
which calls `extension-api.ts` (for `llm.*`, `mcp.*`, `session.*`, `system.*`
and `permissions.*`) or the agent router in-process, inside Harbor's own
background. Every call still passes through the same policy gate
(`gatePageCall`/`requireAction`) using the page's origin, which `page-api/background.ts`
takes from the connecting port's `sender` — never from the message itself.


Harbor supports multiple LLM providers for local inference.

### Supported Providers

| Provider | Default URL | Notes |
|----------|-------------|-------|
| llamafile | `localhost:8080` | Local |
| Ollama | `localhost:11434` | Local |
| LM Studio | `localhost:1234/v1` | Local; keyless OpenAI-compatible client, so no API key is ever sent to it |
| Apple Intelligence | — | Local; macOS on Apple Silicon only, via a bundled Swift helper (`bridge-rs/src/llm/apple.rs`), listed as `apple:system` |
| OpenAI API | — | Remote; needs an API key |
| Anthropic API | — | Remote; needs an API key |

You can add more than one instance of a provider, each with its own name, API key and base URL, for example a second Ollama on another machine. A model ID's prefix names either a provider type (`ollama:llama3`, which uses that type's default instance) or an instance (`my-ollama:llama3`). The bridge runs an instance's prompts as its type, with that instance's key and base URL. A prompt to an instance that's turned off is refused.

### Calling the Bridge from the Extension

There's no `LLMManager` class; extension code calls the bridge's `llm.*` RPC methods (see [Method Registry](#bridge-protocol)) directly, through a small typed wrapper:

```typescript
import { bridgeChat } from './llm/chat.js';

// A normalized ChatCompletion, from the bridge's llm.chat
const response = await bridgeChat({
  messages: [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'Hello!' },
  ],
  model: 'ollama:llama3',   // optional; omit to use the configured default
  tools: [ /* { name, description?, input_schema } */ ],
});
```

Streaming goes through `bridgeStreamRequest('llm.chat_stream', ...)` (`extension/src/llm/bridge-client.ts`), consumed as the series of token/done/error events `native_messaging.rs` emits for that method; see [Internal bridge chat contract](#internal-bridge-chat-contract) above.

### Tool Calling Support

Ollama requires version 0.3.0+ for native tool calling.

---

## Installer

There's no package installer, runtime detection, or process-isolation mode: nothing here spawns `npx`, `uvx` or Docker. "Installing" a server means adding a manifest to the extension's own storage.

### Server Types and Where They Come From

There's no "MCP Servers" panel or "Add Server" dialog. Install happens from **Settings → Harbor's built-in model → Tools** (shown only while Harbor's built-in model is selected), which has three entry points: **Directory** (one-click install of bundled servers, plus a URL/file field that goes through `package-loader.ts`, resolving `scriptUrl`/`moduleUrl` and fetching or embedding the code), **+ Remote** (a form for `remote`-runtime servers), and **+ File** (uploads a `.wasm` or `.json` file directly to the background, without going through `package-loader.ts` — a raw manifest's `scriptUrl`/`moduleUrl` is stored as-is and resolved later, which fails for a relative URL).

| Runtime | Source | Runs in |
|---|---|---|
| `wasm` | A bundled server (`extension/src/directory.ts`'s `BUNDLED_SERVERS`), the Directory's URL/file install (`extension/src/storage/package-loader.ts`), or the sidebar's **+ File** (`.wasm` binary, or a raw `.json` manifest with embedded bytes) | The extension's own WASM sandbox |
| `js` | Same sources, with JS source instead of WASM | The bridge's QuickJS sandbox (`js.start_server`/`js.call`), so it needs the bridge connected — otherwise the sidebar shows it as "Running (Stub)" |
| `remote` | A URL the person adds from the sidebar's Tools panel (`+ Remote`), or a site's own server from `agent.mcp.register()` | A direct SSE/WebSocket/streamable-HTTP connection from the extension (`extension/src/mcp/remote-transport.ts`) |

A URL or zip install through the Directory needs `runtime` set explicitly in the manifest — without it, the loader can't tell which field (`scriptUrl` vs `moduleUrl`) to fetch, and the install fails with "No executable code found". Only the sidebar's raw **+ File** JSON upload guesses `runtime` from which fields are present.

### Manifest Storage

```typescript
import { loadInstalledServers, addInstalledServer } from './storage/servers.js';

// All installed servers (manifests), from browser.storage.local
// under 'harbor_mcp_servers'
const servers = await loadInstalledServers();

// Add or replace one, by id
await addInstalledServer(manifest);
```

Starting a server successfully persists `autostart: true` on its manifest (plus the live `tools/list` result), and stopping clears it; for a `js` server, starting and stopping also call `js.start_server`/`js.stop_server` on the bridge. Every server with `autostart: true` is started again the next time the extension loads — that's the restart policy; there's no crash detection beyond it. "Running" itself is in-memory state, not anything stored. A server's status is one of two states: **Running** or **Stopped** (plus **Running (Stub)** for a `js` server when the bridge isn't connected).

### Secret Management

```typescript
import { setServerSecrets } from './storage/server-secrets.js';

// Set secrets for a server (e.g. an API key its manifest declares)
await setServerSecrets('openai-server', { OPENAI_API_KEY: 'sk-...' });
```

Secrets are stored in `browser.storage.local` under `harbor_server_secrets`, separate from the server's own manifest; the sidebar's **Configure** button on a server with declared secrets opens this form.

---

## Error Handling

All APIs use consistent error codes. See [docs/WEB_AGENTS_API.md#error-handling](WEB_AGENTS_API.md#error-handling) for the full list; the ones you'll hit most from this guide's APIs:

| Code | Description |
|------|-------------|
| `ERR_HARBOR_NOT_FOUND` | Harbor extension not found |
| `ERR_PERMISSION_DENIED` | User denied permission, or declined Harbor's prompt for this call |
| `ERR_BLOCKED_BY_POLICY` | A policy rule denied the call |
| `ERR_QUARANTINED` | Harbor has quarantined the site |
| `ERR_LABEL_FLOW_BLOCKED` | The call carries a data label the destination doesn't accept |
| `ERR_TOOL_FAILED` | Tool execution failed, or didn't answer in time |
| `ERR_MODEL_FAILED` | LLM request failed |
| `ERR_NOT_IMPLEMENTED` | Feature not available |
| `ERR_SESSION_NOT_FOUND` | Session was destroyed |
| `ERR_TIMEOUT` | Request timed out |
| `ERR_INTERNAL` | Internal error |

**Example:**
```javascript
try {
  await document.modelContext.executeTool(tool, input);
} catch (err) {
  switch (err.code) {
    case 'ERR_PERMISSION_DENIED':
      console.log('User denied permission');
      break;
    default:
      console.error('Unexpected error:', err.message);
  }
}
```

---

## TypeScript Definitions

For TypeScript projects, use these type definitions. `LanguageModel`'s own types come from the Prompt API spec, not from Harbor — see [spec/explainer.md](../spec/explainer.md#languagemodel-prompt-api) for its Web IDL.

```typescript
declare global {
  interface Window {
    agent: {
      requestPermissions(options: {
        scopes: PermissionScope[];
        reason?: string;
      }): Promise<PermissionGrantResult>;
      permissions: {
        list(): Promise<PermissionStatus>;
      };
      // No tools.list()/tools.call(): a page reaches its own tools through
      // WebMCP (document.modelContext.*), and the person's installed
      // tools only through agent.run()/agent.chat.open().
      browser: {
        activeTab: {
          readability(): Promise<ActiveTabReadability>;
          // Plus getElements(), click(), fill(), scroll(), select(),
          // screenshot() — see WEB_AGENTS_API.md § Browser APIs.
        };
      };
      run(options: AgentRunOptions): AsyncIterable<RunEvent>;
    };
  }
}

type PermissionScope =
  | 'model:prompt'
  | 'model:tools'
  | 'mcp:tools.list'
  | 'mcp:tools.call'
  | 'mcp:servers.register'
  | 'browser:activeTab.read'
  | 'browser:activeTab.interact'
  | 'browser:activeTab.screenshot'
  | 'browser:navigate'
  | 'browser:tabs.read'
  | 'browser:tabs.create'
  | 'web:fetch'
  | 'chat:open';

type PermissionGrant = 'granted-once' | 'granted-always' | 'denied' | 'not-granted';

interface PermissionGrantResult {
  granted: boolean;
  scopes: Record<PermissionScope, PermissionGrant>;
}

interface PermissionStatus {
  origin: string;
  scopes: Record<PermissionScope, PermissionGrant>;
}

interface ActiveTabReadability {
  url: string;
  title: string;
  text: string;
}

interface AgentRunOptions {
  task: string;
  maxToolCalls?: number;
  systemPrompt?: string;
}

type RunEvent =
  | { type: 'thinking'; content: string }
  | { type: 'tool_call'; tool: string; args: Record<string, unknown> }
  | { type: 'tool_result'; tool: string; result: unknown }
  | { type: 'final'; output: string }
  | { type: 'error'; error: ApiError };

interface ApiError {
  code: string;
  message: string;
  details?: unknown;
}
```

---

## Bring Your Own Chatbot (BYOC)

BYOC allows websites to integrate with the user's own AI chatbot instead of embedding their own. This gives users control over their AI while letting websites provide domain-specific tools.

### Declaring MCP Servers (HTML)

Add a `<link>` element to declare your MCP server. Harbor also accepts `rel="mcp"`. Without `data-transport`, Harbor assumes streamable HTTP; set `data-transport="sse"` or `"websocket"` for those servers:

```html
<link 
  rel="mcp-server" 
  href="https://yoursite.com/mcp"
  title="Your Site Assistant"
  data-description="Search products, manage orders"
  data-tools="search,add_to_cart,check_order"
>
```

### Registering and Opening Chat (JavaScript)

```javascript
// Check BYOC availability
if (!window.agent?.mcp) {
  showFallbackHelp();
  return;
}

// Request permissions
await window.agent.requestPermissions({
  scopes: ['mcp:servers.register', 'chat:open', 'model:prompt'],
  reason: 'AI shopping assistance',
});

// Register your MCP server
const reg = await window.agent.mcp.register({
  url: 'https://yoursite.com/mcp',
  name: 'Your Site Assistant',
  tools: ['search', 'add_to_cart'],
});

if (!reg.success) {
  console.log('User declined:', reg.error?.code);
  return;
}

// Open the user's chatbot with your context
document.getElementById('chat-btn').onclick = () => {
  window.agent.chat.open({
    systemPrompt: 'You are a helpful shopping assistant.',
    style: { accentColor: '#ff9900' },
  });
};
```

### Implementing Your MCP Server

Harbor connects to your MCP server over streamable HTTP unless you pass `transport: 'sse'` or `transport: 'websocket'` to `register()`. The [BYOC demo](../demo/web-agents/bring-your-chatbot/) is a complete example; its server speaks SSE, so its `<link>` says `data-transport="sse"`.

### Graceful Degradation

Always provide fallbacks when BYOC isn't available:

```javascript
if (typeof window.agent?.mcp === 'undefined') {
  // Show traditional help button, live chat, or contact form
  showFallbackHelp();
}
```

See [the Web Agents API reference](./WEB_AGENTS_API.md#mcp-and-chat-byoc) for complete BYOC API documentation.

---

## Data Storage

Most of Harbor's state is the extension's own `browser.storage.local` (and `browser.storage.managed` for an org policy), not files on disk — see [Permission System § Storage](#storage) above for the permission/policy keys. Installed server manifests live under `harbor_mcp_servers`, their secrets under `harbor_server_secrets` (`extension/src/storage/servers.ts`, `server-secrets.ts`).

The bridge keeps its own, smaller set of files under `~/.harbor/` (`bridge-rs/src/paths.rs`), separate from the extension's storage and from the OS config directory the bridge's own `llm.json`/`acp.json` settings live in (`dirs::config_dir()/harbor/`):

| Path | Contents |
|------|----------|
| `oauth_tokens.json` | OAuth access/refresh tokens |
| `oauth_credentials.json` | OAuth client ID/secret per provider |
| `agent.sock` | Unix socket for the person's outside agent reaching pages (`AGENT_REACHES_TABS.md`) |
| `acp/workspaces/<hash>/` | Per-site working directory for an ACP agent |

---

## Version

This document describes Harbor's current implementation of the Web Agent API, including the BYOC extensions.

