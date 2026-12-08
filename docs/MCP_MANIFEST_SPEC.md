# MCP Server Manifest Specification

## Overview

The MCP manifest is the JSON Harbor reads to install and run an MCP server. There's one manifest shape, shared by JS servers, WASM servers and remote servers; this document covers the fields every runtime shares. [JS_MCP_SERVER_SPEC.md](./JS_MCP_SERVER_SPEC.md) and [MCP_WASM_MANIFEST_SPEC.md](./MCP_WASM_MANIFEST_SPEC.md) cover the fields specific to each runtime.

Harbor doesn't install servers from a package registry (no npm/PyPI/Docker/binary fetch-and-run). A manifest either embeds the server's code directly, or points at a URL/zip Harbor fetches once and then embeds the same way. From that point, Harbor always runs the code itself — in its own QuickJS (JS) or WASI (WASM) sandbox, or by connecting to the URL it names (remote).

## How a server gets installed

There's no "MCP Servers" panel or "Add Server" dialog. **Settings → Harbor's built-in model → Tools** (shown only while Harbor's built-in model is selected) has three entry points:

- **Directory** (`extension/src/directory.html`) — one-click install of the servers Harbor bundles, plus a URL field and a drag-and-drop/file-picker for `.json`, `.mcp.json` and `.zip`/`.mcp.zip` files. A URL or zip install through here needs `runtime` set in the manifest (see **Root Fields** below). Two sub-modes:
  - **Manifest URL** — a JSON file, either already carrying its code (`scriptBase64` / `moduleBytesBase64`) or naming it via `scriptUrl` / `moduleUrl` resolved relative to that URL; Harbor fetches the code once and embeds it.
  - **Zip file** — a `manifest.json` plus the script or `.wasm` file it names, zipped together (stored, uncompressed, or deflate).
- **+ File** — uploads a `.wasm` file, or a raw `.json` manifest, straight to the background, without fetching anything. A manifest here can guess `runtime` from which fields are present, but a relative `scriptUrl`/`moduleUrl` won't resolve — only an embedded (`scriptBase64`/`moduleBytesBase64`) or absolute-URL manifest actually runs.
- **+ Remote** — a form for adding a `remote`-runtime server directly (URL, transport, optional auth header).

## Minimal Example

```json
{
  "id": "my-server",
  "name": "My MCP Server",
  "version": "1.0.0",
  "runtime": "js",
  "scriptUrl": "server.js"
}
```

## Full Example

A server with secrets and OAuth:

```json
{
  "id": "gmail-harbor",
  "name": "Gmail (Harbor)",
  "version": "1.0.0",
  "runtime": "js",
  "scriptUrl": "gmail-harbor.js",

  "capabilities": {
    "network": { "hosts": ["gmail.googleapis.com"] }
  },

  "oauth": {
    "provider": "google",
    "scopes": [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send"
    ],
    "tokenEnvVar": "GMAIL_ACCESS_TOKEN"
  },

  "tools": [
    { "name": "search_emails", "description": "Search emails using Gmail query syntax" }
  ]
}
```

---

## Schema Reference

### Root Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | **Yes** | Unique among installed servers. Harbor names each tool `<id>/<toolName>`, so `id` can't contain `/`; Harbor refuses to install one that does |
| `name` | string | **Yes** | Display name |
| `version` | string | By convention | Not validated by Harbor today, but every bundled and example manifest sets it |
| `runtime` | `"js"` \| `"wasm"` \| `"remote"` | Depends | **Required** for a Directory URL or zip install — without it, the loader doesn't know whether to fetch `scriptUrl` or `moduleUrl`, and the install fails with "No executable code found". Only the sidebar's raw **+ File** JSON upload guesses it from which fields are present (a script → `js`, a module → `wasm`). Set it explicitly either way. |
| `permissions` | string[] | No | Carried through from the manifest, not currently read or enforced by anything — don't rely on it |
| `capabilities.network.hosts` | string[] | No | JS-only; see [JS_MCP_SERVER_SPEC.md](./JS_MCP_SERVER_SPEC.md#available-globals-quickjs-in-the-bridge) |
| `secretsDecl` | SecretDeclaration[] | No | See **Secrets** below |
| `oauth` | OAuth | No | See **OAuth** below |
| `tools` | Tool[] | No | Static tool declarations; see **Tools** below |
| `autostart` | boolean | No | Harbor sets this itself the first time a server starts successfully, so it restarts automatically next time; not something you need to set |

`description`, `displayName`, `author`, `license`, `homepage`, `repository` and `keywords` are common in Harbor's own manifests but are for humans only — Harbor doesn't read any of them.

### Runtime-specific fields

JS servers (`runtime: "js"`): `scriptUrl` or `scriptBase64`. WASM servers (`runtime: "wasm"`): `moduleUrl` (or its alias `wasmUrl`) or `moduleBytesBase64` (or its alias `wasmBase64`). See the runtime-specific specs for the full picture, including a known gap in the URL/zip install path for WASM.

### Remote servers

```json
{
  "id": "my-remote-server",
  "name": "My Remote Server",
  "version": "1.0.0",
  "runtime": "remote",
  "remoteUrl": "https://example.com/mcp",
  "remoteTransport": "sse"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `remoteUrl` | string | **Yes** | The remote MCP endpoint |
| `remoteTransport` | `"sse"` \| `"websocket"` | No | Defaults to `"sse"` |
| `remoteAuthHeader` | string | No | Sent as the `Authorization` header, e.g. `"Bearer <token>"` |

A person's own installed remote servers only support `sse` and `websocket` today (the sidebar's **+ Remote** form offers just those two). Streamable HTTP is the default transport for a *site's* own server registration — `agent.mcp.register()` or `<link rel="mcp-server">` — which is a separate, page-facing mechanism (see [WEB_AGENTS_API.md](WEB_AGENTS_API.md)), not something a person installs here. `document.modelContext` is a different thing: a page's own WebMCP tools, with no transport of its own.

### Secrets

```json
{
  "secretsDecl": [
    { "name": "API_KEY", "label": "Your API key" },
    { "name": "OPTIONAL_TOKEN", "label": "Optional token", "optional": true, "type": "password" }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | **Yes** | Environment variable name the value is injected as |
| `label` | string | **Yes** | Shown next to the input in the sidebar's "Configure" form |
| `type` | `"text"` \| `"password"` | No | Defaults to a plain text input |
| `optional` | boolean | No | Shows "(optional)" as the placeholder; doesn't change anything else |

The person types values into Harbor's sidebar; Harbor stores them locally and injects them into `process.env` for JS servers run through the bridge. WASM servers don't get secrets injected today.

### OAuth

```json
{
  "oauth": {
    "provider": "google",
    "scopes": ["https://www.googleapis.com/auth/gmail.readonly"],
    "tokenEnvVar": "GMAIL_ACCESS_TOKEN",
    "refreshTokenEnvVar": "GMAIL_REFRESH_TOKEN"
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `provider` | `"google"` \| `"github"` | **Yes** | Harbor only has a built-in flow for these two |
| `scopes` | string[] | **Yes** | OAuth scopes to request |
| `tokenEnvVar` | string | **Yes** | Env var the access token is injected as |
| `refreshTokenEnvVar` | string | No | Declared for completeness; Harbor doesn't currently inject a refresh token through it |

Harbor runs the OAuth flow, stores the tokens, and injects the access token before starting the server — but only when the server is installed from the Directory's bundled Gmail card; a URL- or file-installed `oauth` server can't sign in today (see [OAUTH_GUIDE.md](OAUTH_GUIDE.md)). There is a user-supplied-OAuth-app mode: Settings → Harbor's built-in model → App credentials lets a person enter their own Google/GitHub app's Client ID/secret, which Harbor then uses for every `oauth` server. There's no API-enablement wizard — registering scopes and enabling APIs is on the person's Google/GitHub app, outside Harbor.

### Tools

```json
{
  "tools": [
    {
      "name": "search",
      "description": "Search for items",
      "inputSchema": {
        "type": "object",
        "properties": { "query": { "type": "string" } },
        "required": ["query"]
      }
    }
  ]
}
```

Optional. If present, Harbor shows these before the server has ever started. Once a server starts successfully, Harbor replaces this list with whatever `tools/list` actually returns and persists that — so a stale static declaration doesn't linger.

---

## Common Patterns

### Simple API-key server

```json
{
  "id": "openai-server",
  "name": "OpenAI Server",
  "version": "1.0.0",
  "runtime": "js",
  "scriptUrl": "server.js",
  "capabilities": { "network": { "hosts": ["api.openai.com"] } },
  "secretsDecl": [{ "name": "OPENAI_API_KEY", "label": "OpenAI API key" }]
}
```

### GitHub OAuth server

```json
{
  "id": "github-server",
  "name": "GitHub Server",
  "version": "1.0.0",
  "runtime": "js",
  "scriptUrl": "server.js",
  "capabilities": { "network": { "hosts": ["api.github.com"] } },
  "oauth": {
    "provider": "github",
    "scopes": ["repo", "read:user"],
    "tokenEnvVar": "GITHUB_TOKEN"
  }
}
```

### Remote server

```json
{
  "id": "my-remote-server",
  "name": "My Remote Server",
  "version": "1.0.0",
  "runtime": "remote",
  "remoteUrl": "https://example.com/mcp",
  "remoteTransport": "sse"
}
```
