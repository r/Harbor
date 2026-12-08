# Building on the Web Agent API

**Use this document in another project** when you want to build on the Web Agent API. Copy it into your repo (e.g. `docs/` or `.cursor/`) and point your AI assistant at it so it has clear examples, API surface, and capabilities.

The Web Agent API is provided by **Harbor**: a single browser extension that injects `LanguageModel` (the [Prompt API](https://webmachinelearning.github.io/prompt-api/)), `window.agent`, and `document.modelContext` into web pages. Your app runs in the browser and calls these APIs; you do **not** need to clone or build Harbor itself. For the full vision and proposal, see the [whitepaper (PDF)](../whitepaper/whitepaper.pdf).

**The core idea: you choose everything you can, and the person chooses the rest.** The person picks which model or agent answers, and which MCP servers (Brave Search, GitHub, filesystem, or others) they've installed, in Harbor — not your code. You choose the integration style (`agent.run()` with an allowlist naming the tools you want, page-registered tools via `document.modelContext`, or your own BYOC MCP server), and which permissions to ask for. The API gives you building blocks, not opinions.

**Standards-aligned.** Harbor implements `document.modelContext` from the [W3C WebMCP proposal](https://github.com/webmachinelearning/webmcp) — the emerging standard (incubating at the W3C Web Machine Learning CG, published by engineers at Google and Microsoft) for pages to register client-side JavaScript tools that AI agents can call. Same API shape the standards track is converging on, available today.

---

## Prerequisites (end users)

- **Harbor Extension** — provides LLM backends, MCP servers, native bridge, and injects `LanguageModel` and `window.agent` into pages.

Must be installed (e.g. load unpacked from Harbor’s `extension/dist-firefox/`). Your project is just a normal web app that assumes these globals exist.

---

## What the API can do

| Capability | APIs | You choose... |
|------------|------|---------------|
| **Text generation** | `LanguageModel.create()`, `session.prompt()`, `session.promptStreaming()` | Nothing — the user picks the model or agent that answers, in Harbor |
| **Page tools** | `document.modelContext.registerTool()`, `getTools()`, `executeTool()` | What JS functions your page exposes as tools to the AI |
| **Autonomous agent, including the person's installed tools** | `agent.run({ task })` | Which installed MCP servers and tools the agent may see and use (search, files, your own) |
| **Sessions** | `agent.sessions.create()`, `session.prompt()` | Scoped sessions with LLM and browser access, and limits |
| **Browser: read active tab** | `agent.browser.activeTab.readability()` | How to analyze the current page |
| **Browser: interact** | `agent.browser.activeTab.click()`, `fill()`, `scroll()`, `screenshot()` | How the AI interacts with the page |
| **Browser: tabs & fetch** | `agent.browser.navigate()`, `tabs.list/create/close`, `agent.browser.fetch()` | Multi-tab workflows and CORS-bypass fetch |
| **BYOC (site MCP)** | `agent.mcp.discover()`, `agent.mcp.register()`, `agent.chat.open()` | How your site provides tools to the user's AI |

Most of the above are gated by **permissions** (user must grant per origin) and some by **feature flags** in the extension (e.g. `toolCalling`, `browserControl`). A few need neither: `document.modelContext.registerTool()`/`getTools()`, `agent.mcp.discover()`/`unregister()`, and `agent.capabilities()`.

---

## Quick start (minimal working example)

```html
<!DOCTYPE html>
<html>
<head><title>Web Agent API</title></head>
<body>
  <button id="ask">Ask AI</button>
  <pre id="out"></pre>
  <script>
    document.getElementById('ask').onclick = async () => {
      const out = document.getElementById('out');
      if (!self.LanguageModel || !window.agent) {
        out.textContent = 'Web Agent API not available. Install the Harbor extension.';
        return;
      }

      // create() asks for the model:prompt grant itself, if this page
      // doesn't already have it, and rejects with NotAllowedError on Deny.
      try {
        const session = await LanguageModel.create();
        try {
          const response = await session.prompt('What is 2 + 2?');
          out.textContent = response;
        } finally {
          session.destroy();
        }
      } catch (err) {
        out.textContent = err.name === 'NotAllowedError' ? 'Permission denied' : err.message;
      }
    };
  </script>
</body>
</html>
```

---

## Detection and feature flags

```javascript
// Check availability
function webAgentApiAvailable() {
  if (!self.LanguageModel || !window.agent) {
    console.log('Web Agents API not available');
    return false;
  }
  return true;
}

// Optional: wait for ready event
window.addEventListener('agent-ready', (e) => {
  console.log('Version:', e.detail.version);
  console.log('Features:', e.detail.features);
  // e.detail.features: { textGeneration, toolAccess, toolCalling, browserInteraction, browserControl }
});

// Before using agent.run(), ensure toolCalling is enabled
// Before using browser APIs, ensure browserInteraction / browserControl are enabled
```

---

## Permissions (required before most use)

Most of what an origin can do needs a declared intent first. `capabilities()`, `document.modelContext`, and `agent.mcp.discover()`/`unregister()` need none; `LanguageModel.create()` and the writing-assistance globals ask for `model:prompt` themselves. For everything else, there are two ways to declare intent — pick the one that fits your codebase.

### Recommended: `agent.requestCapabilities()` (typed actions)

`requestCapabilities` creates a session for the typed actions you ask
for, in the same vocabulary the policy engine uses
internally, with a per-session budget. See
[`docs/PERMISSIONS.md`](./PERMISSIONS.md) for the full design.

```javascript
const session = await window.agent.requestCapabilities({
  name: 'Article assistant',
  reason: 'Read the page and propose follow-ups.',
  require: [
    { action: 'model.prompt.local' },
    { action: 'browser.read.activeTab' },
  ],
  optional: [
    { action: 'browser.write.interact' },
  ],
  budget: { ttlMinutes: 15 },
});

if (session.capabilities.browser.interact) {
  // The site holds the grant to click and fill on the page.
}
```

Sessions carry LLM and browser capabilities only — there's no session
`tools` capability, `callTool()`, or `maxToolCalls` budget. To use the
person's installed tools, start `agent.run()` instead (below).

Need more later — e.g. write access once the user clicks "Run"? Ask
for it with `agent.requestPermissions()`, which shows the prompt, then
call `agent.requestCapabilities()` again for a new session.
`requestCapabilities()` doesn't ask for grants itself. A required capability the site hasn't been granted fails the request with `ERR_PERMISSION_DENIED`; an optional one is left out of the session, so check `session.capabilities` before using it.

### Legacy: `agent.requestPermissions()` (origin-level scopes)

Still supported and internally mapped to typed actions. Use this if
you only need a single origin-level grant and don't need
session budgets.

```javascript
const result = await window.agent.requestPermissions({
  scopes: [
    'model:prompt',       // text generation
    'model:tools',        // agent.run()
    'mcp:tools.list',     // agent.run() seeing your installed tools
    'mcp:tools.call',     // agent.run() using your installed tools
    'browser:activeTab.read',
    'browser:activeTab.interact',
    'browser:tabs.read',
    'browser:tabs.create',
    'web:fetch'
  ],
  reason: 'To power AI features on this page',
  tools: ['time-wasm/time.now', 'web-search/search']  // optional allowlist
});

if (!result.granted) {
  // result.scopes has per-scope status: 'granted-always' | 'granted-once' | 'denied' | 'not-granted'
  return;
}
```

**Check current permissions:** `const status = await window.agent.permissions.list();`

---

## LanguageModel — text generation

Harbor implements the [Prompt API](https://webmachinelearning.github.io/prompt-api/)'s `LanguageModel`. There's no provider or model option: the person picks what answers, in Harbor, not your code.

```javascript
// create() asks for the model:prompt grant itself, if your page doesn't have it yet
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are a helpful assistant.' }],
});

// Single prompt (conversation context kept)
const reply = await session.prompt('Hello!');
const followUp = await session.prompt('Tell me more.');

// Streaming — a ReadableStream of string deltas, readable with for-await
for await (const chunk of session.promptStreaming('Write a short poem')) {
  out.textContent += chunk; // append to the page, not a Node stream
}

// Always destroy when done
session.destroy();
```

**Availability:** `const availability = await LanguageModel.availability();` — `'unavailable' | 'downloadable' | 'downloading' | 'available'`. Needs no grant.

---

## Tools

There is no `window.agent.tools`. A page reaches its own tools through
WebMCP (`document.modelContext`, below). A page cannot list or call the
person's installed tools directly — only the person's agent does, inside
`agent.run()` (gated by the `mcp:tools.list` and `mcp:tools.call` scopes
and the per-origin tool allowlist) or `agent.chat.open()` on the person's
own agent.

---

## document.modelContext — page tools (WebMCP)

Register your own JavaScript functions as tools the AI can call. This implements `registerTool()` from the [W3C WebMCP draft](https://webmachinelearning.github.io/webmcp/). The draft puts `modelContext` on `document`; there's no `navigator.modelContext`, `addTool` or `removeTool`.

```javascript
// Register a page tool. It runs in page context, so no server is needed.
const registration = new AbortController();
await document.modelContext.registerTool({
  name: 'search_products',
  description: 'Search the product catalog by query',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query' },
      limit: { type: 'number', description: 'Max results' }
    },
    required: ['query']
  },
  execute: async ({ query, limit = 10 }) => {
    return await searchCatalog(query, limit);
  },
}, { signal: registration.signal });

// Read back this document's own registered tools
const tools = await document.modelContext.getTools();
// → [{ name: 'search_products', ... }]

// Call a page tool yourself. It runs here, in the page.
// executeTool() needs an actual Tool from getTools() — not a name string.
const [searchTool] = tools.filter(t => t.name === 'search_products');
const results = await document.modelContext.executeTool(searchTool, { query: 'red shoes', limit: 5 });

// Unregister when no longer needed
registration.abort();
```

When Harbor (or another WebMCP implementation) is installed, `document.modelContext` is there before your page's own first script runs, so you can call `registerTool()` directly with no wait. A visitor without one installed never gets `document.modelContext` at all, so still feature-detect it (`if (!document.modelContext) { … }`) before you call anything on it.

Page tools run in your page's JavaScript context, with no network or MCP server needed. The person's agent can call them too, during the `agent.run()` or `agent.chat.open()` your page starts. In `agent.run()`, Harbor's built-in agent sees them as `page:<host>/<tool>`. The person's own ACP agent (goose, Claude Code, Codex) gets them in both, as an MCP server named after your site's host (e.g. `shop.example`), served on `127.0.0.1` for that session only. Page chat on Harbor's built-in model has no tools, so a page chat reaches your tools only when the person has chosen their own agent. Only the name, description and input schema leave the page, plus a `title`, `outputSchema` and `annotations` if you set them. Annotations such as `readOnlyHint` help the person's agent decide how to treat a tool; Harbor's own checks don't rely on them. They need no permission beyond the one that starts the run or chat. They last as long as the document: a reload drops them, and a hash or `pushState` change doesn't. Treat what your tools return as something an agent will read: return data, not instructions. The person's agent can also reach your page from outside the browser: if they open your page through their agent, or share the tab with it, the agent can list and call the same tools. So a page needs no "Ask" button of its own. Register your tools, and the person's agent can use them. See [WEB_AGENTS_API.md](WEB_AGENTS_API.md#page-tools-and-the-persons-agent).

---

## window.agent — autonomous agent (agent.run)

The model can call tools to complete a task. Requires the `toolCalling` feature flag, and both the `model:prompt` and `model:tools` scopes (`agent.run()` checks both before it starts), plus `mcp:tools.list`/`mcp:tools.call` for the person's installed tools.

```javascript
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['time-wasm/time.now'],
  reason: 'Check the time',
});

for await (const event of window.agent.run({
  task: 'What is the current time in Tokyo?',
  maxToolCalls: 5,
  systemPrompt: 'You are a helpful assistant.'
})) {
  switch (event.type) {
    case 'thinking':     console.log('[Thinking]', event.content); break;
    case 'tool_call':    console.log('[Tool]', event.tool, event.args); break;
    case 'tool_result':  console.log('[Result]', event.tool, event.result); break;
    case 'final':        console.log('[Answer]', event.output); break;
    case 'error':        throw new Error(event.error?.message);
  }
}
```

These five event types are exhaustive — there's no `status` or `token` event, and `tool_result` has no `error` field (a failed tool call still reports a `tool_result`, with the failure text as its `result`). `agent.run()`'s output arrives in one piece on `final`, not as a stream of tokens.

---

## window.agent — sessions (bounded capabilities)

Create a session with LLM and browser access and a TTL; good for
"research assistant" or "support agent" flows. Sessions carry no tool
capability — use `agent.run()` for tool calls.

```javascript
const session = await window.agent.sessions.create({
  name: 'Research Assistant',
  reason: 'To help research this topic',
  capabilities: {
    llm: { provider: 'ollama', model: 'llama3.2' },
    browser: ['read', 'screenshot']
  },
  limits: { ttlMinutes: 30 },
  options: { systemPrompt: 'You are a research assistant.', temperature: 0.3 }
});

const response = await session.prompt('Find recent AI news');

for await (const token of session.promptStreaming('Summarize findings')) {
  console.log(token); // append to the page in a real app
}

await session.terminate();
```

---

## window.agent — browser APIs

**Read active tab** (requires `browserInteraction` and `browser:activeTab.read`):

```javascript
const { url, title, text } = await window.agent.browser.activeTab.readability();
const elements = await window.agent.browser.activeTab.getElements();
```

**Interact with active tab** (requires `browser:activeTab.interact`):

```javascript
await window.agent.browser.activeTab.click('ref-123');
await window.agent.browser.activeTab.fill('ref-456', 'Hello');
await window.agent.browser.activeTab.select('ref-789', 'option-value');
await window.agent.browser.activeTab.scroll('down', 500);
```

**Screenshot the active tab** (requires `browser:activeTab.screenshot`):

```javascript
const { dataUrl } = await window.agent.browser.activeTab.screenshot();
```

**Navigate and tabs** (requires `browserControl` and tabs/fetch scopes):

```javascript
await window.agent.browser.navigate('https://example.com');
const tabs = await window.agent.browser.tabs.list();
// Tabs you open are readable only while they show your own origin's pages.
const newTab = await window.agent.browser.tabs.create({ url: `${location.origin}/report`, active: false });
await window.agent.browser.tab.waitForLoad(newTab.id);
const { html } = await window.agent.browser.tab.getHtml(newTab.id, 'main');
await window.agent.browser.tabs.close(newTab.id);
const response = await window.agent.browser.fetch('https://api.example.com/data');
```

---

## Example: chat UI with streaming

```javascript
let session = null;

async function ensureSession() {
  if (!session) {
    // create() asks for the model:prompt grant itself, if this page doesn't have it yet
    session = await LanguageModel.create({
      initialPrompts: [{ role: 'system', content: 'You are helpful.' }],
    });
  }
  return session;
}

async function sendMessage(userText, onToken) {
  const s = await ensureSession();
  if (!onToken) {
    return await s.prompt(userText);
  }
  let full = '';
  for await (const chunk of s.promptStreaming(userText)) {
    full += chunk;
    onToken(chunk);
  }
  return full;
}

// When leaving the app or closing chat, call session.destroy()
```

---

## Example: page summarizer

```javascript
async function summarizeCurrentPage() {
  const { granted } = await window.agent.requestPermissions({
    scopes: ['model:prompt', 'browser:activeTab.read'],
    reason: 'Summarize this page'
  });
  if (!granted) throw new Error('Permission denied');

  const { title, text } = await window.agent.browser.activeTab.readability();
  const session = await LanguageModel.create({
    initialPrompts: [{ role: 'system', content: 'Summarize in 2–3 sentences.' }],
  });
  try {
    return await session.prompt(text.slice(0, 10000));
  } finally {
    session.destroy();
  }
}
```

---

## Example: agent task with tool calls

```javascript
async function runTask(taskDescription) {
  // tools allowlists which installed tools the agent may use; with no
  // allowlist, agent.run() offers the model no installed tools at all.
  const { granted } = await window.agent.requestPermissions({
    scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
    tools: ['time-wasm/time.now'],
    reason: 'Run AI task with tools'
  });
  if (!granted) throw new Error('Permission denied');

  let finalOutput = null;
  for await (const event of window.agent.run({
    task: taskDescription,
    maxToolCalls: 5
  })) {
    if (event.type === 'final') finalOutput = event.output;
    if (event.type === 'error') throw new Error(event.error?.message);
  }
  return finalOutput;
}
```

---

## Error handling

Most APIs throw errors with a `code` property. `LanguageModel`, the writing-assistance globals and `document.modelContext` throw `DOMException`s instead (check `err.name`), and `agent.run()` never throws — a failure is an `error` event. Handle the main cases:

```javascript
try {
  await window.agent.requestPermissions({ scopes: ['browser:activeTab.read'] });
  const content = await window.agent.browser.activeTab.readability();
} catch (err) {
  switch (err.code) {
    case 'ERR_FEATURE_DISABLED':
      // User must enable the feature in the extension
      break;
    case 'ERR_PERMISSION_DENIED':
      // User denied, or a required scope was missing and they declined; show fallback or re-request
      break;
    case 'ERR_HARBOR_NOT_FOUND':
      // Harbor extension not installed
      break;
    case 'ERR_TIMEOUT':
      // Request timed out
      break;
    default:
      console.error(err.code, err.message);
  }
}
```

**Common codes:** `ERR_FEATURE_DISABLED`, `ERR_PERMISSION_DENIED`, `ERR_BLOCKED_BY_POLICY`, `ERR_QUARANTINED`, `ERR_TOOL_FAILED`, `ERR_MODEL_FAILED`, `ERR_SESSION_NOT_FOUND`, `ERR_HARBOR_NOT_FOUND`, `ERR_TIMEOUT`, `ERR_INTERNAL`. See [WEB_AGENTS_API.md#error-handling](WEB_AGENTS_API.md#error-handling) for the full list.

---

## Feature flags (extension sidebar)

| Flag | Default | Enables |
|------|---------|--------|
| `textGeneration` | On | `LanguageModel`, and the writing-assistance/translation globals (`Summarizer`, `Writer`, `Rewriter`, `Proofreader`, `Translator`, `LanguageDetector`) |
| `toolAccess` | On | `agent.mcp.register()` (site MCP server registration); `discover()`/`unregister()` need no flag |
| `toolCalling` | On | `agent.run()` |
| `browserInteraction` | Off | `agent.browser.activeTab.*` (click, fill, scroll, screenshot) |
| `browserControl` | Off | `agent.browser.navigate()`, `tabs.*`, `tab.*`, `fetch()` |

If a feature is off, calling it refuses with `ERR_FEATURE_DISABLED` — except `agent.run()`, which yields an `error` event instead of throwing, `LanguageModel`/the writing-assistance globals, which throw a `NotAllowedError` `DOMException`, and `availability()`, which resolves `'unavailable'` rather than rejecting.

---

## BYOC (Bring Your Own Chatbot)

Sites can register an MCP server and, on the person's own agent, open a chat that uses it plus the site's page tools. On Harbor's built-in model, the chat gets no tools.

- **HTML:** `<link rel="mcp-server" href="https://site.example/mcp" title="Site" data-tools="tool1,tool2">` (`rel="mcp"` works too; add `data-transport="sse"` or `"websocket"` if the server doesn't speak streamable HTTP)
- **Discover:** `agent.mcp.discover()`
- **Register:** `agent.mcp.register({ url, name })`
- **Open chat:** `agent.chat.open({ systemPrompt, style })`
- **Unregister:** `agent.mcp.unregister(serverId)`

Both `register()` and `chat.open()` also take a `tools` option, but Harbor ignores it today — it doesn't filter or configure anything. Your server's tools reach the person's agent the same way your page's tools do: no `mcp:tools.*` permission to ask for, a policy check on every call, and Harbor makes the calls itself, so the person's agent never gets your server's URL.

---

## Testing your app

To **test** your Web Agent API app (unit tests with mocks, E2E with the real extension):

- **[Testing your Harbor app](TESTING_YOUR_APP.md)** – step-by-step: generate the harness, run unit tests with the mock, run E2E with Playwright and the Harbor extension.
- **Generate the harness** from the Harbor repo:  
  `node scripts/generate-test-harness.mjs /path/to/your/project`  
  This creates a `harbor-test/` folder with mock, Playwright config, example tests, and types.
- **Or point Cursor at Harbor** and ask for help testing your app; the AI can run the generator or copy the harness into your project.
- Full plan: [THIRD_PARTY_TESTING_PLAN.md](./THIRD_PARTY_TESTING_PLAN.md).

---

## Where to get more

- **This guide on the web:** If you're reading this on the published site, the same doc is at e.g. `https://r.github.io/Harbor/docs/BUILDING_ON_WEB_AGENTS_API.md` — share that link so others can build with AI tools.
- **Full API reference and more examples:** [Harbor docs — Web Agent API](https://github.com/r/harbor/blob/main/docs/WEB_AGENTS_API.md) (or same repo path in your clone).
- **Spec and security:** [Web Agent API spec](https://github.com/r/harbor/tree/main/spec) in Harbor repo.
- **Demos:** Harbor `demo/web-agents/` and `spec/examples/` (e.g. basic-chat, agent-with-tools, page-analyzer).
- **AI-oriented short reference:** Harbor `docs/LLMS.txt` — compact reference for AI coding assistants.

---

This guide is intended to be copied into projects that build on the API; for the canonical source see the Harbor repository.
