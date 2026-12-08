# Harbor Architecture

This document describes the architecture of Harbor, a single browser extension.

Harbor brings AI and MCP (Model Context Protocol) capabilities to web applications:

- **Infrastructure** — LLM connections, MCP server hosting, and the native bridge
- **Page API** (`extension/src/page-api/`) — Implements the **[Web Agent API](spec/)** specification, exposing `window.agent`, `document.modelContext`, and the Prompt API's `LanguageModel` (https://webmachinelearning.github.io/prompt-api/) to web pages

> **Related Documentation:**
> - [Web Agent API Spec](spec/) — The API specification Harbor's page API implements
> - [User Guide](docs/USER_GUIDE.md) — Installation and usage
> - [Developer Guide](docs/DEVELOPER_GUIDE.md) — Building apps with the Web Agent API
> - [Contributing](CONTRIBUTING.md) — Development setup
> - [MCP Host](docs/MCP_HOST.md) — Execution environment details

---

## Overview

Harbor provides:

| Capability | Provided By | Description |
|------------|-------------|-------------|
| **Web Agent API** | Page API | `LanguageModel` (the Prompt API), `window.agent` and `document.modelContext` for web pages |
| **Permission System** | Harbor | Per-origin capability grants with user consent; Harbor's page API checks them before every page call |
| **MCP Server Management** | Harbor | Install, run, and connect to MCP servers |
| **In-Browser MCP Execution** | Harbor | Run MCP servers as WASM or JavaScript directly in the browser |
| **LLM Integration** | Harbor | Local model support (Ollama, llamafile) + cloud providers |
| **Chat Sidebar** | Harbor | Built-in chat UI with tool calling |
| **Bring Your Own Chatbot** | Harbor | Websites can integrate with the user's AI via `agent.mcp.*` and `agent.chat.*` |

---

## How It Works

The system exposes AI capabilities to web pages through a layered architecture involving four key components:

1. **Page API** (`extension/src/page-api/`) — Injects the JavaScript APIs into web pages and routes their calls to the rest of Harbor
2. **Harbor Extension** — Manages LLM provider selection, MCP servers, and provides the chat sidebar
3. **Native Bridge (Rust)** — Handles LLM inference, OAuth flows, ACP agents and JS MCP server execution
4. **WASM and JavaScript Runtimes** — Run MCP servers compiled to WebAssembly, or written in JavaScript, directly in the browser

### The Web Agent API

When a web page loads, Harbor's content script injects a script that exposes several global JavaScript objects:

```javascript
// LanguageModel — Text generation (the Prompt API: https://webmachinelearning.github.io/prompt-api/).
// create() asks the person for the model:prompt grant itself if the site doesn't have it.
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are helpful.' }]
});
const response = await session.prompt('Hello!');

// window.agent — Tools, browser access, autonomous agents
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['time-wasm/time.now'],
  reason: 'Enable AI features'
});

for await (const event of window.agent.run({ task: 'Search for news' })) {
  console.log(event);
  if (event.type === 'error') console.error(event.error.code, event.error.message);
}
```

These APIs are **permission-gated** — web pages must request explicit user consent before accessing AI capabilities.

### Message Flow: Web Page → Harbor → Bridge

```
Web Page                              Harbor Extension           Bridge
   │                                       │                        │
   │ session.prompt()                      │                        │
   ├──────────────────────────────────────►│                        │
   │    postMessage to page-api/           │                        │
   │    content-script.ts, which forwards  │ Native Messaging       │
   │    over a port to background.ts       ├───────────────────────►│
   │                                       │                        │ LLM call
   │                                       │◄───────────────────────┤
   │◄──────────────────────────────────────┤                        │
   │ "Hello! How can.."                    │                        │
```

### Execution Paths

The system supports two execution paths for different capabilities:

#### Path 1: In-Browser Execution (No Bridge Required)

MCP servers can run entirely in the browser using:

- **WASM Runtime** — Servers compiled to WebAssembly (e.g., `mcp-time.wasm`)
- **JavaScript Runtime** — Built-in JavaScript servers running in Web Workers (other JavaScript servers run in the bridge's QuickJS runtime)

This path is ideal for:
- Privacy-sensitive operations (data never leaves the browser)
- Offline functionality
- Simple tools that don't need external resources

#### Path 2: Native Bridge Execution

For LLM inference, OAuth and JS MCP server execution, Harbor uses a Rust native messaging bridge:

- **LLM Communication** — Connects to Ollama, OpenAI, Anthropic, and other providers
- **JS MCP Servers** — Runs JavaScript MCP servers in its QuickJS runtime, when the extension sends it a server's code
- **OAuth Flows** — Handles authentication with external services

---

## System Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              WEB PAGE                                        │
│                                                                              │
│  LanguageModel                       window.agent                            │
│  ├── availability()                  ├── requestPermissions()                │
│  └── create()                        ├── capabilities()                      │
│                                      ├── browser.activeTab.*                 │
│                                      ├── run({ task })                       │
│                                      ├── sessions.create()                   │
│                                      ├── mcp.discover/register() [BYOC]     │
│                                      └── chat.open/close() [BYOC]           │
└───────────────────────────────────────┬─────────────────────────────────────┘
                                        │ postMessage (harbor_page_api channel)
                                        ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                       BROWSER EXTENSION (Chrome/Firefox)                     │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌───────────────────┐  ┌───────────────────┐  ┌───────────────────────┐   │
│  │  Content Script   │  │   Background      │  │      Sidebar          │   │
│  │  (injected.ts)    │  │   (background.ts) │  │      (sidebar.ts)     │   │
│  │                   │  │                   │  │                       │   │
│  │  • Inject APIs    │  │  • Message router │  │  • Server management  │   │
│  │  • Route messages │  │  • Permissions    │  │  • LLM configuration  │   │
│  │  • Feature flags  │  │  • Orchestration  │  │  • Feature flags      │   │
│  └─────────┬─────────┘  └─────────┬─────────┘  └───────────┬───────────┘   │
│            │                      │                        │                │
│            └──────────────────────┼────────────────────────┘                │
│                                   │                                          │
│  ┌────────────────────────────────┴──────────────────────────────────────┐  │
│  │                     IN-BROWSER MCP EXECUTION                           │  │
│  │                                                                        │  │
│  │  ┌──────────────────┐  ┌──────────────────┐                          │  │
│  │  │   WASM Runtime   │  │   JS Runtime     │                          │  │
│  │  │   (runtime.ts)   │  │   (session.ts)   │                          │  │
│  │  │                  │  │                  │                          │  │
│  │  │  • WASI support  │  │  • QuickJS/bridge│                          │  │
│  │  │  • Isolated mem  │  │  • Web Workers   │                          │  │
│  │  │  • MCP protocol  │  │  • MCP protocol  │                          │  │
│  │  └──────────────────┘  └──────────────────┘                          │  │
│  └───────────────────────────────────────────────────────────────────────┘  │
│                                   │                                          │
└───────────────────────────────────┼──────────────────────────────────────────┘
                                    │ Native Messaging (stdin/stdout JSON)
                                    ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                            RUST BRIDGE (bridge-rs)                           │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌──────────────────────────────────────────────────────────────────────┐   │
│  │                         NATIVE MESSAGING                              │   │
│  │                        (native_messaging.rs)                          │   │
│  │         Length-prefixed JSON frames over stdin/stdout                 │   │
│  └──────────────────────────────────────────────────────────────────────┘   │
│                                                                              │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────────────┐      │
│  │    RPC Handler  │  │   LLM Manager   │  │   QuickJS Runtime      │      │
│  │    (rpc/)       │  │   (llm/)        │  │   (js/)                 │      │
│  │                 │  │                 │  │                         │      │
│  │  • Method       │  │  • any-llm lib  │  │  • JS MCP servers      │      │
│  │    dispatch     │  │  • Ollama       │  │  • Sandboxed execution │      │
│  │  • Request/     │  │  • OpenAI       │  │  • Capability-based    │      │
│  │    response     │  │  • Anthropic    │  │    permissions         │      │
│  └─────────────────┘  └─────────────────┘  └─────────────────────────┘      │
│                                                                              │
│  ┌─────────────────┐  ┌─────────────────────────────────────────────────┐   │
│  │  OAuth Manager  │  │        File System Access (fs/) — stubbed       │   │
│  │  (oauth/)       │  │                                                 │   │
│  │                 │  │  • fs.read/write/list are registered RPC       │   │
│  │  • OAuth flows  │  │    methods, but all return "not implemented"   │   │
│  │  • Token cache  │  │  • Config and credentials live in llm/config.rs,│   │
│  │  • Providers    │  │    acp/config.rs and oauth/storage.rs instead   │   │
│  └─────────────────┘  └─────────────────────────────────────────────────┘   │
│                                                                              │
└──────────────────────────────────────────────────────────────────────────────┘
                                    │
                                    │ HTTP (OpenAI-compatible API)
                                    ▼
                        ┌─────────────────────────┐
                        │     LLM Providers       │
                        │  Ollama, OpenAI,        │
                        │  Anthropic, llamafile   │
                        └─────────────────────────┘
```

---

## Page API

The **page API** (`extension/src/page-api/`) is the part of Harbor that talks to web pages. It has its own content script and background wiring, but runs in Harbor's own background process — there is no separate extension and no cross-extension messaging:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              WEB PAGE                                        │
│                      LanguageModel / window.agent                            │
└───────────────────────────────────────┬─────────────────────────────────────┘
                                        │ postMessage
                                        ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                     HARBOR EXTENSION — PAGE API                              │
│                                                                              │
│  ┌───────────────────┐  ┌───────────────────┐  ┌───────────────────────┐   │
│  │  Content Script   │  │   Background      │  │   harbor-core.ts      │   │
│  │  (injected.ts)    │  │   (background.ts) │  │                       │   │
│  │                   │  │                   │  │                       │   │
│  │  • Inject APIs    │  │  • Feature flags  │  │  • In-process call    │   │
│  │  • Route messages │  │    (the real gate)│  │    into Harbor's      │   │
│  │                   │  │  • Origin from    │  │    extension-api and │   │
│  │                   │  │    port.sender     │  │    agent router       │   │
│  └───────────────────┘  └─────────┬─────────┘  └───────────┬───────────┘   │
│                                   │                        │                │
│                                   └────────────────────────┘                │
└───────────────────────────────────┬─────────────────────────────────────────┘
                                    │ in-process function call
                                    ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                  HARBOR EXTENSION — THE REST OF HARBOR                       │
│          (extension-api.ts, agents/background-router.ts, and below)          │
└─────────────────────────────────────────────────────────────────────────────┘
```

`harbor-core.ts` is the seam: it's the only file under `page-api/` allowed to import from outside `page-api/`, so the rest of the page API stays swappable if the agent side changes shape later. The page's origin always comes from the connecting port's `sender` (its URL in Firefox, its `origin` in Chrome) — never from the message itself, which a page or a compromised content script could otherwise forge.

### Feature Flags

Every page-facing member exists and calls through regardless of these flags; a turned-off one makes the background refuse the call (`ERR_FEATURE_DISABLED`), not disappear from the page. They're managed from the sidebar's "Browser Agent Capabilities" panel:

| Flag | Description | Default |
|------|-------------|---------|
| `textGeneration` | Gates `LanguageModel`, `Summarizer`, `Writer`, `Rewriter`, `Proofreader`, `Translator` and `LanguageDetector` (prompts/runs and their streaming forms; `availability()` reports `"unavailable"` instead of refusing) | `true` |
| `toolCalling` | Gates `agent.run()` for autonomous tasks | `true` |
| `toolAccess` | Gates `agent.mcp.register()`, a site registering its own MCP server (`discover()` and `unregister()` aren't gated) | `true` |
| `browserInteraction` | Gates click/fill/scroll on pages | `false` |
| `browserControl` | Gates navigation and tab management | `false` |

---

## Runtimes in Detail

### Native Bridge (Rust)

The native bridge (`bridge-rs/`) is a Rust binary that communicates with the browser extension via **native messaging** — a protocol where the browser spawns the binary and communicates over stdin/stdout with length-prefixed JSON frames.

**Key responsibilities:**

1. **LLM Provider Abstraction** — Unified interface to multiple LLM backends:
   - **Ollama** — Local models via HTTP API
   - **OpenAI** — GPT models via OpenAI API
   - **Anthropic** — Claude models via Anthropic API
   - **llamafile** — Single-file local models

2. **Configuration Management** — `llm.json` and `acp.json` (LLM providers/models and configured ACP agents) live in the OS config directory (`dirs::config_dir()/harbor/`, e.g. `~/Library/Application Support/harbor/` on macOS); `acp.json` is written mode 600, `llm.json` isn't restricted and holds provider API keys in plaintext. `~/.harbor/` holds the rest: `oauth_tokens.json` (mode 600), `oauth_credentials.json` (default file mode), the `agent.sock` socket an outside agent uses to reach tabs, and a per-site working directory for each ACP agent (`acp/workspaces/<sha256 of the site origin>/`, mode 700)

3. **OAuth Handling** — Browser-based OAuth flows for services requiring authentication

4. **RPC Dispatch** — Routes incoming requests to appropriate handlers:
   ```rust
   // Example RPC message
   { "type": "rpc", "id": "abc123", "method": "llm.chat", "params": { "messages": [...] } }
   ```

### WASM Runtime

The WASM runtime (`extension/src/wasm/`) executes MCP servers compiled to WebAssembly directly in the browser using **WASI** (WebAssembly System Interface).

**How it works:**

```
┌─────────────────────────────────────────────────────────────────┐
│                    WASM MCP Server                               │
│                                                                  │
│  ┌──────────────┐    ┌──────────────┐    ┌──────────────────┐  │
│  │ .wasm file   │───►│ WASI Runtime │───►│  MCP Protocol    │  │
│  │ (compiled)   │    │ (@wasmer/wasi)│   │  (JSON-RPC)      │  │
│  └──────────────┘    └──────────────┘    └──────────────────┘  │
│                                                                  │
│  Features:                                                       │
│  • Isolated memory (no access to host memory)                   │
│  • Sandboxed execution (limited syscalls)                       │
│  • Controlled I/O through WASI interface                        │
│  • MCP stdio transport emulation                                │
└─────────────────────────────────────────────────────────────────┘
```

**Example WASM server lifecycle:**

```typescript
// 1. Register the server
const handle = registerMcpServer({
  id: 'time-wasm',
  wasmUrl: 'mcp-time.wasm',
  tools: [{ name: 'time.now', description: 'Get current time' }]
});

// 2. Start the server (loads WASM, creates session)
await startMcpServer('time-wasm');

// 3. Call tools via MCP protocol
const result = await callMcpTool('time-wasm', 'time.now', {});
// { ok: true, result: { iso: "2026-01-27T10:30:00Z" } }
```

### JavaScript Runtime

The JS runtime (`extension/src/js-runtime/session.ts`) runs JavaScript MCP servers in one of two places:

- **The bridge's QuickJS runtime.** This is the normal path, and the only one for servers that aren't built in. The extension sends the server's code to the bridge and speaks MCP to it over the bridge connection.
- **A Web Worker, for built-in servers only.** When the bridge isn't connected, a built-in server (today, `echo-js`) runs from a pre-bundled worker file such as `js-runtime/builtin-echo-worker.js`. That file carries its own preamble: it deletes `fetch`, `XMLHttpRequest`, `WebSocket` and `importScripts`, and provides `MCP.readLine()` / `MCP.writeLine()` for stdio.

Third-party JavaScript never runs in an extension Web Worker.

---

## Data Flow

### 1. Web Page to AI Response

```
Web Page                    Extension                    Bridge                    LLM
   │                           │                           │                        │
   │ session.prompt("Hi")      │                           │                        │
   ├──────────────────────────►│                           │                        │
   │                           │ llm.chat                  │                        │
   │                           ├──────────────────────────►│                        │
   │                           │                           │ POST /v1/chat/...      │
   │                           │                           ├───────────────────────►│
   │                           │                           │◄───────────────────────┤
   │                           │◄──────────────────────────┤                        │
   │◄──────────────────────────┤                           │                        │
   │ "Hello! How can I help?"  │                           │                        │
```

### 2. Tool Call Flow (inside an agent.run())

```
Web Page                    Extension                           Bridge
   │                           │                                   │
   │ agent.run({ task })       │                                   │
   ├──────────────────────────►│                                   │
   │                           │ ① Check permission                │
   │                           │ ② Resolve tool                    │
   │                           │ ③a WASM tool: run in-extension    │
   │                           │ ③b JS tool: js.call ──────────────►│
   │                           │                                   │ (runs in QuickJS)
   │                           │◄──────────────────────────────────┤
   │◄──────────────────────────┤                                   │
   │ { result: ... }           │                                   │
```

### 3. Agent Run (Autonomous Task)

```
User: "Find my recent GitHub PRs and summarize them"
              │
              ▼
┌─────────────────────────────────────────────────────────────────┐
│                 Harbor's built-in agent loop                     │
│                                                                  │
│  1. Collect every tool the site may use                         │
│  2. Offer them all; nothing picks tools per task                │
│  3. Send to LLM with tool definitions                           │
│  4. LLM returns: call github/list_prs                           │
│  5. Execute tool → get results                                  │
│  6. Send results back to LLM                                    │
│  7. LLM returns: call github/get_pr_details                     │
│  8. Execute tool → get results                                  │
│  9. Send results back to LLM                                    │
│  10. LLM generates final summary                                │
└─────────────────────────────────────────────────────────────────┘
              │
              ▼
"You have 3 open PRs: #123 fixes auth bug, #124 adds dark mode..."
```

### 4. In-Browser Tool Call (WASM, and `echo-js`'s built-in worker fallback, inside an agent.run())

```
Web Page                    Extension                   WASM/Worker Runtime
   │                           │                              │
   │ agent.run({ task: 'What time is it?' })                   │
   ├──────────────────────────►│                              │
   │                           │ ① Check permission           │
   │                           │ ② Route to runtime           │
   │                           ├─────────────────────────────►│
   │                           │                              │ ③ Execute tool
   │                           │                              │    (no network)
   │                           │◄─────────────────────────────┤
   │◄──────────────────────────┤                              │
   │ { iso: "2026-01-27T..." } │                              │
```

Note: A WASM tool runs entirely within the extension — no native bridge communication is required, making it faster and available offline. The same is true of `echo-js`, the one bundled JS server with an in-browser Web Worker fallback. Every other JS tool goes over `js.call` to the bridge, as in diagram 2.

---

## Injected API Architecture

The `injected.ts` script (`extension/src/page-api/injected.ts`) is the heart of the Web Agent API. It's injected into every web page and creates the `LanguageModel` class and the `window.agent` object.

### How Injection Works

`injected.js` is declared as its own content script, in the page's main
world (`"world": "MAIN"` in the Firefox manifest; registered at runtime
with `scripting.registerContentScripts` on Chrome and Safari), at
`document_start` — the same point the isolated-world content script
(`content-script.ts`) runs at. Running in the main world, not injected via
a `<script>` element the isolated-world script creates, is what makes
`LanguageModel`/`window.agent`/`document.modelContext` visible to a page's
own parse-time scripts: a dynamically inserted `<script>` only runs once
the page's own parser has already finished.

Chrome registers it at runtime so the background can decide, per page
load, whether Harbor's `LanguageModel` replaces Chrome's native one: only
when the person chose a backend other than Chrome's model
(`page-api/chrome-injection.ts`, `llm/sites-backend.ts`). Then a tiny
marker script runs first in the same registration, and `injected.ts`
reads and deletes the marker before any page script runs.

```
┌─────────────────────────────────────────────────────────────────┐
│                  ISOLATED-WORLD CONTENT SCRIPT                  │
│                                                                  │
│  1. Runs at document_start, same as the main-world script below │
│     (their relative order across worlds isn't guaranteed)       │
│  2. Fetches feature flags from the background (chrome.storage)  │
│  3. Posts them to the page as a message, once known and again   │
│     on change — the one thing injected.ts can't read itself     │
│  4. Relays postMessage traffic to/from the background           │
└───────────────────────────────────────────────────────────────────┘
         │                                           ▲
         │ postMessage (flags, responses)            │ postMessage (requests)
         ▼                                           │
┌─────────────────────────────────────────────────────────────────┐
│                         WEB PAGE CONTEXT                         │
│                                                                  │
│  class LanguageModel extends EventTarget {                       │
│    static availability(options),                                 │
│    static create(options),  // asks for model:prompt itself      │
│    prompt(), promptStreaming(), append(), measureContextUsage(), │
│    clone(), destroy()                                            │
│  }                                                               │
│                                                                  │
│  window.agent = {                                                │
│    capabilities(),                                               │
│    requestPermissions(options),                                  │
│    permissions: { list() },                                      │
│    browser: { activeTab: { readability(), click(), ... } },      │
│    run(options),  // Returns AsyncIterable<RunEvent>             │
│    sessions: { create(), get(), list(), terminate() },           │
│    mcp: { discover(), register(), unregister() },  // BYOC       │
│    chat: { canOpen(), open(), close() } // BYOC                  │
│  }                                                               │
└─────────────────────────────────────────────────────────────────┘
```

### Transport Protocol

Communication between the injected script and content script uses `postMessage` with a dedicated channel:

```javascript
// Injected script → Content script (request)
window.postMessage({
  channel: 'harbor_page_api',
  request: {
    id: 'uuid-here',
    type: 'languageModel.create',
    payload: { initialPrompts: [{ role: 'system', content: 'Be helpful' }] }
  }
}, '*');

// Content script → Injected script (response)
window.postMessage({
  channel: 'harbor_page_api',
  response: {
    id: 'uuid-here',
    ok: true,
    result: { sessionId: 'session-id-here', samplingMode: 'balanced' }
  }
}, '*');

// Streaming events (for promptStreaming, agent.run)
window.postMessage({
  channel: 'harbor_page_api',
  streamEvent: {
    id: 'uuid-here',
    event: { type: 'token', token: 'Hello' },
    done: false
  }
}, '*');
```

### Streaming with AsyncIterables

The `agent.run()` and `session.promptStreaming()` methods return `AsyncIterable` objects that yield events as they arrive:

```javascript
// Implementation pattern
function createStreamIterable(type, payload) {
  const id = crypto.randomUUID();
  
  return {
    [Symbol.asyncIterator]() {
      const queue = [];
      let resolveNext = null;
      let done = false;
      
      // Register listener BEFORE sending request
      streamListeners.set(id, (event, isDone) => {
        if (isDone) done = true;
        if (resolveNext) {
          resolveNext({ done: false, value: event });
          resolveNext = null;
        } else {
          queue.push(event);
        }
      });
      
      // Send the request
      window.postMessage({ channel, request: { id, type, payload } }, '*');
      
      return {
        async next() {
          if (queue.length > 0) return { done: false, value: queue.shift() };
          if (done) return { done: true, value: undefined };
          return new Promise(resolve => { resolveNext = resolve; });
        },
        async return() {
          window.postMessage({ channel, abort: { id } }, '*');
          return { done: true, value: undefined };
        }
      };
    }
  };
}
```

---

## Components

### Harbor Extension (`extension/src/`)

| Directory/File | Purpose |
|----------------|---------|
| **`page-api/`** | **The Web Agent API: injects and serves `LanguageModel`, `window.agent` and `document.modelContext`** |
| `page-api/injected.ts` | `LanguageModel` / `window.agent` / `document.modelContext` creation, in the page |
| `page-api/content-script.ts` | Content script bridge between the injected script and `background.ts` |
| `page-api/background.ts` | Port listener; derives the page's origin from `port.sender`, wires streaming (`session.promptStreaming`, `agent.run`) |
| `page-api/harbor-core.ts` | The seam: in-process call into `extension-api.ts` and `agents/background-router.ts` — the only file under `page-api/` allowed to import from outside it |
| `page-api/handlers/` | Map-based handler registry (`index.ts`'s `routeMessage()`) for `languageModel.*`, `agent.*`, `session.*` and tab/browser handlers |
| `page-api/policy/feature-flags.ts` | The feature flags shown in the sidebar's "Browser Agent Capabilities" panel |
| **`handlers/`** | **Modular message handler architecture for Harbor's own background** |
| `handlers/index.ts` | Handler registry initialization |
| `handlers/types.ts` | Shared handler types and utilities |
| `handlers/server-handlers.ts` | MCP server management handlers |
| `handlers/bridge-handlers.ts` | Native bridge status handlers |
| `handlers/llm-handlers.ts` | LLM configuration handlers |
| `handlers/oauth-handlers.ts` | OAuth flow handlers |
| `handlers/permission-handlers.ts` | Permission management handlers |
| `handlers/session-handlers.ts` | Session management handlers |
| `handlers/remote-server-handlers.ts` | Remote MCP server handlers |
| `handlers/page-chat-handlers.ts` | Page chat feature handlers |
| `agents/background-router.ts` | Routes `agent.chat.*` and `agent.mcp.*` calls to their handlers |
| `agents/handlers/` | Chat and MCP-website handler implementations |
| `agents/types.ts` | TypeScript type definitions |
| `js-runtime/` | JavaScript MCP server sandbox |
| `js-runtime/worker-loader.ts` | Generic Web Worker loader for JS server code |
| `js-runtime/session.ts` | JS server session management |
| `wasm/` | WebAssembly MCP server runtime |
| `wasm/runtime.ts` | WASI-compatible WASM execution |
| `wasm/session.ts` | WASM server session management |
| `llm/` | LLM communication |
| `llm/native-bridge.ts` | Native messaging to Rust bridge |
| `llm/bridge-client.ts` | RPC client for bridge |
| `mcp/` | MCP protocol implementation |
| `mcp/host.ts` | In-browser MCP host |
| `policy/` | Permission system |
| `policy/permissions.ts` | Permission checking and prompts |
| `storage/` | Extension storage utilities |
| `background.ts` | Service worker entry point (initializes handlers and the page API) |
| `extension-api.ts` | Harbor's typed internal API for LLM, MCP, session, permissions and system operations; called in-process by `page-api/harbor-core.ts` |
| `sidebar.ts` | Sidebar UI for server management and feature flags |
| `directory.ts` | MCP server directory/catalog UI |

### Rust Bridge (`bridge-rs/src/`)

| Directory/File | Purpose |
|----------------|---------|
| `main.rs` | Entry point, native messaging loop |
| `native_messaging.rs` | Length-prefixed JSON protocol |
| **`rpc/mod.rs`** | **Handler registry pattern** with domain registration |
| `llm/` | LLM provider management |
| `llm/config.rs` | LLM configuration and model aliases |
| `js/` | QuickJS JavaScript runtime |
| `js/runtime.rs` | JS execution environment |
| `js/sandbox.rs` | Capability-based sandboxing |
| `oauth/` | OAuth flow management |
| `mcp/` | MCP tool registry (Safari compatibility) |
| `fs/` | Filesystem RPC methods — registered, not implemented (all return "not implemented") |
| `http_server.rs` | HTTP server mode (Safari) |
| `any-llm-rust/` | Multi-provider LLM library (submodule) |

---

## Handler Architecture

Harbor's extension and the Rust bridge use a **handler registry pattern** for message routing. This provides:

- **Modularity** — Each domain (LLM, MCP, permissions, etc.) has its own handler module
- **Testability** — Handlers can be unit tested in isolation
- **Extensibility** — New message types can be added without modifying core routing logic
- **Type Safety** — Shared types ensure consistent request/response formats

### TypeScript Handler Pattern (Page API)

```typescript
// page-api/handlers/index.ts - Central registry, keyed by the page's
// dot-namespaced message type
const handlers = new Map<string, MessageHandler>();

export async function routeMessage(ctx: RequestContext): HandlerResponse {
  const handler = handlers.get(ctx.type);
  if (handler) return handler(ctx);
  return errorResponse(ctx.id, 'ERR_INTERNAL', `Unknown: ${ctx.type}`);
}

handlers.set('languageModel.create', handleLanguageModelCreate);
handlers.set('session.prompt', handleSessionPrompt);
handlers.set('agent.requestPermissions', handleRequestPermissions);
```

Harbor's own extension pages (the sidebar, the directory) instead use `registerHandler()`/`registerAsyncHandler()` from `extension/src/handlers/types.ts`, which add a listener per message type rather than populating one shared map; their message types mix dot and underscore naming (`session.list`, `llm_list_providers`).

### Rust Handler Pattern (Bridge)

```rust
// rpc/mod.rs - Handler registry with lazy initialization
pub type RpcHandler = fn(serde_json::Value) 
  -> Pin<Box<dyn Future<Output = Result<serde_json::Value, RpcError>> + Send>>;

static HANDLERS: OnceLock<HashMap<&'static str, RpcHandler>> = OnceLock::new();

fn get_handlers() -> &'static HashMap<&'static str, RpcHandler> {
  HANDLERS.get_or_init(|| {
    let mut handlers = HashMap::new();
    register_llm_handlers(&mut handlers);
    register_fs_handlers(&mut handlers);
    register_oauth_handlers(&mut handlers);
    // ...
    handlers
  })
}

pub async fn handle(request: RpcRequest) -> RpcResponse {
  match get_handlers().get(request.method.as_str()) {
    Some(handler) => {
      match handler(request.params).await {
        Ok(value) => RpcResponse::success(request.id, value),
        Err(error) => RpcResponse::error(request.id, error),
      }
    }
    None => RpcResponse::error(request.id, RpcError::method_not_found(&request.method)),
  }
}
```

### Handler Organization

| Layer | Pattern | Registration |
|-------|---------|--------------|
| **Page API** (`page-api/handlers/`) | Map-based registry | `handlers.set(type, fn)` |
| **Harbor Extension** (`handlers/`) | `registerHandler()` utility | `registerAsyncHandler(type, fn)` |
| **Rust Bridge** | HashMap with lazy init | `handlers.insert(method, fn)` |

A `handlers/` message is for Harbor's own extension pages (the sidebar, the directory, the permission prompt). `registerHandler()` answers any other sender, including Harbor's content script in a site's tab, with "Not available to this sender". The page chat's handlers are the exception: they're registered with `registerContentScriptHandler()` and check the sending tab and origin themselves.

---

## Permission System

Permissions are scoped per-origin with capability-based grants. Harbor holds the only grant store and the only consent prompt; Harbor's page API checks it (`permissions.check`, `permissions.request`) before every page call. A site with no tool allowlist may call no tools.

### Scopes

| Scope | Description | Grants Access To |
|-------|-------------|------------------|
| `model:prompt` | Basic text generation | `LanguageModel.create()` (asked for by `create()` itself if missing) |
| `model:tools` | AI with tool calling | `agent.run()` |
| `mcp:tools.list` | Let your agent see your installed tools | `agent.run()` |
| `mcp:tools.call` | Let your agent use your installed tools | `agent.run()` |
| `mcp:servers.register` | Register website MCP servers | `agent.mcp.register()` |
| `browser:activeTab.read` | Read active tab | `agent.browser.activeTab.readability()` |
| `chat:open` | Open browser chat UI | `agent.chat.open()` |

### Grant Types

| Type | Behavior | Storage |
|------|----------|---------|
| `granted-once` | Expires after 10 min or tab close | `browser.storage.local` |
| `granted-always` | Persists across sessions | `browser.storage.local` |
| `denied` | Explicitly denied (no re-prompt) | `browser.storage.local` |

### Enforcement Flow

```
Request arrives with origin "https://example.com"
        │
        ▼
┌───────────────────────────┐
│ Check denied grants       │─────► Denied? Return ERR_PERMISSION_DENIED
└───────────────────────────┘
        │
        ▼
┌───────────────────────────┐
│ Check granted-always      │─────► Found? Proceed
└───────────────────────────┘
        │
        ▼
┌───────────────────────────┐
│ Check granted-once        │─────► Found & not expired? Proceed
│ (check expiry & tab)      │─────► Expired? Remove & continue
└───────────────────────────┘
        │
        ▼
Return ERR_PERMISSION_DENIED
```

---

## Tool Registry

Tools from MCP servers are namespaced to prevent collisions.

**Format:** `{serverId}/{toolName}`

**Examples:**
- `filesystem/read_file`
- `github/search_issues`
- `memory-server/save_memory`

### Registration

```
MCP Server connects
        │
        ▼
┌───────────────────────────┐
│ Call tools/list           │
└───────────────────────────┘
        │
        ▼
┌───────────────────────────┐
│ Register tools with       │
│ namespace prefix          │
│                           │
│ read_file → filesystem/   │
│             read_file     │
└───────────────────────────┘
        │
        ▼
Tools available for invocation
```

---

## Data Storage

`llm.json` and `acp.json` (LLM providers/models and configured ACP agents) live in the OS config directory (`dirs::config_dir()/harbor/`, e.g. `~/Library/Application Support/harbor/` on macOS); `acp.json` is written mode 600, but `llm.json` isn't restricted and holds provider API keys in plaintext. Everything else persists under `~/.harbor/`:

| File | Format | Contents |
|------|--------|----------|
| `oauth_tokens.json` | JSON | OAuth tokens per MCP server (mode 600) |
| `oauth_credentials.json` | JSON | OAuth client ID/secret, when not supplied by environment variables |
| `agent.sock` | Unix socket | Lets an agent running outside the browser reach open tabs (mode 700 directory) |
| `acp/workspaces/<sha256 of site origin>/` | Directory | Per-site working directory for an ACP agent (mode 700) |

---

## Error Codes

A sample of the codes these layers return:

| Code | Description |
|------|-------------|
| `ERR_HARBOR_NOT_FOUND` | Harbor extension not found or not connected |
| `ERR_TIMEOUT` | Request timed out |
| `ERR_INVALID_REQUEST` | Invalid request format |
| `ERR_PERMISSION_DENIED` | Permission denied by user or policy |
| `ERR_SESSION_NOT_FOUND` | Session not found |
| `ERR_TOOL_FAILED` | Tool execution failed |
| `ERR_MODEL_FAILED` | Model/LLM execution failed |
| `ERR_INTERNAL` | Internal error |

See [docs/WEB_AGENTS_API.md#error-handling](docs/WEB_AGENTS_API.md#error-handling) for the full list.

---

## Security Model

| Layer | Protection |
|-------|------------|
| **Origin Isolation** | Permissions scoped to origin |
| **User Consent** | Explicit grants required |
| **No Payload Logging** | Tool args/results not logged |
| **Rate Limiting** | Prevents abuse |
| **Tool Allowlisting** | Origins can be restricted to specific tools |
| **Tab-Scoped Grants** | `granted-once` can be tied to a tab |
| **Secret Storage** | `acp.json`, `oauth_tokens.json`, and `agent.sock` are mode 600/700; `llm.json` and `oauth_credentials.json` aren't restricted |

---

## Message Protocol

The bridge uses native messaging with length-prefixed JSON frames.

### Frame Format

```
┌─────────────────┬────────────────────────────────────────┐
│ Length (4 bytes)│ JSON Payload (UTF-8)                   │
│ Little-endian   │ { "type": "rpc", "id": "...", "method": "llm.chat", "params": {...} } │
└─────────────────┴────────────────────────────────────────┘
```

### Message Types and Methods

The top-level `type` is one of `ping`, `status`, `shutdown` or `rpc`; streaming methods reply with `stream` messages. The extension also relays `host_request`/`host_response`, bridge to extension, for an outside agent reaching a tab (`agent_tabs.rs`), a JS MCP server's `MCP.requestHost()` (`js/mod.rs`), and page-tools relays. An `rpc` message's `method` is namespaced by domain, registered in `bridge-rs/src/rpc/mod.rs`:

**System:** `system.health`

**LLM:** `llm.chat`, `llm.chat_stream` (streaming), `llm.list_models`, `llm.list_providers`, `llm.add_configured_model`, and the rest of provider/model configuration

**Filesystem:** `fs.read`, `fs.write`, `fs.list` are registered but not implemented; each returns an error

**JS MCP servers (QuickJS):** `js.start_server`, `js.stop_server`, `js.call`, `js.list_servers`

**OAuth:** `oauth.start_flow`, `oauth.get_tokens`, `oauth.status`, `oauth.revoke`, `oauth.set_credentials`

**MCP tool registry (Safari):** `mcp.register_tools`, `mcp.unregister_tools`, `mcp.list_tools`, `mcp.call_tool`

**ACP agents:** `acp.list_agents`, `acp.open` (streaming), `acp.send`, `acp.close`, `acp.resolve_command` — see [the ACP backend design](docs/ACP_BACKEND_DESIGN.md) and [bridge-rs/README.md](bridge-rs/README.md)

**Page tools / agent-reaches-tabs:** `page_tools.open`, `page_tools.close`, `agent_tabs.info`
