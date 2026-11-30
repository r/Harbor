# Harbor Test Harness for Third-Party Apps

This directory contains a **test harness** that you can **generate into your project** so you can test your app that uses the Web Agent API (`LanguageModel` and `window.agent`).

## Quick start: generate the harness

From the Harbor repo root:

```bash
node scripts/generate-test-harness.mjs /path/to/your/project
```

By default this creates a `harbor-test/` folder in the target project with:

- **Mock** – `LanguageModel` / `window.agent` test doubles for unit tests (no browser needed)
- **Playwright** – Example config and fixtures for E2E tests with the Harbor extension
- **Types** – Optional TypeScript declarations for the Web Agent API
- **README** – How to run unit and E2E tests and where to point the extension path

You can then import the mock in your tests (e.g. `import { installWebAgentsMock } from './harbor-test/mock.js'`) and run E2E using the Playwright config.

## If you're using Cursor (in your other project)

**Option A — Paste instructions:** In your **other project** (the app that uses the Web Agent API), open or paste the contents of **[spec/testing/INSTRUCTIONS_FOR_OTHER_PROJECT.md](INSTRUCTIONS_FOR_OTHER_PROJECT.md)** into Cursor. It tells Cursor to add Harbor as a submodule, generate the harness, wire your tests, and update your docs.

**Option B — Point Cursor at Harbor:** Add Harbor as a reference. The rule `.cursor/rules/third-party-testing.mdc` tells the AI to use this harness when you ask to test your Web Agent API app—it can run the generator for you or copy the relevant files into your project.

## What's in the template

| Path in template | Purpose |
|------------------|--------|
| `harness-template/README.md` | Instructions for the generated folder |
| `harness-template/mock.js` | Installable mock for `LanguageModel` / `window.agent`, including the multi-agent API (`agent.agents`) |
| `harness-template/example.test.mjs`, `example.multi-agent.test.mjs` | Example unit tests against the mock; the second one registers, discovers, invokes and messages agents |
| `harness-template/playwright.harbor.config.example.ts` | Example Playwright config (Chrome + the Harbor extension) |
| `harness-template/fixtures/harbor.ts` | Optional fixture: page with the Harbor extension path |
| `harness-template/web-agents-api.d.ts` | TypeScript declarations for the API |

## More

- Full plan and rationale: [docs/THIRD_PARTY_TESTING_PLAN.md](../../docs/THIRD_PARTY_TESTING_PLAN.md)
- Building on the API: [docs/BUILDING_ON_WEB_AGENTS_API.md](../../docs/BUILDING_ON_WEB_AGENTS_API.md)
