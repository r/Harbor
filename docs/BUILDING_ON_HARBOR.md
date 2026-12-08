# Building On Harbor

**Concrete patterns for the things people are most likely to build on top of the Web Agent API.**

This is the practical companion to [`AGENTIC_BROWSER_ROADMAP.md`](./AGENTIC_BROWSER_ROADMAP.md). The roadmap describes what's missing; this doc tells you how to build the thing today, with what's there.

If you're just looking for the API reference, read [`WEB_AGENTS_API.md`](./WEB_AGENTS_API.md). If you're orienting on the broader pitch, read [`POSITIONING.md`](./POSITIONING.md).

---

## Quick map: what to read for what you're building

| If you're building… | Start with | Then read |
|---|---|---|
| An AI feature inside a single web app | `WEB_AGENTS_API.md` § *LanguageModel* and § *Tools* | `BUILDING_ON_WEB_AGENTS_API.md` |
| A site-specific assistant ("BYOC") | `WEB_AGENTS_API.md` § *MCP* and § *Chat* | `demo/web-agents/bring-your-chatbot/` |
| An autonomous agent that uses tools | `WEB_AGENTS_API.md` § *Autonomous Agent* and § *Sessions* | `demo/web-agents/getting-started/` |
| A page that can drive itself or a spawned tab | `WEB_AGENTS_API.md` § *Browser APIs* | `demo/web-agent-control/` |
| A background "Hermes-style" assistant | This doc, § *Hermes pattern* | `AGENTIC_BROWSER_ROADMAP.md` Phase C |
| An agentic browser product | This doc, § *Agentic browser pattern* | `AGENTIC_BROWSER_ROADMAP.md` Phase D |
| A non-browser local AI app | This doc, § *Non-browser consumers* | `bridge-rs/` |

---

## What Harbor gives you, in five lines

1. A **page-facing API** that brokers AI to any website: `LanguageModel`, `window.agent`, `document.modelContext`. The page never sees your keys.
2. A **layered permission system** (see [`PERMISSIONS.md`](./PERMISSIONS.md)) — typed actions, declarative policy rules, information-flow labels, watchdog containment, and an audit log every decision lands in. Per-origin grants and per-tool allowlists still exist; they're now Tier 8 of the engine ladder.
3. A **broker** (the Harbor extension + Rust bridge) that holds your provider configs, hosts MCP servers, and routes calls.
4. **A hand-off to the person's own agent** (`agent.run()`), which carries the person's authority and can reach other sites and tools on its own.
5. A **trust ladder**: same-tab → spawn-and-control → (proposed) extension-driver. Each tier requires explicit user opt-in.

Everything else is a composition of those primitives.

---

## Pattern 1 — Hermes: an always-on personal assistant

> A persistent agent that watches the user's browsing, reacts to triggers, and surfaces actions in the Harbor sidebar.

### What you can build today (page-bound prototype)

The shortest working sketch: a tab the user keeps open in the background, running its own loop against MCP tools with `agent.run()`.

```javascript
// hermes.html — kept open as a pinned tab
await window.agent.requestPermissions({
  scopes: [
    'model:prompt', 'model:tools',
    'mcp:tools.list', 'mcp:tools.call',
    'browser:activeTab.read'
  ],
  // The installed tools the agent may use for this site
  tools: ['memory/save', 'memory/search', 'brave-search/search'],
  reason: 'Hermes needs to act on your behalf'
});

// Use a long-lived session for memory (LLM access only; sessions carry
// no tool capability — agent.run() below reaches the installed tools)
const session = await window.agent.sessions.create({
  name: 'Hermes',
  capabilities: {
    llm: { provider: 'ollama' },
  },
  limits: { ttlMinutes: 30 }
});

let answer = '';
for await (const ev of window.agent.run({
  task: 'What did I look at this morning that mentioned the new chip launch?',
  maxToolCalls: 20,
})) {
  if (ev.type === 'final') answer = ev.output;
  if (ev.type === 'error') console.error(ev.error.code, ev.error.message);
}
await session.terminate();
```

### What this prototype can't do (and the limits to know about)

- **The Hermes tab must stay open.** Close it, the loop stops.
- **No system-level wake-on-event.** Hermes can't react to scheduled time, tab navigation, or external triggers.
- **It can't take tasks from other pages.** A website can't register as a reachable agent or call another site's. Work that spans sites goes through the person's own agent, with `agent.run()`.
- **No persistent memory.** The MCP `memory/` server is per-server; Hermes itself has no Harbor-managed long-term store today.

### To build the real Hermes, we need (Phase C of the roadmap):

1. **An extension-side agent runtime** that runs in the Harbor service worker, not a tab.
2. **An event bus**: `onTabUpdated`, `onSchedule`, `onCustomEvent`.
3. **Per-agent persistent memory** with retention policy.
4. **A trust contract UI** in the Harbor sidebar so the user can see what Hermes has done and revoke.

These are real engineering. Build the page-bound prototype today; lift it into the extension when Phase C lands. The page-bound API and the extension-side API will share `agent.sessions` shape, so the prompt/tool/memory code carries over.

---

## Pattern 2 — Agentic browser: a Comet/Atlas-style product on Harbor

> A separate extension (or a privileged page) that drives the user's tabs on their behalf, with the user watching, using whichever model the user has configured in Harbor.

### What you can build today

Two viable shapes, depending on how much trust you want from the user.

#### 2a. A "spawn-and-control" agent browser (works today)

Build a single-page app at `agentbrowser.example`. The page spawns the tabs it needs to drive, controls them, and reports back.

```javascript
// requires browserControl + browserInteraction flags ON
await window.agent.requestPermissions({
  scopes: [
    'model:prompt', 'model:tools',
    'mcp:tools.list', 'mcp:tools.call',
    'browser:tabs.read', 'browser:tabs.create',
    'browser:activeTab.interact', 'browser:activeTab.screenshot',
    'web:fetch'
  ],
  reason: 'Agent browser drives tabs to complete tasks for you'
});

// Spawn the target site as our owned tab
// Open a page on our own origin; tabs on other origins can't be read.
const tab = await window.agent.browser.tabs.create({
  url: `${location.origin}/search`,
  active: true
});
await window.agent.browser.tab.waitForLoad(tab.id);

// Read its DOM. Allowed because we opened it and it's on our own origin;
// a tab we opened on another origin can't be read.
const { html } = await window.agent.browser.tab.getHtml(tab.id, 'main');

// Plan with the user's model
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You drive web flights search. Output a list of {ref, action, value} steps.' }],
});
const plan = await session.prompt(`HTML:\n${html}\n\nTask: PDX → SFO Friday after 5pm`);

// Execute the plan in the spawned tab using ref handles from getElements()
// (The agentbrowser app is the active tab when it issues these calls; the
// spawned tab is driven via the spawned-tab APIs.)
session.destroy();
```

This works **right now**, with no Harbor changes. The price: every site you want to drive must be opened by your agent-browser app.

#### 2b. A privileged "active-tab driver" extension (proposed — Phase D)

What you actually want is to drive whatever tab the user is reading, the way Atlas/Comet do. That requires a third trust tier — an extension Harbor explicitly recognizes as the user's designated agent.

The shape we want:

```javascript
// Inside the agent-browser extension's own background script
import { harborDriver } from '@harbor/driver';   // a future package

await harborDriver.requestElevation({
  productName: 'Acme Agent Browser',
  reason: 'Drive any tab while you watch'
});

// While elevated, can act on any tab the user is viewing
const tab = await harborDriver.activeTab.get();
const shot = await harborDriver.activeTab.captureForVision();
const plan = await harborDriver.session.runStep({
  prompt: 'Click the cheapest non-stop after 5pm',
  context: shot
});
```

This is **not built**. The roadmap Phase D describes the missing pieces:

- A new trust tier with an explicit elevation UI in the Harbor sidebar (one-time grant, persistent indicator while active).
- A `harbor.driver.*` extension-to-extension API surface, separate from the page-facing `window.agent.*`.
- A vision-fused `captureForVision()` (Phase B).

If you want to ship an agent browser today, do 2a as the demo, and lobby for Phase D to ship 2b.

### One thing to know before building either

- **Vision-fused capture**: today `screenshot()` and `getElements()` are separate, with no shared coordinate space. For computer-use models this is a nuisance. Phase B fixes it.

---

## Pattern 3 — A site-specific assistant (BYOC, ships today)

See `demo/web-agents/bring-your-chatbot/` for the working example. Messages sent from the chat are the page's prompts, so the site needs `model:prompt` as well as `chat:open`. What tools the chat has depends on who answers. On the person's own agent, it gets the site's page tools and the servers the site registered, the same as `agent.run()`. On Harbor's built-in model, it has no tools. The `tools` option of `mcp.register()` and `chat.open()` is accepted but ignored.

```javascript
// On shop.example
await window.agent.requestPermissions({
  scopes: ['mcp:servers.register', 'chat:open', 'model:prompt'],
  reason: 'Connect our shop tools to your assistant'
});

const reg = await window.agent.mcp.register({
  url: 'https://shop.example/mcp',
  name: 'Acme Shop',
  description: 'Search products, manage cart'
});

document.getElementById('ask').onclick = () =>
  window.agent.chat.open({
    systemPrompt: 'You help users shop on Acme.',
    style: { theme: 'auto', accentColor: '#ff9900' }
  });
```

---

## Pattern 4 — Work that spans sites

A site doesn't orchestrate other sites itself. It hands the task to the person's own agent, which already has the person's authority and context, with `agent.run()`.

```javascript
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['brave-search/search'],
  reason: 'Research this topic using your other tools'
});

for await (const ev of window.agent.run({ task: 'Research AI safety in 2026 and write a short summary' })) {
  if (ev.type === 'final') console.log(ev.output);
  if (ev.type === 'error') console.error(ev.error.code, ev.error.message);
}
```

The agent decides how to get there: its own tools, memory, and whatever other sites it reaches outside this page.

---

## Pattern 5 — A non-browser local AI app

> A Node script, a desktop app, a CLI that wants to talk to the user's local LLM through Harbor instead of reimplementing provider/key/tool routing.

### What ships today

`bridge-rs` is a working local broker. It speaks length-prefixed JSON over native messaging to the Harbor extension. It connects to LLM providers, runs JS MCP servers sandboxed in its own QuickJS engine (not as `npx`/`uvx`/Docker subprocesses — there's no native/stdio MCP client), and manages OAuth.

### What's missing

A documented, stable **local socket / WebSocket / HTTP** surface so non-extension clients can connect. Native messaging is browser-extension-only. The bridge does have an HTTP/WebSocket mode today (`harbor-bridge --http-server`, used by the Safari build) and a Unix socket (`~/.harbor/agent.sock`, used by `AGENT_REACHES_TABS.md`'s outside-agent path) — but neither is a stable, documented surface for third-party clients to build on; treat them as internal until that changes. The HTTP mode in particular accepts requests from any web origin, so run it only while you need it, not while browsing untrusted sites.

### What we want (Phase E)

```js
// future @harbor/client package
import { harbor } from '@harbor/client';

await harbor.pair();   // one-time UI handshake in the Harbor sidebar
const session = await harbor.LanguageModel.create();
const out = await session.prompt('Hello');
```

The shape mirrors the page-facing API where possible, so code ports between contexts.

---

## Composing patterns

Real products mix these. Examples:

- **Hermes + agentic browser**: Hermes is the always-on assistant; when the user asks it to do something that needs to drive a tab, it delegates to the agent-browser extension (Phase D extension-to-extension contract).
- **BYOC + the person's own agent**: a shopping site registers its MCP server (BYOC), then hands a shopper's task to the person's agent with `agent.run()`. That run can use the shop's tools, because a site's tools reach the agent work the site itself starts.
- **Site-specific assistant + spawned-tab driver**: an assistant that lives on `bank.example` and, with permission, opens and drives a transfer page on `bank.example/transfer` to complete a multi-step task.

---

## What to push back on if you're building

- **"Just give me cross-origin DOM access."** No. The same-tab and spawn-and-control models are deliberate. The escape hatch is Phase D (designated extension-driver), not loosening the page model.
- **"Just put my keys in Harbor and let my page use them."** Permissions are per-origin. If you want a key only your site uses, the user adds it to Harbor and grants your origin `model:prompt`. The key never leaves the bridge.
- **"Make `agent.run` accept any tool list."** It doesn't today — `agent.run()` takes `{ task, maxToolCalls, systemPrompt }` and always offers every tool the origin was granted, plus the site's own; a page can't narrow that list for a single run.
- **"Why can't my page register a background agent?"** Because then any page could install a persistent process on the user's behalf. Background agents are an extension-side concept, with extension-grade trust.

---

## Where to file feedback

If your use case maps to one of these patterns and you're hitting a missing primitive, open an issue with the pattern name and the specific call you wished worked. That's how the roadmap moves.

- [GitHub issues](https://github.com/r/harbor/issues)
- For spec-shaped feedback: see `spec/explainer.md` and `spec/security-privacy.md`.
