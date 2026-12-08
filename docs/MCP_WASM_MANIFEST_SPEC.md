# WASM MCP Server Manifest Specification

## Overview

WASM MCP servers run inside the Harbor browser extension itself, not the native bridge — Harbor compiles the module with the browser's own `WebAssembly` API and runs it under WASI (via `@wasmer/wasi`). This document covers the WASM-specific fields; [MCP_MANIFEST_SPEC.md](./MCP_MANIFEST_SPEC.md) covers the fields every runtime shares (`id`, `name`, `secretsDecl`, `oauth`, `tools`, …).

**Known limitation:** each MCP call starts a fresh WASI instance — a WASM server can't keep state in memory between calls. If a tool needs the time, have the host pass it as an argument (this is how the bundled `time-wasm` works) rather than reading the clock.

## Package Structure

A WASM MCP server package is:

```
my-mcp-server/
├── manifest.json      # Required: server metadata and configuration
├── server.wasm        # Required: compiled WASM binary
└── README.md          # Optional: documentation
```

It can also be zipped (`.zip` or `.mcp.zip`) for upload or URL install; Harbor finds `manifest.json` inside and embeds whichever file the manifest names as its module.

## Minimal Example

```json
{
  "id": "mcp-time",
  "name": "mcp-time",
  "version": "1.0.0",
  "description": "Get current time information",
  "runtime": "wasm",
  "moduleUrl": "server.wasm"
}
```

`runtime: "wasm"` is required for a Directory URL or zip install — see [MCP_MANIFEST_SPEC.md](./MCP_MANIFEST_SPEC.md#root-fields).

## Full Example

```json
{
  "id": "weather-api",
  "name": "Weather API Server",
  "displayName": "Weather API Server",
  "version": "1.2.0",
  "description": "Get weather information for any location",
  "author": { "name": "Jane Developer", "url": "https://github.com/jane" },
  "license": "MIT",

  "runtime": "wasm",
  "moduleUrl": "server.wasm",

  "tools": [
    {
      "name": "weather.current",
      "description": "Get current weather for a location",
      "inputSchema": {
        "type": "object",
        "properties": { "location": { "type": "string", "description": "City name or coordinates" } },
        "required": ["location"]
      }
    }
  ]
}
```

---

## Schema Reference

### WASM-specific fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `moduleUrl` (alias `wasmUrl`) | string | One of | URL/path to the `.wasm` file, resolved relative to the manifest — but only for a Directory URL/zip install, which resolves either name and stores the fetched bytes as `wasmBase64`, not `moduleBytesBase64`. The WASM session only reads `moduleUrl`/`moduleBytesBase64`, so that install still falls to the stub (see below) — a raw manifest uploaded through the sidebar's **+ File** keeps whichever name you used and has the same gap. Prefer `moduleBytesBase64` with the bytes embedded directly unless you know the install goes through the Directory loader. |
| `moduleBytesBase64` (alias `wasmBase64`) | string | these | Base64-encoded module bytes, embedded in the manifest |
| `entrypoint` | string | No | Filename hint Harbor uses to find the module inside a zip, when `moduleUrl`/`wasmUrl` isn't given |

Give Harbor `moduleBytesBase64` directly where you can. Installing from a bare URL or a zip works for JS servers, but currently falls back to a non-functional stub for WASM servers rather than running the fetched module — embedding the bytes up front avoids that.

Everything else that looks WASM-specific in other manifest examples you may find online — a nested `wasm: { file, wasi, memory }` object, `capabilities.filesystem`, `capabilities.llm`, `resources`, `prompts`, `signature` — isn't read by Harbor's WASM runtime today. See **Capabilities** below for what that means in practice.

`displayName`, `author`, `license`, `homepage`, `repository` and `keywords` are for humans only, same as the general manifest spec.

### `author`

Either a plain string or a structured object:

```json
// Simple
"author": "Jane Developer <jane@example.com>"

// Structured
"author": { "name": "Jane Developer", "email": "jane@example.com", "url": "https://github.com/jane" }
```

---

## Capabilities

There is currently no capability model enforced for WASM servers: a WASM module runs under plain WASI with no network and no filesystem access, regardless of what a manifest says. If your server needs the network, write it as a [JS server](./JS_MCP_SERVER_SPEC.md) instead — JS servers get a capability-gated `fetch` through the native bridge.

---

## Common Patterns

### Simple server (no external access)

```json
{
  "id": "calculator",
  "name": "calculator",
  "version": "1.0.0",
  "description": "Math operations",
  "runtime": "wasm",
  "moduleUrl": "calculator.wasm",
  "tools": [
    { "name": "calculate", "description": "Evaluate math expression" }
  ]
}
```

---

## Publishing Guidelines

1. Use semantic versioning for `version` — Harbor doesn't check it, but people reading the manifest will
2. Embed the module as `moduleBytesBase64` rather than relying on `moduleUrl`/a zip (see the note above)
3. Declare `tools` statically where you can, so the sidebar can show them before the server has ever run
