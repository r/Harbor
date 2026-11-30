# Web Agent API Explainer

**Status**: Draft Proposal
**Author**: Raffi Krikorian
**Last Updated**: November 2026
**Version**: 1.6

---

## Implementation Status (May 2026)

This document is the **proposed** Web Agent API. The Harbor reference implementation
(`extension/src/page-api/injected.ts`, API version `1.4.0`) ships a subset. Use the
synchronous `window.agent.capabilities()` call to feature-detect at runtime.

**Shipped today** (gated by per-feature flags in Harbor's sidebar):

- `LanguageModel` — the [Prompt API](https://webmachinelearning.github.io/prompt-api/)'s
  `availability()`, `create()`, `prompt()`, `promptStreaming()` (yields plain
  string deltas), `append()`, `measureContextUsage()`, `clone()`, `destroy()`.
  See [LanguageModel (Prompt API)](#languagemodel-prompt-api) below for where
  Harbor differs from the spec.
- `window.agent.requestPermissions`, `permissions.list`, `capabilities()`.
- `window.agent.tools.list/call` (also covers page tools registered via
  `document.modelContext.registerTool`).
- `window.agent.run({ task, maxToolCalls?, systemPrompt? })` (autonomous loop;
  events: `thinking | tool_call | tool_result | final | error`).
- `window.agent.browser.activeTab.{readability, getElements, click, fill, select,
  scroll, screenshot}`.
- `window.agent.browser.{navigate, fetch}` (active tab) and `tabs.{create,
  list, close}` / `tab.{readability, getHtml, waitForLoad}` for owned tabs.
  An owned tab is readable only while it shows a page on the opener's origin.
- `window.agent.sessions.{create, get, list, terminate}` with explicit
  capability bounds and budgets.
- `window.agent.mcp.{discover, register, unregister}`,
  `window.agent.chat.{canOpen, open, close}`.
- `window.agent.agents.*` — register/unregister, discover, invoke, send,
  subscribe/broadcast, orchestrate (`pipeline` / `parallel` / `route`).
- `document.modelContext.registerTool` (WebMCP polyfill).

**Proposed but NOT yet in the reference implementation** (treated as future
work — sections below are kept so the spec reflects the full design intent):

- A privileged "extension-driver" trust tier that lets one tab observe or
  drive arbitrary other tabs (today only same-origin and "owned/spawned"
  tabs are addressable). See `docs/AGENTIC_BROWSER_ROADMAP.md`.

If you are writing code today, prefer `docs/LLMS.txt` and
`docs/WEB_AGENTS_API.md` — they describe only what is actually exposed.

---

## Table of Contents

1. [Introduction](#introduction)
2. [Goals](#goals)
3. [Non-Goals](#non-goals)
4. [User Stories](#user-stories)
5. [API Overview](#api-overview)
6. [Permission Model](#permission-model)
7. [API Reference](#api-reference)
   - [LanguageModel (Prompt API)](#languagemodel-prompt-api)
   - [window.agent](#windowagent)
8. [Web IDL Definitions](#web-idl-definitions)
9. [Security Considerations](#security-considerations)
10. [Privacy Considerations](#privacy-considerations)
11. [Implementation Notes](#implementation-notes)
12. [Examples](#examples)
13. [Relationship to the Prompt API](#relationship-to-the-prompt-api)
14. [Open Questions](#open-questions)

---

## Introduction

The Web Agent API exposes two global JavaScript APIs to web pages for AI capabilities:

- **`LanguageModel`** — Text generation, implementing the [Prompt API](https://webmachinelearning.github.io/prompt-api/)
- **`window.agent`** — Tool calling, browser access, and autonomous agent capabilities via MCP (Model Context Protocol) servers

These APIs provide the web platform primitives needed to build AI agents — applications that can reason, use tools, and accomplish tasks on behalf of users. The specification is implementation-agnostic; any browser or extension can implement these APIs.

**Implementation:** [Harbor](../) is an implementation of this proposal, available as a browser extension (Firefox, Chrome, Safari) with a native Rust bridge.

### Design Principles

1. **Developer Choice**: Developers choose the MCP servers, the tools, and the integration style. Which model answers is the person's choice, made in the browser, not the page's. The API provides building blocks, not opinions. Nothing is locked in.
2. **User Consent First**: All capabilities require explicit user permission, scoped per-origin.
3. **Standards Compatibility**: Text generation is the [Prompt API](https://webmachinelearning.github.io/prompt-api/)'s `LanguageModel`, so the same page code runs against Harbor and against a browser that ships the Prompt API natively.
4. **Tool Extensibility**: MCP servers provide an open plugin architecture for extending AI capabilities with tools (file system, GitHub, databases, or anything you build).
5. **Secure by Default**: Tool access is granular; users can allowlist specific tools per-origin.

---

## Goals

1. **Give developers choice over every integration decision** — which LLM, which MCP servers, which tools, which interaction pattern — without requiring API keys, model hosting, or vendor lock-in.

2. **Enable tool-augmented AI interactions** where language models can call external tools (search, file access, APIs) with user consent. Developers pick the tools; users approve them.

3. **Maintain user privacy and control** by requiring explicit permission grants before any AI operation.

4. **Support both simple and complex use cases** from single-turn text generation to multi-step autonomous agents. Developers choose the level of autonomy.

5. **Implement the Prompt API's `LanguageModel`** so applications work the same way against Harbor and against any browser that ships the Prompt API natively.

---

## Non-Goals

1. **Replace cloud AI providers**: Harbor is designed to complement, not replace, existing AI APIs. It's ideal for privacy-sensitive or offline-capable applications.

2. **Provide model training or fine-tuning**: This API is inference-only.

3. **Guarantee specific model capabilities**: Model behavior depends on the user's configured backend (Ollama, llamafile, etc.).

4. **Handle payment or usage quotas**: Resource management is the user's responsibility.

---

## User Stories

### Story 1: AI-Powered Writing Assistant

> As a user of a web-based text editor, I want the application to offer AI-powered writing suggestions without the developer needing my API key.

```javascript
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are a helpful writing assistant. Be concise.' }],
});
const suggestion = await session.prompt('Improve this paragraph: ' + selectedText);
```

### Story 2: Research Agent with Web Search

> As a user, I want a web application to research topics on my behalf using web search tools, with my explicit consent.

```javascript
// Request tool permissions
await window.agent.requestPermissions({
  scopes: ['model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  reason: 'Research requires access to web search tools'
});

// Run agent task
for await (const event of window.agent.run({
  task: 'Find recent developments in quantum computing',
  maxToolCalls: 5
})) {
  if (event.type === 'token') console.log(event.token);
  if (event.type === 'final') console.log('Result:', event.output);
}
```

### Story 3: Page Summarization

> As a user, I want a browser extension popup to summarize the current page content.

```javascript
const tab = await window.agent.browser.activeTab.readability();
const session = await LanguageModel.create();
const summary = await session.prompt(`Summarize this article:\n\n${tab.text}`);
```

---

## API Overview

### Global Objects

When the Web Agent API is available, these global objects are exposed:

| Object | Purpose |
|--------|---------|
| `LanguageModel` | Text generation, implementing the [Prompt API](https://webmachinelearning.github.io/prompt-api/) |
| `window.agent` | Tools, browser access, and autonomous agent capabilities |

Implementations MAY also expose implementation-specific namespaces (e.g., Harbor exposes `window.harbor`).

### Feature Detection

```javascript
// Check if the Web Agent API is available
if (typeof window.agent !== 'undefined') {
  console.log('Web Agent API is available');
}

// Implementations may fire a ready event
window.addEventListener('agent-ready', (event) => {
  console.log('Providers available:', event.detail.providers);
});

// Check capability availability
const availability = await LanguageModel.availability();
// 'unavailable' | 'downloadable' | 'downloading' | 'available'
```

Feature detection: `'LanguageModel' in self`.

---

## Permission Model

All API calls that access AI models or external tools require user permission. Permissions are:

1. **Scoped per-origin**: Each website has its own permission set
2. **Capability-based**: Specific scopes grant access to specific APIs
3. **Explicitly granted**: User must consent via a permission prompt
4. **Revocable**: Users can revoke permissions at any time

---

## Proposed Permissions

This section formally defines the permission scopes proposed by Harbor.

### 1. `model:prompt`

**Purpose**: Allow the origin to generate text using AI language models.

**Capabilities Granted**:
- Create text generation sessions via `LanguageModel.create()`
- Send prompts and receive AI-generated responses
- Maintain multi-turn conversation context within a session

**User-Facing Description**: "Generate text using AI models"

**Risk Level**: Low — Limited to text generation; no tool execution or browser access.

**Asked for by `create()` itself**: unlike the other scopes here, a page doesn't need to call `agent.requestPermissions()` first. `LanguageModel.create()` shows Harbor's usual permission prompt for `model:prompt` itself if the origin doesn't already hold it, and rejects with `NotAllowedError` on Deny or a closed prompt. `LanguageModel.availability()` needs no grant.

**APIs Gated**:
```
LanguageModel.create()
session.prompt()
session.promptStreaming()
```

---

### 2. `model:tools`

**Purpose**: Allow the origin to run autonomous agent tasks where the AI can decide to call tools.

**Capabilities Granted**:
- Execute agent runs via `agent.run()`
- AI model can autonomously decide which tools to invoke (subject to `mcp:tools.call` permission)
- Receive streaming events including tool calls, results, and final output

**User-Facing Description**: "Use AI with tool calling capabilities"

**Risk Level**: Medium — AI makes decisions about tool invocation; combined with `mcp:tools.call` enables autonomous actions.

**Depends On**: Typically used with `mcp:tools.list` and `mcp:tools.call` for full functionality.

**APIs Gated**:
```
agent.run()
```

---

### 3. `mcp:tools.list`

**Purpose**: Allow the origin to enumerate available tools from connected MCP servers.

**Capabilities Granted**:
- List all tools from all connected MCP servers
- Read tool names, descriptions, and input schemas
- Discover server IDs providing each tool

**User-Facing Description**: "List available MCP tools"

**Risk Level**: Low — Read-only access to tool metadata; no execution capability.

**APIs Gated**:
```
agent.tools.list()
```

---

### 4. `mcp:tools.call`

**Purpose**: Allow the origin to execute specific MCP tools.

**Capabilities Granted**:
- Call tools directly via `agent.tools.call()`
- Receive tool execution results
- **Subject to Tool Allowlist**: Only tools explicitly permitted by the user can be called

**User-Facing Description**: "Execute MCP tools on your behalf"

**Risk Level**: High — Tools can perform actions like file system access, API calls, database operations, etc. Risk depends on which tools are allowed.

**Additional Controls**:
- **Tool Allowlist**: User can restrict which specific tools this origin may call
- **Per-Call Validation**: Each tool call is checked against the allowlist
- **Empty Allowlist = No Access**: If user grants permission but selects no tools, origin cannot call any tools

**APIs Gated**:
```
agent.tools.call()
```

**Tool Allowlist Behavior**:
```javascript
// When requesting permission, origin can specify desired tools:
await agent.requestPermissions({
  scopes: ['mcp:tools.call'],
  tools: ['memory-server/save_memory', 'brave-search/search']
});

// User sees a checklist and can uncheck tools they don't want to allow
// Only checked tools are added to the origin's allowlist
```

---

### 5. `browser:activeTab.read`

**Purpose**: Allow the origin to read content from the user's currently active browser tab.

**Capabilities Granted**:
- Extract readable text content from the active tab
- Read the tab's URL and title
- Content is cleaned of scripts, navigation, ads, etc.

**User-Facing Description**: "Read content from the currently active browser tab"

**Risk Level**: Medium-High — Can access content from any website the user is viewing; potential privacy implications.

**Restrictions**:
- Cannot read privileged pages (`about:`, `chrome:`, `moz-extension:`, etc.)
- Content is truncated to 50,000 characters
- Only reads the currently active tab at the moment of the call

**APIs Gated**:
```
agent.browser.activeTab.readability()
```

---

### 6. `browser:activeTab.interact`

**Purpose**: Allow the origin to interact with elements on the current page.

**Capabilities Granted**:
- Click buttons and links via `activeTab.click()`
- Fill form inputs via `activeTab.fill()`
- Select dropdown options via `activeTab.select()`
- Scroll the page via `activeTab.scroll()`
- Query elements via `activeTab.getElement()` and `activeTab.waitForSelector()`

**User-Facing Description**: "Interact with this page (click, fill, scroll)"

**Risk Level**: High — Can perform actions on the page like clicking buttons, submitting forms, etc. Only works on the page that called the API (same-tab only).

**Feature Flag Required**: `browserInteraction` must be enabled in Harbor settings.

**APIs Gated**:
```
agent.browser.activeTab.click()
agent.browser.activeTab.fill()
agent.browser.activeTab.select()
agent.browser.activeTab.scroll()
agent.browser.activeTab.getElement()
agent.browser.activeTab.waitForSelector()
```

---

### 7. `browser:activeTab.screenshot`

**Purpose**: Allow the origin to capture screenshots of the current page.

**Capabilities Granted**:
- Take screenshots of the visible viewport
- Configure format (PNG/JPEG) and quality

**User-Facing Description**: "Take screenshots of this page"

**Risk Level**: Medium — Can capture sensitive information visible on screen.

**Feature Flag Required**: `screenshots` must be enabled in Harbor settings.

**APIs Gated**:
```
agent.browser.activeTab.screenshot()
```

---

### 8. `web:fetch` (Reserved — Not Implemented in v1)

**Purpose**: Allow the origin to proxy HTTP requests through the extension.

**Capabilities Granted** (when implemented):
- Make HTTP requests to arbitrary URLs
- Bypass CORS restrictions
- Access cross-origin resources

**User-Facing Description**: "Make web requests on your behalf"

**Risk Level**: High — Could be used to exfiltrate data or access internal networks.

**Status**: Reserved for future implementation. Requesting this permission returns `ERR_NOT_IMPLEMENTED`.

**APIs Gated** (future):
```
agent.web.fetch()  // Not yet implemented
```

---

### Permission Summary Table

| Scope | Risk Level | Read/Write | Feature Flag |
|-------|------------|------------|--------------|
| `model:prompt` | Low | Read (model output) | — |
| `model:tools` | Medium | Read/Write (via tools) | — |
| `mcp:tools.list` | Low | Read | — |
| `mcp:tools.call` | High | Read/Write | — |
| `mcp:servers.register` | Medium | Write | — |
| `browser:activeTab.read` | Medium-High | Read | — |
| `browser:activeTab.interact` | High | Write | `browserInteraction` |
| `browser:activeTab.screenshot` | Medium | Read | `screenshots` |
| `chat:open` | Low | Write | — |
| `web:fetch` | High | Read/Write | Not implemented |

**Feature Flags**: Some permissions require feature flags to be enabled in Harbor settings. This provides an additional layer of control for experimental or high-risk features.

---

### Grant Types

| Grant | Behavior | Storage | Duration |
|-------|----------|---------|----------|
| `granted-always` | Persists across browser sessions | `browser.storage.local` | Until revoked |
| `granted-once` | Temporary permission | In-memory | 10 minutes or until tab closes |
| `denied` | Explicitly rejected (no re-prompt) | `browser.storage.local` | Until user clears |
| `not-granted` | Never requested | — | — |

### Permission Request Flow

```
┌─────────────────┐
│ Web Page calls  │
│ requestPerms()  │
└────────┬────────┘
         │
         ▼
┌─────────────────────────────────────┐
│ Check if all scopes already granted │
└────────┬───────────────────────────┘
         │
    ┌────┴────┐
    │ Granted │───────────────▶ Return { granted: true }
    └────┬────┘
         │ No
         ▼
┌─────────────────────────────────────┐
│ Check if any scope explicitly denied│
└────────┬───────────────────────────┘
         │
    ┌────┴────┐
    │ Denied  │───────────────▶ Return { granted: false }
    └────┬────┘               (no re-prompt)
         │ No
         ▼
┌─────────────────────────────────────┐
│ Show Permission Prompt              │
│ • Origin                            │
│ • Requested scopes                  │
│ • Reason (optional)                 │
│ • Tool selection (if applicable)   │
└────────┬───────────────────────────┘
         │
    User Decision
         │
    ┌────┴────┬────────────────┐
    ▼         ▼                ▼
 Always     Once            Deny
    │         │                │
    ▼         ▼                ▼
 Persist   Memory           Persist
 forever   10 min           forever
```

### Tool Allowlisting

When granting `mcp:tools.call` permission, users can select which specific tools an origin is allowed to call. This provides fine-grained control:

```javascript
// Request specific tools
const result = await window.agent.requestPermissions({
  scopes: ['mcp:tools.call'],
  tools: ['brave-search/search', 'memory-server/save_memory'],
  reason: 'App needs search and memory tools'
});

// The permission prompt will show only the requested tools
// User can uncheck tools they don't want to allow
```

---

## API Reference

### LanguageModel (Prompt API)

Harbor implements the [Prompt API](https://webmachinelearning.github.io/prompt-api/)'s `LanguageModel` for text generation, rather than defining its own session API. The Prompt API spec is the reference for `LanguageModel`'s shape (the Web IDL, `availability()`, `create()`, `prompt()`, `promptStreaming()`, `append()`, `measureContextUsage()`, `clone()`, `destroy()`); this section lists only where Harbor differs from it.

**Consent.** `LanguageModel.create()` asks the person for the `model:prompt` grant itself, with Harbor's usual permission prompt, if the origin doesn't already hold it — a page doesn't call `agent.requestPermissions()` first for this one scope. Deny, or a closed prompt, rejects with `NotAllowedError`. `LanguageModel.availability()` needs no grant and never prompts.

**Who answers.** The model or agent that answers is whichever the person has selected in Harbor — Harbor's built-in model, or their own agent over ACP. There's no `provider` or `model` option on `create()`: the page can't choose, and the person can switch backends without the page's code changing.

**Differences from the spec, today:**

- No image or audio input or output: an `expectedInputs`/`expectedOutputs` entry other than `"text"` makes `availability()` report `"unavailable"` and `create()` reject with `NotSupportedError`.
- No `tools`: a non-empty `tools` option behaves the same way.
- `contextWindow` may be `Infinity` when the backend doesn't report a window size.
- `responseConstraint` is honored on a best-effort basis: Harbor uses the backend's structured output where one exists, otherwise adds the schema to the prompt and checks that the reply parses as JSON.

**Errors.** `LanguageModel` throws a `DOMException`, as the spec requires, never Harbor's own `ApiError` shape (see [Appendix: Error Codes Reference](#appendix-error-codes-reference) for that shape, used by `window.agent`):

| Harbor outcome | `DOMException` name |
| --- | --- |
| Permission denied, or the feature is switched off | `NotAllowedError` |
| Aborted by a signal, or `destroy()` | `AbortError` (or the signal's reason) |
| Session gone | `InvalidStateError` |
| Model or agent failure | `OperationError` |
| Policy refusal | `NotAllowedError` |

**Example:**

```javascript
if (await LanguageModel.availability() !== 'unavailable') {
  const session = await LanguageModel.create({
    initialPrompts: [{ role: 'system', content: 'You are terse.' }],
  });
  console.log(await session.prompt('Hi'));
  for await (const chunk of session.promptStreaming('Tell me more')) {
    document.body.textContent += chunk;
  }
  session.destroy();
}
```

---

### window.agent

The `window.agent` object provides access to MCP tools, browser APIs, and autonomous agent capabilities.

#### `agent.capabilities()`

Get a report of available capabilities, permissions, and features. This is the recommended way to discover what the agent can do before making API calls.

> **Implementation note:** The Harbor reference implementation ships a
> **synchronous** `agent.capabilities()` that returns the API version, the
> currently-enabled feature flags, the surfaces those flags expose, and the
> full list of permission scopes. The richer async variant below (with live
> provider/tool/agent introspection) is proposed; pages that need
> per-tool detail should call `agent.tools.list()` after requesting the
> matching scope. There's no page-facing provider listing: the person picks
> their model or agent in Harbor, not the page.

**Signature (proposed, async):**
```typescript
agent.capabilities(): Promise<AgentCapabilitiesReport>
```

**Signature (currently shipped, synchronous):**
```typescript
agent.capabilities(): {
  apiVersion: string;
  features: {
    textGeneration: boolean; toolCalling: boolean; toolAccess: boolean;
    browserInteraction: boolean; browserControl: boolean; multiAgent: boolean;
  };
  surfaces: {
    ai: boolean; tools: boolean; run: boolean;
    browser: { activeTab: boolean; tabs: boolean; navigate: boolean; fetch: boolean };
    mcp: boolean; chat: boolean; sessions: boolean; agents: boolean; modelContext: boolean;
  };
  scopes: PermissionScope[];
};
```

**Returns:**
```typescript
interface AgentCapabilitiesReport {
  version: string;  // API version (e.g., '1.0.0')
  
  llm: {
    available: boolean;      // Any LLM provider available
    streaming: boolean;      // Streaming responses supported
    toolCalling: boolean;    // Tool calling supported
    providers: string[];     // Available provider IDs
    bestRuntime: 'firefox' | 'chrome' | 'harbor' | null;
  };
  
  tools: {
    available: boolean;      // MCP tools available
    count: number;           // Number of available tools
    servers: string[];       // Connected MCP server IDs
  };
  
  browser: {
    readActiveTab: boolean;  // Can read page content
    interact: boolean;       // Can click/fill (requires feature flag)
    screenshot: boolean;     // Can take screenshots (requires feature flag)
    navigate: boolean;       // Can navigate tabs (Extension 2)
    readTabs: boolean;       // Can read tab metadata (Extension 2)
    createTabs: boolean;     // Can create new tabs (Extension 2)
  };
  
  agents: {
    register: boolean;       // Can register as agent (Extension 3)
    discover: boolean;       // Can discover agents (Extension 3)
    invoke: boolean;         // Can invoke agents (Extension 3)
    message: boolean;        // Can message agents (Extension 3)
    crossOrigin: boolean;    // Can reach agents on at least one other site (Extension 3)
    remote: boolean;         // Can connect to remote agents (Extension 3)
  };
  
  permissions: {
    llm: { prompt, tools: PermissionGrant };
    mcp: { list, call, register: PermissionGrant };
    browser: { read, interact, screenshot, navigate, tabsRead, tabsCreate: PermissionGrant };
    agents: { register, discover, invoke, message, crossOrigin, remote: PermissionGrant };
    web: { fetch: PermissionGrant };
  };
  
  allowedTools: string[];    // Tools this origin can call
  
  features: {
    browserInteraction: boolean;  // Feature flag status
    screenshots: boolean;
    multiAgent: boolean;
    remoteTabs: boolean;
    webFetch: boolean;
  };
}
```

**Example:**
```javascript
const caps = await window.agent.capabilities();

// Check LLM availability
if (caps.llm.available) {
  console.log('LLM available via:', caps.llm.bestRuntime);
  console.log('Providers:', caps.llm.providers);
}

// Check current permissions
if (caps.permissions.llm.prompt === 'granted-always') {
  // Already have permission, can create session directly
  const session = await LanguageModel.create();
}

// Check if tools are available
if (caps.tools.available && caps.tools.count > 0) {
  console.log(`${caps.tools.count} tools from ${caps.tools.servers.length} servers`);
}

// Check browser interaction features
if (caps.browser.interact && caps.features.browserInteraction) {
  // Can use click/fill/scroll APIs
}
```

---

#### `agent.requestPermissions(options)`

Request permission scopes from the user. Shows a permission prompt if needed.

**Signature:**
```typescript
agent.requestPermissions(options: {
  scopes: PermissionScope[];
  reason?: string;
  tools?: string[];
  agentOrigins?: string[];
}): Promise<PermissionGrantResult>
```

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `scopes` | `PermissionScope[]` | Array of permission scopes to request |
| `reason` | `string` | Human-readable explanation shown in prompt |
| `tools` | `string[]` | Specific tools to request (for `mcp:tools.call`) |
| `agentOrigins` | `string[]` | The sites whose agents to reach. Required with `agents:crossOrigin`, which is granted per site |

**Returns:**
```typescript
{
  granted: boolean;  // true if ALL requested scopes were granted
  scopes: Record<PermissionScope, PermissionGrant>;
  allowedTools?: string[];  // Tools allowed for this origin
}
```

**Example:**
```javascript
const result = await window.agent.requestPermissions({
  scopes: ['model:prompt', 'mcp:tools.list', 'mcp:tools.call'],
  reason: 'This app needs AI to help you manage tasks',
  tools: ['memory-server/save_memory', 'memory-server/search_memories']
});

if (result.granted) {
  console.log('All permissions granted');
} else {
  console.log('Some permissions denied:', result.scopes);
}
```

---

#### `agent.permissions.list()`

Get current permission status for this origin.

**Signature:**
```typescript
agent.permissions.list(): Promise<PermissionStatus>
```

**Returns:**
```typescript
{
  origin: string;
  scopes: Record<PermissionScope, PermissionGrant>;
  allowedTools?: string[];
}
```

**Example:**
```javascript
const status = await window.agent.permissions.list();
console.log('Origin:', status.origin);

for (const [scope, grant] of Object.entries(status.scopes)) {
  console.log(`${scope}: ${grant}`);
}

if (status.allowedTools) {
  console.log('Allowed tools:', status.allowedTools);
}
```

---

#### `agent.tools.list()`

List all available tools from connected MCP servers.

**Signature:**
```typescript
agent.tools.list(): Promise<ToolDescriptor[]>
```

**Permission Required:** `mcp:tools.list`

**Returns:**
```typescript
interface ToolDescriptor {
  name: string;           // Fully qualified: "serverId/toolName"
  description?: string;   // Human-readable description
  inputSchema?: object;   // JSON Schema for arguments
  serverId?: string;      // The MCP server providing this tool
}
```

**Example:**
```javascript
const tools = await window.agent.tools.list();

for (const tool of tools) {
  console.log(`Tool: ${tool.name}`);
  console.log(`  Description: ${tool.description}`);
  console.log(`  Input Schema:`, tool.inputSchema);
}
```

**Example Output:**
```javascript
[
  {
    name: 'brave-search/search',
    description: 'Search the web using Brave Search',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        count: { type: 'number', description: 'Number of results' }
      },
      required: ['query']
    },
    serverId: 'brave-search'
  },
  {
    name: 'filesystem/read_file',
    description: 'Read contents of a file',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to read' }
      },
      required: ['path']
    },
    serverId: 'filesystem'
  }
]
```

---

#### `agent.tools.call(options)`

Execute a specific MCP tool.

**Signature:**
```typescript
agent.tools.call(options: {
  tool: string;
  args: Record<string, unknown>;
}): Promise<unknown>
```

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `tool` | `string` | Fully qualified tool name (`serverId/toolName`) |
| `args` | `object` | Arguments matching the tool's input schema |

**Permission Required:** `mcp:tools.call` AND tool must be in origin's allowlist

**Returns:** Tool result (type depends on the tool)

**Throws:**
- `ERR_TOOL_NOT_ALLOWED` — Tool not in allowlist for this origin
- `ERR_TOOL_FAILED` — Tool execution failed

**Example:**
```javascript
// Search the web
const results = await window.agent.tools.call({
  tool: 'brave-search/search',
  args: { query: 'latest AI news', count: 5 }
});

// Read a file
const content = await window.agent.tools.call({
  tool: 'filesystem/read_file',
  args: { path: '/path/to/file.txt' }
});

// Save a memory
await window.agent.tools.call({
  tool: 'memory-server/save_memory',
  args: {
    content: 'User prefers dark mode',
    metadata: { category: 'preferences' }
  }
});
```

---

#### Page Tools (`document.modelContext`)

Pages register JavaScript functions as tools through `document.modelContext`, a `ModelContext` that implements the [WebMCP draft](https://webmachinelearning.github.io/webmcp/)'s imperative API. Page tools run in the page's own JavaScript context and never cross the extension boundary.

**Registration:**
```javascript
const registration = new AbortController();
await document.modelContext.registerTool({
  name: 'get_cart_items',
  description: 'Returns current shopping cart contents',
  inputSchema: { type: 'object', properties: {} },
  execute: async (input, { signal }) => {
    return getCartFromDOM();
  },
}, { signal: registration.signal });
```

`execute` is required; there is no `handler` alias. A successful registration fires a `toolchange` event on `document.modelContext`.

**Listing:** `document.modelContext.getTools()` resolves to this document's own tools, sorted by name. `agent.tools.list()` also lists them alongside MCP tools, with `serverId: 'page'` and a `page/` name prefix.

**Calling:** The person's agent reaches a page tool through `agent.tools.call({ tool: 'page/get_cart_items' })`, which Harbor's own permission and policy checks gate; bare names (without the `page/` prefix) also match if a page tool with that name exists. A page can also call its own tool directly with `document.modelContext.executeTool(tool, input)`; that needs no Harbor permission, since it's the page calling its own code, and it must not reach the background or the agent.

**Removal:** Abort the `signal` passed to `registerTool()` to unregister the tool; this also fires `toolchange`. There is no `removeTool()`.

**Harbor's limits:** Harbor's polyfill injects into the top frame only (`all_frames: false`), so the spec's cross-frame behavior is unreachable here:
- `registerTool()`'s `exposedTo` entries are validated the way the spec requires (an invalid URL, or an origin that isn't potentially trustworthy, rejects with `SecurityError`), but a valid entry has no effect, because there's no other frame to expose the tool to.
- `getTools()`'s `fromOrigins` adds nothing: the result is the same tools either way, since no other frame is reachable.
- The declarative form API (tools inferred from `<form>` markup, part of the draft but not yet in the spec) isn't implemented. Harbor supports only the imperative `registerTool()` call.
- `toolactivated`, which belongs to that declarative form API, is defined — its constructor and `ontoolactivated` handler work — but Harbor never fires it.

A page's tools are offered to the person's agent, whether that's `agent.run()` on Harbor's built-in model or the person's own agent. Every call goes through Harbor's per-call policy check. See `docs/PAGE_TOOLS_FOR_AGENTS.md`.

---

#### `agent.browser.activeTab.readability()`

Extract readable text content from the currently active browser tab.

**Signature:**
```typescript
agent.browser.activeTab.readability(): Promise<ActiveTabReadability>
```

**Permission Required:** `browser:activeTab.read`

**Returns:**
```typescript
{
  url: string;    // Full URL of the active tab
  title: string;  // Document title
  text: string;   // Extracted readable text (max 50,000 chars)
}
```

**Throws:**
- `ERR_PERMISSION_DENIED` — Tab is a privileged page (about:, chrome:, etc.)
- `ERR_INTERNAL` — Content extraction failed

**Content Extraction:**
- Reads the main content area (`main`, `article`, `[role="main"]`, ...), or the whole body if there is none
- Uses the rendered text, so scripts, styles and hidden elements are left out
- Keeps line breaks, collapses other whitespace, and limits output to 50,000 characters

**Example:**
```javascript
const tab = await window.agent.browser.activeTab.readability();

console.log('URL:', tab.url);
console.log('Title:', tab.title);
console.log('Content length:', tab.text.length);

// Use as context for AI
const session = await LanguageModel.create();
const summary = await session.prompt(
  `Summarize this article:\n\n${tab.text}`
);
```

---

#### `agent.browser.activeTab.click(selector, options?)`

Click an element on the current page.

**Signature:**
```typescript
agent.browser.activeTab.click(
  selector: string,
  options?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }
): Promise<void>
```

**Permission Required:** `browser:activeTab.interact`  
**Feature Flag Required:** `browserInteraction`

**Example:**
```javascript
await window.agent.browser.activeTab.click('#submit-button');
await window.agent.browser.activeTab.click('a.nav-link', { button: 'middle' }); // Open in new tab
```

---

#### `agent.browser.activeTab.fill(selector, value)`

Fill a text input or textarea on the current page.

**Signature:**
```typescript
agent.browser.activeTab.fill(selector: string, value: string): Promise<void>
```

**Permission Required:** `browser:activeTab.interact`  
**Feature Flag Required:** `browserInteraction`

**Example:**
```javascript
await window.agent.browser.activeTab.fill('#email', 'user@example.com');
await window.agent.browser.activeTab.fill('textarea[name="message"]', 'Hello!');
```

---

#### `agent.browser.activeTab.select(selector, value)`

Select an option in a `<select>` element.

**Signature:**
```typescript
agent.browser.activeTab.select(selector: string, value: string): Promise<void>
```

**Permission Required:** `browser:activeTab.interact`  
**Feature Flag Required:** `browserInteraction`

---

#### `agent.browser.activeTab.scroll(options)`

Scroll the page or scroll an element into view.

**Signature:**
```typescript
agent.browser.activeTab.scroll(options: {
  x?: number;
  y?: number;
  selector?: string;
  behavior?: 'auto' | 'smooth';
}): Promise<void>
```

**Permission Required:** `browser:activeTab.interact`  
**Feature Flag Required:** `browserInteraction`

**Example:**
```javascript
// Scroll to specific position
await window.agent.browser.activeTab.scroll({ y: 500 });

// Scroll element into view
await window.agent.browser.activeTab.scroll({ selector: '#footer', behavior: 'smooth' });
```

---

#### `agent.browser.activeTab.getElement(selector)`

Get information about an element on the current page.

**Signature:**
```typescript
agent.browser.activeTab.getElement(selector: string): Promise<ElementInfo | null>
```

**Returns:**
```typescript
interface ElementInfo {
  tagName: string;
  id?: string;
  className?: string;
  textContent?: string;
  isVisible: boolean;
  isEnabled: boolean;
  boundingBox?: { x: number; y: number; width: number; height: number };
}
```

**Permission Required:** `browser:activeTab.read`

---

#### `agent.browser.activeTab.waitForSelector(selector, options?)`

Wait for an element to appear on the page.

**Signature:**
```typescript
agent.browser.activeTab.waitForSelector(
  selector: string,
  options?: { timeout?: number; visible?: boolean }
): Promise<ElementInfo>
```

**Permission Required:** `browser:activeTab.read`

---

#### `agent.browser.activeTab.screenshot(options?)`

Take a screenshot of the current page.

**Signature:**
```typescript
agent.browser.activeTab.screenshot(options?: {
  format?: 'png' | 'jpeg';
  quality?: number;  // 0-100, for JPEG only
}): Promise<string>  // Base64-encoded image
```

**Permission Required:** `browser:activeTab.screenshot`  
**Feature Flag Required:** `screenshots`

**Example:**
```javascript
const screenshot = await window.agent.browser.activeTab.screenshot({ format: 'jpeg', quality: 80 });
const img = document.createElement('img');
img.src = `data:image/jpeg;base64,${screenshot}`;
```

---

#### `agent.run(options)`

Run an autonomous agent task with access to tools. Returns an async iterator of events.

**Signature:**
```typescript
agent.run(options: AgentRunOptions): AsyncIterable<RunEvent>
```

**Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `task` | `string` | — | The task description / user request |
| `tools` | `string[]` | — | Allowed tool names (overrides router) |
| `provider` | `string` | — | LLM provider to use (e.g., `'ollama'`, `'openai'`) |
| `useAllTools` | `boolean` | `false` | Disable tool router, use all tools |
| `requireCitations` | `boolean` | `false` | Include source citations |
| `maxToolCalls` | `number` | `5` | Maximum tool invocations for the whole run, including several in one model turn. A turn whose tool calls are denied also counts as one. |
| `signal` | `AbortSignal` | — | Cancellation signal |

**Permission Required:** `model:tools` (plus `mcp:tools.list` and `mcp:tools.call` for tool access)

**Event Types:**

| Event | Fields | Description |
|-------|--------|-------------|
| `status` | `message: string` | Progress status update |
| `tool_call` | `tool: string, args: unknown` | Tool is being called |
| `tool_result` | `tool: string, result: unknown, error?: ApiError` | Tool returned result |
| `token` | `token: string` | Streaming output token |
| `final` | `output: string, citations?: Citation[]` | Final response |
| `error` | `error: ApiError` | Error occurred |

**Citation Structure:**
```typescript
interface Citation {
  source: 'tab' | 'tool';
  ref: string;      // Tool name or URL
  excerpt: string;  // Relevant excerpt
}
```

**Example: Basic Agent Run:**
```javascript
for await (const event of window.agent.run({ 
  task: 'What is the weather in Paris?' 
})) {
  switch (event.type) {
    case 'status':
      console.log('Status:', event.message);
      break;
    case 'tool_call':
      console.log('Calling:', event.tool, event.args);
      break;
    case 'tool_result':
      console.log('Result:', event.result);
      break;
    case 'token':
      process.stdout.write(event.token);
      break;
    case 'final':
      console.log('\n\nAnswer:', event.output);
      break;
    case 'error':
      console.error('Error:', event.error.message);
      break;
  }
}
```

**Example: With Abort Controller:**
```javascript
const controller = new AbortController();

// Cancel after 30 seconds
setTimeout(() => controller.abort(), 30000);

try {
  for await (const event of window.agent.run({
    task: 'Research this topic thoroughly',
    signal: controller.signal,
    maxToolCalls: 10
  })) {
    // Handle events...
  }
} catch (err) {
  if (err.name === 'AbortError') {
    console.log('Agent run was cancelled');
  }
}
```

**Example: With Tool Filtering:**
```javascript
// Only allow specific tools
for await (const event of window.agent.run({
  task: 'Save a note about this meeting',
  tools: ['memory-server/save_memory', 'memory-server/search_memories'],
  maxToolCalls: 3
})) {
  // The agent can only use the specified tools
}
```

---

### Implementation-Specific Namespaces

Implementations MAY expose additional namespaces for implementation-specific features. For example, Harbor exposes `window.harbor`:

```typescript
// Harbor-specific (not part of the Web Agent API specification)
window.harbor = {
  ai: AIApi;          // Harbor's AI API
  agent: AgentApi;    // Agent API
  version: string;    // Harbor version (e.g., '1.0.0')
  chromeAiDetected: boolean;  // Whether Chrome's built-in AI was detected
}
```

Other implementations may expose their own namespaces as needed.

---

## Web IDL Definitions

```webidl
// =============================================================================
// Error Types
// =============================================================================

enum ApiErrorCode {
  "ERR_PERMISSION_DENIED",
  "ERR_FEATURE_DISABLED",
  "ERR_TOOL_NOT_ALLOWED",
  "ERR_TOOL_NOT_FOUND",
  "ERR_TOOL_FAILED",
  "ERR_MODEL_FAILED",
  "ERR_SESSION_NOT_FOUND",
  "ERR_BUDGET_EXCEEDED",
  "ERR_HARBOR_NOT_FOUND",
  "ERR_TIMEOUT",
  "ERR_INVALID_REQUEST",
  "ERR_ELEMENT_NOT_FOUND",
  "ERR_AGENT_FAILED",
  "ERR_ABORTED",
  "ERR_HANDLER_FAILED",
  "ERR_INTERNAL",
  "ERR_AGENT_NOT_FOUND",
  "ERR_AGENT_NOT_ACCEPTING",
  "ERR_AGENT_REFUSED",
  "ERR_AGENT_LIMIT",
  "ERR_AGENT_BUSY",
  "ERR_NOT_IMPLEMENTED",
  "ERR_BLOCKED_BY_POLICY",
  "ERR_QUARANTINED",
  "ERR_LABEL_FLOW_BLOCKED",
  "ERR_UNKNOWN_ACTION",
  "ERR_NOT_REGISTERED",
  "ERR_NO_ROUTE",
  "ERR_CHAT",
  "ERR_CHAT_OPEN",
  "ERR_CHAT_CLOSE",
  "ERR_MCP_DISCOVER",
  "ERR_MCP_REGISTER",
  "ERR_MCP_UNREGISTER"
};

dictionary ApiError {
  required ApiErrorCode code;
  required DOMString message;
  any details;
};

// =============================================================================
// Permission Types
// =============================================================================

enum PermissionScope {
  "model:prompt",
  "model:tools",
  "mcp:tools.list",
  "mcp:tools.call",
  "browser:activeTab.read",
  "web:fetch"
};

enum PermissionGrant {
  "granted-once",
  "granted-always",
  "denied",
  "not-granted"
};

dictionary PermissionGrantResult {
  required boolean granted;
  required record<PermissionScope, PermissionGrant> scopes;
  sequence<DOMString> allowedTools;
};

dictionary PermissionStatus {
  required DOMString origin;
  required record<PermissionScope, PermissionGrant> scopes;
  sequence<DOMString> allowedTools;
};

dictionary RequestPermissionsOptions {
  required sequence<PermissionScope> scopes;
  DOMString reason;
  sequence<DOMString> tools;
};

// =============================================================================
// Tool Types
// =============================================================================

dictionary ToolDescriptor {
  required DOMString name;
  DOMString description;
  object inputSchema;
  DOMString serverId;
};

dictionary ToolCallOptions {
  required DOMString tool;
  required record<DOMString, any> args;
};

// =============================================================================
// Page Tools Types (document.modelContext — the WebMCP draft,
// https://webmachinelearning.github.io/webmcp/)
// =============================================================================

dictionary ToolAnnotations {
  boolean readOnlyHint = false;
  boolean untrustedContentHint = false;
  boolean consequentialHint = false;
  boolean debugging = false;
};

dictionary ToolExecuteCallbackOptions {
  required AbortSignal signal;
};

callback ToolExecuteCallback = Promise<any> (object inputObject, ToolExecuteCallbackOptions options);

dictionary ModelContextTool {
  required DOMString name;
  USVString title;
  required DOMString description;
  object inputSchema;
  object outputSchema;
  required ToolExecuteCallback execute;
  ToolAnnotations annotations;
};

dictionary ModelContextRegisterToolOptions {
  sequence<USVString> exposedTo;
  AbortSignal signal;
};

dictionary ModelContextGetToolOptions {
  sequence<USVString> fromOrigins;
};

dictionary ModelContextExecuteToolOptions {
  AbortSignal signal;
};

// A registered page tool, as returned by getTools(). Distinct from
// ToolDescriptor above, which describes a tool as agent.tools.list() reports it.
interface Tool {
  readonly attribute DOMString name;
  readonly attribute USVString title;
  readonly attribute DOMString description;
  readonly attribute object? inputSchema;
  readonly attribute object? outputSchema;
  readonly attribute WindowProxy? source;
  readonly attribute USVString origin;
  readonly attribute object? annotations;
};

dictionary ToolActivatedEventInit : EventInit {
  DOMString toolName = "";
};

[Exposed=Window]
interface ToolActivatedEvent : Event {
  constructor(DOMString type, optional ToolActivatedEventInit eventInitDict = {});
  readonly attribute DOMString toolName;
};

dictionary ToolCancelEventInit : EventInit {
  DOMString toolName = "";
};

[Exposed=Window]
interface ToolCancelEvent : Event {
  constructor(DOMString type, optional ToolCancelEventInit eventInitDict = {});
  readonly attribute DOMString toolName;
};

// =============================================================================
// LanguageModel Types (the Prompt API — https://webmachinelearning.github.io/prompt-api/)
// =============================================================================
// LanguageModel itself, and its supporting types, are defined by the Prompt
// API spec, not by Harbor. The dictionaries below are Harbor's own additions
// and differences; see "LanguageModel (Prompt API)" above for what's not
// implemented yet (image/audio input or output, tools, guaranteed
// responseConstraint).

enum Availability { "unavailable", "downloadable", "downloading", "available" };

dictionary LanguageModelCreateCoreOptions {
  LanguageModelSamplingMode samplingMode;
  sequence<LanguageModelExpected> expectedInputs;
  sequence<LanguageModelExpected> expectedOutputs;
  sequence<object> tools = [];
};

dictionary LanguageModelCreateOptions : LanguageModelCreateCoreOptions {
  AbortSignal signal;
  CreateMonitorCallback monitor;
  sequence<LanguageModelMessage> initialPrompts = [];
};

dictionary LanguageModelPromptOptions {
  object responseConstraint;
  boolean omitResponseConstraintInput = false;
  AbortSignal signal;
};

dictionary LanguageModelExpected {
  required DOMString type;
  sequence<DOMString> languages;
};

dictionary LanguageModelMessage {
  required DOMString role;  // "system" | "user" | "assistant"
  required (DOMString or sequence<object>) content;
  boolean prefix = false;
};

typedef (DOMString or sequence<LanguageModelMessage>) LanguageModelPrompt;

enum LanguageModelSamplingMode {
  "most-predictable", "predictable", "slightly-predictable",
  "balanced",
  "slightly-creative", "creative", "most-creative"
};

// =============================================================================
// Agent Run Types
// =============================================================================

dictionary AgentRunOptions {
  required DOMString task;
  sequence<DOMString> tools;
  DOMString provider;
  boolean useAllTools;
  boolean requireCitations;
  unsigned long maxToolCalls;
  AbortSignal signal;
};

dictionary Citation {
  required DOMString source;  // "tab" | "tool"
  required DOMString ref;
  required DOMString excerpt;
};

dictionary StatusEvent {
  required DOMString type;  // "status"
  required DOMString message;
};

dictionary ToolCallEvent {
  required DOMString type;  // "tool_call"
  required DOMString tool;
  required any args;
};

dictionary ToolResultEvent {
  required DOMString type;  // "tool_result"
  required DOMString tool;
  any result;
  ApiError error;
};

dictionary TokenEvent {
  required DOMString type;  // "token"
  required DOMString token;
};

dictionary FinalEvent {
  required DOMString type;  // "final"
  required DOMString output;
  sequence<Citation> citations;
};

dictionary ErrorEvent {
  required DOMString type;  // "error"
  required ApiError error;
};

typedef (StatusEvent or ToolCallEvent or ToolResultEvent or TokenEvent or FinalEvent or ErrorEvent) RunEvent;

// =============================================================================
// Browser API Types
// =============================================================================

dictionary ActiveTabReadability {
  required DOMString url;
  required DOMString title;
  required DOMString text;
};

// =============================================================================
// Main Interfaces
// =============================================================================

// LanguageModel is the Prompt API's own global (https://webmachinelearning.github.io/prompt-api/).
// Harbor defines window.LanguageModel only when the textGeneration flag is on
// and no native LanguageModel already exists:
[Exposed=Window]
interface LanguageModel : EventTarget {
  static Promise<Availability> availability(optional LanguageModelCreateCoreOptions options = {});
  static Promise<LanguageModel> create(optional LanguageModelCreateOptions options = {});

  Promise<DOMString> prompt(LanguageModelPrompt input, optional LanguageModelPromptOptions options = {});
  ReadableStream promptStreaming(LanguageModelPrompt input, optional LanguageModelPromptOptions options = {});
  Promise<undefined> append(LanguageModelPrompt input, optional AbortSignalOptions options = {});
  Promise<double> measureContextUsage(LanguageModelPrompt input, optional LanguageModelPromptOptions options = {});
  readonly attribute double contextUsage;
  readonly attribute unrestricted double contextWindow;  // Infinity when the backend's window is unknown
  attribute EventHandler oncontextoverflow;
  readonly attribute LanguageModelSamplingMode? samplingMode;  // resolved preset; default "balanced"
  Promise<LanguageModel> clone(optional AbortSignalOptions options = {});
  undefined destroy();
};

dictionary AbortSignalOptions {
  AbortSignal signal;
};

interface Permissions {
  Promise<PermissionStatus> list();
};

interface Tools {
  Promise<sequence<ToolDescriptor>> list();
  Promise<any> call(ToolCallOptions options);
};

interface ActiveTab {
  Promise<ActiveTabReadability> readability();
};

interface Browser {
  readonly attribute ActiveTab activeTab;
};

interface Agent {
  Promise<PermissionGrantResult> requestPermissions(RequestPermissionsOptions options);
  readonly attribute Permissions permissions;
  readonly attribute Tools tools;
  readonly attribute Browser browser;
  AsyncIterable<RunEvent> run(AgentRunOptions options);
};

partial interface Window {
  readonly attribute Agent agent;
};

// document.modelContext — the WebMCP draft's page-tools registry.
// Harbor's exposedTo/fromOrigins limits are under "Harbor's limits" above.
[Exposed=Window]
interface ModelContext : EventTarget {
  Promise<undefined> registerTool(ModelContextTool tool, optional ModelContextRegisterToolOptions options = {});
  undefined waitForToolsUntil(Promise<any> promise);
  Promise<sequence<Tool>> getTools(optional ModelContextGetToolOptions options = {});
  Promise<DOMString> executeTool(Tool tool, optional object inputObject, optional ModelContextExecuteToolOptions options = {});
  attribute EventHandler ontoolchange;
  attribute EventHandler ontoolactivated;
  attribute EventHandler ontoolcancel;
};

partial interface Document {
  // [SameObject]: the same ModelContext every time.
  readonly attribute ModelContext modelContext;
};
```

---

## Security Considerations

### Threat Model

| Threat | Mitigation |
|--------|------------|
| **Malicious website abusing AI** | All operations require explicit user consent |
| **Unauthorized tool access** | Tools are namespaced; users can allowlist specific tools per-origin |
| **Data exfiltration via AI** | No automatic data sharing; content must be explicitly passed to prompts |
| **Prompt injection attacks** | Assumed to succeed sometimes. Limited by scope: a page's session reaches only its own history and the tools the user allowed for that origin. Confirmation before irreversible tool calls is planned. See [Against Prompt Injection](security-privacy.md#against-prompt-injection) |
| **Cross-origin attacks** | Permissions strictly scoped to origin |
| **Session hijacking** | Session IDs are origin-bound and validated on each request |

### Permission Enforcement

```
┌───────────────────────────────────────────────────────────────────────┐
│                           Request Pipeline                             │
├───────────────────────────────────────────────────────────────────────┤
│                                                                        │
│  1. Web Page Request                                                   │
│     └─► Origin extracted from sender                                  │
│                                                                        │
│  2. Content Script                                                     │
│     └─► Validates message format                                      │
│     └─► Attaches verified origin                                      │
│                                                                        │
│  3. Background Script                                                  │
│     └─► Checks DENY grants → Reject immediately                       │
│     └─► Checks ALWAYS grants → Proceed                                │
│     └─► Checks ONCE grants → Check expiry & tab → Proceed/Reject     │
│     └─► Missing? → Return ERR_PERMISSION_DENIED                       │
│                                                                        │
│  4. Tool Calls (additional layer)                                      │
│     └─► Check tool allowlist for origin                               │
│     └─► Reject if tool not in allowlist                               │
│                                                                        │
└───────────────────────────────────────────────────────────────────────┘
```

### Rate Limiting

To prevent runaway agent loops or abuse:

| Limit | Default | Purpose |
|-------|---------|---------|
| `maxCallsPerRun` | 5 | Prevent infinite tool loops |
| `maxConcurrentPerOrigin` | 2 | Fair resource sharing |
| `defaultTimeoutMs` | 30,000 | Prevent hanging calls |

### Secure Defaults

- **No default tool access**: `mcp:tools.call` grants access to NO tools by default
- **Explicit allowlisting**: Users must select which tools each origin can use
- **No cross-origin leakage**: Sessions and permissions are strictly isolated
- **Privileged pages blocked**: Cannot read from `about:`, `chrome:`, or extension pages

---

## Privacy Considerations

### Data Flow

Implementations SHOULD support local-first AI backends where data never leaves the user's machine:

```
┌──────────────┐    prompts/args     ┌──────────────┐
│   Web Page   │ ──────────────────► │Implementation│
│              │ ◄────────────────── │  (browser)   │
└──────────────┘    responses        └──────┬───────┘
                                            │
                         ┌──────────────────┼──────────────────┐
                         ▼                  ▼                  ▼
                  ┌──────────┐      ┌──────────────┐    ┌──────────┐
                  │  Local   │      │ MCP Servers  │    │  Cloud   │
                  │  LLM     │      │  (tools)     │    │   API    │
                  │          │      │              │    │(optional)│
                  └──────────┘      └──────────────┘    └──────────┘
```

### Privacy Principles

Implementations SHOULD adhere to these principles:

1. **Local-First Option**: Support local LLM backends where no data leaves the machine.

2. **Minimal Telemetry**: Avoid collecting usage data, analytics, or crash reports.

3. **No Payload Logging**: Do not log tool arguments, results, or prompt content.

4. **User Data Control**: 
   - Users control which AI backend is used
   - Users can choose local-only models
   - Session data is not persisted beyond the session

5. **Credential Security**: API keys and secrets should be stored securely.

### Data Retained

| Data | Location | Duration | Purpose |
|------|----------|----------|---------|
| Permissions | `browser.storage.local` | Until revoked | Remember user choices |
| Session history | In-memory | Until session destroyed | Multi-turn conversation |
| Tool allowlists | `browser.storage.local` | Until revoked | Tool access control |

### Data NOT Retained

- Prompt content
- AI responses  
- Tool call arguments/results
- Page content from `activeTab.readability()`

---

## Implementation Notes

This section describes how **Harbor** works. Other implementations may use different architectures.

### Reference Architecture (Harbor)

Harbor uses a multi-process architecture:

```
┌─────────────────────────────────────────────────────────────────┐
│                         Web Page                                 │
│  LanguageModel, window.agent (frozen, non-configurable)         │
└──────────────────────────────┬──────────────────────────────────┘
                               │ postMessage
                               ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Content Script                                │
│  Bridges postMessage ↔ browser.runtime.Port                    │
└──────────────────────────────┬──────────────────────────────────┘
                               │ browser.runtime.Port
                               ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Background Script                             │
│  • Permission enforcement                                        │
│  • Session management                                            │
│  • Request routing                                               │
└──────────────────────────────┬──────────────────────────────────┘
                               │ Native Messaging
                               ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Rust Bridge (Native)                          │
│  • MCP server management                                         │
│  • LLM provider abstraction                                      │
│  • Chat orchestration                                            │
│  • Tool routing                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### Message Protocol

Messages use length-prefixed JSON frames over native messaging:

```
┌─────────────────┬────────────────────────────────────────┐
│ Length (4 bytes)│ JSON Payload (UTF-8)                   │
│ Little-endian   │ { "type": "...", "request_id": "..." } │
└─────────────────┴────────────────────────────────────────┘
```

### Process Isolation

MCP servers run in isolated child processes to prevent:
- Crashes from affecting the main bridge
- Memory leaks from impacting other servers
- Potential security issues from untrusted server code

### Async Streaming

Streaming responses use the async iterator protocol with queued events:

```javascript
// Internal implementation pattern
return {
  [Symbol.asyncIterator](): AsyncIterator<RunEvent> {
    const queue: RunEvent[] = [];
    let resolveNext: ((result: IteratorResult<RunEvent>) => void) | null = null;
    let done = false;
    
    // Register listener before sending message (prevents race conditions)
    transport.addStreamListener(requestId, {
      onEvent(event: RunEvent) {
        if (event.type === 'final' || event.type === 'error') {
          done = true;
        }
        if (resolveNext) {
          resolveNext({ done: false, value: event });
          resolveNext = null;
        } else {
          queue.push(event);
        }
      }
    });
    
    return {
      async next(): Promise<IteratorResult<RunEvent>> {
        if (queue.length > 0) {
          return { done: false, value: queue.shift()! };
        }
        if (done) {
          return { done: true, value: undefined };
        }
        return new Promise(resolve => { resolveNext = resolve; });
      }
    };
  }
};
```

---

## Examples

### Complete Example: AI Chat with Tool Access

```html
<!DOCTYPE html>
<html>
<head>
  <title>AI Chat with Tools</title>
</head>
<body>
  <div id="chat"></div>
  <input type="text" id="input" placeholder="Ask something...">
  <button id="send">Send</button>

  <script>
    const chatDiv = document.getElementById('chat');
    const input = document.getElementById('input');
    const sendBtn = document.getElementById('send');

    async function init() {
      // Check if Harbor is available
      if (typeof window.agent === 'undefined') {
        chatDiv.textContent = 'Please install the Harbor extension';
        return;
      }

      // Request permissions upfront
      const perms = await window.agent.requestPermissions({
        scopes: ['model:tools', 'mcp:tools.list', 'mcp:tools.call'],
        reason: 'Chat app needs AI and tool access'
      });

      if (!perms.granted) {
        chatDiv.textContent = 'Permissions required for chat';
        return;
      }

      // List available tools
      const tools = await window.agent.tools.list();
      console.log('Available tools:', tools.map(t => t.name));

      sendBtn.addEventListener('click', sendMessage);
      input.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') sendMessage();
      });
    }

    async function sendMessage() {
      const message = input.value.trim();
      if (!message) return;

      input.value = '';
      addMessage('You', message);

      const responseDiv = addMessage('AI', '');
      
      try {
        for await (const event of window.agent.run({ task: message })) {
          switch (event.type) {
            case 'status':
              responseDiv.textContent = `[${event.message}]`;
              break;
            case 'tool_call':
              responseDiv.textContent += `\n[Calling ${event.tool}...]`;
              break;
            case 'token':
              responseDiv.textContent += event.token;
              break;
            case 'final':
              responseDiv.textContent = event.output;
              break;
            case 'error':
              responseDiv.textContent = `Error: ${event.error.message}`;
              break;
          }
        }
      } catch (err) {
        responseDiv.textContent = `Error: ${err.message}`;
      }
    }

    function addMessage(sender, text) {
      const div = document.createElement('div');
      div.innerHTML = `<strong>${sender}:</strong> <span>${text}</span>`;
      chatDiv.appendChild(div);
      return div.querySelector('span');
    }

    init();
  </script>
</body>
</html>
```

### Example: Page Analyzer

```javascript
async function analyzePage() {
  // Request permissions
  const result = await window.agent.requestPermissions({
    scopes: ['model:prompt', 'browser:activeTab.read'],
    reason: 'Analyze current page content'
  });

  if (!result.granted) {
    throw new Error('Permissions required');
  }

  // Get page content
  const tab = await window.agent.browser.activeTab.readability();

  // Create AI session with analysis instructions
  const session = await LanguageModel.create({
    initialPrompts: [{ role: 'system', content: `You are a web page analyzer. Analyze the following aspects:
    1. Main topic
    2. Key points (bullet list)
    3. Sentiment
    4. Reading time estimate
    Be concise.` }],
  });

  try {
    const analysis = await session.prompt(`
Page URL: ${tab.url}
Page Title: ${tab.title}

Content:
${tab.text.slice(0, 30000)}
    `);

    return {
      url: tab.url,
      title: tab.title,
      analysis
    };
  } finally {
    await session.destroy();
  }
}
```

### Example: Tool-Specific Integration

```javascript
// Memory Tool Integration
class AIMemory {
  constructor() {
    this.initialized = false;
  }

  async init() {
    const result = await window.agent.requestPermissions({
      scopes: ['mcp:tools.call'],
      tools: ['memory-server/save_memory', 'memory-server/search_memories']
    });
    
    if (!result.granted) {
      throw new Error('Memory permissions required');
    }
    
    this.initialized = true;
  }

  async save(content, metadata = {}) {
    if (!this.initialized) await this.init();
    
    return window.agent.tools.call({
      tool: 'memory-server/save_memory',
      args: { content, metadata }
    });
  }

  async search(query, limit = 10) {
    if (!this.initialized) await this.init();
    
    return window.agent.tools.call({
      tool: 'memory-server/search_memories',
      args: { query, limit }
    });
  }
}

// Usage
const memory = new AIMemory();
await memory.save('User prefers dark mode', { category: 'preferences' });
const results = await memory.search('user preferences');
```

---

## Relationship to the Prompt API

Text generation isn't a Harbor-specific surface that merely resembles the [Prompt API](https://webmachinelearning.github.io/prompt-api/): `LanguageModel` **is** the Prompt API, as Harbor implements it. The same page code that runs against Harbor runs, unmodified, against any browser that ships `LanguageModel` natively — Harbor only defines the global when one doesn't already exist. See [LanguageModel (Prompt API)](#languagemodel-prompt-api) for the handful of places Harbor's implementation falls short of the spec today (no image/audio, no `tools`, best-effort `responseConstraint`), and for the one addition that isn't in the spec at all: `create()` asking for the person's consent itself.

### Extensions

The Web Agent API extends the Prompt API with:

| Feature | Description |
|---------|-------------|
| `window.agent` | Tool calling, browser access, agent runs |
| MCP integration | Extensible tool system via Model Context Protocol |

There's no page-facing provider selection: the person picks their model, or their own agent, in Harbor's sidebar — not through an API option.

### Unified Usage

```javascript
// Works against Harbor and against any browser that ships LanguageModel natively
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'Be helpful' }],
});
const response = await session.prompt('Hello');

// Web Agent API extension: agent capabilities
for await (const event of window.agent.run({ task: '...' })) {
  // ...
}
```

---

## Extension: Bring Your Own Chatbot (BYOC)

The BYOC extension allows websites to integrate with the user's own AI chatbot rather than embedding their own AI. This enables:

- **User control**: Users use their preferred AI with their privacy settings
- **No API keys**: Websites don't need to manage AI keys
- **Contextual tools**: Websites provide domain-specific tools via MCP

### Declarative MCP Server Discovery

Websites can declare MCP server availability via HTML `<link>` elements. Harbor reads `rel="mcp-server"`, and also `rel="mcp"`, which some MCP discovery proposals use in HTTP `Link` headers. Neither link relation is registered with IANA yet, and Harbor reads only the HTML element. A link without `data-transport` means streamable HTTP:

```html
<link 
  rel="mcp-server" 
  href="https://shop.example/mcp"
  title="Shop Assistant"
  data-description="Search products, manage cart"
  data-tools="search_products,add_to_cart"
>
```

### New Permission Scopes

| Scope | Description |
|-------|-------------|
| `mcp:servers.register` | Register website MCP servers |
| `chat:open` | Open the browser's chat UI |

### New API Methods

| Method | Description |
|--------|-------------|
| `agent.mcp.discover()` | Get `<link>`-declared MCP servers |
| `agent.mcp.register(options)` | Register a website's MCP server |
| `agent.mcp.unregister(serverId)` | Unregister a server |
| `agent.chat.canOpen()` | Check if chat UI is available |
| `agent.chat.open(options)` | Open browser chat UI with config |
| `agent.chat.close(chatId?)` | Close the chat UI |

Registering is when a site's tools start reaching the person's agent, so it needs `mcp:servers.register` and goes through the implementer's permission checks before any connection. In Harbor, a registered server lasts as long as the page that registered it, and only that page's calls see its tools. Harbor's own agent offers them under the site's tool grants. A person's own ACP agent gets the server in its session and connects to it directly.

The chat belongs to the implementer, not the page: Harbor shows a chat panel on the page, and a native host could use its own chat surface. Messages sent from it are still the page's prompts, because the page set the system prompt and tools. They're checked under the page's origin and need `model:prompt`.

### Example

```javascript
// Register website's MCP server
const reg = await window.agent.mcp.register({
  url: 'https://shop.example/mcp',
  name: 'Acme Shop',
  tools: ['search_products', 'add_to_cart'],
});

// Open the user's chatbot with website context
await window.agent.chat.open({
  systemPrompt: 'You are a shopping assistant.',
  style: { accentColor: '#ff9900' },
});
```

See [JS_AI_PROVIDER_API.md](../docs/JS_AI_PROVIDER_API.md) for complete BYOC API reference.

---

## Native Browser AI Providers

Harbor can run inference on native browser AI (Firefox's built-in ML, Chrome's on-device model) as well as bridge providers (Ollama, OpenAI, Anthropic, and so on) and the person's own ACP agent. None of this is a page-facing choice: there's no provider-listing or provider-selection API. The person picks which backend answers `LanguageModel` sessions and `agent.run()` in Harbor's sidebar, and every backend answers through the same `LanguageModel.create()` / `session.prompt()` surface described above. A page that wants to know what it's talking to only knows "a model" or "an agent" — never which one.

---

## Open Questions

### 1. Streaming API Design ✅ IMPLEMENTED (for `LanguageModel`)

~~Should streaming use `ReadableStream` instead of `AsyncIterable` for better consistency with Fetch API patterns?~~

`LanguageModel.prototype.promptStreaming()` follows the Prompt API spec: it returns a `ReadableStream` of string deltas, which can be read either way:

```javascript
// for await works, since ReadableStream is async-iterable
for await (const chunk of session.promptStreaming(input)) { }

// or with a reader
const reader = session.promptStreaming(input).getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
}
```

`agent.run()`'s own event stream is unaffected: it still yields an `AsyncIterable<RunEvent>`, since its events carry more than text.

### 2. Tool Schema Introspection

Should there be a way to introspect tool schemas before calling them?

```javascript
const schema = await window.agent.tools.describe('brave-search/search');
// Returns detailed JSON Schema
```

### 3. Session Persistence

Should sessions be persistable across page reloads?

```javascript
const session = await LanguageModel.create({
  persist: true,
  sessionId: 'my-session-id'
});
```

### 4. Model Selection ❌ CLOSED — not a page-facing feature

~~Should users be able to specify which model to use?~~

No. Earlier drafts of this API let a page name a `provider` and `model` on `window.ai.createTextSession()`, and list providers via `ai.providers.list()`. `LanguageModel.create()` has no such options, and there's no provider-listing API: the person picks their model, or their own agent, in Harbor's sidebar, and every `LanguageModel` session or `agent.run()` call answers through whichever backend is currently selected. A page that wants a specific model has no way to ask for one — by design, since the choice belongs to the person, not the site.

### 5. Capability Negotiation ✅ IMPLEMENTED (via `agent.capabilities()`, not provider listing)

`agent.capabilities()` provides a unified capability query:

```javascript
const caps = await window.agent.capabilities();
console.log(caps.llm.available);      // true
console.log(caps.tools.count);        // 12
console.log(caps.browser.interact);   // true (if feature flag enabled)
console.log(caps.permissions.llm.prompt); // 'granted-always'
```

---

## Appendix: Error Codes Reference

See [docs/WEB_AGENTS_API.md#error-handling](../docs/WEB_AGENTS_API.md#error-handling) for the full list. The ones this explainer's examples hit:

| Code | Description | When Thrown |
|------|-------------|-------------|
| `ERR_HARBOR_NOT_FOUND` | Harbor extension not found | `window.agent`/`LanguageModel` don't exist, or Harbor's own helpers detect that |
| `ERR_PERMISSION_DENIED` | User denied permission, or a required scope was missing and the person declined (or couldn't be asked) | Permission prompt rejected |
| `ERR_BLOCKED_BY_POLICY` | A policy rule denied the call | Tool call, prompt or `agent.run` refused by a user or organization rule |
| `ERR_QUARANTINED` | The site is quarantined | Any gated call after Harbor's watchdog quarantined the site |
| `ERR_LABEL_FLOW_BLOCKED` | Data labels can't flow to the destination | A call carries a data label the destination doesn't accept |
| `ERR_TOOL_NOT_ALLOWED` | Tool not in allowlist | `tools.call` with blocked tool |
| `ERR_TOOL_FAILED` | Tool execution failed | MCP tool error, or a page tool whose handler threw or didn't answer in time |
| `ERR_MODEL_FAILED` | LLM request failed | Backend unavailable |
| `ERR_NOT_IMPLEMENTED` | Feature not available | `web:fetch` in v1 |
| `ERR_SESSION_NOT_FOUND` | Session was destroyed | Operation on destroyed session |
| `ERR_BUDGET_EXCEEDED` | Session tool budget spent | `session.callTool()` past `maxToolCalls` |
| `ERR_TIMEOUT` | Request timed out | Slow backend response |
| `ERR_INTERNAL` | Internal error | Unexpected failure |

---

## Version History

| Version | Date | Changes |
|---------|------|---------|
| 1.6 | November 2026 | Replaced `window.ai` with the [Prompt API](https://webmachinelearning.github.io/prompt-api/)'s `LanguageModel`. Removed `ai.createTextSession`, `ai.languageModel.capabilities`/`create`, and all of `ai.providers.*`, along with the `model:list` permission scope and the `{ provider, model }` session options. `LanguageModel.create()` asks for the `model:prompt` grant itself if the origin lacks it. |
| 1.5 | November 2026 | Removed `ai.runtime.*` and the Address Bar API (`agent.addressBar.*`, `agent.commandBar.*`). `ai.runtime` shipped briefly in an early page script and was dropped; page calls to the Address Bar API were never connected. Neither is in the reference implementation. |
| 1.4 | May 2026 | Synchronous `agent.capabilities()` shipped; `agent.browser.navigate` and `agent.browser.fetch` wired up; permission scope set reconciled with implementation; debug logging gated behind `web-agents-api:debug`. |
| 1.3 | January 2026 | Native browser AI providers (Firefox ML, Chrome AI), split routing, `ai.runtime.*` (proposed, not yet shipped). |
| 1.2 | January 2026 | Address Bar API (`agent.addressBar.*`, `agent.commandBar.*`) (proposed, not yet shipped). |
| 1.1 | January 2026 | Added BYOC extension (`agent.mcp.*`, `agent.chat.*`). |
| 1.0 | January 2026 | Initial specification. |

---

*This document is a draft proposal for the Web Agent API. For an implementation, see [Harbor](../).*

