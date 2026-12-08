# Conformance: what a host offers sites

Harbor implements the APIs that let a website work with the person's own agent: the Prompt API, WebMCP, and the experimental `window.agent`. Several hosts can offer them: Harbor's extension in a browser, an agent app such as Skink (built on goose), or a browser built around an agent. A site written once should offer its tools to the person's agent in any of them. These checks say which parts of that contract a host keeps today.

They complement the rest of `spec/`. The [explainer](../explainer.md) says what the APIs are, [`spec/testing/`](../testing/) helps a site test itself against Harbor, and this folder tests hosts against the sites.

## How it works

- **The site** (`site/`): small pages, each exercising one thing a site can do, two MCP servers on the site's own origin, and an agent guide. No dependencies.
- **The scripted model** (`model.mjs`): an OpenAI-compatible chat completions server that plays the model for the agent. It sees exactly the tools the agent is offered, calls them in the order a case says, and judges the answers. The agent is real; only the model's choices are scripted. A run checks what the host gives the agent, not what a model makes of it, and makes no paid API calls.
- **The cases** (`cases.mjs`): written once for every host.
- **A host runner** (`hosts/<host>.mjs`): starts the host with throwaway data and the scripted model, and maps "open a page", "a page's tool" and "the site server's tool" to the names that host gives its agent. It plays the person too: when the host asks whether the agent may open the site, it says yes.

Each case ends **passed**, **failed**, or **unsupported**. Unsupported means the host never offered a feature the case depends on. That's a gap in what the host offers, not a bug in it.

## The cases

| Case | Checks |
| --- | --- |
| `webmcp-call` | A page registers a tool with WebMCP's `document.modelContext.registerTool`; the agent sees it and calls it. |
| `webmcp-error` | A page tool that throws: its message reaches the agent. |
| `webmcp-remove` | A tool registered with an `AbortSignal` stops being offered once the page aborts it. |
| `navigation` | Going to another page drops the first page's tools and offers the new page's. |
| `site-server-link` | A page names its site's MCP server with `<link rel="mcp-server">`; the agent can call that server's tool. |
| `site-server-script` | A page registers its site's MCP server with `window.agent.mcp.register()`; the agent can call it. |
| `agent-guide` | The site's `/.well-known/agent-guide.json` (the WebMCP site-guide proposal, webmachinelearning/webmcp#340) reaches the agent. |
| `page-apis` | Not judged: which agent-related APIs a page can see, including any that reach outside the page's own document (`window.agent.browser`, tabs). A site shouldn't control anything outside its document, so a host offering those shows it here. A browser's own APIs count too: Skink's `LanguageModel`, for one, is Chromium's built-in Prompt API, not something Skink adds. |

Page tools return plain strings, the most neutral WebMCP answer. Every tool declares `readOnlyHint`, so hosts that ask before acting tools don't stop the run; whether a host honors annotations isn't checked here, since the agent's model never sees them.

## Running it

The harness checks itself: `node --test spec/conformance/test/harness.test.mjs` (pass the file; Node 24 doesn't take the directory).

### Skink

Skink is the `skink` branch of [samuelcole/goose](https://github.com/samuelcole/goose). In a Skink checkout, run `cd ui && pnpm install && pnpm --filter @aaif/goose-acp-client run build` once. Then, from this repo's root:

```sh
GOOSE_BINARY=/path/to/goose node spec/conformance/hosts/skink.mjs --skink /path/to/skink --out report.json
```

- `GOOSE_BINARY` is required: a fresh checkout has no goose build, and a stock goose release works.
- `--only webmcp-call,navigation` runs some cases. `--keep` keeps the temp directory and the app's log.
- Every data directory is temporary: goose's `GOOSE_PATH_ROOT` and `XDG_CONFIG_HOME`, and Electron's `--user-data-dir`. Ports are picked free. A run takes about two minutes and exits non-zero if any case failed.
- It starts one app from the Skink checkout; don't run it while another app runs from the same checkout.

### Harbor

Not yet. Harbor's runner will drive Firefox with the extension, its ACP backend set to goose, and goose's provider pointed at the scripted model.

## Results

### Skink

Runs on 2026-12-08 UTC against Skink at `6ac6af5b7`, stock goose 1.61.1:

| Case | Skink |
| --- | --- |
| `webmcp-call` | failed in one of the two runs that check where an open landed: the first page opened in the freshly started app was reported to the agent as `about:blank` (a Skink bug, filed). Passed otherwise. |
| `webmcp-error`, `webmcp-remove`, `navigation` | passed |
| `site-server-link` | passed |
| `site-server-script` | unsupported: Skink has no `window.agent` yet |
| `agent-guide` | passed |

Page APIs: `document.modelContext.registerTool` and `navigator.modelContext` yes; `window.agent` (and its `mcp.register`, `run`, `chat.open`, `browser`, tabs) no; `LanguageModel` yes, from Chromium; `window.ai` no. The report looks for `window.ai` only to show whether a host still exposes that legacy surface, which Harbor removed; it isn't part of the contract.

## Adding a host

Write `hosts/<host>.mjs`: start the host with the scripted model as its agent's model provider (for goose: `GOOSE_PROVIDER: openai`, `OPENAI_HOST: <model url>`), give the model an adapter with `find(tools, step)`, `openArgs(url)` and `opened(text, url)` (did the open tool really reach the page?), answer the host's consent prompts, and run `CASES`. Every message the runner sends for a case must carry `caseTag(id)` from `model.mjs`; the model ignores requests without the current case's tag.
