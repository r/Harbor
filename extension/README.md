# Harbor Extension

The browser extension itself: the page API (`src/page-api/`), the sidebar and directory UI, LLM provider selection, MCP server hosting, and the native bridge connection. Builds for Firefox (default), Chrome and Safari from this one source tree; see the root [README](../README.md) and [QUICKSTART](../QUICKSTART.md) for setup and [ARCHITECTURE.md](../ARCHITECTURE.md) for how the pieces fit together.

## Notes
- TypeScript, built with esbuild (`build.mjs`); `npm run build` (Firefox), `build:chrome`, `build:safari`, or `build:all`. `npm run dev` watches.
- WASM MCP servers run in-browser on `@wasmer/wasi`'s WASI runtime (`src/wasm/`). JavaScript MCP servers normally run in the Rust bridge's QuickJS runtime; a built-in JS server can also run from a pre-bundled Web Worker when the bridge isn't connected (`src/js-runtime/`).
- Cloud and local-server LLM calls, OAuth flows, and ACP agents (goose, Claude Code, Codex) are routed through the Rust bridge (`bridge-rs/`). The browser's own on-device model (Chrome's built-in model, Firefox's ML) is called in-extension instead (`src/llm/chrome-builtin.ts`, `firefox-ml-provider.ts`).
- UI uses `src/design-tokens.css`, which takes its palette and type from the public site (`whitepaper/styles.css`). Change the two together.
