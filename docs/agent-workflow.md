# Agentic coding workflow

**start → orchestrate → finalize → human-approved merge.** These are procedures, not agents. They work in one terminal or with parallel workers. Finalize stops at a PR; only the maintainer authorizes a merge. **pre-close** is termination cleanup, and it runs only when the user asks to end the session.

| Skill | Outcome |
| --- | --- |
| [start](../.agents/skills/start/SKILL.md) | One ready HBR issue, a recorded claim, an isolated worktree, a scope ledger |
| [orchestrate](../.agents/skills/orchestrate/SKILL.md) | Thin units built red→green and integrated on the feature branch |
| [finalize](../.agents/skills/finalize/SKILL.md) | A reviewed, verified change with exact-head evidence and a PR awaiting the maintainer |
| [merge](../.agents/skills/merge/SKILL.md) | The approved PR landed and reconciled |
| [pre-close](../.agents/skills/pre-close/SKILL.md) | Work preserved, claims released, owned resources stopped |

The rules are stated here once, and the skills point back to them. Worker roles are in [roles](../.agents/roles/README.md), and their harness bindings are in [harness-agents](harness-agents.md). Human-facing contribution rules are in [CONTRIBUTING](../CONTRIBUTING.md). This workflow follows them.

"The maintainer" means Harbor's current lead maintainer.

## Portable execution

Use a skill by name if your harness discovers it. Otherwise read its `SKILL.md`. No particular vendor, model, MCP server, hook or background-task API is required. Without workers, run the same passes serially and call the review a self-review. Tooling changes the mechanism, never the evidence bar.

Linear is team **Harbor / HBR**, in an internal workspace. Read summaries first, and read full issues only for the few you might take. Paginate before claiming you saw a whole queue. If Linear is down, prepare locally and say that no remote claim exists.

**Without Linear access** (outside contributors and their agents): skip the claim and the Linear steps. Use a GitHub issue, or the PR description, as the ledger. Everything else applies.

## Ownership

The states mean exactly this:

| State | Meaning |
| --- | --- |
| **Todo / Backlog** | Nobody holds it. Backlog also records blocked or deferred work, with its remaining condition. |
| **In Progress** | A live session is working on it right now. |
| **In Review** | A PR is up and waiting for the maintainer. The coordinator still owns it. |
| **Done** | The required outcome is merged to `main` and evidenced. If the change touches the GitHub Pages site, the deploy has also succeeded. |

A **claim** is a Linear comment in this exact shape. Post it immediately before work begins, after a fresh reread of the status:

```text
claim <harness>/<session-id> <ISO-8601 time> <absolute worktree> <branch>
```

`<session-id>` is the most specific live ID that the harness gives one agent. In Rex that is the session plus the pane, `rex:<REX_SESSION uuid>/<REX_BLOCK uuid>`. Every pane in a Rex session shares the session ID, so a claim that names only the session can't tell agents in neighbouring panes apart.

The newest claim comment is the owner. Competing ownership means stop and ask. A claim with no commit or comment for 24 hours is abandoned: post a new claim noting the takeover, and continue from the preserved branch. Under 24 hours, it's a question for the maintainer, not permission.

An In Review ticket with a live coordinator can't be resumed by another session. A Backlog ticket with a ready PR can: resume that branch and PR, never rebuild them. At every pause, handoff or end, set your ticket to the state that's true.

Reconcile only this session's claims, unless the maintainer asks for board-wide cleanup.

## The Harbor bar

This workflow sits under [AGENTS.md](../AGENTS.md), [ARCHITECTURE.md](../ARCHITECTURE.md) and the area docs. Route reading by area:

| Change area | Read |
| --- | --- |
| Any change | `AGENTS.md`, `ARCHITECTURE.md`, `CONTRIBUTING.md` |
| Page-facing API (`LanguageModel`, `window.agent`, `document.modelContext`) | `docs/WEB_AGENTS_API.md`, `spec/` |
| Permissions and policy | `docs/PERMISSIONS.md`, `spec/security-privacy.md` |
| Native bridge, LLM providers | `bridge-rs/`, `docs/DEVELOPER_GUIDE.md` |
| MCP host and servers | `docs/MCP_HOST.md`, `docs/MCP_MANIFEST_SPEC.md`, `docs/MCP_WASM_MANIFEST_SPEC.md`, `docs/JS_MCP_SERVER_SPEC.md` |
| Sessions | `docs/SESSIONS_GUIDE.md` |
| OAuth and secrets | `docs/OAUTH_GUIDE.md`, `docs/NON_OAUTH_SECRETS_AND_LOGIN_PLAN.md` |
| External framing, the site | `docs/POSITIONING.md` first, then `whitepaper/` |
| Demos | `demo/README.md` (there are two chat POC copies; change both or say why not) |
| Testing harness for third-party apps | `spec/testing/`, `docs/TESTING_YOUR_APP.md` |

`bridge-rs/any-llm-rust` is a submodule of `r/any-llm-rust`. A change there goes to that repo first, then the submodule is bumped here.

Every worker brief carries the invariants:

- Firefox is the primary target. Behavior is verified with Harbor loaded.
- Every page-facing capability is gated by a permission scope. No change widens what a page can do outside the permission model.
- Messages that cross a trust boundary (page ↔ extension, extension ↔ extension, extension ↔ bridge) are validated by the receiver.
- User data goes only to the provider the user configured.
- External framing follows `docs/POSITIONING.md`.
- Public artifacts stand alone (see below).
- Scope grows only by the maintainer's call, except for the small fixes in [Leave it better](#leave-it-better-than-you-found-it).

## Public repo, internal tracker

The repo is public, and Linear is internal. So:

- PR descriptions, commit messages, code comments and docs make sense without a ticket. Follow [CONTRIBUTING](../CONTRIBUTING.md#writing-the-description).
- Ticket IDs go in the PR body (`Fixes HBR-123`), not the title. When mentioning another ticket, describe it in a few words.
- Security details from internal tickets never go into public artifacts before the maintainer says they're disclosed. A security fix's PR describes the change at the class-of-problem level.
- The ledger and its evidence stay in Linear and `~/.harbor-dev/evidence/HBR-<n>/`. No tokens, credential URLs or personal data in a ticket, and never in a public artifact.

## Evidence

**Red first, and keep it.** New behavior starts with a failing test at the real boundary: a Rust unit test in `bridge-rs`, a vitest test in `extension`, or an e2e browser test in `tests/e2e`. Commit the failing test, or paste its output into the ledger, before implementing. Finalize cites that red instead of reverting to reproduce it. Where no harness exists yet (for example, model behavior through the bridge), record a scripted reproduction and its output. Docs-only work uses link and content checks.

**Review at the depth the change earns.** Blast radius sets the tier:

- *quick*: low-risk docs and config.
- *standard*: ordinary behavior, with one independent finder.
- *deep*: multi-surface changes, or any protected boundary.
- *max*: broad high-risk work.

Permissions and policy, cross-extension or native messaging, the page-facing API surface, and secrets handling are deep at minimum, whatever the diff size. The standard finder's first angle is **correctness**; copy, docs, coverage and cross-file effects come second. Self-review is named as such.

**Coverage is reviewed, not assumed.** Map each required outcome and each changed behavior to a test at the right boundary. Add missing edge, failure and regression cases. Material gaps block readiness unless the maintainer accepts the risk.

**Final gates** for runtime changes, run from the worktree root:

```sh
cargo test --manifest-path bridge-rs/Cargo.toml   # bridge or submodule changes
npm test --prefix extension
npm run build                                     # Firefox build of the extension
npx tsc --noEmit -p extension
```

- `main` currently has type errors in the extension package. The gate is **no new errors**: compare the error lists at base and head, and record both counts.
- Run `npm run build:chrome` too when a change touches manifests or browser-specific code.
- Run `cd tests/e2e && npm run test:browser` when a change touches page injection.
- The root `npm run test:unit` runs the extension's suite, then the Rust bridge tests. For isolated worktree checks, set a worktree-specific `CARGO_TARGET_DIR`.
- Docs-only work runs link and content checks.
- A skip or a timeout is not a pass.
- GitHub Actions only deploys the Pages site, so local evidence is the merge gate.

**Rendered checks.** For anything visible in the browser, run Firefox in a fresh temporary profile with Harbor's `dist-firefox` build loaded, the bridge registered, and a local model. Use the demo server for page-level checks (`cd demo && npm start`, on port 8000). Check that the sidebar shows no bridge notice (**Settings → Developer → Bridge** reads Connected), exercise the real interaction, and read the browser console. A Chrome or Safari bug needs that browser, or it's reported as unverified. For Chrome, see the Chrome pitfalls below.

**Size.** Estimate the unit before coding. At the first full review, record `git diff --shortstat <base>...HEAD` over owned paths. If owned changes pass twice the estimate, or 1.5× that first-review figure, pause and audit: check acceptance, group causes, then keep, defer or discard. Neither baseline moves.

**Durable knowledge.** Finalize updates the area docs for changed behavior, searches the whole repo for anything the change removed or renamed, and records verified lessons in the relevant doc or skill, or says none is needed. Chat and PR comments are not the record.

## Shared local resources

Worktrees isolate source, not the machine. These are shared, so serialize them and record use in the ledger:

- **The bridge registration.** Firefox's native messaging manifest (`harbor_bridge.json`) points at one binary path on the machine. To test a worktree's bridge, re-register that worktree's build, record the previous path, and restore it when done. `tests/e2e/test-site-tools-mcp-client.mjs` does this itself for its run, and points that bridge at a temporary agent list with `HARBOR_ACP_CONFIG`, so the person's own `acp.json` is never touched. A run killed outright leaves the manifest swapped until the test's next run restores it.
- **Harbor's data directory**, `~/.harbor/`. Never delete or reset it. If a check needs a clean state, say so and ask.
- **Ports.** 8000 is the demo server, and 11434 is Ollama. Use a different port for a second demo server. Stop only the processes you started.
- **Ollama and its models.** Don't pull or delete models without the maintainer's say.
- **Firefox.** Use a temporary profile per session. Never touch the user's own profile.

## Known pitfalls

Each of these has cost a real session time or produced a wrong result. They're recorded so they don't happen again.

- **Give each worktree its own Cargo target directory.** If several worktrees share one `CARGO_TARGET_DIR`, Cargo can reuse another checkout's build without recompiling, and report that checkout's results as this one's. Use one directory per worktree, for example `CARGO_TARGET_DIR=../target-<worktree>`. Check that the test count matches the branch, especially when a change adds tests.
- **zsh doesn't split variables on spaces.** In `for p in "6 abc123"; do set -- $p; ...`, the variable stays one word, so `$2` is empty. `git worktree add` then checks out the current HEAD into a directory with a space in its name. Pass separate arguments, or use arrays.
- **Agent presets aren't always available right away.** A running session picks up new or changed `harbor-*` presets on its own schedule, and can lose them when the checkout switches to a branch without them. A restart loads them reliably. If a preset isn't available and you can't wait, run the built-in general-purpose agent at the preset's model, give it the role brief and the read-only instructions, and record the deviation in the ledger.
- **A globally installed libvips breaks `npm ci` in a fresh worktree.** If Homebrew's `vips` is installed, sharp tries to build from source and fails with "Please add node-addon-api to your dependencies". Run `SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm ci` in `extension/` so sharp uses its bundled libvips.
- **`tests/e2e` browser tests can pass without showing Harbor actually answered.** The provider, tools and session tests treat a permission denial as a pass. To show that a change still reaches Harbor's real handler, check a call that needs an answer without a page permission, such as `LanguageModel.availability()` returning `"available"`. Accepting `"unavailable"` proves nothing: the page script returns it for any failure, a dead port included. Where no model is configured, use a call whose page wrapper passes failures through, such as `agent.mcp.discover()`, as `tests/e2e/test-webmcp-page-tools.mjs` does after a Back restore.
- **Test a new page-call message type through `harbor-core.ts`'s dispatch, not the router directly.** `page-api/harbor-core.ts`'s `dispatch()` sends a message to `routeExtensionApiMessage` only if its type starts with a known prefix (`llm.`, `mcp.`, `session.`, `system.`, `permissions.`). Every other type goes to `routeAgentMessage`. A test that calls `routeExtensionApiMessage` or `routeAgentMessage` directly skips that split, so a new message type can pass its unit tests and still never reach its handler from a real page. Because the page API fails closed, the result looks like a permission denial, not an error. Drive the new type through `harborRequest()`/`harborStreamRequest()`, as `extension/src/page-api/__tests__/listener-origin-and-gate.test.ts` does; `harbor-core-timeout.test.ts` mocks the routers and won't catch this. Then check in Firefox that the page gets Harbor's real answer, not just a refusal.
- **A stream test at the port stops short of the page.** Tests that drive the page port listener see the events the background posts, not what the page's `for await` gets. A stream can end correctly at the port and still hang or misbehave on the page, because `page-api/injected.ts` turns those events into the page's iterator. When a change affects how a stream ends or fails, also run the real `injected.ts`, as `extension/src/page-api/__tests__/injected-stream-errors.test.js` does, or check the page in Firefox.
- **`tests/e2e/run-browser-tests.mjs` and the Firefox runner trap `SIGTERM` and wait for Firefox to close, so a plain `timeout` can't stop a stalled launch.** Wrap runs in `timeout -s KILL 300 ...`. After a killed run, check for a leftover test Firefox (a temporary profile under `$TMPDIR`) and stop only that process, not every Firefox on the machine.
- **`git worktree remove` refuses a worktree with an initialized submodule**, even after `git submodule deinit`, because every worktree runs `git submodule update --init` for `bridge-rs/any-llm-rust`. Check that `git -C <worktree> status --porcelain` is empty and that its commits are merged or pushed, then use `git worktree remove --force <worktree>`. Never force-remove a worktree with uncommitted or unpushed work.
- **Never use `git stash` to compare against the base or to capture red evidence.** The stash stack is shared by every worktree, so `stash pop` in one worktree can pop another checkout's stash and leave a conflict. Check the base out into a separate detached worktree (`git worktree add --detach <dir> <base>`), or read single files with `git show <base>:<path>`. To show a test failing against pre-fix code, copy the old file over with `git show <rev>:<path> > <path>`, run the test, then restore your version from a copy you made first. Builders reached for `stash` for this repeatedly. Read-only roles must not run `stash`, `reset`, `checkout` or anything else that changes git state.
- **Check that a demo port is free on both IPv4 and IPv6 before using it.** Another session's server can be listening on `*:8001` over IPv6 while yours binds `127.0.0.1:8001`. `localhost` may then reach the other server, so the page you test isn't yours. Run `lsof -nP -iTCP:<port> -sTCP:LISTEN` first, bind `127.0.0.1`, and point Firefox at `http://127.0.0.1:<port>`, not `localhost`.
- **A protocol fake written from the client's side passes the client's bugs.** Harbor's SSE MCP transport parsed the server's `endpoint` event as JSON, and the test fake sent JSON, so the tests passed while every real MCP SDK server failed. When you fake a protocol peer (MCP, ACP), build its wire format from the real SDK's source, and check at least once against a real server in Firefox. The MCP SDK ships with `demo/web-agents/bring-your-chatbot/mcp-server/`.
- **A doc that describes the code needs an independent check against the code.** PRs kept the paragraphs of `spec/explainer.md` they touched accurate, while its examples, Web IDL and privacy section drifted until a page following them failed. Its rewrite then passed the builder's own checks with about 30 mismatches still in it, including a namespace Harbor never defined; two independent verifier passes found them. When you change the page-facing surface, update the explainer's IDL and examples with it. When you rewrite a reference doc, give it to a verifier with the code, not to the builder.
- **Never activate or screenshot Firefox by application name.** A test Firefox in a temporary profile shares its app identity with the person's own Firefox, so `osascript 'tell application "Firefox" to activate'` followed by `screencapture` can bring forward and capture the person's real browser, with their tabs, accounts and calendar. Take screenshots through the test browser's own automation, or crop to the test window by its process. If one captures the wrong window, delete it at once and say so in the ledger.
- **Clicking Harbor's permission prompt over RDP can hang the evaluation.** The prompt window closes when its button is clicked, so an `evaluateJSAsync` that clicks synchronously may never answer, and the test times out even though the grant went through. Click on a timer (`setTimeout(() => button.click(), 0)`) and return first, as `tests/e2e/test-language-model.mjs` does.
- **An RDP evaluation of an async function returns before its work finishes.** `evaluateJSAsync` hands back a grip for the returned promise, not its value, so the result looks like `[object Object]` and errors inside are lost. Have the page store the outcome on `window` and poll it, as `tests/e2e/test-agent-turn-record.mjs` does. Also, `browser.tabs.query({ url })` match patterns can't include a port, so a pattern like `http://127.0.0.1:8001/*` doesn't find the tab, and with an unawaited promise the failure is silent. Query every tab and filter by URL prefix.
- **RDP can return a grip where you expect a plain value.** A page expression that evaluates to `null` can come back as `{ type: 'null' }`, and a long string, such as a long agent reply or a screenshot's data URL, comes back as `{ type: 'longString', actor, length }`, which you read with a `substring` request to that actor. `JSON.parse` on either gives `"[object Object]" is not valid JSON`. `tests/e2e/test-acp-demo.mjs` handles both.
- **The devtools screenshot actor needs a `rect`.** Getting `screenshotActor` from `getRoot` and calling `capture` with only `browsingContextID` fails with "The resulting image was probably too large". Pass the viewport as `rect` (`innerWidth`, `innerHeight`, `scrollX`, `scrollY`), as `test-acp-demo.mjs` does. This captures the test browser itself, never the person's own Firefox.
- **An ACP agent's process can come and go in under two seconds.** goose answered a one-line `agent.run` in about two seconds, and its `goose acp` process exited with the run. A process check run only after the call settles, or after waiting out permission prompts, misses it. Sample the process tree on a timer for the whole call, as `test-acp-demo.mjs`'s `watchAgents()` does.
- **Firefox's back/forward cache is easy to miss in a test.** Firefox may restore a page on Back or reload it, and it decides when the page leaves. A navigation started with `tabs.update` reloaded the page on Back in most runs, while one the page started itself (`location.href = …`, then `history.back()` in the next page) was restored every time. Set a marker on `window` before leaving and check it after Back, so a reload can't pass for a restore, as `tests/e2e/test-webmcp-page-tools.mjs` does. `MOZ_LOG=SHIPBFCache:5 MOZ_LOG_FILE=<path>` logs Firefox's reasons, such as a request still in the page's load group.
- **When removing a page API, grep for the object form too, not just the dotted name.** A sweep for `window.ai` missed test fakes written as `Object.assign(window, { ai: { … } })`, and the demo specs that used them failed only when someone ran them. Search for the bare property (`ai:`, `ai =`) as well, and run every spec folder that loads the pages you changed. Search every file type, `.html` included: test runners and demos keep API calls in inline scripts. The same goes for prose: after `window.ai` and `agent.tools.*` were removed, the README, guides, `LLMS.txt` and the site kept describing them for weeks, along with an "Updated · May 2026" stamp, because each PR updated only the docs its routing table named.
- **Testing in branded Chrome needs its own launch recipe.** Branded Chrome ignores `--load-extension`: launch with `--enable-unsafe-extension-debugging --remote-debugging-pipe` and load the build with CDP `Extensions.loadUnpacked`, which exists only on a browser-level session (Playwright's `browser().newBrowserCDPSession()`), not a page session. Launch with `ignoreDefaultArgs: true`: Playwright's default flags make Chrome report its on-device model as `"unavailable"`. Always pass `--user-data-dir`: without it, Chrome hands the launch to the person's own running Chrome and exits. `tests/e2e/test-chrome-builtin-model.mjs` does all of this.
- **A reused Chrome profile keeps an extension's old service worker.** Loading the same unpacked path again doesn't restart the worker, so the test runs the previous build. Copy the build to a fresh directory for each run, as `test-chrome-builtin-model.mjs` does. Don't call `chrome.runtime.reload()` on an extension loaded over CDP: it unloads it. Chrome's on-device model takes several GB, so keep one profile with it downloaded (`~/.harbor-dev/chrome-nano-profile`) instead of downloading per run.
- **Chrome 158 defines `browser` as well as `chrome`.** Code that identified Chrome by `typeof browser === 'undefined'` stopped matching it. `browser-compat.ts`'s `isChrome()` uses the user agent instead.
- **A runtime-registered content script runs only where the extension has host permission.** A manifest `content_scripts` entry grants its own matches; `scripting.registerContentScripts` doesn't, and it fails silently, so the page just lacks the page API. Chrome's `updateContentScripts` also resets an unspecified `persistAcrossSessions` to `false`. Set it explicitly.
- **Firefox may try to update itself when an agent launches it.** macOS then reports that the terminal app (for example "Rex Server") tried to modify an application, and blocks it. Leave the block in place; the test browser still runs.
- **Install each package a test needs, in each worktree.** `npm ci` in `extension/` isn't enough for E2E work. `tests/e2e/` has its own dependencies, and `test-site-tools-acp.mjs` starts the demo MCP server in `demo/web-agents/bring-your-chatbot/mcp-server/`, which has its own too. Without them a run fails with Node's "Cannot find package" error, or with an assertion such as "agent.mcp.register must succeed", which looks like a real regression.
- **`tests/e2e/test-site-tools-mcp-client.mjs` looks for the bridge inside the worktree.** It runs `bridge-rs/target/release/harbor-bridge` from the checkout it's in, so in a fresh worktree, or one built with its own `CARGO_TARGET_DIR`, it stops with "No bridge build at …" before testing anything. Set `HARBOR_E2E_BRIDGE_BIN` to the build you mean, for example `HARBOR_E2E_BRIDGE_BIN=../target-<worktree>/release/harbor-bridge`. The test points the shared bridge registration at that build and restores it byte for byte when it exits, including on `SIGTERM`, so stop it with `timeout -s TERM`, not `-s KILL`. A killed run leaves the registration on the test's wrapper until the next run of the test repairs it; check `harbor_bridge.json` afterwards.
- **A test on the built-in model can check availability before the bridge has connected.** For about a second after Firefox starts, `availability()` reports `"unavailable"` even with a model configured. With an agent selected the agent makes Harbor ready, so the race only shows on the built-in model, and a test that passed on an agent can fail there. Ask again for a few seconds before concluding there's no model, as `tests/e2e/test-writing-assistance.mjs` does.
- **To run Firefox tests on a local model without touching the person's config,** give the bridge its own home directory. `llm.json` has no override variable: the bridge reads it from the OS config directory under `$HOME`. Point the bridge registration at a wrapper that sets `HOME` to a temporary directory holding its own `Library/Application Support/harbor/llm.json` (with, say, an installed Ollama model), and restore the registration byte for byte afterwards, as `test-site-tools-mcp-client.mjs` does for its own swap. Check first that no other session's test is using the registration.
- **`tests/e2e/wpt-webmcp/run.mjs` rewrites the committed `RESULTS.md`.** A run without `--gate-on-model-context` also drops the file's diagnostic section. Restore the file with `git checkout origin/main -- tests/e2e/wpt-webmcp/RESULTS.md` unless updating the results is the point of the change, and stage paths explicitly rather than with `git add -A` after running it.

## Leave it better than you found it

A flaw you notice while working is yours to fix in this change. That covers bugs, stale docs, dead code, misleading names, missing tests and broken pitfalls. Filing it as a new ticket costs a later session the context you already have.

Fold the fix in when all of these hold:

- it isn't on the [maintainer-decides list](#what-the-maintainer-decides);
- you can verify it to the same bar as the rest of the change (red first for behavior);
- it doesn't push the change past the size rule or raise its review tier beyond what you'll run.

File a ticket only when one of those fails, for example substantial architecture, a new subsystem, or a permission-model change. Fixes count toward size.

A folded-in fix is never hidden inside the main change:

- **Ledger:** record each one, with its evidence.
- **PR:** list each one under an **Also fixed** heading: what was wrong, how it showed up, and what changed.
- **Changelog:** give each notable one its own entry in `CHANGELOG.md`, in the right section, separate from the main change's entry.
- **Squash commit:** name each one in the body.

## What the maintainer decides

Ask before, not after:

- new product or API scope, or a durable new subsystem;
- any change to the permission model, the trust boundaries, or the page-facing API contract;
- changes to external framing (`docs/POSITIONING.md`, the site);
- a change to an accepted risk, or a coverage gap left open;
- merging, publishing an extension build, or anything touching an account or external service;
- disclosing a security issue, or contacting anyone outside the repo;
- a human act (a decision, a credential, a store submission).

Everything else inside the claimed scope proceeds without re-asking, across skill boundaries.

## Approval and merge

Approval is one of: the maintainer's GitHub review on the PR, the maintainer's Linear comment naming the PR, or the maintainer's words in the same session that runs merge. Nothing else counts. Approval of one PR does not cover others.

Merge reruns the final gates for the change class on the approved head, in a clean worktree, whatever the ledger says. Squash is the default, with a subject and body written from the final diff. Merging `main` deploys the Pages site when `whitepaper/`, `demo/` or the other paths in `.github/workflows/deploy-pages.yml` change. Watch that run. Nothing else deploys, and publishing an extension build is a separate decision.

## Human-only work

The **Needs human** label means a named human act is required: a decision, a permission, a credential, an external submission. It doesn't mean "difficult" or "idle". Agent pickup skips labeled issues, and any work blocked on them. Ordinary PR approval isn't labeled; merge covers it.

## Ledger

Keep one current ledger in the HBR description, linked from the PR, so a cold session needs nothing else. Evidence files (sanitized logs, screenshots, receipts) live in `~/.harbor-dev/evidence/HBR-<n>/`. The PR carries what a public reader needs. The ledger carries the rest.

```text
HBR / coordinator / claim (harness, session, time, worktree, branch) / base SHA:
required outcomes and exclusions:
maintainer's decisions / open questions / blockers:
units: files, dependencies, owner, disposition:
red: test and where its failing run is recorded:
checks: command / outcome / type-error counts base→head / artifact path:
browser: Firefox build / page / interactions / console / limits:
coverage: outcome → test / gaps:
review: tier and why / independent or self / findings and dispositions:
docs updated / repo-wide searches for removed or renamed names and their counts / lessons recorded / none needed:
PR / state (In Review, Backlog) / approval source:
shared resources used: bridge registration, ports, PIDs, profiles:
remaining work / next action / owner:
```
