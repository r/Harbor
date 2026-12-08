# Harbor test harness (generated)

This folder was generated from the [Harbor](https://github.com/r/harbor) repo so you can test your app that uses the Web Agent API (`LanguageModel` and `window.agent`).

## Unit / integration tests (mock)

Use the mock when you want to test your logic **without** a real browser or extensions.

**Quick run:** From your project root (with `harbor-test/` present), install Vitest and run the example test:
```bash
npm i -D vitest
cp harbor-test/vitest.config.example.ts vitest.config.ts   # or merge into your config
npx vitest run harbor-test/example.test.mjs
```

1. In your test setup (e.g. Vitest, Jest, Node), install the mock on `globalThis` or `window`:

```js
import { installWebAgentsMock } from './harbor-test/mock.js';

const mock = installWebAgentsMock(globalThis);
mock.permissions.grantAll();                      // the user allows whatever requestPermissions() — and LanguageModel.create() — asks for
mock.languageModel.textSessionResponse = 'Hi!';   // session.prompt() will return this
mock.agent.runOutput = 'Task done.';              // agent.run() will emit final with this, once your code has requested model:prompt and model:tools
```

2. Run your app code (or tests) as usual; it will see `LanguageModel` and `window.agent` with the behavior you configured.

3. To deny permissions or simulate errors:

```js
mock.permissions.denyAll();
// or
mock.permissions.grantScopes(['model:prompt']);
mock.languageModel.nextError = { message: 'Model unavailable' };
```

Like Harbor, `requestPermissions()` grants exactly the scopes it names. A malformed call (no options, an empty or unknown scope, a `reason` or `tools` of the wrong type) rejects with `TypeError`, as Harbor's does. `grantAll()` doesn't grant anything up front; it means the user says yes when the page asks. `grantScopes([...])` stands for scopes the site already holds. `LanguageModel.create()` asks for `model:prompt` itself, the same way, instead of requiring `requestPermissions()` first.

`requestPermissions({ tools: [...] })` accumulates an `allowedTools` list, the same way Harbor's does; `requestPermissions()`'s result and `permissions.list()` both report it. Read or set it directly with `mock.permissions.allowedTools`.

Like Harbor, `agent.run()` checks the `toolCalling` feature flag and both `model:prompt` and `model:tools` before it starts, and yields an `error` event (`ERR_FEATURE_DISABLED` or `ERR_PERMISSION_DENIED`) rather than throwing when either is missing — request those first, the same as you would against the real extension.

Set `mock.languageModel.textSessionStreamTokens` to the text chunks your app should receive. A `for await` loop over `session.promptStreaming()` (a `ReadableStream` of deltas) yields each nonempty string and ends after the last chunk. Setting `mock.languageModel.nextError` makes `prompt()` reject and the stream error with a `DOMException` carrying the configured `message`. Set `mock.languageModel.availability` to `'unavailable'` to make `LanguageModel.availability()` and `.create()` behave as if no model is configured.

`agent.requestCapabilities()` makes a session from the scopes the site holds, as Harbor does: an optional capability it lacks is left out, a required model or browser capability it lacks fails the request. There's no tool capability to request: a session can no longer call tools at all (`session.callTool()`, `listAllowedTools()` and the `tools` capability are gone). A page reaches its own tools through `document.modelContext`, and the person's installed tools only through `agent.run()`. `mock.policy.refuse('ERR_BLOCKED_BY_POLICY')` (or `'ERR_QUARANTINED'`) makes model, session and agent calls fail the way Harbor's policy engine would, until `mock.policy.reset()`. `example.capabilities.test.mjs` shows both.

`agent.capabilities()` is synchronous, like Harbor's: it returns `{ apiVersion, features, surfaces, scopes }` from the mock's feature flags, which default to Harbor's own (`textGeneration`, `toolCalling` and `toolAccess` on; `browserInteraction` and `browserControl` off). Use `mock.featureFlags.set('browserControl', true)` (or any other flag) to change what a test sees, and `mock.featureFlags.get(name)` to read one back. `scopes` always lists every scope Harbor defines, not just the ones this origin holds. Feature flags affect `capabilities()` and `agent.run()`'s `toolCalling` check; nothing else in the mock reads them.

**What this mock doesn't implement.** `window.agent.sessions`, `.browser`, `.mcp` and `.chat` aren't on the mock's `agent` object at all — only `requestPermissions`, `requestCapabilities`, `capabilities`, `permissions` and `run` are. `web-agents-api.d.ts` types all four from the real API anyway (so code that calls them type-checks), but calling one against this mock fails at runtime with "is not a function" — write your own stand-in if your code exercises them. The six writing-assistance/translation globals (`Summarizer`, `Writer`, `Rewriter`, `Proofreader`, `Translator`, `LanguageDetector`) aren't declared or mocked either.

See `mock.js` for the full control API (e.g. `mock.agent.runOutput`, `mock.agent.runError`).

### Page tools (`document.modelContext`)

The mock also installs `document.modelContext`, the page-tools registry from the current [WebMCP draft](https://webmachinelearning.github.io/webmcp/). A page registers its own tools and can call them directly, with no permission prompt:

```js
const registration = new AbortController();
await document.modelContext.registerTool({
  name: 'get_cart_items',
  description: 'Returns current shopping cart contents',
  inputSchema: { type: 'object', properties: {} },
  execute: async (input, { signal }) => getCartFromDOM(),
}, { signal: registration.signal });

const [tool] = await document.modelContext.getTools();
await document.modelContext.executeTool(tool, {});

registration.abort();   // unregisters the tool; there is no removeTool()
```

`execute` is required; there's no `handler` alias. `registerTool()` and an unregistration both fire `toolchange` on `document.modelContext`. Tool annotations keep only the spec's four hints (`readOnlyHint`, `untrustedContentHint`, `consequentialHint`, `debugging`); MCP's `destructiveHint`, `idempotentHint` and `openWorldHint` are dropped.

Like Harbor, which injects into the top frame only: `registerTool()` validates each `exposedTo` entry (`SecurityError` for an invalid URL or a non-trustworthy origin) but otherwise accepts it with no effect, and a non-empty `fromOrigins` on `getTools()` adds nothing. `mock.modelContext.tools` and `mock.modelContext.origin` let a test inspect or set the mock's state directly. `example.model-context.test.mjs` walks through registering, listing, calling and cancelling a tool.

## E2E tests (Playwright + Harbor extension)

To run E2E tests against a **real** browser with the Harbor extension loaded:

1. **Build Harbor** (or use a pre-built artifact). You need:
   - Harbor extension: e.g. `path/to/harbor/extension/dist-chrome` — this fixture launches Chromium only, so `dist-firefox` doesn't apply here

2. **Install Playwright** in your project if needed:
   ```bash
   npm i -D @playwright/test
   npx playwright install chromium
   ```

3. **Copy and customize** the example config:
   - Copy `playwright.harbor.config.example.ts` to your project (e.g. `playwright.config.ts` or `e2e/playwright.config.ts`).
   - Set `HARBOR_EXTENSION_PATH` (env or in config) to the extension directory above.

4. **In your E2E specs**, import `test` and `expect` from the harbor fixture so the browser launches with the extension:
   ```ts
   import { test, expect } from '../harbor-test/fixtures/harbor.js';
   ```
   (Adjust the path if your spec lives elsewhere.)

5. **Run your E2E tests:**
   ```bash
   npx playwright test
   ```

The included `e2e/example.spec.ts` shows a minimal spec. The config’s `testDir` points at `harbor-test/e2e`; change it if you put specs elsewhere.

## TypeScript

If you use TypeScript, add a reference to the generated types so `LanguageModel` and `window.agent` are typed:

In your `tsconfig.json` or at the top of a file:

```json
{
  "compilerOptions": {
    "types": ["./harbor-test/web-agents-api.d.ts"]
  }
}
```

Or in a `.d.ts` file: `/// <reference path="./harbor-test/web-agents-api.d.ts" />`.

## Where this came from

Generated from Harbor’s `spec/testing/harness-template/`. To regenerate or see the source, clone [Harbor](https://github.com/r/harbor) and run:

```bash
node scripts/generate-test-harness.mjs /path/to/this/project
```
