# Web Agent API Reference

This document is a detailed reference for the **[Web Agent API](../spec/)** — the JavaScript APIs exposed to web pages for AI agent capabilities.

Harbor is an implementation of this proposal. For the full specification, see [spec/explainer.md](../spec/explainer.md).

> **Building with an AI coding assistant?** See **[LLMS.txt](./LLMS.txt)** — a compact, token-efficient reference designed specifically for Claude, Cursor, Copilot, and other AI tools. It contains everything an AI assistant needs to write working code quickly.

## Overview

When the Web Agent API is available (e.g., via Harbor), two global objects are exposed on web pages:

- `LanguageModel` - Text generation, implementing the [Prompt API](https://webmachinelearning.github.io/prompt-api/)
- `window.agent` - Tools, browser access, and autonomous agent capabilities

## Availability

```javascript
// Check if Web Agent API is available
if (typeof window.agent !== 'undefined') {
  console.log('Web Agent API is available');
}

// Wait for the provider to be ready (Harbor-specific)
window.addEventListener('harbor-provider-ready', () => {
  console.log('Harbor is ready');
});
```

---

## Permission System

All API calls require permission from the user. Permissions are scoped per-origin.

### Permission Scopes

| Scope | Description | Required For |
|-------|-------------|--------------|
| `model:prompt` | Generate text using AI models | `LanguageModel.create()` (asked for by `create()` itself if the site lacks it) |
| `model:tools` | Use AI with tool calling | `agent.run()` |
| `mcp:tools.list` | Let your agent see your installed MCP tools | `agent.run()` |
| `mcp:tools.call` | Let your agent use your installed MCP tools | `agent.run()` |
| `mcp:servers.register` | Register website MCP servers | `agent.mcp.register()` |
| `browser:activeTab.read` | Read content from active tab | `agent.browser.activeTab.readability()` |
| `browser:activeTab.interact` | Click, fill, scroll, select on the active tab | `agent.browser.activeTab.click/fill/scroll/select()` |
| `browser:activeTab.screenshot` | Capture a screenshot of the active tab | `agent.browser.activeTab.screenshot()` |
| `browser:navigate` | Navigate the active tab | `agent.browser.navigate()` |
| `browser:tabs.read` | See open tabs' URLs and titles | `agent.browser.tabs.list()` |
| `browser:tabs.create` | Open and control new tabs | `agent.browser.tabs.create()`, and the spawned-tab `agent.browser.tab.*` calls |
| `web:fetch` | CORS-bypassing fetch via the extension | `agent.browser.fetch()` |
| `chat:open` | Open browser's chat UI | `agent.chat.open()` |

These are all 13 scopes Harbor knows (`extension/src/page-api/types.ts`); see [PERMISSIONS.md](PERMISSIONS.md) for the typed actions and policy tiers behind them.

### Permission Grants

| Grant | Meaning |
|-------|---------|
| `granted-always` | Persisted permission for this origin |
| `granted-once` | Temporary permission (expires after ~10 minutes or tab close) |
| `denied` | User explicitly denied (won't re-prompt) |
| `not-granted` | Never requested |

---

## window.agent

### agent.requestPermissions(options)

Request permission scopes from the user. Shows a permission prompt if needed.

**Signature:**
```typescript
agent.requestPermissions(options: {
  scopes: PermissionScope[];
  reason?: string;
}): Promise<PermissionGrantResult>
```

**Parameters:**
- `scopes` - Array of permission scope strings to request
- `reason` - Optional human-readable explanation shown in the prompt

**Returns:**
```typescript
interface PermissionGrantResult {
  granted: boolean;  // true if ALL requested scopes were granted
  scopes: Record<PermissionScope, PermissionGrant>;
}
```

**Example:**
```javascript
const result = await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  reason: 'This app needs AI capabilities to help you write code.',
});

if (result.granted) {
  console.log('All permissions granted');
} else {
  // Check individual scopes
  if (result.scopes['model:prompt'] === 'denied') {
    console.log('User denied text generation');
  }
}
```

---

### agent.permissions.list()

Get current permission status for this origin.

**Signature:**
```typescript
agent.permissions.list(): Promise<PermissionStatus>
```

**Returns:**
```typescript
interface PermissionStatus {
  origin: string;
  scopes: Record<PermissionScope, PermissionGrant>;
}
```

**Example:**
```javascript
const status = await window.agent.permissions.list();
console.log('Origin:', status.origin);

for (const [scope, grant] of Object.entries(status.scopes)) {
  console.log(`${scope}: ${grant}`);
}
```

---

### Tools

There is no `agent.tools.list()` or `agent.tools.call()`. A page reaches
its own tools through WebMCP (`document.modelContext.registerTool()`,
`getTools()`, `executeTool()`). A page cannot list or call the person's
installed MCP tools directly — only the person's agent does, inside
`agent.run()` (gated by `mcp:tools.list` and `mcp:tools.call`, plus the
origin's tool allowlist) or `agent.chat.open()` on the person's own agent.

**Example:**
```javascript
// Ask the agent to use an installed tool on your behalf
for await (const event of window.agent.run({
  task: 'Save a note that the user prefers dark mode',
})) {
  if (event.type === 'final') console.log(event.output);
}
```

---

### agent.browser.activeTab.readability()

Extract readable text content from the currently active browser tab.

**Requires:** `browser:activeTab.read` permission

**Signature:**
```typescript
agent.browser.activeTab.readability(): Promise<ActiveTabReadability>
```

**Returns:**
```typescript
interface ActiveTabReadability {
  url: string;    // Full URL of the active tab
  title: string;  // Document title
  text: string;   // Extracted readable text (max 50,000 chars)
}
```

**Throws:** 
- `ERR_PERMISSION_DENIED` if the tab is a privileged page (about:, chrome:, etc.)
- `ERR_INTERNAL` if content extraction fails

**Example:**
```javascript
const tab = await window.agent.browser.activeTab.readability();

console.log('URL:', tab.url);
console.log('Title:', tab.title);
console.log('Content preview:', tab.text.slice(0, 500));

// Use as context for AI
const response = await session.prompt(
  `Based on this article:\n\n${tab.text}\n\nSummarize the key points.`
);
```

### The rest of agent.browser

`agent.browser` also has `activeTab.getElements()`, `activeTab.click(ref)`, `activeTab.fill(ref, value)`, `activeTab.scroll(direction, amount?)`, `activeTab.select(ref, value)` and `activeTab.screenshot()` on the active tab; `navigate(url)` and `fetch(url, options?)` on the active tab's origin or another one; and `tabs.list()`, `tabs.create(options)`, `tabs.close(tabId)` plus `tab.readability(tabId)`, `tab.getHtml(tabId, selector?)` and `tab.waitForLoad(tabId, options?)` for a tab the page opened. Each needs the matching scope from the table above, and `browserInteraction` or `browserControl` switched on in the sidebar (see [WEB_AGENTS_API.md § Browser APIs](WEB_AGENTS_API.md#browser-apis) for the full signatures).

---

### agent.run(options)

Run an autonomous agent task with access to tools. Returns an async iterator of events.

The agent is offered every tool the site may use: the installed tools it was granted, plus the site's own tools. A page can't narrow that list for a single run.

**Requires:** `model:tools` permission, plus `mcp:tools.list` and `mcp:tools.call` for tool access

**Signature:**
```typescript
agent.run(options: {
  task: string;
  maxToolCalls?: number;
  systemPrompt?: string;
}): AsyncIterable<RunEvent>
```

**Parameters:**
- `task` - The task description / user request
- `maxToolCalls` - Maximum tool invocations (default: 5)
- `systemPrompt` - Optional instructions for the agent, ahead of the task

Which model or agent answers is the person's choice, not the page's.

**Event Types:**
```typescript
type RunEvent =
  | { type: 'status'; message: string }
  | { type: 'tool_call'; tool: string; args: unknown }
  | { type: 'tool_result'; tool: string; result: unknown; error?: ApiError }
  | { type: 'token'; token: string }
  | { type: 'final'; output: string; citations?: Citation[] }
  | { type: 'error'; error: ApiError }

interface Citation {
  source: 'tab' | 'tool';
  ref: string;      // Tool name or URL
  excerpt: string;  // Relevant excerpt
}
```

**Example:**
```javascript
// Basic agent run
for await (const event of window.agent.run({ task: 'What is the weather in Paris?' })) {
  switch (event.type) {
    case 'status':
      console.log('Status:', event.message);
      break;
    case 'tool_call':
      console.log('Calling tool:', event.tool, event.args);
      break;
    case 'tool_result':
      console.log('Tool result:', event.result);
      break;
    case 'token':
      process.stdout.write(event.token);  // Stream output
      break;
    case 'final':
      console.log('\n\nFinal:', event.output);
      break;
    case 'error':
      console.error('Error:', event.error.message);
      break;
  }
}
```

**Example with a smaller budget:**
```javascript
for await (const event of window.agent.run({
  task: 'Save a note about this meeting',
  maxToolCalls: 3,
})) {
  // handle events...
}
```

**Example stopping a run:**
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

## Bring Your Own Chatbot (BYOC)

The BYOC APIs allow websites to integrate with the user's own AI chatbot instead of embedding their own. Websites can declare MCP servers that provide domain-specific tools, and request the browser to open its chat UI.

### `<link rel="mcp-server">` — Declarative MCP Server Discovery

Websites can declare MCP server availability via HTML, similar to RSS feeds:

```html
<link 
  rel="mcp-server" 
  href="https://shop.example/mcp"
  title="Shop Assistant"
  data-description="Search products, manage cart"
  data-tools="search_products,get_cart,add_to_cart"
  data-transport="streamable-http"
>
```

**Attributes:**

| Attribute | Required | Description |
|-----------|----------|-------------|
| `rel` | ✓ | Contains `mcp-server` or `mcp`, as one token of the list (`rel="mcp-server"`, `rel="alternate mcp"`) |
| `href` | ✓ | URL of the MCP server endpoint |
| `title` | ✓ | Human-readable name |
| `data-description` | | Description of capabilities |
| `data-tools` | | Comma-separated tool names |
| `data-transport` | | `"streamable-http"` (default), `"sse"` or `"websocket"` |

---

### agent.mcp.discover()

Get MCP servers declared via `<link rel="mcp-server">` or `<link rel="mcp">` on the current page. Each link is reported once, with its `href` resolved against the page. A link with no `data-transport` reports `transport: "streamable-http"`.

**Signature:**
```typescript
agent.mcp.discover(): Promise<DeclaredMCPServer[]>
```

**Returns:**
```typescript
interface DeclaredMCPServer {
  url: string;
  title: string;
  description?: string;
  tools?: string[];
  transport?: 'sse' | 'websocket' | 'streamable-http';
}
```

**Example:**
```javascript
const servers = await window.agent.mcp.discover();

for (const server of servers) {
  console.log(`Found: ${server.title} at ${server.url}`);
  console.log(`  Tools: ${server.tools?.join(', ')}`);
}
```

---

### agent.mcp.register(options)

Register a website's MCP server for the user's chatbot to use.

Harbor asks the person first (`mcp:servers.register`, remembered per site). Once it's allowed, Harbor connects to the server, asks it for its tools, and offers those tools to the person's agent for this tab only:

- **Harbor's own agent** (`agent.run()`) offers them alongside the page's own tools, named `<serverId>/<tool>`.
- **The person's own ACP agent** (goose, Claude Code, Codex and so on) gets them through Harbor's own MCP endpoint, together with the page's tools, as `<server>__<tool>`. Harbor makes the calls to your server itself, so any transport works (`streamable-http`, `sse` or `websocket`), and the agent never gets your server's URL.

Either way they get the same gate as page tools: no `mcp:tools.list` or `mcp:tools.call` grant and no per-tool allowlist, a policy check on each server and each call, and the audit log. Each tool's description reaches the agent prefixed with your site's host ("From shop.example: ..."), with Harbor's `harbor/provenance` metadata.

A tool's `title`, `outputSchema` and `annotations` from your server's `tools/list` reach the person's own agent as MCP `Tool` fields. Harbor's own agent gets the annotation hints written into the description instead ("The site says this tool only reads, changing nothing."). Harbor applies the same checks as for page tools: a `title` of at most 1 KB, an `outputSchema` only if its `type` is `"object"` and it's within the 64 KB cap, and only MCP's four boolean hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`). Your `inputSchema` must be an object-typed schema within the same 64 KB cap, and your `description` a string. A field that fails a check is left out (an `inputSchema` becomes the empty object schema), and the tool is still offered. The hints are your claims, for the agent: no Harbor gate reads them.

The server must be on the page's own origin (`ws://` and `wss://` count as `http://` and `https://`). A page on a loopback host (`localhost`, `127.0.0.1`, `[::1]`) may also register a server on any loopback host; other sites can't, so a site can't reach MCP servers on the person's machine. Harbor checks this, and the transport, before it asks, so the person is never asked about a registration that would be refused. `transport` defaults to `'streamable-http'`; `stdio` isn't supported. Registration is off when the person turns off Tool Access.

The tools Harbor offers are the ones the server reports, not the `tools` you list. The registration lasts as long as the page: Harbor disconnects when the tab closes or navigates to another origin, or when the page calls `unregister()`. Other sites and other tabs never see the tools.

If the person refuses, the call rejects with the policy code (`ERR_PERMISSION_DENIED`, `ERR_BLOCKED_BY_POLICY`, `ERR_QUARANTINED`). If Harbor can't connect or list the tools, it rejects with `ERR_MCP_REGISTER`.

**Signature:**
```typescript
agent.mcp.register(options: MCPServerRegistration): Promise<MCPRegistrationResult>
```

**Parameters:**
```typescript
interface MCPServerRegistration {
  url: string;          // Server endpoint on the page's own origin (loopback only from a loopback page)
  name: string;         // Human-readable name
  description?: string; // What the server provides
  tools?: string[];     // Tool names for transparency; Harbor offers what the server reports
  transport?: 'sse' | 'websocket' | 'streamable-http'; // default 'streamable-http'
}
```

**Returns:**
```typescript
interface MCPRegistrationResult {
  success: boolean;
  serverId?: string;    // In Harbor: site:<host[:port]>:<name slug>
  tools?: string[];     // In Harbor: the tools the server reported
  error?: {
    code: 'USER_DENIED' | 'INVALID_URL' | 'CONNECTION_FAILED' | 'NOT_SUPPORTED';
    message: string;
  };
}
```

**Example:**
```javascript
const result = await window.agent.mcp.register({
  url: 'https://shop.example/mcp',
  name: 'Acme Shop Assistant',
  description: 'Search products and manage cart',
  tools: ['search_products', 'add_to_cart', 'get_cart'],
});

if (result.success) {
  console.log('Registered with ID:', result.serverId);
} else if (result.error?.code === 'USER_DENIED') {
  console.log('User declined - show fallback UI');
}
```

---

### agent.mcp.unregister(serverId)

Unregister a previously registered MCP server.

**Signature:**
```typescript
agent.mcp.unregister(serverId: string): Promise<{ success: boolean }>
```

**Example:**
```javascript
await window.agent.mcp.unregister(result.serverId);
```

---

### agent.chat.canOpen()

Check if the browser's chat UI can be opened.

**Signature:**
```typescript
agent.chat.canOpen(): Promise<ChatAvailability>
```

**Returns:**
```typescript
type ChatAvailability = 'readily' | 'no';
```

**Example:**
```javascript
const availability = await window.agent.chat.canOpen();

if (availability === 'readily') {
  showChatButton();
} else {
  showFallbackHelp();
}
```

---

### agent.chat.open(options?)

Open the browser's chat UI with optional configuration. A site that doesn't want to build its own chat hands the conversation to the implementer's chat surface. In Harbor that's a chat panel on the page; another implementer, such as a native app hosting the page, can use its own chat.

**Requires:** `chat:open` permission to open the chat. Messages sent from the chat are the page's prompts: each one is checked and audited under the page's origin, like `LanguageModel.create()` prompts, so the site also needs `model:prompt`. Harbor asks for it on the first message if the site doesn't have it yet.

**Signature:**
```typescript
agent.chat.open(options?: ChatOpenOptions): Promise<ChatOpenResult>
```

**Parameters:**
```typescript
interface ChatOpenOptions {
  initialMessage?: string;   // Message to start with
  systemPrompt?: string;     // Configure AI behavior
  tools?: string[];          // Which tools to enable
  sessionId?: string;        // For persistence across pages
  style?: {
    theme?: 'light' | 'dark' | 'auto';
    accentColor?: string;
    position?: 'right' | 'left' | 'center';
  };
}
```

**Returns:**
```typescript
interface ChatOpenResult {
  success: boolean;
  chatId?: string;
  error?: {
    code: 'USER_DENIED' | 'NOT_AVAILABLE' | 'ALREADY_OPEN';
    message: string;
  };
}
```

**Example:**
```javascript
const result = await window.agent.chat.open({
  systemPrompt: 'You are a helpful shopping assistant for Acme Shop.',
  tools: ['search_products', 'add_to_cart'],
  style: {
    theme: 'light',
    accentColor: '#ff9900',
  },
});

if (result.success) {
  console.log('Chat opened:', result.chatId);
}
```

---

### agent.chat.close(chatId?)

Close the browser's chat UI.

**Signature:**
```typescript
agent.chat.close(chatId?: string): Promise<{ success: boolean }>
```

**Example:**
```javascript
await window.agent.chat.close();
```

---

### Complete BYOC Example

```javascript
async function initShopAssistant() {
  // Check if Web Agent API is available
  if (typeof window.agent === 'undefined') {
    showTraditionalHelp();
    return;
  }

  // Request permissions
  const perms = await window.agent.requestPermissions({
    scopes: ['mcp:servers.register', 'chat:open', 'model:prompt'],
    reason: 'Acme Shop wants to provide AI shopping assistance',
  });

  if (!perms.granted) {
    showTraditionalHelp();
    return;
  }

  // Register our MCP server
  const reg = await window.agent.mcp.register({
    url: 'https://shop.example/mcp',
    name: 'Acme Shop',
    tools: ['search_products', 'get_cart', 'add_to_cart'],
  });

  if (!reg.success) {
    showTraditionalHelp();
    return;
  }

  // Show chat button
  document.getElementById('chat-btn').addEventListener('click', async () => {
    await window.agent.chat.open({
      systemPrompt: 'You are a helpful shopping assistant.',
      style: { accentColor: '#ff9900' },
    });
  });
}

initShopAssistant();
```

---

## LanguageModel (the Prompt API)

Harbor implements the [Prompt API](https://webmachinelearning.github.io/prompt-api/)'s `LanguageModel` for text generation, instead of a Harbor-specific `window.ai`. The full behavior, with the Web IDL, is in [spec/explainer.md](../spec/explainer.md#languagemodel-prompt-api); this section covers only what's different from the spec.

### LanguageModel.availability(options?)

Reports whether Harbor can answer. Needs no grant and never shows a prompt.

```javascript
const availability = await LanguageModel.availability();
// "unavailable" | "downloadable" | "downloading" | "available"
```

### LanguageModel.create(options?)

Creates a session. **If the site doesn't already hold `model:prompt`, `create()` asks the person for it itself** — the same prompt `agent.requestPermissions()` shows. Deny, or a closed prompt, rejects with `NotAllowedError`.

```javascript
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are a helpful coding assistant. Be concise.' }],
});
```

There's no `provider` or `model` option: the person picks their model, or their own agent, in Harbor's sidebar, not the page. When the person has selected their own ACP agent, the session runs on it instead of Harbor's built-in model.

### session.prompt(input) / session.promptStreaming(input)

```javascript
const response = await session.prompt('What is TypeScript?');

for await (const chunk of session.promptStreaming('How does it compare to JavaScript?')) {
  process.stdout.write(chunk); // a string delta, not a token object
}
```

`responseConstraint` (a JSON Schema prompt option) is honored on a best-effort basis: Harbor uses the backend's structured output where one exists, and otherwise adds the schema to the prompt and checks that the reply parses as JSON.

### session.append(), session.measureContextUsage(), session.clone(), session.destroy()

These follow the Prompt API spec as written. `destroy()` aborts in-flight work with an `AbortError`.

### Differences from the spec, today

- No image or audio input or output — `expectedInputs`/`expectedOutputs` other than `"text"` make `availability()` report `"unavailable"` and `create()` reject with `NotSupportedError`.
- No `tools` — a non-empty `tools` option behaves the same way.
- `contextWindow` may be `Infinity` when the backend doesn't report one.
- `responseConstraint` is best effort, as above, not a guarantee.

### Example

```javascript
if (await LanguageModel.availability() !== 'unavailable') {
  const session = await LanguageModel.create();
  console.log(await session.prompt('Hello!'));
  session.destroy();
}
```

---

## Summarizer, Writer, Rewriter, Proofreader, Translator, LanguageDetector

Alongside `LanguageModel`, Harbor implements the [Writing Assistance APIs](https://webmachinelearning.github.io/writing-assistance-apis/)' `Summarizer`, `Writer` and `Rewriter`, the [Proofreader API](https://webmachinelearning.github.io/proofreader-api/)'s `Proofreader`, and the [Translation API](https://github.com/webmachinelearning/translation-api)'s `Translator` and `LanguageDetector` — real Web IDL implementations, not Harbor-specific ones. All six run on the same backend `LanguageModel` does and share its `model:prompt` grant. See [docs/WEB_AGENTS_API.md](WEB_AGENTS_API.md#writing-assistance-proofreader-and-translation-apis) for the full shape, including Proofreader's limits (no `includeCorrectionTypes`/`includeCorrectionExplanations`, no `outputLanguage`), Translator's identity-arc short circuit, and LanguageDetector's confidence-list result.

---


## Error Handling

All API methods can throw errors with the following structure:

```typescript
interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: unknown;
}

type ApiErrorCode =
  | 'ERR_HARBOR_NOT_FOUND'     // Harbor extension not found
  | 'ERR_PERMISSION_DENIED'    // User denied permission, or a required scope was missing and they declined
  | 'ERR_BLOCKED_BY_POLICY'    // A policy rule denied the call
  | 'ERR_QUARANTINED'          // Harbor has quarantined the site
  | 'ERR_LABEL_FLOW_BLOCKED'   // A call carries a data label the destination doesn't accept
  | 'ERR_TOOL_FAILED'          // Tool execution failed, or didn't answer in time
  | 'ERR_MODEL_FAILED'         // LLM request failed
  | 'ERR_NOT_IMPLEMENTED'      // Feature not available
  | 'ERR_SESSION_NOT_FOUND'    // Session was destroyed
  | 'ERR_TIMEOUT'              // Request timed out
  | 'ERR_INTERNAL'             // Internal error
```

See [WEB_AGENTS_API.md#error-handling](WEB_AGENTS_API.md#error-handling) for the full list.

**Example error handling:**
```javascript
try {
  await document.modelContext.executeTool(tool, input);
} catch (err) {
  switch (err.code) {
    case 'ERR_PERMISSION_DENIED':
      console.log('User denied permission, or declined a required scope');
      break;
    default:
      console.error('Unexpected error:', err.message);
  }
}
```

---

## Common Patterns

### Initialize with Permissions

```javascript
async function initWebAgentAPI() {
  // Check if Web Agent API is available
  if (typeof window.agent === 'undefined') {
    throw new Error('Web Agent API not available');
  }
  
  // Request all needed permissions upfront
  const result = await window.agent.requestPermissions({
    scopes: [
      'model:prompt',
      'model:tools', 
      'mcp:tools.list',
      'mcp:tools.call'
    ],
    reason: 'This app uses AI to help you with tasks.',
  });
  
  if (!result.granted) {
    throw new Error('Required permissions not granted');
  }
  
  return true;
}
```

### Chat with Optional Tools

```javascript
async function chat(message, useTools = false) {
  if (useTools) {
    // Use agent.run for tool-enabled responses
    let response = '';
    
    for await (const event of window.agent.run({ task: message })) {
      if (event.type === 'token') {
        response += event.token;
      } else if (event.type === 'final') {
        return event.output;
      } else if (event.type === 'error') {
        throw new Error(event.error.message);
      }
    }
    
    return response;
  } else {
    // Use a simple LanguageModel session
    const session = await LanguageModel.create();
    try {
      return await session.prompt(message);
    } finally {
      await session.destroy();
    }
  }
}
```

### Use Active Tab as Context

```javascript
async function askAboutCurrentPage(question) {
  // Get tab content
  const tab = await window.agent.browser.activeTab.readability();
  
  // Create session with context
  const session = await LanguageModel.create({
    initialPrompts: [{ role: 'system', content: 'You are analyzing a web page. Answer questions based on the content provided.' }],
  });
  
  try {
    const prompt = `
Page URL: ${tab.url}
Page Title: ${tab.title}

Page Content:
${tab.text}

---

Question: ${question}
`;
    
    return await session.prompt(prompt);
  } finally {
    await session.destroy();
  }
}
```

### Stream Response to UI

```javascript
async function streamToElement(message, outputElement) {
  outputElement.textContent = '';
  
  const session = await LanguageModel.create();
  
  try {
    for await (const chunk of session.promptStreaming(message)) {
      outputElement.textContent += chunk;
    }
  } finally {
    await session.destroy();
  }
}
```

### Use an Installed Tool Through the Agent

A page can't call an installed tool directly; it asks the person's agent
to, inside `agent.run()`.

```javascript
async function saveToMemory(content, tags = []) {
  for await (const event of window.agent.run({
    task: `Save this to memory with the save_memory tool: ${content}`,
  })) {
    if (event.type === 'tool_result') return event.result;
    if (event.type === 'error') throw new Error(event.error);
  }
}

async function searchMemories(query) {
  for await (const event of window.agent.run({
    task: `Search memory with the search_memories tool for: ${query}`,
  })) {
    if (event.type === 'tool_result') return event.result;
    if (event.type === 'error') throw new Error(event.error);
  }
}
```

### Agent with Progress Callback

```javascript
async function runAgentWithProgress(task, onProgress) {
  const events = [];
  
  for await (const event of window.agent.run({ task, maxToolCalls: 10 })) {
    events.push(event);
    
    // Report progress
    if (event.type === 'status') {
      onProgress({ type: 'status', message: event.message });
    } else if (event.type === 'tool_call') {
      onProgress({ type: 'tool', tool: event.tool, status: 'calling' });
    } else if (event.type === 'tool_result') {
      onProgress({ type: 'tool', tool: event.tool, status: 'done' });
    } else if (event.type === 'token') {
      onProgress({ type: 'token', token: event.token });
    } else if (event.type === 'final') {
      return { output: event.output, citations: event.citations, events };
    } else if (event.type === 'error') {
      throw new Error(event.error.message);
    }
  }
}

// Usage
const result = await runAgentWithProgress(
  'Research the latest developments in AI',
  (progress) => {
    console.log('Progress:', progress);
    updateUI(progress);
  }
);
```

---

## TypeScript Definitions

For TypeScript projects, you can use these type definitions. `LanguageModel`'s own types come from the Prompt API spec, not from Harbor — see [spec/explainer.md](../spec/explainer.md#languagemodel-prompt-api) for its Web IDL.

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
      // WebMCP (document.modelContext), and the person's installed tools
      // only through agent.run()/agent.chat.open() on the person's agent.
      browser: {
        activeTab: {
          readability(): Promise<ActiveTabReadability>;
          // Plus getElements(), click(), fill(), scroll(), select(),
          // screenshot() — see "The rest of agent.browser" above.
        };
      };
      run(options: AgentRunOptions): AsyncIterable<RunEvent>;
      // BYOC APIs
      mcp: {
        discover(): Promise<DeclaredMCPServer[]>;
        register(options: MCPServerRegistration): Promise<MCPRegistrationResult>;
        unregister(serverId: string): Promise<{ success: boolean }>;
      };
      chat: {
        canOpen(): Promise<ChatAvailability>;
        open(options?: ChatOpenOptions): Promise<ChatOpenResult>;
        close(chatId?: string): Promise<{ success: boolean }>;
      };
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

type PermissionGrant =
  | 'granted-once'
  | 'granted-always'
  | 'denied'
  | 'not-granted';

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

// BYOC Types
interface DeclaredMCPServer {
  url: string;
  title: string;
  description?: string;
  tools?: string[];
  transport?: 'sse' | 'websocket' | 'streamable-http';
}

interface MCPServerRegistration {
  url: string;
  name: string;
  description?: string;
  tools?: string[];
  transport?: 'sse' | 'websocket' | 'streamable-http';
}

interface MCPRegistrationResult {
  success: boolean;
  serverId?: string;    // In Harbor: site:<host[:port]>:<name slug>
  tools?: string[];     // In Harbor: the tools the server reported
  error?: {
    code: 'USER_DENIED' | 'INVALID_URL' | 'CONNECTION_FAILED' | 'NOT_SUPPORTED';
    message: string;
  };
}

type ChatAvailability = 'readily' | 'no';

interface ChatOpenOptions {
  initialMessage?: string;
  systemPrompt?: string;
  tools?: string[];
  sessionId?: string;
  style?: {
    theme?: 'light' | 'dark' | 'auto';
    accentColor?: string;
    position?: 'right' | 'left' | 'center';
  };
}

interface ChatOpenResult {
  success: boolean;
  chatId?: string;
  error?: {
    code: 'USER_DENIED' | 'NOT_AVAILABLE' | 'ALREADY_OPEN';
    message: string;
  };
}
```

---

## Version

This document describes **Web Agent API v1.3** as implemented by **Harbor v1**.

**v1.3 additions:** Native Browser AI Providers (Firefox ML, Chrome AI), split routing — these are superseded: text generation is now `LanguageModel`, the Prompt API, with no provider-selection surface on the page. The person picks their model, or their own agent, in Harbor.

**v1.1 additions:** BYOC APIs (`agent.mcp.*`, `agent.chat.*`)

`ai.runtime.*` (v1.3) and the Address Bar API (`agent.addressBar.*`, `agent.commandBar.*`, v1.2) aren't in the current implementation, and spec v1.5 removed them. `window.ai` itself — `createTextSession`, `languageModel.capabilities`/`create`, `providers.*` — is removed too, replaced by `LanguageModel`.