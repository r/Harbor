# JavaScript MCP Server Specification

## Overview

A JavaScript MCP server is plain JS that speaks MCP's JSON-RPC over `MCP.readLine()` / `MCP.writeLine()` instead of real stdio. Harbor runs it inside the native bridge's QuickJS engine (`bridge-rs/src/js`), a real process on the person's machine, separate from the browser.

- **Lower barrier to entry** — no compilation step, familiar language
- **Faster iteration** — bundle and deploy JS without a build toolchain
- **Capability-gated, mostly** — the bridge decides what the script can reach for most things; `MCP.requestHost('http.get', ...)` is the one exception, open to every JS server regardless of its declared capabilities (see below)

## Where it runs

```
┌───────────────────────────────┐        ┌──────────────────────────────────┐
│  Firefox Extension            │        │  Native Bridge (Rust process)     │
│  (js-runtime/session.ts)      │  JSON  │  (bridge-rs/src/js)                │
│  sends js.start_server,       │◄──────►│  QuickJS context per server:      │
│  js.call, js.stop_server      │        │  MCP, process.env, console, fetch │
└───────────────────────────────┘        └──────────────────────────────────┘
```

If the bridge isn't connected, Harbor falls back to a stub that tells the person how to start it. One bundled server (`echo-js`) also ships a pre-bundled Web Worker as a fallback so it still works without the bridge; that worker has its own minimal environment (see [Builtin-worker fallback](#builtin-worker-fallback)) and isn't how custom servers run.

## Available Globals (QuickJS, in the bridge)

### `MCP` — MCP protocol interface

#### `MCP.readLine(): Promise<string>`

Resolves with the next JSON-RPC request as a raw string.

```javascript
const line = await MCP.readLine();
const request = JSON.parse(line);
```

#### `MCP.writeLine(json: string): void`

Sends a JSON-RPC response.

```javascript
MCP.writeLine(JSON.stringify(response));
```

#### `MCP.requestHost(method: string, params?: object): Promise<unknown>`

Asks the Harbor extension to do something the sandbox can't do itself. Two different gates apply, depending on the method:

- `browser.capturePage`, `browser.getCookies`, `browser.loginThenCapture`, `browser.ensureLogin` — browser-capture methods. The extension checks the call's origin and only answers these from the Harbor sidebar/Tool Tester.
- `http.get` — a GET request run from the extension instead of the sandbox. This one is open to **any** JS server: there's no origin check and no tie to the manifest's declared `capabilities.network.hosts`. It only requires an `https://` URL and sends no cookies.

Most servers never need this.

### `fetch(url, options)` — gated fetch

Only defined at all when the manifest's `capabilities.network.hosts` is non-empty. Supports the usual `method`, `headers`, `body` options; requests run from the bridge process, not the browser.

```javascript
// Only defined if capabilities.network.hosts is non-empty.
const response = await fetch('https://api.example.com/data');
const data = await response.json();
```

`capabilities.network.hosts` is currently an on/off switch for `fetch`, not yet a per-host filter — declaring any host turns on network access to any host. Request only what you need; Harbor will tighten this to a real allowlist.

### `process.env` / `process.platform`

```javascript
const apiKey = process.env.API_KEY;
```

`process.platform` is the string `"harbor-bridge"`.

### `console`

`log`, `warn`, `error`, `info`, `debug`. Logs go to the bridge's own log and are forwarded to the extension, which prints them in the browser console prefixed `[JS:<server-id>]`.

### `setTimeout` / `setInterval` / `clearTimeout` / `clearInterval`

Polyfilled; timers are drained between MCP calls, not on a real event loop tick.

### Native QuickJS globals

`JSON`, `Promise`, `Map`, `Set`, `Math`, `Date`, `RegExp` — ordinary ECMAScript, not anything Harbor adds.

### Not available

- `eval` — removed
- `crypto`, `TextEncoder` / `TextDecoder`, `URL` — not polyfilled; don't rely on them
- `XMLHttpRequest`, `WebSocket`, `importScripts` — never defined
- `chrome.*` / `browser.*` — the bridge has no browser extension APIs

---

## Minimal Example

```javascript
async function main() {
  console.log('MCP server starting...');

  while (true) {
    const line = await MCP.readLine();
    let request;

    try {
      request = JSON.parse(line);
    } catch (e) {
      console.error('Failed to parse request:', e);
      continue;
    }

    let response;

    switch (request.method) {
      case 'tools/list':
        response = {
          jsonrpc: '2.0',
          id: request.id,
          result: {
            tools: [
              {
                name: 'greet',
                description: 'Say hello',
                inputSchema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'Name to greet' }
                  },
                  required: ['name']
                }
              }
            ]
          }
        };
        break;

      case 'tools/call':
        const toolName = request.params?.name;
        const args = request.params?.arguments || {};

        if (toolName === 'greet') {
          response = {
            jsonrpc: '2.0',
            id: request.id,
            result: {
              content: [
                { type: 'text', text: `Hello, ${args.name || 'World'}!` }
              ]
            }
          };
        } else {
          response = {
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` }
          };
        }
        break;

      default:
        response = {
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32601, message: 'Method not found' }
        };
    }

    MCP.writeLine(JSON.stringify(response));
  }
}

main().catch(err => console.error('Server error:', err));
```

---

## API Server Example (with Network Access)

```javascript
async function main() {
  const API_KEY = process.env.WEATHER_API_KEY;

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
            name: 'weather.get',
            description: 'Get weather for a city',
            inputSchema: {
              type: 'object',
              properties: {
                city: { type: 'string' }
              },
              required: ['city']
            }
          }]
        }
      };
    } else if (request.method === 'tools/call' && request.params?.name === 'weather.get') {
      try {
        const city = request.params.arguments.city;
        const res = await fetch(
          `https://api.openweathermap.org/data/2.5/weather?q=${city}&appid=${API_KEY}`
        );
        const data = await res.json();

        response = {
          jsonrpc: '2.0',
          id: request.id,
          result: {
            content: [{
              type: 'text',
              text: `Weather in ${city}: ${data.weather[0].description}, ${Math.round(data.main.temp - 273.15)}°C`
            }]
          }
        };
      } catch (err) {
        response = {
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32000, message: err.message }
        };
      }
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

main();
```

---

## Manifest Configuration

JS-specific fields on the manifest Harbor reads (see [MCP_MANIFEST_SPEC.md](./MCP_MANIFEST_SPEC.md) for the fields every server shares):

```json
{
  "id": "weather-js",
  "name": "Weather Server",
  "version": "1.0.0",
  "runtime": "js",

  "scriptUrl": "https://example.com/weather-server.js",

  "capabilities": {
    "network": {
      "hosts": ["api.openweathermap.org"]
    }
  },

  "secretsDecl": [
    { "name": "WEATHER_API_KEY", "label": "Weather API key" }
  ],

  "tools": [
    {
      "name": "weather.get",
      "description": "Get weather for a city",
      "inputSchema": {
        "type": "object",
        "properties": {
          "city": { "type": "string" }
        },
        "required": ["city"]
      }
    }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `runtime` | `"js"` | **Yes** | Selects the JS runtime |
| `scriptUrl` | string | One of | URL to fetch the JS bundle from |
| `scriptBase64` | string | these | Base64-encoded JS bundle, embedded in the manifest |
| `capabilities.network.hosts` | string[] | No | Non-empty turns on `fetch` inside the sandbox (see the caveat above) |
| `secretsDecl` | array | No | Declares secrets the person fills in from the Harbor sidebar; values land in `process.env` |

---

## Bundling Recommendations

`importScripts` isn't available and npm packages can't be loaded directly, so bundle your server code:

### Using esbuild

```bash
esbuild src/server.js --bundle --format=iife --outfile=dist/server.js
```

### Using rollup

```bash
rollup src/server.js --file dist/server.js --format=iife
```

### Using webpack

```javascript
// webpack.config.js
module.exports = {
  entry: './src/server.js',
  output: {
    filename: 'server.js',
    iife: true
  },
  target: 'webworker'
};
```

---

## Debugging

### Console Output

`console.log` / `warn` / `error` calls land in the browser's developer console prefixed `[JS:<server-id>]`.

### Common Errors

**`ReferenceError: fetch is not defined`**
- `fetch` is only defined at all when `capabilities.network.hosts` is non-empty in the manifest. There's no separate "access denied" error — with an empty or missing list, `fetch` simply doesn't exist.

**"JS server failed to initialize within timeout"**
- Only applies to the builtin-worker fallback below — check for a syntax error in the bundled code

**"Failed to parse request"**
- Make sure you're parsing the line returned by `MCP.readLine()` as JSON

---

## Builtin-worker fallback

If the bridge isn't connected, `echo-js` (and only `echo-js` today) falls back to a real in-browser Web Worker with its own, much smaller sandbox: `fetch`, `XMLHttpRequest`, `WebSocket` and `importScripts` are deleted outright (no proxied `fetch`), and logs are prefixed `[JS MCP]` instead of `[JS:<server-id>]`. Any other JS server without a bridge connection gets a stub that explains how to start the bridge, rather than running at all.

---

## Comparison: JS vs WASM Servers

| Aspect | JS Server | WASM Server |
|--------|-----------|-------------|
| Language | JavaScript | Rust, Go, C/C++ |
| Runs in | The native bridge's QuickJS (a separate process) | The browser extension, via WASI |
| Network/filesystem access | Capability-gated `fetch`, no filesystem | None today — see [MCP_WASM_MANIFEST_SPEC.md](./MCP_WASM_MANIFEST_SPEC.md) |
| Development | Fast iteration | Compile step |
| Requires | The native bridge running | Nothing extra |
