# MCP Server Authoring Guide

This guide explains how to write MCP (Model Context Protocol) servers for Harbor. Whether you're building a quick prototype or a production-ready integration, this document covers everything you need to know.

## Table of Contents

1. [Choosing a Runtime](#choosing-a-runtime)
2. [JavaScript Servers](#javascript-servers)
3. [WASM Servers (Rust)](#wasm-servers-rust)
4. [Manifest Reference](#manifest-reference)
5. [MCP Protocol Basics](#mcp-protocol-basics)
6. [Adding Capabilities](#adding-capabilities)
7. [OAuth Integration](#oauth-integration)
8. [Testing Your Server](#testing-your-server)
9. [Publishing](#publishing)

---

## Choosing a Runtime

Harbor supports two server runtimes:

| | JavaScript | WASM (Rust) |
|---|---|---|
| **Development Speed** | Fast - no build step | Slower - requires compilation |
| **Ecosystem** | npm packages (bundled) | Cargo crates |
| **Performance** | Good | Excellent |
| **Runs in** | The native bridge's QuickJS | The browser extension, via WASI |
| **Network access** | Capability-gated `fetch`, via the bridge | None today |
| **Best For** | API wrappers, prototypes | Sandboxed computation with no network needs |

**Choose JavaScript if:**
- You want to iterate quickly
- You're wrapping an HTTP API
- You're comfortable with JavaScript

**Choose WASM if:**
- Your server doesn't need the network or filesystem
- You need high performance
- You're comfortable with Rust (or another language that targets `wasm32-wasip1`)

---

## JavaScript Servers

### Minimal Example

```javascript
async function main() {
  while (true) {
    const line = await MCP.readLine();
    const request = JSON.parse(line);
    
    let response;
    
    if (request.method === 'tools/list') {
      response = {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          tools: [{
            name: 'greet',
            description: 'Say hello to someone',
            inputSchema: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Name to greet' }
              },
              required: ['name']
            }
          }]
        }
      };
    } else if (request.method === 'tools/call') {
      const name = request.params?.arguments?.name || 'World';
      response = {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          content: [{ type: 'text', text: `Hello, ${name}!` }]
        }
      };
    } else {
      response = {
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: 'Method not found' }
      };
    }
    
    MCP.writeLine(JSON.stringify(response));
  }
}

main().catch(console.error);
```

### Available Globals

| Global | Description |
|--------|-------------|
| `MCP.readLine()` | Read next JSON-RPC request (returns Promise) |
| `MCP.writeLine(str)` | Write JSON-RPC response |
| `MCP.requestHost(method, params)` | Ask the extension to run a host-mediated action: browser-capture methods (gated to the Harbor sidebar/Tool Tester), or `http.get` (open to any server, `https://` only, no capability check); most servers don't need either |
| `fetch(url, opts)` | Only defined if `capabilities.network.hosts` is non-empty — currently on/off, not yet a per-host filter |
| `process.env` | Environment variables and secrets |
| `console.*` | Logging, prefixed `[JS:<server-id>]` in the browser console |
| `JSON`, `Promise`, `Map`, `Set`, `Date` | Native QuickJS — not Harbor additions |
| `setTimeout`/`setInterval`/`clearTimeout`/`clearInterval` | Polyfilled; drained between MCP calls |

Not available: `crypto`, `TextEncoder`/`TextDecoder`, `URL`. Don't rely on them.

### Blocked Globals

These are never defined in the sandbox:
- `XMLHttpRequest`, `WebSocket` - use `fetch` instead
- `importScripts` - bundle your dependencies
- `chrome.*` / `browser.*` - the bridge has no browser extension APIs
- `eval` - removed

### Making API Requests

```javascript
// Only works if capabilities.network.hosts is non-empty in the manifest
const response = await fetch('https://api.example.com/data', {
  method: 'POST',
  headers: {
    'Authorization': `Bearer ${process.env.API_KEY}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({ query: 'hello' })
});

const data = await response.json();
```

### Bundling Dependencies

Since `importScripts` is disabled, bundle your dependencies:

```bash
# Using esbuild (recommended)
esbuild src/server.js --bundle --format=iife --outfile=dist/server.js

# Using rollup
rollup src/server.js --file dist/server.js --format=iife
```

### JavaScript Manifest

```json
{
  "id": "my-js-server",
  "name": "My Server",
  "version": "1.0.0",
  "description": "A JavaScript MCP server",
  "runtime": "js",
  "scriptUrl": "server.js",

  "capabilities": {
    "network": {
      "hosts": ["api.example.com"]
    }
  },

  "secretsDecl": [
    { "name": "API_KEY", "label": "Your API key" }
  ],

  "tools": [
    {
      "name": "my_tool",
      "description": "Does something useful",
      "inputSchema": {
        "type": "object",
        "properties": {
          "input": { "type": "string" }
        },
        "required": ["input"]
      }
    }
  ]
}
```

---

## WASM Servers (Rust)

### Project Setup

```bash
# Create new project (cargo new refuses an existing directory, even an empty one; use init instead)
cargo init --name my-mcp-server .

# Add wasm target
rustup target add wasm32-wasip1

# Add dependencies to Cargo.toml
```

**Cargo.toml:**
```toml
[package]
name = "my-mcp-server"
version = "0.1.0"
edition = "2021"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
serde_json = "1.0"

[profile.release]
opt-level = "s"
lto = true
```

### Minimal Example

```rust
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};

#[derive(Deserialize)]
struct Request {
    id: serde_json::Value,
    method: String,
    #[serde(default)]
    params: serde_json::Value,
}

#[derive(Serialize)]
struct Response {
    jsonrpc: &'static str,
    id: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<RpcError>,
}

#[derive(Serialize)]
struct RpcError {
    code: i64,
    message: String,
}

fn main() {
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(raw) = line else { continue };
        if raw.trim().is_empty() { continue }
        
        let request: Request = match serde_json::from_str(&raw) {
            Ok(r) => r,
            Err(_) => {
                write_error(serde_json::Value::Null, -32700, "Parse error");
                continue;
            }
        };
        
        handle_request(request);
    }
}

fn handle_request(req: Request) {
    match req.method.as_str() {
        "tools/list" => {
            let result = serde_json::json!({
                "tools": [{
                    "name": "greet",
                    "description": "Say hello",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" }
                        },
                        "required": ["name"]
                    }
                }]
            });
            write_result(req.id, result);
        }
        "tools/call" => {
            let name = req.params
                .get("arguments")
                .and_then(|a| a.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("World");
            
            let result = serde_json::json!({
                "content": [{ "type": "text", "text": format!("Hello, {}!", name) }]
            });
            write_result(req.id, result);
        }
        _ => write_error(req.id, -32601, "Method not found"),
    }
}

fn write_result(id: serde_json::Value, result: serde_json::Value) {
    let response = Response {
        jsonrpc: "2.0",
        id,
        result: Some(result),
        error: None,
    };
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &response).ok();
    writeln!(out).ok();
    out.flush().ok();
}

fn write_error(id: serde_json::Value, code: i64, message: &str) {
    let response = Response {
        jsonrpc: "2.0",
        id,
        result: None,
        error: Some(RpcError { code, message: message.to_string() }),
    };
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &response).ok();
    writeln!(out).ok();
    out.flush().ok();
}
```

### Building

```bash
cargo build --release --target wasm32-wasip1
```

The WASM binary will be at `target/wasm32-wasip1/release/my-mcp-server.wasm` (Cargo keeps the hyphens from the package name).

### WASM Manifest

```json
{
  "id": "my-wasm-server",
  "name": "my-wasm-server",
  "version": "1.0.0",
  "description": "A WASM MCP server",

  "runtime": "wasm",
  "moduleUrl": "target/wasm32-wasip1/release/my-mcp-server.wasm",

  "tools": [
    {
      "name": "greet",
      "description": "Say hello",
      "inputSchema": {
        "type": "object",
        "properties": {
          "name": { "type": "string" }
        },
        "required": ["name"]
      }
    }
  ]
}
```

---

## Manifest Reference

### Required Fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | The server's ID, unique among installed servers. Harbor names each tool `<id>/<tool>`, so the ID can't contain `/`; Harbor refuses to install a server whose ID does |
| `name` | string | Display name |
| `version` | string | Semver version, by convention (Harbor doesn't validate it) |

### Runtime-Specific Fields

**JavaScript:**
| Field | Description |
|-------|-------------|
| `runtime` | Must be `"js"` |
| `scriptUrl` | URL/path to JS file |
| `scriptBase64` | Or base64-encoded JS |

**WASM:**
| Field | Description |
|-------|-------------|
| `moduleUrl` | URL/path to the `.wasm` file |
| `moduleBytesBase64` | Or base64-encoded module bytes — prefer this; see [MCP_WASM_MANIFEST_SPEC.md](../docs/MCP_WASM_MANIFEST_SPEC.md) |

### Optional Fields

| Field | Type | Description |
|-------|------|-------------|
| `displayName`, `description`, `author`, `license`, `homepage`, `repository`, `keywords` | — | For humans only; Harbor doesn't read any of these |
| `capabilities.network.hosts` | string[] | JS only; turns on `fetch` |
| `secretsDecl` | array | API keys, tokens the person fills in from the sidebar |
| `oauth` | object | OAuth provider, scopes, token env var |
| `tools` | array | Tool declarations |

---

## MCP Protocol Basics

MCP uses JSON-RPC 2.0 over stdio. Your server must handle these methods:

### `tools/list`

Returns available tools.

**Request:**
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/list"
}
```

**Response:**
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "tools": [
      {
        "name": "tool_name",
        "description": "What this tool does",
        "inputSchema": {
          "type": "object",
          "properties": { ... },
          "required": [...]
        }
      }
    ]
  }
}
```

### `tools/call`

Executes a tool.

**Request:**
```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "tool_name",
    "arguments": { "arg1": "value1" }
  }
}
```

**Response (success):**
```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "content": [
      { "type": "text", "text": "Tool output here" }
    ]
  }
}
```

**Response (error):**
```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "error": {
    "code": -32000,
    "message": "Something went wrong"
  }
}
```

### Error Codes

| Code | Meaning |
|------|---------|
| -32700 | Parse error |
| -32600 | Invalid request |
| -32601 | Method not found |
| -32602 | Invalid params |
| -32603 | Internal error |
| -32000 to -32099 | Server-defined errors |

---

## Adding Capabilities

### Network Access

JS servers only — WASM servers have no network access today.

```json
{
  "capabilities": {
    "network": {
      "hosts": ["api.github.com", "*.googleapis.com"]
    }
  }
}
```

A non-empty `hosts` list turns on the sandbox's `fetch`; it's currently on/off rather than a per-host allowlist, so request only what you need and treat any host as reachable once it's on.

### Secrets

```json
{
  "secretsDecl": [
    { "name": "GITHUB_TOKEN", "label": "GitHub personal access token" }
  ]
}
```

The person fills in the value from Harbor's sidebar ("Configure"). Access it in code:
```javascript
const token = process.env.GITHUB_TOKEN;
```

---

## OAuth Integration

For APIs requiring OAuth, Harbor has a built-in flow for Google and GitHub.

### Manifest Configuration

```json
{
  "oauth": {
    "provider": "google",
    "scopes": [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send"
    ],
    "tokenEnvVar": "GMAIL_ACCESS_TOKEN"
  }
}
```

No separate `secretsDecl` entry is needed for the token — Harbor injects it straight from the OAuth flow.

### Using the Token

```javascript
const token = process.env.GMAIL_ACCESS_TOKEN;

const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages', {
  headers: {
    'Authorization': `Bearer ${token}`
  }
});
```

Harbor handles:
- OAuth authorization flow
- Token storage
- Token refresh when the server starts (Start, or an autostart). A running server keeps its original token until it's restarted — on a 401, stop and start it

---

## Testing Your Server

### Local Testing

There's no local harness for a JS server today: it depends on the `MCP` global the bridge's QuickJS engine injects, which plain Node doesn't provide, so `node server.js` fails with `ReferenceError: MCP is not defined`. To iterate, install the server in Harbor and watch the browser console (below), or write your own `MCP` stub if you need to run the protocol logic outside Harbor.

### Testing with Harbor

There's no "Add Server" dialog. From **Settings → Harbor's built-in model → Tools** (shown only while Harbor's built-in model is selected):

1. **JS server:** serve your directory over HTTP and install by URL in the Directory, or zip `manifest.json` with your script and install the zip. Either way, set `runtime: "js"` explicitly.
2. **WASM server:** use **+ File** and pick the built `.wasm` directly — a URL or zip install currently falls back to a non-functional stub for WASM (see [MCP_WASM_MANIFEST_SPEC.md](../docs/MCP_WASM_MANIFEST_SPEC.md)).
3. Use the Harbor sidebar to test tool calls.

### Debugging

**JavaScript:**
- `console.log` output appears in the browser's DevTools console, prefixed `[JS:<server-id>]`
- Check that the bridge is connected if nothing shows up at all

**WASM:**
- `eprintln!` output doesn't currently surface anywhere Harbor shows you — stderr is folded into the same stream as a tool's JSON-RPC output, and any line that doesn't parse as JSON is silently dropped. Don't rely on it for debugging; test your logic outside WASI first.
- Check WASI compatibility issues
- Remember each call runs in a fresh WASI instance — no in-memory state between calls

---

## Publishing

### Checklist

- [ ] `id` and `name` are set, `id` has no `/`
- [ ] Tools are documented with descriptions
- [ ] Network capability (JS only) is minimized to the hosts you actually call
- [ ] README explains installation and usage
- [ ] License is specified

### Distribution Options

1. **URL-based**: host `manifest.json` and the server file on a web server
2. **Embedded**: embed the server code as base64 directly in the manifest
3. **Zip**: a `.zip` or `.mcp.zip` containing `manifest.json` plus the script or `.wasm` file it names

### Manifest with Embedded Code

```json
{
  "id": "my-server",
  "name": "my-server",
  "version": "1.0.0",
  "runtime": "js",
  "scriptBase64": "YXN5bmMgZnVuY3Rpb24gbWFpbi..."
}
```

Generate base64:
```bash
base64 -i server.js | tr -d '\n'
```

---

## Examples

For complete working examples, see:

- **[builtin/echo-js](./builtin/echo-js/)** - Simple JavaScript server
- **[builtin/time-wasm](./builtin/time-wasm/)** - Simple WASM server
- **[examples/gmail](./examples/gmail/)** - Real-world API integration with OAuth

---

## Resources

- [MCP Specification](https://modelcontextprotocol.io/)
- [Manifest Spec](../docs/MCP_MANIFEST_SPEC.md)
- [JS Server Spec](../docs/JS_MCP_SERVER_SPEC.md)
- [WASM Manifest Spec](../docs/MCP_WASM_MANIFEST_SPEC.md)
- [JSON-RPC 2.0](https://www.jsonrpc.org/specification)
