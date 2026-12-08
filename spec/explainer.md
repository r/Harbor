# Web Agent API Explainer

**Status**: Draft Proposal
**Author**: Raffi Krikorian
**Version**: 1.7

---

## Implementation Status

This document specifies the **proposed** Web Agent API: `window.agent`, and Harbor's
extensions to `document.modelContext`. The Harbor reference implementation
(`extension/src/page-api/injected.ts`, API version `2.0.0`) ships almost all of it. Use
the synchronous `window.agent.capabilities()` call to feature-detect at runtime.

Text generation itself is not part of this proposal: `LanguageModel` is Harbor's
implementation of the [Prompt API](https://webmachinelearning.github.io/prompt-api/), a
separate, independent specification. Harbor also implements the
[Writing Assistance APIs](https://webmachinelearning.github.io/writing-assistance-apis/)
(`Summarizer`, `Writer`, `Rewriter`), the
[Proofreader API](https://webmachinelearning.github.io/proofreader-api/) draft
(`Proofreader`), and the
[Translation API](https://github.com/webmachinelearning/translation-api) draft
(`Translator`, `LanguageDetector`) — see
[Relationship to the Prompt API](#relationship-to-the-prompt-api) for how those relate
to this document, and `docs/WEB_AGENTS_API.md` for their full shape.

**Shipped today** (gated by per-feature flags in Harbor's sidebar — see
[Permission Model](#permission-model)):

- `window.agent.requestPermissions`, `permissions.list`, `capabilities()`.
- `window.agent.requestCapabilities({ name?, reason?, require, optional?, budget? })`,
  a typed-action alternative to `requestPermissions()` plus `sessions.create()` in
  one call. See [`agent.requestCapabilities()`](#agentrequestcapabilities), below,
  and `docs/PERMISSIONS.md` for the typed-action vocabulary.
- `document.modelContext.{registerTool, getTools, executeTool, waitForToolsUntil}`
  for a page's own tools (WebMCP). There is no `window.agent.tools`: a page cannot
  list or call the person's installed MCP tools directly — only the person's
  agent does, inside `agent.run()` or `agent.chat.open()`.
- `window.agent.run({ task, maxToolCalls?, systemPrompt? })` (autonomous loop;
  events: `thinking | tool_call | tool_result | final | error`).
- `window.agent.browser.activeTab.{readability, getElements, click, fill, select,
  scroll, screenshot}`.
- `window.agent.browser.{navigate, fetch}` (active tab); `tabs.list()` (every open
  tab, in every window, on every origin); and `tabs.{create, close}` /
  `tab.{readability, getHtml, waitForLoad}` for tabs this origin created.
  `tab.readability()` and `tab.getHtml()` also require the tab to still be
  showing a page on the opener's origin; `tabs.close()` and `tab.waitForLoad()`
  check only that this origin created the tab, not its current page.
- `window.agent.sessions.{create, get, list, terminate}` with explicit
  capability bounds and budgets.
- `window.agent.mcp.{discover, register, unregister}`,
  `window.agent.chat.{canOpen, open, close}`.

**Proposed but NOT yet in the reference implementation** (treated as future
work — sections below are kept so the spec reflects the full design intent):

- A privileged "extension-driver" trust tier that lets one tab observe or
  drive arbitrary other tabs (today only same-origin and "owned/spawned"
  tabs are addressable). See `docs/AGENTIC_BROWSER_ROADMAP.md`.

For a shorter, task-oriented guide to the same surface, see `docs/WEB_AGENTS_API.md`.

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

The Web Agent API exposes one global JavaScript API to web pages for agentic
capabilities:

- **`window.agent`** — Tool calling, browser access, and autonomous agent capabilities
  via MCP (Model Context Protocol) servers and the person's own agent.

Text generation (`LanguageModel`) and page-declared tools (`document.modelContext`)
are not part of this proposal — they're separate, independent specifications that
Harbor implements. This document still describes Harbor's implementation of both,
because they're part of the same page-facing surface; see
[Relationship to the Prompt API](#relationship-to-the-prompt-api).

`window.agent` provides the web platform primitives needed to build AI agents —
applications that can reason, use tools, and accomplish tasks on behalf of users. The
specification is implementation-agnostic; any browser or extension can implement it.

**Implementation:** [Harbor](../) is an implementation of this proposal, available as a browser extension (Firefox, Chrome, Safari) with a native Rust bridge.

### Design Principles

1. **Developer Choice**: Developers choose the MCP servers, the tools, and the integration style. Which model or agent answers is the person's choice, made in Harbor's sidebar, not the page's. The API provides building blocks, not opinions. Nothing is locked in.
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

5. **Build on the Prompt API's `LanguageModel`** so applications work the same way against Harbor and against any browser that ships the Prompt API natively.

---

## Non-Goals

1. **Replace cloud AI providers**: Harbor is designed to complement, not replace, existing AI APIs. It's ideal for privacy-sensitive or offline-capable applications.

2. **Provide model training or fine-tuning**: This API is inference-only.

3. **Guarantee specific model capabilities**: Model behavior depends on the user's configured backend (Ollama, llamafile, the person's own agent, etc.).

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

### Story 2: Research Agent with Tool Access

> As a user, I want a web application to research topics on my behalf using my installed tools, with my explicit consent.

```javascript
// Request permission to run an agent task and let it use installed tools.
// `tools` must name the specific tools wanted: requesting `mcp:tools.call`
// without it shows no tool checklist, so the person allows nothing, and
// the built-in agent.run() below gets no installed tools at all.
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['brave-search/search'],
  reason: 'Research requires access to your search tool',
});

// Run agent task
for await (const event of window.agent.run({
  task: 'Find recent developments in quantum computing',
  maxToolCalls: 5,
})) {
  if (event.type === 'tool_call') console.log('Calling', event.tool, event.args);
  if (event.type === 'final') console.log('Result:', event.output);
  if (event.type === 'error') console.error(event.error.code, event.error.message);
}
```

### Story 3: Page Summarization

> As a user, I want a website to offer to summarize its own article for me.

```javascript
const tab = await window.agent.browser.activeTab.readability();
const session = await LanguageModel.create();
const summary = await session.prompt(`Summarize this article:\n\n${tab.text}`);
```

`activeTab.readability()` reads the calling page's own tab — "active tab" names
whichever tab the page runs in, not whichever tab the browser window currently
shows. See [`browser:activeTab.read`](#6-browseractivetabread), above.

---

## API Overview

### Global Objects

When the Web Agent API is available, these global objects are exposed:

| Object | Purpose |
|--------|---------|
| `window.agent` | Tools, browser access, and autonomous agent capabilities |
| `LanguageModel` | Text generation. Not part of this proposal — Harbor's implementation of the [Prompt API](https://webmachinelearning.github.io/prompt-api/) |
| `document.modelContext` | A page's own tools. Not part of this proposal — Harbor's implementation of [WebMCP](https://webmachinelearning.github.io/webmcp/) |

Implementations MAY also expose implementation-specific namespaces. Harbor exposes
none — see [Implementation-Specific Namespaces](#implementation-specific-namespaces),
below.

### Feature Detection

```javascript
// Check if the Web Agent API is available
if (typeof window.agent !== 'undefined') {
  console.log('Web Agent API is available');
}

// Harbor fires a ready event once it knows the person's real settings
window.addEventListener('agent-ready', (event) => {
  console.log('Feature flags:', event.detail.features);
  console.log('A native LanguageModel was already on the page:', event.detail.languageModelDetected);
});

// Check capability availability
const availability = await LanguageModel.availability();
// 'unavailable' | 'downloadable' | 'downloading' | 'available'
```

`agent-ready`'s `detail` is `{ version, languageModelDetected, features }`, where
`version` is the same string as `capabilities().apiVersion`. There is
no `detail.providers`: a page never learns which provider or agent answers — see
[Model Selection](#open-questions), below. Harbor fires
it once it has `DOMContentLoaded` and the person's real settings, and again, only
when a setting actually changes.

Feature detection: `'LanguageModel' in self`, or `typeof window.agent !== 'undefined'`.

---

## Permission Model

All API calls that access AI models or external tools require user permission. Permissions are:

1. **Scoped per-origin**: Each website has its own permission set
2. **Capability-based**: Specific scopes grant access to specific APIs
3. **Explicitly granted**: User must consent via a permission prompt
4. **Revocable**: Users can revoke permissions at any time

Several scopes are also gated by a feature flag the person controls in Harbor's
sidebar (**Settings**). A scope works only while its flag is on; see each scope
below and the summary table for which flag applies.

---

## Proposed Permissions

This section formally defines the permission scopes proposed by Harbor. Each
**User-Facing Description** below is the exact `title` Harbor's permission prompt
shows for that scope, and each **Risk Level** is its exact `risk`, both from
`policy/permissions.ts`'s `SCOPE_DESCRIPTIONS` — this is what the built-in model
shows. When the person has selected their own agent over ACP, `model:prompt` and
`model:tools` show different wording instead: a merged row reading "This site's AI
requests go to *agent name*, your own agent" (medium risk), since once an agent is
picked it can always reach its own tools to answer a prompt, so the two scopes carry
the same risk (`policy/agent-consent-copy.ts`). Every other scope's wording is
unchanged either way.

### 1. `model:prompt`

**Purpose**: Allow the origin to generate text using AI language models.

**Capabilities Granted**:
- Create text generation sessions via `LanguageModel.create()`
- Send prompts and receive AI-generated responses
- Maintain multi-turn conversation context within a session
- `Summarizer`, `Writer`, `Rewriter`, `Proofreader`, `Translator` and `LanguageDetector`
  share this same grant — see [Relationship to the Prompt API](#relationship-to-the-prompt-api).

**User-Facing Description**: "Generate text using AI"

**Risk Level**: Low — Limited to text generation; no tool execution or browser access.

**Feature Flag**: `textGeneration` (default: on).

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

**User-Facing Description**: "Use AI with tool calling"

**Risk Level**: Medium — AI makes decisions about tool invocation; combined with `mcp:tools.call` enables autonomous actions.

**Feature Flag**: `toolCalling` (default: on).

**Required together with `model:prompt`**: `agent.run()` checks both scopes before it starts, and fails with `ERR_PERMISSION_DENIED` if either is missing. `mcp:tools.list` and `mcp:tools.call` are needed too for the agent to see and use installed tools during the run.

**APIs Gated**:
```
agent.run()
```

---

### 3. `mcp:tools.list`

**Purpose**: Allow the person's agent, while working for this origin, to see the person's installed MCP tools. The page never calls a method that returns this list; only the agent sees it, inside `agent.run()` — though the built-in backend's first `thinking` event does name every offered tool, which the page can read like any other event (see [`agent.run()`](#agentrunoptions), below).

**Capabilities Granted**:
- The built-in `agent.run()` lists the person's installed MCP tools and offers them to the model
- Read tool names, descriptions, and input schemas (seen by the agent; the page sees only the tool ids named in that first `thinking` event, not their descriptions or schemas)

**User-Facing Description**: "List available tools"

**Risk Level**: Low — Read-only access to tool metadata; no execution capability.

**Feature Flag**: none.

**APIs Gated**:
```
agent.run()
```

---

### 4. `mcp:tools.call`

**Purpose**: Allow the person's agent, while working for this origin, to call the person's installed MCP tools. A page never calls installed tools directly; only the agent does, inside `agent.run()`.

**Capabilities Granted**:
- The built-in `agent.run()` may call the person's installed tools on the person's behalf
- **Subject to Tool Allowlist**: Only tools explicitly permitted by the user can be called

**User-Facing Description**: "Use your tools"

**Risk Level**: High — Tools can perform actions like file system access, API calls, database operations, etc. Risk depends on which tools are allowed.

**Feature Flag**: none.

**Additional Controls**:
- **Tool Allowlist**: User can restrict which specific tools this origin's agent runs may call. Each entry is the tool's full id, `serverId/toolName`
- **Per-Call Validation**: Each tool call is checked against the allowlist
- **Empty Allowlist = No Access**: If user grants permission but selects no tools, the agent cannot call any tools for this origin

**APIs Gated**:
```
agent.run()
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

### 5. `mcp:servers.register`

**Purpose**: Allow the origin to register its own MCP server, so its tools can reach the person's agent (Bring Your Own Chatbot — see [Extension: Bring Your Own Chatbot](#extension-bring-your-own-chatbot-byoc)).

**Capabilities Granted**:
- Connect Harbor to a server the origin names, over SSE, WebSocket or streamable HTTP
- Offer that server's tools to this origin's `agent.run()` and `agent.chat.open()` calls

**Restrictions**: The server's URL must be on the registering page's own origin, or —
only when the page itself is also loopback — `localhost`/`127.0.0.1`/`[::1]`. A page
can't point Harbor at an arbitrary third-party or loopback server; anything else
fails with `ERR_PERMISSION_DENIED` before the permission check even runs.

**User-Facing Description**: "Register tool servers"

**Risk Level**: Medium — Write access: a new set of tools starts reaching the person's agent. Each server and each call is still checked by Harbor's policy engine and audited; no tool allowlist applies (see [Extension: Bring Your Own Chatbot](#extension-bring-your-own-chatbot-byoc)).

**Feature Flag**: `toolAccess` (default: on).

**APIs Gated**:
```
agent.mcp.register()
```

---

### 6. `browser:activeTab.read`

**Purpose**: Allow the origin to read content and elements from its own tab —
"activeTab" names the calling page's own tab, not whichever tab the browser window
currently shows.

**Capabilities Granted**:
- Extract readable text content from the page's own tab (`activeTab.readability()`)
- List the page's own tab's visible interactive elements (`activeTab.getElements()`)
- Read the tab's URL and title
- Content is cleaned of scripts, navigation, ads, etc.

**User-Facing Description**: "Read current page"

**Risk Level**: Medium — Can read everything rendered on the page, including text the person hasn't selected or copied themselves.

**Feature Flag**: `readability()` works under either `browserInteraction` or `browserControl`. `getElements()` needs `browserInteraction`.

**Restrictions**:
- `readability()`'s text is truncated to 50,000 characters
- Both calls always act on the calling page's own tab; there is no way to target another tab under this scope. A call that can't run in that tab (for example, if the tab closed) fails with `ERR_INTERNAL`, not `ERR_PERMISSION_DENIED`.

**APIs Gated**:
```
agent.browser.activeTab.readability()
agent.browser.activeTab.getElements()
```

---

### 7. `browser:activeTab.interact`

**Purpose**: Allow the origin to interact with elements on the current page.

**Capabilities Granted**:
- Click an element via `activeTab.click(ref)`
- Fill a text input, textarea or editable element via `activeTab.fill(ref, value)`
- Select a `<select>` option via `activeTab.select(ref, value)`
- Scroll the page via `activeTab.scroll(direction, amount?)`

Each `ref` is a CSS selector — typically one read off an element returned by
`activeTab.getElements()`, but any valid selector works.

**User-Facing Description**: "Interact with this page"

**Risk Level**: High — Can perform actions on the page like clicking buttons, submitting forms, etc. Only works on the page that called the API (same-tab only).

**Feature Flag Required**: `browserInteraction` must be enabled in Harbor settings.

**APIs Gated**:
```
agent.browser.activeTab.click()
agent.browser.activeTab.fill()
agent.browser.activeTab.select()
agent.browser.activeTab.scroll()
```

---

### 8. `browser:activeTab.screenshot`

**Purpose**: Allow the origin to capture a screenshot of the current page.

**Capabilities Granted**:
- Take a screenshot of the visible viewport, as a PNG data URL

**User-Facing Description**: "Take screenshots"

**Risk Level**: Medium — Can capture sensitive information visible on screen.

**Feature Flag Required**: `browserInteraction` must be enabled in Harbor settings. (There is no separate `screenshots` flag.)

**Restrictions**: Harbor can only capture a whole browser window, not one background
tab. The call fails with `ERR_PERMISSION_DENIED` unless the calling page is the tab
currently shown in its window — including if the person switches away from it while
the capture is running.

**APIs Gated**:
```
agent.browser.activeTab.screenshot()
```

---

### 9. `browser:navigate`

**Purpose**: Allow the origin to navigate its own tab to another URL.

**Capabilities Granted**:
- Change the active tab's location via `agent.browser.navigate(url)`

**User-Facing Description**: "Navigate this tab"

**Risk Level**: High — Can move the person to a page they didn't choose. Limited to `http:`/`https:` URLs.

**Feature Flag Required**: `browserControl`.

**APIs Gated**:
```
agent.browser.navigate()
```

---

### 10. `browser:tabs.create`

**Purpose**: Allow the origin to open and manage tabs it created itself.

**Capabilities Granted**:
- Create a new tab via `agent.browser.tabs.create()`
- Close a tab it created via `agent.browser.tabs.close()`
- Read content from, get HTML from, and wait for load on a tab it created,
  via `agent.browser.tab.{readability, getHtml, waitForLoad}`

**User-Facing Description**: "Open and control new tabs"

**Risk Level**: Medium — Can open arbitrary pages and read their content, as long as they stay on the origin that opened them.

**Feature Flag Required**: `browserControl`.

**APIs Gated**:
```
agent.browser.tabs.create()
agent.browser.tabs.close()
agent.browser.tab.readability()
agent.browser.tab.getHtml()
agent.browser.tab.waitForLoad()
```

---

### 11. `browser:tabs.read`

**Purpose**: Allow the origin to list the person's open tabs.

**Capabilities Granted**:
- List tab id, URL, title and window/position metadata via `agent.browser.tabs.list()`

**User-Facing Description**: "See your open tabs"

**Risk Level**: Medium — Reveals which sites the person has open, even ones unrelated to this origin.

**Feature Flag Required**: `browserControl`.

**APIs Gated**:
```
agent.browser.tabs.list()
```

---

### 12. `web:fetch`

**Purpose**: Allow the origin to make HTTP requests through the extension, bypassing CORS.

**Capabilities Granted**:
- Make `http:`/`https:` requests to other origins via `agent.browser.fetch(url, options?)`
- Read the response's status, headers and body, without the extension's own cookies

**User-Facing Description**: "Make web requests"

**Risk Level**: High — Could be used to exfiltrate data to a third party.

**Restrictions**:
- Requests to the device's own loopback and local-network addresses are blocked
- A redirect is followed and re-checked at its final URL; a redirect that lands on a
  blocked local address is refused
- Credentials (cookies) are never sent

**Feature Flag Required**: `browserControl`.

**APIs Gated**:
```
agent.browser.fetch()
```

---

### 13. `chat:open`

**Purpose**: Allow the origin to open Harbor's chat UI with the origin's own configuration.

**Capabilities Granted**:
- Open a chat panel via `agent.chat.open()`, pre-configured with the origin's system prompt and styling
- Messages sent through it are the origin's prompts, checked under its `model:prompt` grant — see [Extension: Bring Your Own Chatbot](#extension-bring-your-own-chatbot-byoc)

**User-Facing Description**: "Open chat UI"

**Risk Level**: Low — Opens a UI surface; the prompts it sends still need `model:prompt`.

**Feature Flag**: none.

**APIs Gated**:
```
agent.chat.open()
```

---

### Permission Summary Table

| Scope | Risk Level | Read/Write | Feature Flag |
|-------|------------|------------|--------------|
| `model:prompt` | Low | Read (model output) | `textGeneration` |
| `model:tools` | Medium | Read/Write (via tools) | `toolCalling` |
| `mcp:tools.list` | Low | Read | — |
| `mcp:tools.call` | High | Read/Write | — |
| `mcp:servers.register` | Medium | Write | `toolAccess` |
| `browser:activeTab.read` | Medium | Read | `browserInteraction` (`readability()` also under `browserControl`) |
| `browser:activeTab.interact` | High | Write | `browserInteraction` |
| `browser:activeTab.screenshot` | Medium | Read | `browserInteraction` |
| `browser:navigate` | High | Write | `browserControl` |
| `browser:tabs.create` | Medium | Read/Write | `browserControl` |
| `browser:tabs.read` | Medium | Read | `browserControl` |
| `web:fetch` | High | Read/Write | `browserControl` |
| `chat:open` | Low | Write | — |

**Feature Flags**: Some permissions require feature flags to be enabled in Harbor settings. This provides an additional layer of control for experimental or high-risk features. The flags are `textGeneration`, `toolCalling`, `toolAccess`, `browserInteraction` and `browserControl`; the first three default on, the last two default off.

---

### Grant Types

| Grant | Behavior | Storage | Duration |
|-------|----------|---------|----------|
| `granted-always` | Persists across browser sessions | `browser.storage.local` | Until revoked |
| `granted-once` | Temporary permission, scoped to the tab that answered | `browser.storage.local` (an expiry per tab, not the browser session) | 10 minutes per tab |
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
 Persist   Persist          Persist
 forever   10 min/tab       forever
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

**Who answers.** The model or agent that answers is whichever the person has selected in Harbor — Harbor's built-in model, or their own agent over ACP. There's no `provider` or `model` option on `create()`: the page can't choose, and the person can switch backends without the page's code changing. Consent, though, is per backend for `model:prompt` and `model:tools`: an **allow** is remembered against the backend selected when it was given, and counts only while that backend is still selected, so a page already allowed under the built-in model may see `create()` prompt again the first time the person switches to a different agent (switching back restores the earlier allow). A **deny** is universal: once denied, the scope stays denied under every backend until the person grants it again.

**Differences from the spec, today:**

- No image or audio input or output: an `expectedInputs`/`expectedOutputs` entry other than `"text"` makes `availability()` report `"unavailable"` and `create()` reject with `NotSupportedError`.
- No `tools`: a non-empty `tools` option behaves the same way.
- `contextWindow` is always `Infinity`: Harbor doesn't report a real context-window size for any backend today.
- `responseConstraint` is honored on a best-effort basis: Harbor uses the backend's structured output where one exists, otherwise adds the schema to the prompt and checks that the reply parses as JSON.

**Errors.** `LanguageModel` throws a `DOMException`, as the spec requires, never Harbor's own `ApiError` shape (see [Appendix: Error Codes Reference](#appendix-error-codes-reference) for that shape, used by `window.agent`):

| Harbor outcome | `DOMException` name |
| --- | --- |
| Permission denied, or the feature is switched off | `NotAllowedError` |
| Aborted by a signal, or `destroy()` | `AbortError` (or the signal's reason) |
| Session gone | `InvalidStateError` |
| Model or agent failure | `OperationError` |
| Policy refusal | `NotAllowedError` |
| Not supported by the current backend (modality, `tools`) | `NotSupportedError` |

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

Describe, synchronously, what this page can ask Harbor to do: the API version, the
feature flags currently on, and which sub-namespaces of `window.agent` those flags
leave available. This is the recommended way to feature-detect before making other
calls.

**Signature (shipped, synchronous):**
```typescript
agent.capabilities(): {
  apiVersion: string;  // e.g. '2.0.0'
  features: {
    textGeneration: boolean;
    toolCalling: boolean;
    toolAccess: boolean;
    browserInteraction: boolean;
    browserControl: boolean;
  };
  surfaces: {
    languageModel: boolean;
    writingAssistance: boolean;  // Summarizer/Writer/Rewriter/Proofreader/Translator/LanguageDetector
    run: boolean;
    browser: { activeTab: boolean; tabs: boolean; navigate: boolean; fetch: boolean };
    mcp: boolean; chat: boolean; sessions: boolean; modelContext: boolean;
  };
  scopes: PermissionScope[];  // every scope Harbor defines, not just the ones granted
};
```

There is no async, richer `capabilities()` with live provider, tool or agent
introspection: Harbor's call is synchronous, and that's the whole shape. There's no
page-facing tool listing either — a page reads back its own tools with
`document.modelContext.getTools()`, and only the person's agent sees the person's
installed tools, inside `agent.run()`. There's no page-facing provider listing: the
person picks their model or agent in Harbor, not the page.

`capabilities().scopes` lists every `PermissionScope` Harbor defines (see the
[Web IDL](#web-idl-definitions)); it is not the set of scopes this origin currently
holds — call `agent.permissions.list()` for that.

**Example:**
```javascript
const caps = window.agent.capabilities();

if (caps.features.textGeneration) {
  const session = await LanguageModel.create();
}

if (caps.features.toolCalling) {
  for await (const event of window.agent.run({ task: '…' })) { /* … */ }
}

if (caps.features.browserInteraction && caps.surfaces.browser.activeTab) {
  // Can use activeTab.click/fill/scroll/screenshot, if also granted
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
}): Promise<PermissionGrantResult>
```

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `scopes` | `PermissionScope[]` | Array of permission scopes to request |
| `reason` | `string` | Human-readable explanation shown in prompt |
| `tools` | `string[]` | Specific tools to request (for `mcp:tools.call`) |

**Malformed calls reject with `TypeError`**, before anything is asked of the person: options missing or not an object; `scopes` missing, not an array, empty, or naming a scope the host doesn't know; `reason` present and not a string; or `tools` present and not an array of strings.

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
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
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

#### `agent.requestCapabilities()`

A second, typed-action way to ask for permission and get a working session in one
call — sugar over `agent.sessions.create()` (below), not a replacement for
`requestPermissions()`, which still works exactly as described above.

**Signature:**
```typescript
agent.requestCapabilities(options: {
  name?: string;
  reason?: string;
  require: Array<{ action: string }>;
  optional?: Array<{ action: string }>;
  budget?: { ttlMinutes?: number };
}): Promise<AgentSession>
```

Each `action` is a typed action in the `verb.noun.qualifier` form
`docs/PERMISSIONS.md` defines (`model.prompt.local`, `browser.read.activeTab`,
`browser.write.interact`, `browser.read.screenshot`, and so on) — not a
`PermissionScope`. Harbor maps `require`/`optional` into a `sessions.create()`
capabilities request: any `model.prompt.*` action asks for model access, and any
`browser.*` read/write action asks for the matching `browser:activeTab.*` scope.
Anything else (`network.egress.*`, `agent.*`, `chat.open`, `tool.call`) is accepted
but grants nothing, since a session has no tool-call capability of its own.

Like `sessions.create()`, this doesn't show a permission prompt by itself: a
`require` entry without its grant fails the whole call with
`ERR_PERMISSION_DENIED`; an `optional` entry without its grant is silently left out
of the resulting session, with no error. Get missing grants first with
`agent.requestPermissions()`.

**Example:**
```javascript
const session = await agent.requestCapabilities({
  name: 'Article assistant',
  require: [
    { action: 'model.prompt.local' },
    { action: 'browser.read.activeTab' },
  ],
  reason: 'Read the page and propose edits.',
});
```

See `docs/PERMISSIONS.md` for the full typed-action vocabulary.

---

#### Tools

There is no `agent.tools.list()` or `agent.tools.call()`. A page reaches
its own tools through WebMCP (`document.modelContext.registerTool()`,
`getTools()`, `executeTool()`, below). A page cannot list or call the
person's installed MCP tools directly — only the person's agent does,
inside `agent.run()` (gated by `mcp:tools.list` and `mcp:tools.call`,
plus the origin's tool allowlist) or `agent.chat.open()` on the person's
own agent.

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

**Listing:** `document.modelContext.getTools()` resolves to this document's own tools, sorted by name. There is no page-facing listing that includes the person's installed MCP tools alongside them; the person's agent sees page tools as `page:<host>/<tool>` inside its own `agent.run()`.

**Calling:** The person's agent reaches a page tool during the `agent.run()` or `agent.chat.open()` that page started, gated by Harbor's own permission and policy checks. A page can also call its own tool directly with `document.modelContext.executeTool(tool, input)`; that needs no Harbor permission, since it's the page calling its own code, and it must not reach the background or the agent.

**Holding the tool list open:** `document.modelContext.waitForToolsUntil(promise)` holds the
agent-facing tool list open for up to 10 seconds from the first call, so a page that
registers its tools asynchronously doesn't lose a run that starts before they're
ready. A later call can't extend an already-running deadline.

**Removal:** Abort the `signal` passed to `registerTool()` to unregister the tool; this also fires `toolchange`. There is no `removeTool()`.

**Harbor's limits:** Harbor's polyfill injects into the top frame only (`all_frames: false`), so the spec's cross-frame behavior is unreachable here:
- `registerTool()`'s `exposedTo` entries are validated the way the spec requires (an invalid URL, or an origin that isn't potentially trustworthy, rejects with `SecurityError`), but a valid entry has no effect, because there's no other frame to expose the tool to.
- `getTools()`'s `fromOrigins` adds nothing: the result is the same tools either way, since no other frame is reachable.
- The declarative form API (tools inferred from `<form>` markup, part of the draft but not yet in the spec) isn't implemented. Harbor supports only the imperative `registerTool()` call.
- `toolactivated`, which belongs to that declarative form API, fires anyway: the
  spec's "invoke the execute callback" algorithm fires it for every execution, and
  Harbor follows that for imperative tools too. It fires right after the tool's
  `execute` callback is invoked — not once the call settles — for both an agent's
  call and the page's own `executeTool()`.
- `toolcancel` fires on `document.modelContext` when a real execution (agent-called or
  the page's own `executeTool()`) is cancelled, for example by the run that started it
  being stopped.

A page's tools are offered to the person's agent, whether that's `agent.run()` on Harbor's built-in model or the person's own agent. Every call goes through Harbor's per-call policy check. See `docs/PAGE_TOOLS_FOR_AGENTS.md`.

---

#### Browser access (`agent.browser`)

`agent.browser` has an `activeTab` namespace scoped to the calling page's own tab,
plus `navigate()`, `fetch()`, a `tabs` namespace for tabs this origin opens, and a
`tab` namespace for operating on them. Every member always exists and calls through
regardless of feature flags; the background refuses the call with
`ERR_FEATURE_DISABLED` when the flag its message needs is off (see the
[Permission Summary Table](#permission-summary-table)).

##### `agent.browser.activeTab.readability()`

Extract readable text content from the calling page's own tab.

**Signature:**
```typescript
agent.browser.activeTab.readability(): Promise<{ url: string; title: string; text: string }>
```

**Permission Required:** `browser:activeTab.read`

**Throws:**
- `ERR_PERMISSION_DENIED` — The grant is missing
- `ERR_INTERNAL` — Content extraction failed (including if the call can't run in the
  calling tab at all, for example if it has closed)

**Content Extraction:**
- Reads the main content area (`main`, `article`, `[role="main"]`, ...), or the whole body if there is none
- Uses the rendered text, so scripts, styles and hidden elements are left out
- Keeps line breaks, collapses other whitespace, and limits output to 50,000 characters

**Example:**
```javascript
const tab = await window.agent.browser.activeTab.readability();
const session = await LanguageModel.create();
const summary = await session.prompt(`Summarize this article:\n\n${tab.text}`);
```

##### `agent.browser.activeTab.getElements()`

List the page's own tab's visible, interactive elements (links, buttons, inputs,
selects, textareas, and anything with `role="button"`, `role="link"`, `onclick`, or
`contenteditable="true"` — exactly that last value; other `contenteditable` values
don't match). Each element gets a `ref` — a CSS selector Harbor can resolve back to
it — for use with `click()`, `fill()` and `select()`.

**Signature:**
```typescript
agent.browser.activeTab.getElements(): Promise<BrowserElement[]>

interface BrowserElement {
  ref: string;
  tag: string;    // the element's tag name, lowercased
  type?: string;  // an <input>'s type attribute
  text?: string;
  placeholder?: string;
  value?: string;
  role?: string;  // the element's own role attribute, if it has one
}
```

There is no `checked` or `rect`. For a checkbox or radio input, `value` is the
element's `value` attribute (typically `"on"`, not whether it's checked) — a page
that needs a checkbox's checked state queries the page itself.

**Permission Required:** `browser:activeTab.read`

##### `agent.browser.activeTab.click(ref)`

Click an element by its `ref` (see `getElements()`).

**Signature:** `agent.browser.activeTab.click(ref: string): Promise<{ success: boolean }>`

**Permission Required:** `browser:activeTab.interact`
**Feature Flag Required:** `browserInteraction`

**Throws:** `ERR_ELEMENT_NOT_FOUND` if no element matches `ref`, or it isn't clickable.

```javascript
const [button] = (await window.agent.browser.activeTab.getElements())
  .filter((el) => el.text === 'Add to cart');
await window.agent.browser.activeTab.click(button.ref);
```

##### `agent.browser.activeTab.fill(ref, value)`

Fill a text input, textarea, or editable element by its `ref`.

**Signature:** `agent.browser.activeTab.fill(ref: string, value: string): Promise<{ success: boolean }>`

**Permission Required:** `browser:activeTab.interact`
**Feature Flag Required:** `browserInteraction`

##### `agent.browser.activeTab.select(ref, value)`

Select an option in a `<select>` element by its `ref`.

**Signature:** `agent.browser.activeTab.select(ref: string, value: string): Promise<{ success: boolean }>`

**Permission Required:** `browser:activeTab.interact`
**Feature Flag Required:** `browserInteraction`

##### `agent.browser.activeTab.scroll(direction, amount?)`

Scroll the page.

**Signature:**
```typescript
agent.browser.activeTab.scroll(
  direction: 'up' | 'down' | 'left' | 'right',
  amount?: number,  // pixels; default 300
): Promise<{ success: boolean }>
```

**Permission Required:** `browser:activeTab.interact`
**Feature Flag Required:** `browserInteraction`

##### `agent.browser.activeTab.screenshot()`

Take a screenshot of the calling page's tab.

**Signature:** `agent.browser.activeTab.screenshot(): Promise<{ dataUrl: string }>`

Takes no options: the image is always a PNG data URL of the visible viewport.

**Permission Required:** `browser:activeTab.screenshot`
**Feature Flag Required:** `browserInteraction`

**Throws:** `ERR_PERMISSION_DENIED` unless the calling page is the tab currently shown
in its browser window — Harbor can only capture a whole window, not a single
background tab, so it refuses rather than risk showing another site.

**Example:**
```javascript
const { dataUrl } = await window.agent.browser.activeTab.screenshot();
const img = document.createElement('img');
img.src = dataUrl;
```

##### `agent.browser.navigate(url)`

Navigate the calling tab to another URL.

**Signature:** `agent.browser.navigate(url: string): Promise<{ success: boolean }>`

**Permission Required:** `browser:navigate`
**Feature Flag Required:** `browserControl`

Only `http:`/`https:` URLs are allowed; anything else rejects with `ERR_INVALID_REQUEST`.

##### `agent.browser.fetch(url, options?)`

Make an HTTP request through the extension, bypassing CORS.

**Signature:**
```typescript
agent.browser.fetch(url: string, options?: RequestInit): Promise<{
  ok: boolean; status: number; statusText: string;
  headers: Record<string, string>; body: string; url: string;
}>
```

**Permission Required:** `web:fetch`
**Feature Flag Required:** `browserControl`

Only `http:`/`https:` URLs are allowed. The requested URL is checked before the
request is sent, and the response is withheld if it's the device's own loopback or
a local-network address. A redirect is followed and re-checked only at the final
URL it lands on — by then the request to that address has already gone out, and
Harbor can't see or check any intermediate hop; withholding the response only keeps
the page from reading the reply. Credentials (cookies) are never sent.

##### `agent.browser.tabs`

```typescript
agent.browser.tabs.list(): Promise<TabInfo[]>
agent.browser.tabs.create(options: {
  url: string; active?: boolean; index?: number; windowId?: number;
}): Promise<TabInfo>
agent.browser.tabs.close(tabId: number): Promise<boolean>
```

`list()` returns every open tab, in every window, on every origin — not just tabs
this origin created — with each one's `canControl` set to whether this origin
created it with `create()` *and* it's still showing a page on that origin.
`create()` opens a new tab this origin then owns. `close()`, unlike `canControl`,
only checks that this origin created the tab — it works even after the tab has
navigated elsewhere. `list()` needs `browser:tabs.read`; `create()` and `close()`
need `browser:tabs.create`. All three need `browserControl`.

##### `agent.browser.tab`

Operations on a tab this origin created with `tabs.create()`.
`readability()` and `getHtml()` also require the tab to still be showing a page on
the opener's origin, failing with `ERR_PERMISSION_DENIED` otherwise; `waitForLoad()`
only checks that this origin created the tab, regardless of what page it currently
shows.

```typescript
agent.browser.tab.readability(tabId: number): Promise<{ url: string; title: string; text: string }>
agent.browser.tab.getHtml(tabId: number, selector?: string): Promise<{ html: string; url: string; title: string }>
agent.browser.tab.waitForLoad(tabId: number, options?: { timeout?: number }): Promise<void>
```

All three need `browser:tabs.create` and `browserControl`.

---

#### `agent.sessions`

Explicit, longer-lived sessions with their own capability bounds and budgets,
separate from a one-off `agent.run()`. Unlike `agent.run()`, sessions aren't gated by
a feature flag.

```typescript
agent.sessions.create(options: {
  name?: string;
  reason?: string;
  capabilities: {
    llm?: { provider?: string; model?: string };
    browser?: ('read' | 'interact' | 'screenshot')[];
  };
  limits?: { ttlMinutes?: number };
  options?: { systemPrompt?: string; temperature?: number };
}): Promise<AgentSession>

agent.sessions.get(sessionId: string): Promise<SessionSummary | null>
agent.sessions.list(): Promise<SessionSummary[]>
agent.sessions.terminate(sessionId: string): Promise<boolean>
```

`create()` does not itself show a permission prompt. It checks whichever scopes its
requested `capabilities` need (the same scopes `LanguageModel` and the
`browser:activeTab.*` calls use) against grants the origin already holds, and fails
with `ERR_PERMISSION_DENIED` if any is missing. Get the grant first with
`agent.requestPermissions()`, then call `create()`.

```typescript
interface AgentSession {
  readonly sessionId: string;
  readonly capabilities: {
    llm: { allowed: boolean; provider?: string; model?: string };
    browser: { readActiveTab: boolean; interact: boolean; screenshot: boolean };
    limits?: { expiresAt?: number };
  };
  prompt(input: string): Promise<string>;
  promptStreaming(input: string): AsyncIterable<string>;
  terminate(): Promise<void>;
}
```

A session has no tool-call capability of its own: `capabilities.browser` only ever
grants reading, interacting with, or screenshotting the active tab. `prompt()` and
`promptStreaming()` throw if `capabilities.llm.allowed` is false.

**Example:**
```javascript
const session = await window.agent.sessions.create({
  name: 'Recipe Assistant',
  capabilities: { llm: {} },
  limits: { ttlMinutes: 10 },
});
const response = await session.prompt('What time is it?');
await session.terminate();
```

---

#### MCP servers (`agent.mcp`)

```typescript
agent.mcp.discover(): Promise<Array<{
  url: string; name?: string; description?: string; tools?: string[]; transport?: string;
}>>
agent.mcp.register(options: {
  url: string; name: string; description?: string; tools?: string[];
  transport?: 'streamable-http' | 'sse' | 'websocket';  // default 'streamable-http'
}): Promise<{ success: boolean; serverId?: string; tools?: string[]; error?: { code: string; message: string } }>
agent.mcp.unregister(serverId: string): Promise<{ success: boolean }>
```

`discover()` reads `<link rel="mcp-server">` and `<link rel="mcp">` elements on the
page; neither relation is registered with IANA yet. `register()` needs
`mcp:servers.register` and the `toolAccess` feature flag; `discover()` and
`unregister()` need neither. `register()`'s `url` must be on the calling page's own
origin, or a loopback address registered from a loopback page — see
[`mcp:servers.register`](#5-mcpserversregister), above. See
[Extension: Bring Your Own Chatbot](#extension-bring-your-own-chatbot-byoc).

---

#### Chat (`agent.chat`)

```typescript
agent.chat.canOpen(): Promise<{ available: boolean; reason?: string }>
agent.chat.open(options?: {
  systemPrompt?: string; initialMessage?: string; tools?: string[];
  style?: { theme?: 'light' | 'dark' | 'auto'; accentColor?: string; position?: 'right' | 'left' };
}): Promise<{ success: boolean; chatId?: string; error?: { code: string; message: string } }>
agent.chat.close(chatId: string): Promise<{ success: boolean }>
```

`open()` needs `chat:open` and, since messages sent through it are the origin's
prompts, `model:prompt`. On the person's own agent over ACP, an open chat holds a
per-site agent slot too, counted together with `agent.run()` and every open text
session (see [Rate Limiting](#rate-limiting), below).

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
| `maxToolCalls` | `number` | `5` | Maximum calls to the tools Harbor offers for the whole run, including several in one model turn. A turn whose tool calls are denied also counts as one. On the person's own agent over ACP, this caps only calls to the site's own tools reaching the agent through Harbor's MCP endpoint — calls the agent makes to its own tools, outside Harbor, don't count. |
| `systemPrompt` | `string` | — | Instructions for the agent, ahead of the task |

On Harbor's built-in model, the agent is offered every tool the site may use: the
installed tools it was granted (subject to `mcp:tools.list`/`mcp:tools.call` and the
origin's tool allowlist), plus the site's own tools. On the person's own agent over
ACP, Harbor offers none of the person's installed tools or that allowlist at all —
the agent instead uses whatever tools, memory and context it already has in its own
setup, outside Harbor's control. Harbor still offers the site's own tools
(`document.modelContext`, and a site's registered MCP server) to either backend,
under its own per-call policy checks. A page can't narrow the tool list for a single
run. Which model or agent answers is the person's choice, not the page's. To stop a
run, call `return()` on its iterator; Harbor cancels it.

**Permission Required:** `model:prompt` and `model:tools` (both — `agent.run()` checks both before starting), plus `mcp:tools.list` and `mcp:tools.call` for installed-tool access.

**Event Types:**

| Event | Fields | Description |
|-------|--------|-------------|
| `thinking` | `content: string` | The model's intermediate reasoning, if the backend reports any |
| `tool_call` | `tool: string, args: unknown` | Tool is being called |
| `tool_result` | `tool: string, result: unknown` | Tool returned a result |
| `final` | `output: string` | Final response |
| `error` | `error: { code: string; message: string }` | Error occurred |

On the built-in backend, the first `thinking` event's `content` is not the model's
own reasoning: it's Harbor's own line naming every tool offered to the run, by id
(`"Available tools: server/tool, ..."`, or `"No tools available"`), before the model
has said anything. This is the one place the page learns the installed-tool list a
`mcp:tools.list` grant was meant to keep from it directly — see
[`mcp:tools.list`](#3-mcptoolslist), above.

There is no `status` event, no `token` event, no `error` field on `tool_result`, and
`final` carries no `citations` — those were part of an earlier design and never
shipped. `agent.run()`'s output arrives in one piece on `final`, not as a stream of
tokens; a page that wants streaming text uses `LanguageModel.prototype.promptStreaming()`
instead.

**Example: Basic Agent Run:**
```javascript
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['weather/forecast'],
  reason: 'Check the weather',
});

for await (const event of window.agent.run({
  task: 'What is the weather in Paris?'
})) {
  switch (event.type) {
    case 'thinking':
      console.log('Thinking:', event.content);
      break;
    case 'tool_call':
      console.log('Calling:', event.tool, event.args);
      break;
    case 'tool_result':
      console.log('Result:', event.result);
      break;
    case 'final':
      console.log('Answer:', event.output);
      break;
    case 'error':
      console.error('Error:', event.error.message);
      break;
  }
}
```

**Example: Stopping a Run:**
```javascript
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

### Implementation-Specific Namespaces

Implementations MAY expose additional namespaces for implementation-specific features. Harbor exposes none: a page sees only `window.agent`, `document.modelContext` and the standard interfaces (`LanguageModel`, `Summarizer`, `Writer`, `Rewriter`, `Proofreader`, `Translator`, `LanguageDetector`, and WebMCP's `ModelContext`, `Tool`, `ToolActivatedEvent` and `ToolCancelEvent`).

---

## Web IDL Definitions

```webidl
// =============================================================================
// Error Types
// =============================================================================

enum ApiErrorCode {
  "ERR_PERMISSION_DENIED",
  "ERR_FEATURE_DISABLED",
  "ERR_TOOL_FAILED",
  "ERR_MODEL_FAILED",
  "ERR_SESSION_NOT_FOUND",
  "ERR_HARBOR_NOT_FOUND",
  "ERR_TIMEOUT",
  "ERR_INVALID_REQUEST",
  "ERR_ELEMENT_NOT_FOUND",
  "ERR_AGENT_FAILED",
  "ERR_ABORTED",
  "ERR_INTERNAL",
  "ERR_AGENT_REFUSED",
  "ERR_AGENT_LIMIT",
  "ERR_AGENT_BUSY",
  "ERR_NOT_IMPLEMENTED",
  "ERR_NOT_SUPPORTED",
  "ERR_BLOCKED_BY_POLICY",
  "ERR_QUARANTINED",
  "ERR_LABEL_FLOW_BLOCKED",
  "ERR_UNKNOWN_ACTION",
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
  "mcp:servers.register",
  "browser:activeTab.read",
  "browser:activeTab.interact",
  "browser:activeTab.screenshot",
  "browser:tabs.create",
  "browser:tabs.read",
  "browser:navigate",
  "web:fetch",
  "chat:open"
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

// A typed action in the `verb.noun.qualifier` form docs/PERMISSIONS.md defines
// (e.g. "model.prompt.local", "browser.read.activeTab") — not a PermissionScope.
dictionary TypedActionRequest {
  required DOMString action;
};

dictionary RequestCapabilitiesBudget {
  unsigned long ttlMinutes;
};

dictionary RequestCapabilitiesOptions {
  DOMString name;
  DOMString reason;
  required sequence<TypedActionRequest> require;
  sequence<TypedActionRequest> optional;
  RequestCapabilitiesBudget budget;
};

interface Permissions {
  Promise<PermissionStatus> list();
};

// =============================================================================
// Capabilities
// =============================================================================

dictionary AgentFeatures {
  required boolean textGeneration;
  required boolean toolCalling;
  required boolean toolAccess;
  required boolean browserInteraction;
  required boolean browserControl;
};

dictionary AgentBrowserSurfaces {
  required boolean activeTab;
  required boolean tabs;
  required boolean navigate;
  required boolean fetch;
};

dictionary AgentSurfaces {
  required boolean languageModel;
  required boolean writingAssistance;
  required boolean run;
  required AgentBrowserSurfaces browser;
  required boolean mcp;
  required boolean chat;
  required boolean sessions;
  required boolean modelContext;
};

dictionary AgentCapabilities {
  required DOMString apiVersion;
  required AgentFeatures features;
  required AgentSurfaces surfaces;
  required sequence<PermissionScope> scopes;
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

// A registered page tool, as returned by getTools().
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
  unsigned long maxToolCalls;
  DOMString systemPrompt;
};

dictionary ThinkingEvent {
  required DOMString type;  // "thinking"
  required DOMString content;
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
};

dictionary FinalEvent {
  required DOMString type;  // "final"
  required DOMString output;
};

dictionary ErrorEvent {
  required DOMString type;  // "error"
  required ApiError error;
};

typedef (ThinkingEvent or ToolCallEvent or ToolResultEvent or FinalEvent or ErrorEvent) RunEvent;

// =============================================================================
// Sessions (agent.sessions)
// =============================================================================

dictionary SessionLlmCapability {
  DOMString provider;
  DOMString model;
};

dictionary SessionCapabilitiesRequest {
  SessionLlmCapability llm;
  sequence<DOMString> browser;  // "read" | "interact" | "screenshot"
};

dictionary SessionLimits {
  unsigned long ttlMinutes;
};

dictionary SessionCreateOptions {
  double temperature;
  DOMString systemPrompt;
};

dictionary CreateSessionOptions {
  DOMString name;
  DOMString reason;
  required SessionCapabilitiesRequest capabilities;
  SessionLimits limits;
  SessionCreateOptions options;
};

dictionary SessionBrowserCapabilities {
  required boolean readActiveTab;
  required boolean interact;
  required boolean screenshot;
};

dictionary SessionCapabilities {
  required SessionLlmAllowed llm;
  required SessionBrowserCapabilities browser;
  SessionExpiry limits;
};

dictionary SessionLlmAllowed {
  required boolean allowed;
  DOMString provider;
  DOMString model;
};

dictionary SessionExpiry {
  unrestricted double expiresAt;
};

dictionary SessionSummary {
  required DOMString sessionId;
  required DOMString type;  // "explicit"
  required DOMString origin;
  required DOMString status;  // "active" | "suspended" | "terminated"
  DOMString name;
  required unrestricted double createdAt;
  required unrestricted double lastActiveAt;
  required SessionCapabilitySummary capabilities;
  required SessionUsage usage;
};

dictionary SessionCapabilitySummary {
  required boolean hasLLM;
  required boolean hasBrowserAccess;
};

dictionary SessionUsage {
  required unsigned long promptCount;
};

// prompt() resolves a plain string; promptStreaming() returns an
// AsyncIterable<DOMString> of plain string deltas, the same iterator
// protocol agent.run()'s RunEvent stream uses — not a ReadableStream.
interface AgentSession {
  readonly attribute DOMString sessionId;
  readonly attribute SessionCapabilities capabilities;
  Promise<DOMString> prompt(DOMString input);
  AsyncIterable<DOMString> promptStreaming(DOMString input);
  Promise<undefined> terminate();
};

interface Sessions {
  Promise<AgentSession> create(CreateSessionOptions options);
  Promise<SessionSummary?> get(DOMString sessionId);
  Promise<sequence<SessionSummary>> list();
  Promise<boolean> terminate(DOMString sessionId);
};

// =============================================================================
// Browser API Types
// =============================================================================

dictionary ActiveTabReadability {
  required DOMString url;
  required DOMString title;
  required DOMString text;
};

dictionary BrowserElement {
  required DOMString ref;
  required DOMString tag;
  DOMString type;
  DOMString text;
  DOMString placeholder;
  DOMString value;
  DOMString role;
};

dictionary BrowserActionResult {
  required boolean success;
};

dictionary ScreenshotResult {
  required DOMString dataUrl;
};

interface ActiveTab {
  Promise<ActiveTabReadability> readability();
  Promise<sequence<BrowserElement>> getElements();
  Promise<BrowserActionResult> click(DOMString ref);
  Promise<BrowserActionResult> fill(DOMString ref, DOMString value);
  Promise<BrowserActionResult> select(DOMString ref, DOMString value);
  Promise<BrowserActionResult> scroll(DOMString direction, optional unsigned long amount);
  Promise<ScreenshotResult> screenshot();
};

dictionary TabInfo {
  required long id;
  required DOMString url;
  required DOMString title;
  required boolean active;
  required long index;
  required long windowId;
  USVString favIconUrl;
  DOMString status;  // "loading" | "complete"
  required boolean canControl;
};

dictionary TabCreateOptions {
  required DOMString url;
  boolean active;
  long index;
  long windowId;
};

interface Tabs {
  Promise<sequence<TabInfo>> list();
  Promise<TabInfo> create(TabCreateOptions options);
  Promise<boolean> close(long tabId);
};

dictionary SpawnedTabHtml {
  required DOMString html;
  required DOMString url;
  required DOMString title;
};

dictionary WaitForLoadOptions {
  unsigned long timeout;
};

interface SpawnedTab {
  Promise<ActiveTabReadability> readability(long tabId);
  Promise<SpawnedTabHtml> getHtml(long tabId, optional DOMString selector);
  Promise<undefined> waitForLoad(long tabId, optional WaitForLoadOptions options);
};

dictionary FetchResult {
  required boolean ok;
  required long status;
  required DOMString statusText;
  required record<DOMString, DOMString> headers;
  required DOMString body;
  required DOMString url;
};

interface Browser {
  readonly attribute ActiveTab activeTab;
  Promise<BrowserActionResult> navigate(DOMString url);
  Promise<FetchResult> fetch(DOMString url, optional RequestInit options);
  readonly attribute Tabs tabs;
  readonly attribute SpawnedTab tab;
};

// =============================================================================
// MCP and Chat (Bring Your Own Chatbot)
// =============================================================================

dictionary McpDiscoveredServer {
  required DOMString url;
  DOMString name;
  DOMString description;
  sequence<DOMString> tools;
  DOMString transport;
};

dictionary McpRegisterOptions {
  required DOMString url;
  required DOMString name;
  DOMString description;
  sequence<DOMString> tools;
  DOMString transport;  // "streamable-http" (default) | "sse" | "websocket"
};

dictionary McpRegisterResult {
  required boolean success;
  DOMString serverId;
  sequence<DOMString> tools;
  ApiError error;
};

interface McpApi {
  Promise<sequence<McpDiscoveredServer>> discover();
  Promise<McpRegisterResult> register(McpRegisterOptions options);
  Promise<BrowserActionResult> unregister(DOMString serverId);
};

dictionary ChatStyle {
  DOMString theme;  // "light" | "dark" | "auto"
  DOMString accentColor;
  DOMString position;  // "right" | "left"
};

dictionary ChatOpenOptions {
  DOMString systemPrompt;
  DOMString initialMessage;
  sequence<DOMString> tools;
  ChatStyle style;
};

dictionary ChatCanOpenResult {
  required boolean available;
  DOMString reason;
};

dictionary ChatOpenResult {
  required boolean success;
  DOMString chatId;
  ApiError error;
};

interface ChatApi {
  Promise<ChatCanOpenResult> canOpen();
  Promise<ChatOpenResult> open(optional ChatOpenOptions options);
  Promise<BrowserActionResult> close(DOMString chatId);
};

// =============================================================================
// Main Interfaces
// =============================================================================

// LanguageModel is the Prompt API's own global (https://webmachinelearning.github.io/prompt-api/).
// Harbor defines window.LanguageModel unless the browser has its own. In
// Chrome, which does, Harbor replaces Chrome's only when the person chose a
// backend other than Chrome's model:
[Exposed=Window]
interface LanguageModel : EventTarget {
  static Promise<Availability> availability(optional LanguageModelCreateCoreOptions options = {});
  static Promise<LanguageModel> create(optional LanguageModelCreateOptions options = {});

  Promise<DOMString> prompt(LanguageModelPrompt input, optional LanguageModelPromptOptions options = {});
  ReadableStream promptStreaming(LanguageModelPrompt input, optional LanguageModelPromptOptions options = {});
  Promise<undefined> append(LanguageModelPrompt input, optional AbortSignalOptions options = {});
  Promise<double> measureContextUsage(LanguageModelPrompt input, optional LanguageModelPromptOptions options = {});
  readonly attribute double contextUsage;
  readonly attribute unrestricted double contextWindow;  // always Infinity
  attribute EventHandler oncontextoverflow;
  readonly attribute LanguageModelSamplingMode? samplingMode;  // resolved preset; default "balanced"
  Promise<LanguageModel> clone(optional AbortSignalOptions options = {});
  undefined destroy();
};

dictionary AbortSignalOptions {
  AbortSignal signal;
};

// There is no Tools interface and no agent.tools: a page reaches its own
// tools through document.modelContext, and only the person's agent reaches
// their installed tools, inside run() below.
interface Agent {
  AgentCapabilities capabilities();
  Promise<PermissionGrantResult> requestPermissions(RequestPermissionsOptions options);
  Promise<AgentSession> requestCapabilities(RequestCapabilitiesOptions options);
  readonly attribute Permissions permissions;
  readonly attribute Browser browser;
  readonly attribute Sessions sessions;
  readonly attribute McpApi mcp;
  readonly attribute ChatApi chat;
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
| **Unauthorized tool access** | Tools are namespaced; users can allowlist specific tools per-origin, on Harbor's built-in model. On the person's own agent (ACP), the allowlist doesn't apply — the agent uses its own tools and memory, not Harbor's installed-tool list |
| **Data exfiltration via AI** | No automatic data sharing; content must be explicitly passed to prompts |
| **Prompt injection attacks** | Assumed to succeed sometimes. Limited by scope: a page's session reaches only its own history, and — on Harbor's built-in model — only the tools the user allowed for that origin; on the person's own agent (ACP) the allowlist doesn't apply, and the agent can reach whatever tools and memory it already has in its own setup. Confirmation before irreversible tool calls is planned. See [Against Prompt Injection](security-privacy.md#against-prompt-injection) |
| **Cross-origin attacks** | Permissions strictly scoped to origin |
| **Session hijacking** | Session IDs are origin-bound and validated on each request |

### Permission Enforcement

```
┌───────────────────────────────────────────────────────────────────────┐
│                           Request Pipeline                             │
├───────────────────────────────────────────────────────────────────────┤
│                                                                        │
│  1. Web Page Request                                                   │
│     └─► postMessage to the content script, over the page's own port   │
│                                                                        │
│  2. Content Script                                                     │
│     └─► Validates message format and adds its own `window.location`   │
│         origin to it, then forwards it to the Background Script over  │
│         browser.runtime.Port                                          │
│                                                                        │
│  3. Background Script                                                  │
│     └─► Ignores the origin field the content script attached (easy    │
│         for a compromised content script to forge) and takes the      │
│         origin from the connecting port's own sender info instead     │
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
| `maxToolCalls` (per `agent.run()` call, page-set; on ACP, Harbor-offered site/page tool calls only, not the agent's own tool use) | 5 | Prevent infinite tool loops in one run |
| Live ACP agent processes per site origin — a running `agent.run()`, an open `agent.chat.open()`, and every open text session on the person's own agent (`LanguageModel`, `agent.sessions`, and any of `Summarizer`/`Writer`/`Rewriter`/`Proofreader`/`Translator`/`LanguageDetector`), counted together | 2 | Keep one site from monopolizing the person's agent |
| An outside agent's own page-tool calls (`harbor-mcp`, per agent) | 60/minute | Prevent runaway use of `open_page`/`call_page_tool` |
| An outside agent's own page-tool calls (`harbor-mcp`, all agents together) | 120/minute | Same, across every agent reaching Harbor from outside the browser |

There is no `maxConcurrentPerOrigin` setting; the per-site ACP agent cap above is the
closest thing, and it isn't configurable. A page tool call that fails is `ERR_TOOL_FAILED`
after a 60-second timeout and isn't retried.

### Secure Defaults

- **No default tool access**: `mcp:tools.call` grants access to NO tools by default
- **Explicit allowlisting**: Users must select which tools each origin can use
- **No cross-origin leakage**: Sessions and permissions are strictly isolated
- **No privileged-page access**: Harbor's page script can't run on `about:`, `chrome:`, or extension pages at all, so no origin running there can call `window.agent`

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

3. **No Payload Logging in the policy audit log**: Harbor's audit log (which backs the
   sidebar's Activity feed, the watchdog and the "Why?" trace) records each policy
   decision — origin, the typed action, resource identifiers (tool, host, path),
   effect, the matching rule and labels — never a tool's full arguments or a prompt's
   text.

4. **User Data Control**:
   - Users control which AI backend is used
   - Users can choose local-only models

5. **Credential Security**: API keys and secrets should be stored securely.

### Data Retained

| Data | Location | Duration | Purpose |
|------|----------|----------|---------|
| Permissions and tool allowlists | `browser.storage.local` | Until revoked | Remember user choices |
| `LanguageModel` session history | In-memory | Until the session is destroyed | Multi-turn conversation |
| Agent turn records (Activity): site, API, a truncated prompt (first 4,000 characters), the agent's tool calls (title and kind, up to 100 per turn) and the outcome | `browser.storage.local` | Newest 200 turns | Let the person see what their own agent did for a site, since the site decides what (if anything) to show |
| Policy audit log: origin, action, resource identifiers, effect, matched rule, labels | In-memory ring buffer (5,000 entries) only — nothing is persisted | Rolls off oldest-first, and is lost on restart | Activity feed, the watchdog, the "Why?" trace |

A turn on the person's own agent (`LanguageModel`, `agent.sessions`, `agent.run()`,
or any of `Summarizer`/`Writer`/`Rewriter`/`Proofreader`/`Translator`/
`LanguageDetector`, on the ACP backend) is recorded only once its prompt actually
reaches the agent — a request refused before that leaves nothing to record. Turns on
Harbor's own built-in page chat aren't recorded here, since the person is the one
typing there.

### Data NOT Retained

- Full prompt content or AI responses (the Activity record keeps only a truncated prompt, not the model's reply)
- Tool call arguments or results, in the audit log
- Page content from `activeTab.readability()`

---

## Implementation Notes

This section describes how **Harbor** works. Other implementations may use different architectures.

### Reference Architecture (Harbor)

Harbor uses a multi-process architecture:

```
┌─────────────────────────────────────────────────────────────────┐
│                         Web Page                                 │
│  LanguageModel, window.agent (non-configurable* on window)       │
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
│  • Request routing                                                │
└──────────────────────────────┬──────────────────────────────────┘
                               │ Native Messaging
                               ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Rust Bridge (Native)                          │
│  • ACP agent process management                                  │
│  • Apple on-device model helper (macOS arm64)                    │
│  • LLM provider abstraction (Ollama, OpenAI, Anthropic, ...)      │
│  • JS MCP server sandbox (QuickJS)                                │
│  • llm.chat / llm.chat_stream calls                               │
└─────────────────────────────────────────────────────────────────┘
```

Remote installed MCP servers, and a site's own registered server, are reached
directly from the extension (`extension/src/mcp/remote-transport.ts`,
`site-servers.ts`), not through the bridge — see
[Process Isolation](#process-isolation), below.

\* `window.agent` and `window.LanguageModel` are defined `writable: false,
configurable: true, enumerable: true` — a page can delete and replace them, or
redefine them with `Object.defineProperty`. A plain assignment (`window.agent = …`)
throws a `TypeError` in strict-mode code (including any ES module and any
`"use strict"` script) and fails silently otherwise, per `writable: false`'s usual
JavaScript behavior. They are not frozen.

### Message Protocol

Messages use length-prefixed JSON frames over native messaging:

```
┌─────────────────────┬────────────────────────────────────────────────┐
│ Length (4 bytes)    │ JSON Payload (UTF-8)                            │
│ Little-endian       │ { "type": "...", "id": ..., "method": "...",    │
│                     │   "params": {...} }                             │
└─────────────────────┴────────────────────────────────────────────────┘
```

### Process Isolation

The Rust bridge spawns OS child processes for the person's own ACP agents
(goose, Claude Code, Codex, or another Agent Client Protocol agent — see
`bridge-rs/src/acp/`), and, on macOS on Apple silicon, a bundled Swift helper
(`harbor-apple-model`) to reach the on-device Apple model
(`bridge-rs/src/llm/apple.rs`). The bridge also shells out to two short-lived
utilities rather than long-running processes: a login shell to resolve an agent
command's path (`acp/resolve.rs`), and `/bin/kill` to terminate a departed agent's
process group (`acp/mod.rs`). Every other LLM provider (Ollama, OpenAI, Anthropic,
and so on) is reached over the network from the bridge itself. Installed and
site-registered MCP servers are not separate OS processes:

- Servers compiled to WebAssembly run inside the extension itself, in a WASI-based
  sandbox with limited syscalls (`extension/src/wasm/`; see `ARCHITECTURE.md`'s "WASM
  Runtime" section).
- Servers written in JavaScript run in the bridge's own QuickJS sandbox
  (`bridge-rs/src/js/`), with controlled network/filesystem access
  (`bridge-rs/src/js/sandbox.rs`). The extension's own in-browser worker
  (`extension/src/js-runtime/`) only runs the built-in `echo-js` server, as a
  fallback when the bridge isn't connected.
- Remote installed servers, and a site's own registered server
  (`agent.mcp.register()`), are reached over SSE, WebSocket or streamable HTTP — a
  network connection, not a spawned process.

### Async Streaming

Streaming responses use the async iterator protocol with queued events. This is an
illustrative sketch of the pattern, not a copy of Harbor's actual source:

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

      // Request permissions upfront. Naming `tools` here is what actually
      // lets the person allow specific installed tools; leaving it out
      // requests the scope but allowlists nothing.
      const perms = await window.agent.requestPermissions({
        scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
        tools: ['brave-search/search', 'memory-server/save_memory'],
        reason: 'Chat app needs AI and tool access'
      });

      if (!perms.granted) {
        chatDiv.textContent = 'Permissions required for chat';
        return;
      }

      // The agent, not this page, sees and uses the person's installed
      // tools inside agent.run() — there is no page-facing tool listing.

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
            case 'thinking':
              responseDiv.textContent = `[${event.content}]`;
              break;
            case 'tool_call':
              responseDiv.textContent += `\n[Calling ${event.tool}...]`;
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
    session.destroy();
  }
}
```

### Example: Using an Installed Tool Through the Agent

A page cannot call an installed MCP tool directly. It asks the person's
agent to use it, inside `agent.run()`, and reads the tool's result out of
the run's events.

```javascript
// Memory Tool Integration — routed through the person's agent
class AIMemory {
  constructor() {
    this.initialized = false;
  }

  async init() {
    const result = await window.agent.requestPermissions({
      scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
      tools: ['memory-server/save_memory', 'memory-server/search_memories']
    });

    if (!result.granted) {
      throw new Error('Memory permissions required');
    }

    this.initialized = true;
  }

  async save(content, metadata = {}) {
    if (!this.initialized) await this.init();

    return this._runAndGetToolResult(
      `Save this to memory: ${content}`,
      'memory-server/save_memory'
    );
  }

  async search(query, limit = 10) {
    if (!this.initialized) await this.init();

    return this._runAndGetToolResult(
      `Search memory for: ${query} (limit ${limit})`,
      'memory-server/search_memories'
    );
  }

  async _runAndGetToolResult(task, toolName) {
    for await (const event of window.agent.run({ task: `${task} Use the ${toolName} tool.` })) {
      if (event.type === 'tool_result' && event.tool === toolName) return event.result;
      if (event.type === 'error') throw new Error(event.error.message);
    }
    return null;
  }
}

// Usage
const memory = new AIMemory();
await memory.save('User prefers dark mode', { category: 'preferences' });
const results = await memory.search('user preferences');
```

---

## Relationship to the Prompt API

Text generation isn't a Harbor-specific surface that merely resembles the [Prompt API](https://webmachinelearning.github.io/prompt-api/): `LanguageModel` **is** the Prompt API, as Harbor implements it. The same page code that runs against Harbor runs, unmodified, against any browser that ships `LanguageModel` natively — Harbor defines the global only when the browser doesn't already have one, except in Chrome: Chrome does ship its own, and Harbor replaces it there when the person chose a backend other than Chrome's built-in model. See [LanguageModel (Prompt API)](#languagemodel-prompt-api) for the handful of places Harbor's implementation falls short of the spec today (no image/audio, no `tools`, best-effort `responseConstraint`), and for the one addition that isn't in the spec at all: `create()` asking for the person's consent itself.

The same is true of `Summarizer`, `Writer`, `Rewriter`, `Proofreader`, `Translator` and `LanguageDetector`: real Web IDL implementations of the [Writing Assistance APIs](https://webmachinelearning.github.io/writing-assistance-apis/), the [Proofreader API](https://webmachinelearning.github.io/proofreader-api/) draft and the [Translation API](https://github.com/webmachinelearning/translation-api) draft, running on the same backend `LanguageModel` does and sharing its `model:prompt` grant. See [docs/WEB_AGENTS_API.md](../docs/WEB_AGENTS_API.md#writing-assistance-proofreader-and-translation-apis) for their shape and limits.

### Extensions

`window.agent` is this document's own proposal — the layer for tool calling,
browser access and autonomous agent runs that no current standard covers:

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
| `agent.chat.close(chatId)` | Close the chat UI (`chatId` required) |

Registering is when a site's tools start reaching the person's agent, so it needs `mcp:servers.register` and goes through the implementer's permission checks before any connection. In Harbor, the server's URL must be on the registering page's own origin, or a loopback address registered from a loopback page — a page can't point Harbor at a third party's server. A registered server lasts until its tab navigates away from the registering origin, or closes — not tied to the page's own document lifetime beyond that. Harbor's own built-in model offers its tools (named `site:<host>:<name>/<tool>`) under the same gate as the page's own tools: no tool grant or allowlist, just a policy check per call. A person's own ACP agent never gets the server's URL directly: it reaches the same tools through Harbor's own MCP endpoint, alongside the page's tools, under the same per-call policy checks and audit.

The chat belongs to the implementer, not the page: Harbor shows a chat panel on the page, and a native host could use its own chat surface. Messages sent from it are still the page's prompts, because the page set the system prompt. They're checked under the page's origin and need `model:prompt`.

### Example

```javascript
// Run from a page on https://shop.example: the server's URL must share the
// calling page's own origin (or be a loopback address from a loopback page).
const reg = await window.agent.mcp.register({
  url: 'https://shop.example/mcp',
  name: 'Acme Shop',
});

// Open the user's chatbot with website context
await window.agent.chat.open({
  systemPrompt: 'You are a shopping assistant.',
  style: { accentColor: '#ff9900' },
});
```

See [WEB_AGENTS_API.md](../docs/WEB_AGENTS_API.md#mcp-and-chat-byoc) for the complete BYOC API reference.

---

## Native Browser AI Providers

Harbor can run inference on native browser AI (Firefox's built-in ML, Chrome's on-device model) as well as bridge providers (Ollama, OpenAI, Anthropic, and so on) and the person's own ACP agent. None of this is a page-facing choice: there's no provider-listing or provider-selection API. The person picks which backend answers `LanguageModel` sessions and `agent.run()` in Harbor's sidebar, and every backend answers through the same `LanguageModel.create()` / `session.prompt()` surface described above. A page that wants to know what it's talking to only knows "a model" or "an agent" — never which one.

---

## Open Questions

### 1. Streaming API Design (implemented for `LanguageModel`)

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

`agent.run()`'s own event stream is unaffected: it still yields an `AsyncIterable<RunEvent>`, and its `final` event carries the whole answer at once rather than streaming it token by token.

### 2. Tool Schema Introspection

Should there be a way for a page to introspect the schema of its own
registered tool before calling it? (There is no page-facing way to
introspect the person's installed tools; only the agent sees those.)

```javascript
const [tool] = await document.modelContext.getTools();
// tool.inputSchema holds the detailed JSON Schema
```

### 3. Session Persistence

Should sessions be persistable across page reloads?

```javascript
const session = await LanguageModel.create({
  persist: true,
  sessionId: 'my-session-id'
});
```

### 4. Model Selection (closed: not a page-facing feature)

~~Should users be able to specify which model to use?~~

No. Earlier drafts of this API let a page name a `provider` and `model` on `window.ai.createTextSession()`, and list providers via `ai.providers.list()`. `LanguageModel.create()` has no such options, and there's no provider-listing API: the person picks their model, or their own agent, in Harbor's sidebar, and every `LanguageModel` session or `agent.run()` call answers through whichever backend is currently selected. A page that wants a specific model has no way to ask for one — by design, since the choice belongs to the person, not the site.

### 5. Capability Negotiation (implemented via `agent.capabilities()`, not provider listing)

`agent.capabilities()` provides a unified, synchronous capability query:

```javascript
const caps = window.agent.capabilities();
console.log(caps.apiVersion);                 // '2.0.0'
console.log(caps.features.toolCalling);        // true (if the flag is on)
console.log(caps.surfaces.browser.activeTab);  // true (if browserInteraction is on)
```

It reports Harbor's feature flags and surfaces, not live provider or tool
availability — see [`agent.capabilities()`](#agentcapabilities) above.

---

## Appendix: Error Codes Reference

See [docs/WEB_AGENTS_API.md#error-handling](../docs/WEB_AGENTS_API.md#error-handling) for the full list. The ones this explainer's examples hit:

| Code | Description | When Thrown |
|------|-------------|-------------|
| `ERR_HARBOR_NOT_FOUND` | Harbor couldn't be reached to ask for or check a permission | A call that needs `agent.requestPermissions()` fails to reach Harbor (e.g. the background script or bridge is gone) while asking. There is no error code for a missing `window.agent`/`LanguageModel` global itself — a page checks for that with a plain existence check (see [Feature Detection](#feature-detection)), since there's no Harbor code to throw one |
| `ERR_PERMISSION_DENIED` | User denied permission, or a required scope was missing and the person declined (or couldn't be asked) | Permission prompt rejected |
| `ERR_BLOCKED_BY_POLICY` | A policy rule denied the call | Tool call, prompt or `agent.run` refused by a user or organization rule |
| `ERR_QUARANTINED` | The site is quarantined | Any gated call after Harbor's watchdog quarantined the site |
| `ERR_LABEL_FLOW_BLOCKED` | Data labels can't flow to the destination | A call carries a data label the destination doesn't accept |
| `ERR_TOOL_FAILED` | Tool execution failed | MCP tool error, or a page tool whose handler threw or didn't answer in time |
| `ERR_MODEL_FAILED` | LLM request failed | Backend unavailable |
| `ERR_NOT_IMPLEMENTED` | Not used by any page-facing call today | Internal fallback in the chat/MCP message router for an unrecognized message type; a page should never see it |
| `ERR_NOT_SUPPORTED` | Not a `window.agent` `ApiError` code. Internal only: it's `LanguageModel`'s/the Writing Assistance APIs' signal to throw `NotSupportedError` | A modality or `tools` the current backend can't honor |
| `ERR_SESSION_NOT_FOUND` | Session was destroyed | Operation on destroyed session |
| `ERR_TIMEOUT` | Request timed out | Slow backend response |
| `ERR_INTERNAL` | Internal error | Unexpected failure |

---

## Version History

| Version | Date | Changes |
|---------|------|---------|
| 1.7 | December 2026 | Rewrote this document against the shipped code: `agent.run()` events and permissions, `agent-ready` and `capabilities()`, every permission scope with its real prompt text, risk level and feature flag, the browser surface, `agent.sessions`, `agent.mcp`, `agent.chat` and `agent.requestCapabilities()`, the Web IDL, and the security, privacy and architecture sections. `apiVersion` is `2.0.0`. |
| 1.6 | November 2026 | Replaced `window.ai` with the [Prompt API](https://webmachinelearning.github.io/prompt-api/)'s `LanguageModel`. Removed `ai.createTextSession`, `ai.languageModel.capabilities`/`create`, and all of `ai.providers.*`, along with the `model:list` permission scope and the `{ provider, model }` session options. `LanguageModel.create()` asks for the `model:prompt` grant itself if the origin lacks it. |
| 1.5 | November 2026 | Removed `ai.runtime.*` and the Address Bar API (`agent.addressBar.*`, `agent.commandBar.*`). `ai.runtime` shipped briefly in an early page script and was dropped; page calls to the Address Bar API were never connected. Neither is in the reference implementation. |
| 1.4 | May 2026 | Synchronous `agent.capabilities()` shipped; `agent.browser.navigate` and `agent.browser.fetch` wired up; permission scope set reconciled with implementation; debug logging gated behind `web-agents-api:debug`. |
| 1.3 | January 2026 | Native browser AI providers (Firefox ML, Chrome AI), split routing, `ai.runtime.*` (proposed, not yet shipped). |
| 1.2 | January 2026 | Address Bar API (`agent.addressBar.*`, `agent.commandBar.*`) (proposed, not yet shipped). |
| 1.1 | January 2026 | Added BYOC extension (`agent.mcp.*`, `agent.chat.*`). |
| 1.0 | January 2026 | Initial specification. |

---

*This document is a draft proposal for the Web Agent API. For an implementation, see [Harbor](../).*
