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
| `navigation` | A page that goes to another page on its site, in the same tab or pane, drops its tools; the new page's are offered. |
| `site-server-link` | A page names its site's MCP server with `<link rel="mcp-server">`; the agent can call that server's tool. |
| `site-server-script` | A page registers its site's MCP server with `window.agent.mcp.register()`; the agent can call it. |
| `agent-guide` | The site's `/.well-known/agent-guide.json` (the WebMCP site-guide proposal, webmachinelearning/webmcp#340) reaches the agent. |
| `agent-capabilities` | `window.agent.capabilities()` reports `apiVersion`, `features` and a `scopes` list that includes `model:prompt`. |
| `agent-permissions` | A malformed `requestPermissions()` rejects with `TypeError`. A request for `model:prompt` resolves granted once the person (the runner) allows it, and `permissions.list()` then shows the grant for the page's origin. |
| `prompt-api` | A page prompts through the Prompt API's `LanguageModel`: `availability()` answers `available`, and a nonce the page sends with `prompt()`, then with `promptStreaming()`, comes back from the scripted model. The runner grants `model:prompt` where the host asks. A `LanguageModel` the agent's model doesn't answer, such as one a browser ships, fails. |
| `page-apis` | Not judged: which agent-related APIs a page can see, including any that reach outside the page's own document (`window.agent.browser`, tabs). A site shouldn't control anything outside its document, so a host offering those shows it here. A browser's own APIs count too: a `LanguageModel` a browser ships shows here even when the agent's model doesn't answer it (`prompt-api` checks that). |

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

Harbor's runner drives Firefox with Harbor in a temporary profile, and real goose with the scripted model as its provider. goose can reach Harbor two ways, and each result says which one it was measured on:

- **`--path outside`** (the default): goose runs outside the browser, as a person's own agent does, with Harbor's `harbor-mcp` as one of its MCP servers. It opens each case's page with `open_page`, and reaches the page's tools with `list_page_tools` and `call_page_tool` ([docs/AGENT_REACHES_TABS.md](../../docs/AGENT_REACHES_TABS.md)).
- **`--path acp`**: goose as Harbor's ACP backend, the agent picked in Harbor's sidebar. The runner opens each case's page and starts `window.agent.run()` in it, once per turn, so a case's open step is the page the run starts in. Harbor starts goose and gives it what the site offers as one MCP server. Each `agent.run()` is its own agent session, so on this path a removed tool or a navigation is seen by the next run started in the page, not by a session that stays open across it as on `--path outside`.

You need Firefox, goose and Node, and neither Skink nor an installed Harbor. Build the extension and the bridge, and install `tests/e2e`'s dependencies (the runner borrows web-ext and the ACP SDK from them). Then, from this repo's root:

```sh
npm run build
cargo build --release --manifest-path bridge-rs/Cargo.toml
(cd tests/e2e && npm ci)
node spec/conformance/hosts/harbor.mjs --out report.json
node spec/conformance/hosts/harbor.mjs --path acp --out report-acp.json
```

- goose is `goose` on your `PATH`, or `--goose /path/to/goose`. harbor-mcp is found in `bridge-rs/target/`, or pass `--harbor-mcp /path/to/harbor-mcp`.
- The runner turns on "Let your agent open and use pages" in the test profile's sidebar, as the person would.
- Harbor's own model is the scripted one too. The bridge gets a temporary `llm.json` (`HARBOR_LLM_CONFIG`) whose only model is the scripted model, so a page's `LanguageModel` gets the same answers on every machine, whatever models it has (Apple's on-device model, say), and your own Harbor settings are never read.
- Nothing goes in your `~/.harbor`: the bridge's agent socket (`HARBOR_AGENT_SOCKET`) and its data directory (`HARBOR_DATA_DIR`: ACP working directories, OAuth tokens) are temporary, as are goose's data directories.
- On both paths the run grants Harbor's permission prompts for `model:prompt`, `model:tools` and `mcp:servers.register`, as the person would. A prompt for any other scope is left unanswered and fails the run.
- `--path acp` gives the bridge a temporary `acp.json` naming only goose (`HARBOR_ACP_CONFIG`), never yours.
- Those overrides need this checkout's bridge, so on both paths the bridge registration points at a wrapper for `bridge-rs/target/release/harbor-bridge` (or `--bridge`) for the run. A machine without Harbor installed gets a registration for the run and none after. It's shared by every Firefox on the machine, so don't start another Firefox with Harbor during a run. It's restored byte for byte when the run ends, even on Ctrl-C, and the next run repairs one killed outright. One run at a time.
- A run takes about two minutes and exits non-zero if any case failed. `--only` and `--keep` work as for Skink.

## Results

### Harbor

Runs on 2026-12-08 UTC, stock goose 1.61.1, Firefox in a temporary profile, with Harbor's extension and bridge at `0479aa7f` on both paths, whose own model is the scripted one.

| Case | Harbor (outside) | Harbor (acp) |
| --- | --- | --- |
| `webmcp-call`, `webmcp-error`, `webmcp-remove`, `navigation` | passed | passed |
| `site-server-link` | unsupported | unsupported |
| `site-server-script` | unsupported | passed |
| `agent-guide` | unsupported | unsupported |
| `agent-capabilities`, `agent-permissions` | passed | passed |
| `prompt-api` | passed | passed |

- **outside:** harbor-mcp gives an agent outside the browser a page's own tools, not the site's MCP servers.
- **acp:** a server the page registers with `agent.mcp.register()` reaches the agent once the person allows it. A `<link rel="mcp-server">` alone doesn't: `agent.mcp.discover()` reports the page's links back to the page, and the page registers what it wants the agent to have.
- **Both:** Harbor doesn't read `/.well-known/agent-guide.json`.
- **`prompt-api`** was run later, at `b33b52a5`, with the same extension and bridge. On `acp` the page's prompt reaches the scripted model through goose, Harbor's backend. On `outside` goose isn't Harbor's backend, so it's answered by Harbor's own model, which the run sets to the scripted one: the pass shows Harbor's `LanguageModel` works, not that the page reached goose. `create()` asks for `model:prompt` itself, and the runner grants it.
- **`agent-capabilities` and `agent-permissions`:** on `acp`, the page's request for `model:prompt` needs no prompt: the runner has already granted it to start `agent.run()`.

Page APIs: `document.modelContext.registerTool`, `window.agent` (with `mcp.register`, `run` and `chat.open`) and `LanguageModel` yes; `navigator.modelContext` and `window.ai` no, both removed. `window.agent.browser` and its tabs are defined, and reach outside the page's document: Harbor keeps them as an experimental stopgap: the sidebar's Browser Interaction and Browser Control settings are off by default, and Harbor refuses the calls while they're off. The report only sees that they exist.

### Skink

Runs on 2026-12-08 UTC, stock goose 1.61.1. Every case at Skink `7308e46ab`, which added `window.agent.mcp.register()`; the `webmcp-call` note is from an earlier run at `6ac6af5b7`:

| Case | Skink |
| --- | --- |
| `webmcp-call` | passed. In one of two earlier runs, the first page opened in a freshly started app was reported to the agent as `about:blank` (a Skink bug, filed). |
| `webmcp-error`, `webmcp-remove`, `navigation` | passed |
| `site-server-link` | passed |
| `site-server-script` | passed. Skink attaches the server only with the site's site-access grant, which also answers `mcp:servers.register`; the server must be on the page's exact origin, so unlike Harbor a loopback page can't register a loopback server on another port or host name (`localhost` from `127.0.0.1`, say). |
| `agent-guide` | passed |
| `agent-capabilities`, `agent-permissions` | passed. The runner answers Skink's "use your agent" prompt with **This session**. |
| `prompt-api` | passed at `efd97ab4a`, the change that answers `LanguageModel` with the person's own model, run with goose built from that change (it adds a one-shot completion method). `create()` asks for `model:prompt` with the "use your agent" prompt. Failed before it, at `16ae7f003`: Chromium's `LanguageModel` answered `availability()` with `unavailable`. |

Page APIs: `document.modelContext.registerTool`, `navigator.modelContext` and `window.agent` yes; `window.agent.mcp.register` yes; `run` and `chat.open` no, not yet; `window.agent.browser` and tabs no, by design: Skink gives a site no reach outside its own document. `LanguageModel` yes: Chromium's before `efd97ab4a`, Skink's own from it; `window.ai` no. The report looks for `window.ai` only to show whether a host still exposes that legacy surface, which Harbor removed; it isn't part of the contract.

## Adding a host

Write `hosts/<host>.mjs`: start the host with the scripted model as its agent's model provider (for goose: `GOOSE_PROVIDER: openai`, `OPENAI_HOST: <model url>`), give the model an adapter with `find(tools, step)`, `openArgs(url)` and `opened(text, url)` (did the open tool really reach the page? `samePage()` in `model.mjs` helps), answer the host's consent prompts, and run `CASES`.

If a page's tools aren't tools of their own, but sit behind one tool that lists them and another that calls them (as with Harbor's harbor-mcp), give the adapter `pages` too: `handleIn(openText)` (the page handle the open returned), `listArgs(page)`, `toolsIn(listText)` (the tool names, or `null` if the answer isn't a list yet) and `callArgs(page, tool, input)`, and have `find` answer `{ list: true }` and `{ call: true }` with those two tools' names. `hosts/harbor.mjs` is the example. Every message the runner sends for a case must carry `caseTag(id)` from `model.mjs`; the model ignores requests without the current case's tag.
