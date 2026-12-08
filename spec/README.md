# Web Agent API

**A specification for bringing AI capabilities to the web platform — with the user, not a vendor, in control.**

---

## The Problem (May 2026)

AI is everywhere in the browser now. The list of "AI browsers" that shipped between October 2025 and February 2026 — ChatGPT Atlas, Comet, Dia, Copilot Mode in Edge, Gemini in Chrome — keeps growing. And yet, if you're a website that wants to offer AI features, you still have the same three bad options you had in 2024.

### Option 1: Ask Users for API Keys
```
"Please enter your OpenAI API key to use this feature"
```
- Terrible user experience.
- Users don't know what keys to trust websites with.
- Keys can be leaked or stolen.
- No way to revoke access per-site.

### Option 2: Build Your Own AI Backend
```
Website → Their Server → AI Provider → Back to User
```
- Expensive infrastructure to maintain.
- All user data flows through the website's servers.
- Website becomes responsible for data custody.
- Users have no control over which AI is used.

### Option 3: Embedded Third-Party AI
```
Website embeds a chat widget from an AI company
```
- User data goes to yet another company.
- No integration with user's existing AI preferences.
- Fragmented experience across websites.
- No way to use local/private models.

### Option 4: "Just use the user's AI browser"
```
"Tell your users to install Atlas / Comet / Dia / Edge / Chrome (with Gemini)"
```
- Users have to switch browsers to use your AI feature.
- The AI vendor is fixed — your users can't bring their own model.
- The agent free-roams the DOM, exposing your page (and the user's other tabs) to a documented prompt-injection surface ([Comet → 1Password](https://labs.zenity.io/p/perplexedbrowser-how-attackers-can-weaponize-comet-to-takeover-your-1password-vault), [Atlas omnibox injection](https://blog.trailofbits.com/2026/02/20/using-threat-modeling-and-prompt-injection-to-audit-comet/)).
- You don't get to integrate your own tools (WebMCP partially helps, but only on browsers that implement it).
- Your code path doesn't work in Firefox.

**All four options share a fundamental problem:** either the user loses control over their AI, or the developer does.

The W3C [WebMCP](https://webmachinelearning.github.io/webmcp/) draft (April 2026) and Chrome's [Prompt API](https://developer.chrome.com/docs/ai/built-in-apis) (stable in Chrome 138 extensions, origin trial for web) each solve a slice. WebMCP gives pages a standard way to declare tools an agent can call. The Prompt API gives pages on-device Gemini Nano. Neither defines the consumer side: how an arbitrary website asks for an AI capability, with what permission model, against what user-chosen model, on what browser. **That's what this specification proposes.**

---

## The Vision: AI as a Browser Capability

What if AI worked like other browser capabilities?

| Capability | How It Works Today |
|------------|-------------------|
| **Network** | Websites call `fetch()`, browser handles the connection |
| **Storage** | Websites use `localStorage`, browser manages the data |
| **Location** | Websites request `geolocation`, user grants permission |
| **AI** | ??? |

The Web Agent API proposes that **AI should work the same way**:

```javascript
// Website requests AI capability — developer chooses the integration style
const session = await LanguageModel.create();
const response = await session.prompt("Summarize this article");
```

The developer **chooses** what to build:
- Which tools to integrate (search, files, your own custom tools)
- How much autonomy the AI gets (page-registered tools the agent calls, vs. an autonomous `agent.run()`)
- What page tools to expose via `document.modelContext`

The developer doesn't need to manage:
- API keys or authentication
- Model hosting or infrastructure
- Per-user billing or quotas

The **developer** chooses the architecture. The **user** controls the backend through their browser.

---

## How It Works

### For Users

1. **Install an implementation** (like Harbor)
2. **Configure your AI** (local Ollama, cloud provider, etc.)
3. **Grant permissions** when websites request AI access

The user experience looks like:

```
┌────────────────────────────────────────────────┐
│  example.com wants to:                         │
│                                                │
│  Generate text using AI                        │
│  Use AI with tool calling                      │
│  Use your tools:                               │
│     [x] brave-search/search                    │
│     [x] memory/save                            │
│                                                │
│  "To help you research this topic"             │
│                                                │
│  [ Deny ]  [ Allow for 10 minutes ]  [ Allow without asking ] │
└────────────────────────────────────────────────┘
```

### For Developers

You write against two standard JavaScript APIs. **You** choose the tools and the integration style; the **user** chooses the model or agent that answers. The API gives you the building blocks; every integration decision that's yours to make is yours.

**`LanguageModel`** — Text generation, implementing the [Prompt API](https://webmachinelearning.github.io/prompt-api/). There's no provider or model option: the user picks what answers, in their browser, not your code.
```javascript
// create() asks the user for the model:prompt grant itself, if your site doesn't have it yet
const session = await LanguageModel.create({
  initialPrompts: [{ role: "system", content: "You are a helpful assistant." }],
});
```

**`window.agent`** — Tools and autonomous capabilities. Choose the tools you ask to use, from whatever MCP servers the person has installed.
```javascript
// Choose your tools: request only the scopes you need
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['brave-search/search', 'memory/save'],  // pick exactly which tools
  reason: 'Research assistant needs search access'
});

// Run an autonomous agent — yields typed events.
// (Requires the `toolCalling` feature flag in Harbor's sidebar.)
for await (const event of window.agent.run({
  task: 'Find recent news about AI safety'
})) {
  if (event.type === 'thinking')  console.log(event.content);
  if (event.type === 'tool_call') console.log('→', event.tool, event.args);
  if (event.type === 'final')     console.log('Done:', event.output);
  if (event.type === 'error')     console.error(event.error.code, event.error.message);
}
```

**`document.modelContext`** — Register your own tools (W3C WebMCP). Choose what capabilities your page provides to the AI.
```javascript
await document.modelContext.registerTool({
  name: 'search_products',
  description: 'Search the product catalog',
  execute: async (args) => searchCatalog(args.query),
});
```

Abort the `signal` passed to `registerTool()`'s options to unregister a tool; there's no `navigator.modelContext`, `addTool` or `removeTool`.

### For AI/Tool Providers

The Web Agent API uses **[MCP (Model Context Protocol)](https://modelcontextprotocol.io/)** for tool extensibility. There is no walled garden — any MCP server works, and developers choose which ones to integrate.

```
Developer chooses tools → User installs MCP servers → Browser connects them → Website uses them
```

The MCP ecosystem is open. Pick the servers that fit your use case:
- **Brave Search** — Web search
- **GitHub** — Manage repos, issues, PRs
- **File system** — Read/write local files
- **Memory** — Persistent user memory
- **Database** — Query databases
- **Your own** — Build a custom MCP server for your domain

Developers select which tools their app uses. Users control which tools they allow.

---

## Key Principles

### 1. Developer Choice

Developers are not locked into any tool ecosystem. Which model or agent answers is the user's choice, made in their browser, not the page's:

- **Choose your MCP servers** — Brave Search, GitHub, filesystem, databases, or build your own. Pick the tools that fit your application.
- **Choose your integration style** — Let the LLM drive, with your installed tools, via `agent.run()`, or register page tools via `document.modelContext`. Mix and match.
- **Choose your scope** — Request only the permissions your app needs. Nothing more.

### 2. User Consent Required

Most AI operations require explicit user permission; a few — like `agent.capabilities()`, `document.modelContext`, and `agent.mcp.discover()`/`unregister()` — need none:

| Scope | What It Allows |
|-------|---------------|
| `model:prompt` | Basic text generation |
| `model:tools` | AI with autonomous tool use |
| `mcp:tools.list` | Let your agent see your installed tools |
| `mcp:tools.call` | Let your agent use your installed tools |
| `browser:activeTab.read` | Read page content |

### 3. Origin Isolation

Permissions are scoped per-origin. `example.com` permissions don't affect `other.com`.

### 4. Local-First Privacy

Users can run entirely local AI (Ollama, llamafile) — data never leaves their machine.

### 5. Implements the Prompt API

Text generation isn't a Harbor-specific surface that merely resembles the [Prompt API](https://webmachinelearning.github.io/prompt-api/) — `LanguageModel` **is** the Prompt API, as Harbor implements it:

```javascript
// Same code works against Harbor and against any browser that ships LanguageModel natively
const session = await LanguageModel.create({
  initialPrompts: [{ role: "system", content: "Be helpful." }],
});
```

### 6. Extensible via MCP

Any MCP server can be connected. The ecosystem is open — not gated by an app store or approval process.

---

## What You Can Build

### AI-Enhanced Web Apps
```javascript
// Writing assistant
const session = await LanguageModel.create();
const improved = await session.prompt(`Improve: ${selectedText}`);
```

### Research Agents
```javascript
// Agent that can search and synthesize
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['brave-search/search'],
  reason: 'Research assistant needs search access'
});

for await (const event of window.agent.run({
  task: 'Research quantum computing breakthroughs in 2025',
  maxToolCalls: 10
})) {
  // Streams tool calls and final answer
  if (event.type === 'error') console.error(event.error.code, event.error.message);
}
```

### Page Summarizers
```javascript
// Summarize current tab
const page = await window.agent.browser.activeTab.readability();
const summary = await session.prompt(`Summarize: ${page.text}`);
```

### Bring Your Own Chatbot
```javascript
// Website provides tools, user brings their AI
await window.agent.mcp.register({
  url: 'https://shop.example/mcp',
  name: 'Acme Shop',
});
await window.agent.chat.open();  // Opens user's AI chatbot
```

(`register()` also takes a `tools` option, but Harbor ignores it today — the server's real tool list is what reaches the agent.)

---

## Specification Documents

| Document | Description |
|----------|-------------|
| **[Full Explainer](explainer.md)** | Complete specification with Web IDL |
| **[Security & Privacy](security-privacy.md)** | Threat model and mitigations |
| **[Examples](examples/)** | Working code examples |
| **[Conformance](conformance/)** | Checks which parts of the contract a host (Harbor, Skink, …) keeps, with a test site and a scripted model |

---

## Implementations

| Implementation | Platform | Status |
|----------------|----------|--------|
| **[Harbor](../)** | Firefox, Chrome; also built and loaded locally on Safari as a proof it runs on WebKit, not distributed there | Working implementation. See [conformance results](conformance/#results). |
| **[Skink](https://github.com/samuelcole/goose/tree/skink)** | Desktop app (built on goose) | WebMCP and site MCP servers; `window.agent` not yet. `LanguageModel` is available already, from Chromium, not from Skink itself. See [conformance results](conformance/#results). |

---

## Relationship to Other Proposals

### Chrome Built-in AI / Prompt API

Chrome is building AI capabilities directly into the browser. The Web Agent API:
- Implements the Prompt API's `LanguageModel` directly for text generation
- Extends it with tools and agent capabilities via `window.agent`
- Works as a polyfill until native support exists everywhere. Where the browser has its own `LanguageModel` (Chrome), Harbor leaves it alone unless the person chose a different backend in Harbor
- Can use Chrome's on-device model as one of the person's backends

### Model Context Protocol (MCP)

MCP is the protocol for tool extensibility. The Web Agent API uses MCP to:
- Connect to tool servers (file system, GitHub, search, etc.)
- Provide a standardized way to extend AI capabilities
- Enable an open ecosystem of tools

### Agent-to-company protocols

Protocols such as [A2A](https://a2a-protocol.org) and the [Personal Agent Protocol](https://personalagentprotocol.org) define how an agent reaches a company: discovery, sign-in, APIs and conversations. The Web Agent API covers a different direction: how a company's web page and the person's agent talk once the page is open, wherever it's rendered. The two are complementary.

---

## FAQ

### Why not just use the Chrome Prompt API?

Chrome's Prompt API is great for basic text generation. The Web Agent API implements it (`LanguageModel`) and extends it with:
- Tool calling via MCP
- Autonomous agent tasks
- Works in Firefox and other browsers, not just Chrome

### Why not just call AI APIs directly from JavaScript?

You could, but then:
- Every user needs API keys
- Every website manages its own AI infrastructure
- No unified permission model
- No way to use local/private models
- Fragmented experience

### What about security?

See [Security & Privacy](security-privacy.md) for the full threat model. Key protections:
- Most operations require user consent (a few, like discovering or unregistering a site's declared MCP server, need none)
- Permissions are scoped per-origin
- Tool access is granular (users can allow specific tools)
- `agent.run()` caps tool calls per run (`maxToolCalls`), and the number of agents a site can keep busy at once is capped — there's no general per-origin rate limiter

### Can websites see my AI responses?

Websites receive the AI's responses (they made the request), but:
- They don't see your API keys or configuration
- They can't access other websites' permissions
- You control which AI backend is used
- Local models mean data never leaves your machine

---

## Get Started

**Try it:** [Install Harbor](../) and run the demos

**Build with it:** [Developer Guide](../docs/DEVELOPER_GUIDE.md)

**Read the spec:** [Full Explainer](explainer.md)

**Using an AI coding assistant?** Point it to [docs/LLMS.txt](../docs/LLMS.txt) — a compact reference designed for AI tools to quickly build with the API.

---

*This specification is a draft proposal. Feedback welcome via [GitHub Issues](https://github.com/r/harbor/issues).*
