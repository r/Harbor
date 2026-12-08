# MCP Host Implementation

This document describes where Harbor runs MCP servers and how it reaches them. "Host" here isn't one module — it's three places, depending on the server's runtime.

> **See Also:**
> - [Developer Guide](./DEVELOPER_GUIDE.md) — Bridge RPC method registry, permission system
> - [PERMISSIONS.md](./PERMISSIONS.md) — the policy engine every tool list/call goes through
> - [Web Agents API](./WEB_AGENTS_API.md) — Web page APIs (`LanguageModel`, `window.agent`)

## Overview

A server's manifest (`McpServerManifest`, `extension/src/wasm/types.ts`) names a `runtime`: `wasm`, `js` or `remote`. That runtime decides where it runs:

| Runtime | Runs in | Reached over |
|---|---|---|
| `wasm` | The extension's own WASM sandbox | In-process (`extension/src/wasm/`) |
| `js` | The bridge's QuickJS sandbox (`bridge-rs/src/js/`); `echo-js`, the one bundled server with a fallback, instead runs as an in-browser Web Worker when the bridge isn't connected (`extension/src/js-runtime/`) | Native messaging (`js.start_server`/`js.call`/`js.stop_server`/`js.list_servers`) |
| `remote` | Wherever the URL points — a site's own server (`agent.mcp.register()`) or one the person adds from the sidebar | A direct connection from the extension: SSE, WebSocket or streamable HTTP (`extension/src/mcp/remote-transport.ts`, `site-servers.ts`) |

There is no generic subprocess MCP client in the bridge: nothing spawns `npx`, `uvx` or a Docker container, and there's no `host/*.ts` module tree. `extension/src/mcp/host.ts` is the lifecycle layer that every runtime shares — `initializeMcpHost`, `addServer`, `validateAndStartServer`, `stopServer`, `removeServer`, `callTool` — and it calls into `extension/src/wasm/runtime.ts`, which is the per-runtime dispatcher: `startMcpServer` branches on `remote`, `js` and `wasm` and runs each one differently, despite its filename. Permission checks live in the policy chokepoint described below, not in either of these files.

## Architecture

```
┌──────────────────────────────────────────────────────────────────────────┐
│                           Browser Extension                              │
│  ┌──────────────┐  ┌───────────────────────────────┐  ┌───────────────┐ │
│  │   Sidebar /   │  │        Background script       │  │  Page API /   │ │
│  │  Directory UI │  │  WASM runtime · remote/site MCP │  │content script │ │
│  │               │  │  transports · PolicyEngine      │  │               │ │
│  └───────┬───────┘  └────────────────┬────────────────┘  └───────┬───────┘ │
│          └────────────────────────────┼───────────────────────────┘        │
│                                       │ Native Messaging (length-prefixed  │
│                                       │ JSON, `js.*` methods)              │
└───────────────────────────────────────┼───────────────────────────────────┘
                                        ▼
                      ┌──────────────────────────────────┐
                      │        Rust Bridge (bridge-rs)     │
                      │  ┌──────────────────────────────┐ │
                      │  │   QuickJS sandbox (js server)  │ │
                      │  │  fetch (on/off switch, not a   │ │
                      │  │  per-host filter; no fs)        │ │
                      │  │  MCP.requestHost (browser       │ │
                      │  │  capture + http.get, via        │ │
                      │  │  host_request)                  │ │
                      │  └──────────────────────────────┘ │
                      └──────────────────────────────────┘
                                        │
                      ┌─────────────────┴─────────────────┐
                      ▼                                     ▼
              ┌──────────────┐                   ┌──────────────────┐
              │ Remote/site   │                   │ Safari: a synced  │
              │ MCP server    │                   │ tool registry      │
              │ (reached from │                   │ (bridge-rs/src/     │
              │ the extension,│                   │ mcp/mod.rs) so Web  │
              │ not the       │                   │ Agents reached over │
              │ bridge)       │                   │ HTTP can list tools │
              └──────────────┘                   └──────────────────┘
```

## Components

### 1. WASM runtime (`extension/src/wasm/`)

Despite its name, `runtime.ts` is the dispatcher for every server, not just `wasm` ones: `startMcpServer` branches on the manifest's `runtime` and runs `remote`, `js` or `wasm` servers differently. For a `wasm`-runtime server it runs the module directly in the extension, no bridge needed; `session.ts` drives one server's request/response cycle.

### 2. JS sandbox (`bridge-rs/src/js/`)

`mod.rs` holds the registry of running JS servers and the `start_server`/`stop_server`/`call_server`/`list_servers` entry points the `js.*` RPC methods call. `runtime.rs` runs the server's code in a QuickJS engine. `sandbox.rs` defines a `Capabilities` struct with a `network.allowed_hosts` list and a `filesystem` struct, but today only the network side is wired up, and only as an on/off switch: a non-empty `allowed_hosts` list turns on `fetch` to any host, not a per-host filter (`is_host_allowed` is defined but never called). The `filesystem` fields are declared and otherwise unused; there's no filesystem access for JS servers, and the bridge's `fs.*` RPC methods all return "not implemented". A JS server also gets `MCP.requestHost`, which round-trips through a `host_request`/`host_response` pair to ask the extension to do something on its behalf: a small set of browser-capture methods gated to the sidebar/Tool Tester origin, plus `http.get`, which any JS server can call for any https URL, with no capability check at all.

A JS server needs the bridge connected. Without it, the sidebar shows it as **Running (Stub)**. The one exception is `echo-js`, the only bundled server with a fallback: it instead runs as a real in-browser Web Worker (`extension/src/js-runtime/builtin-echo-worker.js`) with working tools, so it still works with no bridge — though the sidebar still labels it "Running (Stub)" while the bridge is down. Every other JS server without a bridge connection gets a stub that lists its declared tools and answers each call with a message explaining the bridge isn't connected. A JS server can also fall back to this stub with the bridge connected (a relative `scriptUrl` that 404s, or an `oauth` server that isn't signed in) — in that case the sidebar shows plain **Running**, not "(Stub)", so **Running** alone doesn't guarantee the server's real tools are there.

### 3. Remote and site MCP transports (`extension/src/mcp/`)

`remote-transport.ts` implements SSE, WebSocket and streamable-HTTP client transports, used both for a `remote`-runtime installed server and for a site's own server registered with `agent.mcp.register()` (tracked per tab in `site-servers.ts`; see [WEB_AGENTS_API.md's `agent.mcp.register()`](WEB_AGENTS_API.md#mcp-and-chat-byoc) section). Harbor makes these connections itself — the agent working on a page's behalf never sees the server's URL.

### 4. Safari tool registry (`bridge-rs/src/mcp/mod.rs`)

Safari's native messaging is HTTP-only, and a Web Agent there can't reach the extension's in-browser WASM/remote servers directly. The extension syncs its tool list to the bridge with `mcp.register_tools`/`mcp.unregister_tools`, so `mcp.list_tools`/`mcp.call_tool` can answer over HTTP. This is a registry and relay, not a second place servers run.

### 5. Tool identity (`extension/src/page-api/tool-id.ts`)

Every tool's id is `{serverId}/{toolName}`. Server ids never contain `/`, so the id splits at the first `/`; a tool name may contain `/` itself. A site's tool allowlist (`agent.requestPermissions({ tools })`) and a policy rule's `resource.tool` both name tools this way.

## Permissions

There's no separate host-level permission module. Every tool list and tool call — whichever runtime it's on — goes through the same chokepoint the rest of the page API uses: `requireAction(ctx, sender, 'tool.list' | 'tool.call', { resource })`, which calls into the `PolicyEngine`. See [PERMISSIONS.md](PERMISSIONS.md) for the full tier ladder, the `mcp:tools.list`/`mcp:tools.call` scopes, and how a site's own tools (`page:`/`site:` servers) get one gate with no allowlist of their own.

## Server Lifecycle

A server's status is one of two states, shown in the sidebar's Tools panel (Settings → Harbor's built-in model → Tools): **Running** or **Stopped** (plus **Running (Stub)**, above, for a `js` server with no bridge). "Running" is in-memory state — whether the server has a live session right now, not anything stored. Starting a server successfully persists `autostart: true` on its manifest, plus whatever `tools/list` returned; stopping clears `autostart`. On the next extension load, every server with `autostart: true` is started again automatically — that's Harbor's restart policy, not "none". There's still no crash detection or process isolation mode beyond that — a running server either answers a call or it doesn't.

## Error Codes

See [WEB_AGENTS_API.md § Error Handling](WEB_AGENTS_API.md#error-handling) for the full list. From this layer:

| Code | Meaning |
|------|---------|
| `ERR_PERMISSION_DENIED` | The caller lacks the required scope, or declined the prompt |
| `ERR_TOOL_FAILED` | The tool call failed — a down server, a protocol error, or a timeout |
| `ERR_MCP_REGISTER` / `ERR_MCP_UNREGISTER` | Registering or unregistering a site's own MCP server failed |

## Security Considerations

1. **Origin-scoped tools.** A site's own tools (page or registered-server) never leave the tab that offers them, and reach an agent under a name Harbor builds from the page's host, which the site can't forge — see [PERMISSIONS.md § Tool spoofing](PERMISSIONS.md#5-handle-the-new-error-shapes).
2. **No payload logging.** The audit log (`extension/src/policy/audit.ts`) records tool/server ids, never arguments or results.
3. **Sandboxed JS, with two gaps.** A JS server's `fetch` is gated by `capabilities.network.hosts`, but only as an on/off switch — once any host is declared, `fetch` reaches any host. JS servers have no filesystem access at all. And `MCP.requestHost('http.get', ...)` bypasses `capabilities.network` entirely: it's open to every JS server, regardless of what the manifest declares, as long as the URL is `https://`. Only the browser-capture host methods (`browser.*`) are gated to the sidebar/Tool Tester origin.
4. **One gate for the person's own tools, a different one for a site's own.** The person's installed MCP servers need `mcp:tools.list`/`mcp:tools.call` and a per-tool allowlist; a site's own tools ride on the grant that let the run or chat start in the first place. See [PERMISSIONS.md § Your tools](PERMISSIONS.md#part-2-for-site-authors).
