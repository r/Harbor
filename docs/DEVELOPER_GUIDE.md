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
| [JS API Reference](./JS_AI_PROVIDER_API.md) | Detailed `window.agent` reference |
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
7. [Catalog System](#catalog-system)
8. [LLM Integration](#llm-integration)
9. [Chat Orchestration](#chat-orchestration)
10. [Installer (App Store)](#installer-app-store)
11. [Error Handling](#error-handling)
12. [TypeScript Definitions](#typescript-definitions)
13. [Bring Your Own Chatbot (BYOC)](#bring-your-own-chatbot-byoc)

---

## Architecture Overview

Harbor has a hybrid architecture with two execution paths:

```
┌─────────────────────────┐   postMessage    ┌──────────────────────────┐
│      Web Page           │ ◄───────────────► │  Content Script          │
│  LanguageModel / agent  │                   │  (injected.ts)           │
└─────────────────────────┘                   └───────────┬──────────────┘
                                                          │ chrome.runtime
                                                          ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                     Browser Extension (Chrome/Firefox)                   │
│  ┌────────────────────────┐    ┌────────────────────────────────────┐  │
│  │ In-Browser MCP Runtime │    │ Native Bridge Communication        │  │
│  │ • WASM servers         │    │ • LLM requests                     │  │
│  │ • JavaScript servers   │    │ • Native MCP servers               │  │
│  └────────────────────────┘    └────────────────┬───────────────────┘  │
└─────────────────────────────────────────────────┼───────────────────────┘
                                                  │ Native Messaging (JSON)
                                                  ▼
                                      ┌──────────────────────────┐
                                      │     Rust Bridge          │
                                      │     (bridge-rs)          │
                                      └───────────┬──────────────┘
                                                  │
                              ┌───────────────────┼───────────────────┐
                              ▼                   ▼                   ▼
                      ┌──────────────┐    ┌──────────────┐    ┌──────────────┐
                      │ LLM Provider │    │ QuickJS      │    │ MCP Servers  │
                      │ (Ollama...)  │    │ Runtime      │    │ (stdio)      │
                      └──────────────┘    └──────────────┘    └──────────────┘
```

### Data Flow

**In-Browser Path (WASM/JS MCP servers):**
1. **Web Page** → Starts `window.agent.run()`, which may use the person's installed tools
2. **Content Script** → Routes to background script
3. **Background Script** → Executes via in-browser WASM or JS runtime
4. **Response** → Flows back through the same chain

**Native Bridge Path (LLM/Native MCP):**
1. **Web Page** → Calls `LanguageModel.create()` then `.prompt()`
2. **Content Script** → Routes to background script
3. **Background Script** → Sends native message to Rust bridge
4. **Rust Bridge** → Executes via LLM provider or native MCP server
5. **Response** → Flows back through the same chain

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
window.addEventListener('harbor-provider-ready', () => {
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
| `browser:activeTab.read` | Read content from active tab |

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

**Built-in Tool Router:** The agent automatically analyzes your task and selects only relevant tools based on keywords. For example, mentioning "GitHub" or "repo" will only present GitHub-related tools to the LLM. This dramatically improves performance with local models.

**Requires:** `model:tools` permission, plus `mcp:tools.list` and `mcp:tools.call` for tool access

**Signature:**
```typescript
agent.run(options: {
  task: string;
  tools?: string[];        // Override: only allow these tools
  useAllTools?: boolean;   // Disable router, use all tools
  requireCitations?: boolean;
  maxToolCalls?: number;   // Default: 5
  signal?: AbortSignal;
}): AsyncIterable<RunEvent>
```

**Event Types:**
```typescript
type RunEvent =
  | { type: 'status'; message: string }
  | { type: 'tool_call'; tool: string; args: unknown }
  | { type: 'tool_result'; tool: string; result: unknown; error?: ApiError }
  | { type: 'token'; token: string }
  | { type: 'final'; output: string; citations?: Citation[] }
  | { type: 'error'; error: ApiError };
```

**Example:**
```javascript
// Basic agent run
for await (const event of window.agent.run({
  task: 'What GitHub repos do I have?'
})) {
  switch (event.type) {
    case 'status':
      console.log('Status:', event.message);
      break;
    case 'tool_call':
      console.log('Calling:', event.tool);
      break;
    case 'tool_result':
      console.log('Result:', event.result);
      break;
    case 'token':
      process.stdout.write(event.token);
      break;
    case 'final':
      console.log('\n\nFinal:', event.output);
      break;
    case 'error':
      console.error('Error:', event.error.message);
      break;
  }
}

// With specific tools only
for await (const event of window.agent.run({
  task: 'Save a note about this meeting',
  tools: ['memory-server/save_memory'],
  maxToolCalls: 3
})) {
  // handle events...
}

// With abort signal
const controller = new AbortController();
setTimeout(() => controller.abort(), 30000);

for await (const event of window.agent.run({
  task: 'Research this topic',
  signal: controller.signal
})) {
  // handle events...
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
5. **Audit + simulator.** Every decision lands in
   `extension/src/policy/audit.ts` and shows up in the sidebar's
   Activity panel, with a "Why?" trace. The decision simulator
   (`extension/src/policy/simulator.ts`) replays a recorded decision
   under changed rules or labels.
6. **Per-origin grants** remain a first-class concept and are
   resolved at Tier 8 (`extension/src/policy/origin-grants.ts`).
   `requestPermissions` on the page side maps to this tier.

### Storage

| Surface | Where it lives | Notes |
|---|---|---|
| Per-origin grants | `browser.storage.local` (`harbor_permissions:*`) | Resolved at Tier 8. Same storage `requestPermissions` writes to. |
| Audit ring buffer | In-memory in `extension/src/policy/audit.ts` | ~5,000 records. Wiped on extension restart. |
| Watchdog state | In-memory in `extension/src/policy/watchdog.ts` | Per-origin, reset from the sidebar. |
| Policy documents | `browser.storage.managed` (managed) + `browser.storage.local` (user) | Loaded by `extension/src/policy/store.ts`. |

---

## Bridge Protocol

The bridge communicates with the extension via native messaging (stdin/stdout JSON).

### Message Format

```typescript
interface Message {
  type: string;
  request_id: string;
  [key: string]: unknown;
}

interface ErrorResponse {
  type: 'error';
  request_id: string;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}
```

### Message Types

#### Server Management
| Type | Description |
|------|-------------|
| `add_server` | Add a new remote MCP server |
| `remove_server` | Remove a server |
| `list_servers` | List all servers |
| `connect_server` | Connect to a server |
| `disconnect_server` | Disconnect from a server |

#### MCP Operations
| Type | Description |
|------|-------------|
| `mcp_connect` | Connect to an installed server via stdio |
| `mcp_disconnect` | Disconnect from a server |
| `mcp_list_connections` | List all active connections |
| `mcp_list_tools` | List tools from connected server |
| `mcp_list_resources` | List resources from connected server |
| `mcp_list_prompts` | List prompts from connected server |
| `mcp_call_tool` | Call a tool with arguments |
| `mcp_read_resource` | Read a resource by URI |
| `mcp_get_prompt` | Get a prompt with arguments |

#### Catalog
| Type | Description |
|------|-------------|
| `catalog_get` | Get catalog (from cache or refresh) |
| `catalog_refresh` | Force refresh catalog |
| `catalog_search` | Search catalog |

#### Installer
| Type | Description |
|------|-------------|
| `check_runtimes` | Check available runtimes |
| `install_server` | Install a server from catalog |
| `uninstall_server` | Uninstall a server |
| `list_installed` | List installed servers |
| `start_installed` | Start an installed server |
| `stop_installed` | Stop a running server |

#### LLM
| Type | Description |
|------|-------------|
| `llm_detect` | Detect available LLM providers |
| `llm_list_providers` | List all providers and status |
| `llm_set_active` | Set the active provider |
| `llm_list_models` | List models from each enabled provider instance |

#### Chat Orchestration
| Type | Description |
|------|-------------|
| `chat_create_session` | Create a chat session with enabled servers |
| `chat_send_message` | Send a message and run orchestration loop |
| `chat_get_session` | Get a session by ID |
| `chat_list_sessions` | List all chat sessions |
| `chat_delete_session` | Delete a session |

---

## MCP Host

The MCP Host manages server connections, tool registration, permissions, and rate limiting.

### Components

1. **Permission System** (`host/permissions.ts`)
   - Capability-based permissioning keyed by origin and profile
   - Supports ALLOW_ONCE, ALLOW_ALWAYS, DENY grants
   - Tab-scoped grants that expire on close

2. **Tool Registry** (`host/tool-registry.ts`)
   - Maintains registry of tools from all connected servers
   - Namespaces tools as `{serverId}/{toolName}`
   - Enforces permission checks on list/resolve

3. **Rate Limiter** (`host/rate-limiter.ts`)
   - Default: 5 max calls per run, 2 concurrent per origin
   - 30 second default timeout per tool call

4. **Observability** (`host/observability.ts`)
   - Logs tool calls without exposing payload content
   - Records metrics: duration, success/failure, error codes

5. **Process Isolation** (`mcp/runner.ts`, `mcp/runner-client.ts`)
   - Optional crash isolation for MCP servers
   - Each server runs in a forked process
   - Enable with `HARBOR_MCP_ISOLATION=1`

### Usage Example

```typescript
import { getMcpHost, grantPermission, GrantType, PermissionScope } from './host/index.js';

const host = getMcpHost();
const origin = 'https://example.com';

// Grant permissions
await grantPermission(origin, 'default', PermissionScope.TOOLS_LIST, GrantType.ALLOW_ALWAYS);
await grantPermission(origin, 'default', PermissionScope.TOOLS_CALL, GrantType.ALLOW_ALWAYS, {
  allowedTools: ['filesystem/read_file', 'github/search_issues']
});

// List and call tools
const { tools } = host.listTools(origin);
const result = await host.callTool(origin, 'filesystem/read_file', { path: '/tmp/test.txt' });

if (result.ok) {
  console.log('Result:', result.result);
  console.log('Provenance:', result.provenance);
}
```

---

## Catalog System

The catalog aggregates MCP server listings from multiple sources.

### Data Sources

1. **Official Registry** (`official_registry`)
   - API: `https://registry.modelcontextprotocol.io/v0/servers`
   - Primary source of truth

2. **GitHub Awesome List** (`github_awesome`)
   - Source: `https://raw.githubusercontent.com/wong2/awesome-mcp-servers/main/README.md`
   - Community curated

### Caching

- **TTL**: 1 hour
- **Storage**: SQLite database (`~/.harbor/catalog.db`)
- **Background refresh**: Stale cache triggers background update

### Catalog Worker (Optional)

For improved isolation, the catalog system can run in a separate process:

```bash
export HARBOR_CATALOG_WORKER=1
```

When enabled:
- Main bridge only reads from the catalog database
- Worker process handles network fetches and database writes
- Crash in catalog refresh doesn't affect the main bridge

### Enrichment

The catalog enriches server entries with popularity data:
- GitHub stars
- npm downloads
- Last commit date
- Computed popularity score

### API

```typescript
import { getCatalogManager } from './catalog/manager.js';

const catalog = getCatalogManager();

// Get cached data (fast)
const cached = await catalog.getCached();

// Force refresh from providers
const fresh = await catalog.refresh({ force: true });

// Search
const results = await catalog.search('github', 100);
```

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

| Provider | Default URL | Status |
|----------|-------------|--------|
| llamafile | `localhost:8080` | ✅ Supported |
| Ollama | `localhost:11434` | ✅ Supported |
| LM Studio | `localhost:1234/v1` | ✅ Supported |
| OpenAI API | - | ✅ Supported (API key) |
| Anthropic API | - | ✅ Supported (API key) |

You can add more than one instance of a provider, each with its own name, API key and base URL, for example a second Ollama on another machine. A model ID's prefix names either a provider type (`ollama:llama3`, which uses that type's default instance) or an instance (`my-ollama:llama3`). The bridge runs an instance's prompts as its type, with that instance's key and base URL. A prompt to an instance that's turned off is refused. LM Studio runs through the bridge's keyless OpenAI-compatible client, so no API key is ever sent to it.

### LLM Manager API

```typescript
import { getLLMManager } from './llm/manager.js';

const llm = getLLMManager();

// Detect available providers
const providers = await llm.detectAll();
console.log('Available:', providers.filter(p => p.available));

// Set active provider
llm.setActive('llamafile');

// List models
const models = await llm.listModels();

// Chat completion
const response = await llm.chat({
  messages: [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'Hello!' }
  ],
  tools: [...],  // Optional tool definitions
});

// Streaming
for await (const chunk of llm.chatStream(request)) {
  console.log(chunk.delta.content);
}
```

### Tool Calling Support

Ollama requires version 0.3.0+ for native tool calling. Harbor detects the version and warns if tools are unavailable.

---

## Chat Orchestration

The Chat Orchestrator is the agent loop that connects LLMs to MCP tools.

### How It Works

1. **Collect Tools**: Gather tools from enabled MCP servers
2. **Build Request**: Send user message to LLM with tool definitions
3. **Execute Tools**: If LLM requests tool calls, execute via MCP
4. **Feed Results**: Send tool results back to LLM
5. **Repeat**: Continue until LLM produces final response

### Tool Router

The built-in tool router intelligently selects which servers to use based on keywords in the user's message:

| Keywords | Servers Selected |
|----------|-----------------|
| github, repo, commit, PR | github |
| file, folder, directory | filesystem |
| remember, memory, recall | memory |
| slack, channel, message | slack |
| database, SQL, query | database, postgres, mysql |

This reduces cognitive load on local LLMs by only presenting relevant tools.

### Orchestration API

```typescript
import { getChatOrchestrator } from './chat/orchestrator.js';
import { createSession } from './chat/session.js';

const orchestrator = getChatOrchestrator();

// Create session with enabled servers
const session = createSession({
  enabledServers: ['memory-server', 'filesystem'],
  maxIterations: 10,
  // useToolRouter: true,  // Optional - enable to filter tools by keywords
});

// Run orchestration
const result = await orchestrator.run(
  session,
  'Save a note about today's meeting',
  (step) => {
    console.log(`Step ${step.index}:`, step.type);
  }
);

console.log('Final:', result.finalResponse);
console.log('Iterations:', result.iterations);
console.log('Routing:', result.routing?.reason);
```

---

## Installer (App Store)

The installer manages installation and execution of MCP servers.

### Supported Package Types

| Type | Runner | Description |
|------|--------|-------------|
| `npm` | `npx -y` | Node.js packages |
| `pypi` | `uvx` | Python packages |
| `binary` | Direct | Pre-compiled binaries |
| `oci` | Docker | Container images |
| `http`/`sse` | HTTP client | Remote servers |

### Runtime Detection

```typescript
import { getInstalledServerManager } from './installer/manager.js';

const manager = getInstalledServerManager();

const { runtimes, canInstall } = await manager.checkRuntimes();
console.log('Can install npm:', canInstall.npm);
console.log('Can install pypi:', canInstall.pypi);
console.log('Docker available:', canInstall.oci);
```

### Process Isolation Modes

Servers can run in different isolation modes:

| Mode | Environment Variable | Description |
|------|---------------------|-------------|
| Direct | (default) | Server runs as child of bridge |
| Isolated | `HARBOR_MCP_ISOLATION=1` | Server runs in forked process |
| Docker | Use `useDocker: true` option | Server runs in container |

```typescript
// Enable isolation globally
process.env.HARBOR_MCP_ISOLATION = '1';

// Or via API
import { setProcessIsolation } from './mcp/index.js';
setProcessIsolation(true);
```

### Server Installation

```typescript
// Install from catalog
const server = await manager.install(catalogEntry, 0, { noDocker: true });

// Add remote server
const remote = manager.addRemoteServer(
  'My API',
  'https://api.example.com/mcp',
  'http',
  { 'Authorization': 'Bearer token' }
);

// Start server
const process = await manager.start(server.id, { useDocker: false });

// Get status
const status = manager.getStatus(server.id);
console.log('Running:', status.process?.state === 'running');
console.log('Missing secrets:', status.missingSecrets);
```

### Secret Management

```typescript
// Set API key for a server
manager.setSecret('openai-server', 'OPENAI_API_KEY', 'sk-...');

// Set multiple secrets
manager.setSecrets('server-id', {
  'API_KEY': 'value1',
  'API_SECRET': 'value2',
});
```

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
      tools: {
        list(): Promise<ToolDescriptor[]>;
        call(options: { tool: string; args: Record<string, unknown> }): Promise<unknown>;
      };
      browser: {
        activeTab: {
          readability(): Promise<ActiveTabReadability>;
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
  | 'browser:activeTab.read';

type PermissionGrant = 'granted-once' | 'granted-always' | 'denied' | 'not-granted';

interface PermissionGrantResult {
  granted: boolean;
  scopes: Record<PermissionScope, PermissionGrant>;
}

interface PermissionStatus {
  origin: string;
  scopes: Record<PermissionScope, PermissionGrant>;
}

interface ToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
  serverId?: string;
}

interface ActiveTabReadability {
  url: string;
  title: string;
  text: string;
}

interface AgentRunOptions {
  task: string;
  tools?: string[];
  useAllTools?: boolean;
  requireCitations?: boolean;
  maxToolCalls?: number;
  signal?: AbortSignal;
}

type RunEvent =
  | { type: 'status'; message: string }
  | { type: 'tool_call'; tool: string; args: unknown }
  | { type: 'tool_result'; tool: string; result: unknown; error?: ApiError }
  | { type: 'token'; token: string }
  | { type: 'final'; output: string; citations?: Citation[] }
  | { type: 'error'; error: ApiError };

interface Citation {
  source: 'tab' | 'tool';
  ref: string;
  excerpt: string;
}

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

See [JS API Reference](./JS_AI_PROVIDER_API.md#bring-your-own-chatbot-byoc) for complete BYOC API documentation.

---

## Data Storage

All data is stored in `~/.harbor/`:

| File | Description |
|------|-------------|
| `harbor.db` | Server configurations (SQLite) |
| `catalog.db` | Catalog cache (SQLite) |
| `installed_servers.json` | Installed server configs |
| `secrets/credentials.json` | API keys (restricted permissions) |
| `sessions/*.json` | Chat session history |

---

## Version

This document describes **Harbor v1**, implementing **Web Agent API v1.1** (includes BYOC extensions).

