# Testing Your Harbor / Web Agent API App

This guide is for **developers building on the Web Agent API** (`LanguageModel` and `window.agent`). It describes how to test your app with minimal setup: unit tests with a mock, and E2E tests with the real Harbor extension.

---

## Quick start: generate the test harness

From the **Harbor repo** (clone it if you don’t have it):

```bash
node scripts/generate-test-harness.mjs /path/to/your/project
```

This creates `your-project/harbor-test/` with:

- **mock.js** – drop-in mock for `LanguageModel` and `window.agent` (unit tests, no browser)
- **Playwright** – example config and fixture that load the Harbor extension in Chromium
- **Example tests** – one unit test (Vitest) and one E2E spec (Playwright)
- **Types** – `web-agents-api.d.ts` for TypeScript

Then in your project:

```bash
cd /path/to/your/project

# Unit tests (mock)
npm i -D vitest
cp harbor-test/vitest.config.example.ts vitest.config.ts
npx vitest run harbor-test/example.test.mjs

# E2E tests (optional; needs Harbor built and the env var set)
npm i -D @playwright/test
npx playwright install chromium
cp harbor-test/playwright.harbor.config.example.ts playwright.config.ts
export HARBOR_EXTENSION_PATH=/path/to/harbor/extension/dist-chrome
npx playwright test
```

---

## Using Harbor as a submodule

If you want to **track Harbor in your repo** and periodically refresh the test harness (or point E2E at Harbor’s built extension), add Harbor as a git submodule and run the generator from it.

### 1. Add the submodule

From your project root:

```bash
git submodule add https://github.com/r/harbor.git harbor
git submodule update --init --recursive
```

### 2. Generate the harness into your project

Run the generator from the submodule; it will create `harbor-test/` in your project (same as the quick start):

```bash
node harbor/scripts/generate-test-harness.mjs .
```

Commit both the submodule and the generated `harbor-test/` folder. Your unit and E2E setup then use `harbor-test/` as in the rest of this guide.

### 3. E2E: point at the submodule’s built extension

If you build Harbor from the submodule, set the extension path to the submodule:

```bash
cd harbor && npm run build && cd ..
export HARBOR_EXTENSION_PATH=$(pwd)/harbor/extension/dist-chrome
npx playwright test
```

(Use `dist-firefox` if you use Firefox; the Playwright fixture in the harness uses Chromium by default.)

### 4. Refreshing the harness

When Harbor’s test harness template changes (e.g. new mock APIs or Playwright fixture fixes), regenerate and merge:

```bash
git submodule update --remote harbor   # optional: pull latest Harbor
node harbor/scripts/generate-test-harness.mjs .
# Resolve any conflicts in harbor-test/, then commit
```

### 5. CI and new clones

Anyone (including CI) who clones your repo must init the submodule before generating or building Harbor:

```bash
git clone <your-repo> && cd <your-repo>
git submodule update --init --recursive
# If you commit harbor-test/, you can run tests without generating again.
# If you don’t commit harbor-test/, run: node harbor/scripts/generate-test-harness.mjs .
```

### Instructions for Cursor (other project)

To have Cursor set up Option 2 in your other project for you, give it the instructions in **[spec/testing/INSTRUCTIONS_FOR_OTHER_PROJECT.md](../spec/testing/INSTRUCTIONS_FOR_OTHER_PROJECT.md)** — e.g. open that file in the other project (after adding Harbor as a reference) or paste its contents into chat. It walks through submodule add, generator, wiring tests, and doc updates.

---

## Unit / integration tests (mock)

Use the mock so your code that calls `LanguageModel` / `window.agent` runs in Node or jsdom without a browser or the extension.

### Setup

1. Ensure the harness is in your project (e.g. `harbor-test/` from the generator).
2. In your test file, install the mock on the global that your code uses (`globalThis` in Node, `window` in jsdom):

```js
import { installWebAgentsMock } from './harbor-test/mock.js';

const mock = installWebAgentsMock(globalThis);
mock.permissions.grantAll();
mock.languageModel.textSessionResponse = 'Your stubbed reply';
mock.agent.runOutput = 'Agent output';
// run your tests or app code…
mock.uninstall();
```

### Controlling the mock

| What you want | What to do |
|---------------|------------|
| User allows every request | `mock.permissions.grantAll()` (grants only the scopes each `requestPermissions()` names, as Harbor does) |
| Permissions denied | `mock.permissions.denyAll()` |
| Scopes the site already holds | `mock.permissions.grantScopes(['model:prompt', 'mcp:tools.list'])` |
| A session from `agent.requestCapabilities()` | Grant the scopes it needs first (`grantScopes`). As in Harbor, it doesn't prompt: an optional capability the site lacks is left out, and a required model or tool capability it lacks fails with `ERR_PERMISSION_DENIED`. Unlike Harbor, the mock doesn't narrow tools to the site's tool allowlist or fail on a denied browser grant. |
| A policy rule or the watchdog refuses calls | `mock.policy.refuse('ERR_BLOCKED_BY_POLICY')` or `mock.policy.refuse('ERR_QUARANTINED')`; `mock.policy.reset()` lets them through again. Model, tool, session and agent calls are refused; `requestPermissions()` isn't. |
| `session.prompt()` return value | `mock.languageModel.textSessionResponse = '…'` |
| `session.promptStreaming()` string chunks | `mock.languageModel.textSessionStreamTokens = ['a', 'b', 'c']` |
| Error thrown by `prompt()` or while reading `promptStreaming()` | `mock.languageModel.nextError = { code: 'ERR_MODEL_FAILED', message: '…' }` |
| `agent.tools.list()` | `mock.agent.toolsList = [{ name: '…', description: '…', … }]` |
| `agent.tools.call()` result | `mock.agent.toolCallResult = { … }` |
| `agent.tools.call()` error | `mock.agent.toolCallError = { code: 'ERR_TOOL_NOT_FOUND', message: '…' }` |
| `agent.run()` final output | `mock.agent.runOutput = '…'` |
| `agent.run()` error | `mock.agent.runError = { code: '…', message: '…' }` |
| Another agent on the site | `mock.agents.addAgent({ name, capabilities }, { onInvoke, onMessage })` |
| Another agent invokes or messages your page | `mock.agents.invokePage(fromId, request)`, `mock.agents.sendToPage(fromId, payload)` |
| `multiAgent` feature on (off by default, as in Harbor) | `mock.agents.featureEnabled = true` |

Error `code` values should match the real API (e.g. `ERR_PERMISSION_DENIED`, `ERR_MODEL_FAILED`, `ERR_TOOL_NOT_FOUND`, `ERR_TOOL_FAILED`, `ERR_BLOCKED_BY_POLICY`, `ERR_QUARANTINED` — see [WEB_AGENTS_API.md#error-handling](WEB_AGENTS_API.md#error-handling)).

### Example (Vitest)

See `harbor-test/example.test.mjs`, and `harbor-test/example.capabilities.test.mjs` for sessions and policy refusals, in the generated harness. Run it with:

```bash
npx vitest run harbor-test/example.test.mjs
```

`harbor-test/example.multi-agent.test.mjs` shows a multi-agent flow: register, discover, invoke and message. In Harbor, calling `agent.agents.*` without the scope shows a permission prompt. The mock fails with `ERR_PERMISSION_DENIED` instead, as Harbor does when the person declines, so the test shows whether your page requests the scope first. The generated `harbor-test/README.md` lists what the agents mock leaves out.

---

## E2E tests (Playwright + the Harbor extension)

To run E2E tests in a browser where the Harbor extension is loaded (so `LanguageModel` and `window.agent` are real):

### Prerequisites

- **Harbor built** (or use a pre-built artifact):
  - Harbor extension: `extension/dist-chrome` (or `dist-firefox`)
- **Playwright** and **Chromium** (the extension is loaded in Chromium via the fixture).

### Setup

1. Copy the example Playwright config from the harness into your project root (or your E2E folder):
   ```bash
   cp harbor-test/playwright.harbor.config.example.ts playwright.config.ts
   ```
2. Set the extension path (e.g. in your shell or `.env`):
   ```bash
   export HARBOR_EXTENSION_PATH=/path/to/harbor/extension/dist-chrome
   ```
3. In your E2E specs, **import from the harbor fixture** so the browser is launched with the extension:
   ```ts
   import { test, expect } from '../harbor-test/fixtures/harbor.js';
   ```
   (Adjust the path if your spec lives elsewhere; the fixture provides the same `page` / `context` but with the extension loaded.)

4. The example config uses `testDir: './harbor-test/e2e'`. You can change that to your own E2E directory and keep the same fixture import.

### Running E2E

```bash
npx playwright test
```

If the env var is not set, the fixture still launches Chromium but without the extension; tests that assert on `LanguageModel` / `window.agent` will see them as undefined.

### Example spec

See `harbor-test/e2e/example.spec.ts` for a minimal spec that checks the page and (when the extension is loaded) the presence of the API.

---

## CI

- **Unit tests:** Run your test runner (e.g. `npx vitest run`) as usual; no browser or Harbor build needed.
- **E2E tests:** In CI, build Harbor (or download artifacts), set `HARBOR_EXTENSION_PATH`, then run `npx playwright test`. The fixture uses `headless: true` when `CI` is set.

---

## TypeScript

Reference the generated types so `LanguageModel` and `window.agent` are typed:

In `tsconfig.json`:

```json
{
  "compilerOptions": {
    "types": ["./harbor-test/web-agents-api.d.ts"]
  }
}
```

Or in a `.d.ts` file: `/// <reference path="./harbor-test/web-agents-api.d.ts" />`.

---

## Where the harness comes from

- **Generator:** `node scripts/generate-test-harness.mjs <target-dir>` (from the Harbor repo).
- **Template:** Harbor’s `spec/testing/harness-template/`.
- **Submodule:** See [Using Harbor as a submodule](#using-harbor-as-a-submodule) to add Harbor as a submodule and generate or refresh the harness from it.
- **Plan:** [THIRD_PARTY_TESTING_PLAN.md](./THIRD_PARTY_TESTING_PLAN.md).

If you use **Cursor** and add Harbor as a reference, you can ask the AI to set up testing for your Web Agent API app; the rule in Harbor tells it to use this harness (generator or template).
