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
| `js` | The bridge's QuickJS sandbox (`bridge-rs/src/js/`); a small set of bundled "built-in" servers fall back to an in-browser Worker/iframe sandbox when the bridge isn't connected (`extension/src/js-runtime/`) | Native messaging (`js.start_server`/`js.call`/`js.stop_server`/`js.list_servers`) |
| `remote` | Wherever the URL points — a site's own server (`agent.mcp.register()`) or one the person adds from the sidebar | A direct connection from the extension: SSE, WebSocket or streamable HTTP (`extension/src/mcp/remote-transport.ts`, `site-servers.ts`) |

There is no generic subprocess MCP client in the bridge: nothing spawns `npx`, `uvx` or a Docker container, and there's no `host/*.ts` module tree. Server lifecycle, tool registration and permission checks all live where the call itself is handled, not in a separate host layer.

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
                      │  │  fetch (host allowlist)        │ │
                      │  │  fs (path allowlist)           │ │
                      │  │  MCP.requestHost (browser       │ │
                      │  │  capture, via host_request)     │ │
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

Runs a `wasm`-runtime server's module directly in the extension, no bridge needed. `runtime.ts` tracks running servers and their tools; `session.ts` drives one server's request/response cycle.

### 2. JS sandbox (`bridge-rs/src/js/`)

`mod.rs` holds the registry of running JS servers and the `start_server`/`stop_server`/`call_server`/`list_servers` entry points the `js.*` RPC methods call. `runtime.rs` runs the server's code in a QuickJS engine; `sandbox.rs` defines its `Capabilities`: a `network.allowed_hosts` glob list for `fetch`, and a `filesystem` path allowlist. A JS server also gets `MCP.requestHost`, which round-trips through a `host_request`/`host_response` pair to ask the extension to open or read a tab (browser capture).

A JS server needs the bridge connected. Without it, the sidebar shows it as **Running (Stub)**; the small set of bundled "built-in" servers (for example `echo-js`) instead fall back to an in-browser Worker/iframe sandbox (`extension/src/js-runtime/`, `js-runtime/sandbox.html`), so they still work with no bridge.

### 3. Remote and site MCP transports (`extension/src/mcp/`)

`remote-transport.ts` implements SSE, WebSocket and streamable-HTTP client transports, used both for a `remote`-runtime installed server and for a site's own server registered with `agent.mcp.register()` (tracked per tab in `site-servers.ts`; see [WEB_AGENTS_API.md's `agent.mcp.register()`](WEB_AGENTS_API.md#mcp-and-chat-byoc) section). Harbor makes these connections itself — the agent working on a page's behalf never sees the server's URL.

### 4. Safari tool registry (`bridge-rs/src/mcp/mod.rs`)

Safari's native messaging is HTTP-only, and a Web Agent there can't reach the extension's in-browser WASM/remote servers directly. The extension syncs its tool list to the bridge with `mcp.register_tools`/`mcp.unregister_tools`, so `mcp.list_tools`/`mcp.call_tool` can answer over HTTP. This is a registry and relay, not a second place servers run.

### 5. Tool identity (`extension/src/page-api/tool-id.ts`)

Every tool's id is `{serverId}/{toolName}`. Server ids never contain `/`, so the id splits at the first `/`; a tool name may contain `/` itself. A site's tool allowlist (`agent.requestPermissions({ tools })`) and a policy rule's `resource.tool` both name tools this way.

## Permissions

There's no separate host-level permission module. Every tool list and tool call — whichever runtime it's on — goes through the same chokepoint the rest of the page API uses: `requireAction(ctx, sender, 'tool.list' | 'tool.call', { resource })`, which calls into the `PolicyEngine`. See [PERMISSIONS.md](PERMISSIONS.md) for the full tier ladder, the `mcp:tools.list`/`mcp:tools.call` scopes, and how a site's own tools (`page:`/`site:` servers) get one gate with no allowlist of their own.

## Server Lifecycle

A server's status is one of two states, shown in the sidebar's Tools panel: **Running** or **Stopped** (plus **Running (Stub)**, above, for a `js` server with no bridge). Starting or stopping a server flips its manifest's `running` flag in storage and, for a `js` server, calls `js.start_server`/`js.stop_server`. There's no crash detection, restart policy, or process isolation mode — a server either answers or it doesn't.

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
3. **Sandboxed JS.** A JS server's `fetch` and filesystem access are each gated by an explicit allowlist in its `Capabilities`; everything else is unreachable from inside the sandbox.
4. **One gate for the person's own tools, a different one for a site's own.** The person's installed MCP servers need `mcp:tools.list`/`mcp:tools.call` and a per-tool allowlist; a site's own tools ride on the grant that let the run or chat start in the first place. See [PERMISSIONS.md § Your tools](PERMISSIONS.md#part-2-for-site-authors).
