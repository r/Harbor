# Web Agent API Examples

Working examples demonstrating the Web Agent API (`LanguageModel` and `window.agent`).

## Examples

| Example | Description | Permissions Used |
|---------|-------------|------------------|
| [basic-chat.html](./basic-chat.html) | Simple chat interface with streaming | `model:prompt` |
| [agent-with-tools.html](./agent-with-tools.html) | Agent task runner with MCP tools | `model:prompt`, `model:tools`, `mcp:tools.list`, `mcp:tools.call` |
| [page-analyzer.html](./page-analyzer.html) | Analyze current tab content | `model:prompt`, `browser:activeTab.read` |

## Running the Examples

1. **Install an implementation**: Make sure Harbor (or another Web Agent API implementation) is installed
2. **Open an example**: Open any `.html` file in your browser
3. **Grant permissions**: When prompted, grant the required permissions
4. **Interact**: Use the example as described

## Requirements

- A Web Agent API implementation installed (e.g., Harbor)
- At least one AI backend configured (Ollama, OpenAI, etc.)
- For [agent-with-tools.html](./agent-with-tools.html): at least one MCP server connected, **and** its tools allowlisted when you grant `mcp:tools.call` (`tools: [...]` on `requestPermissions()`) — a connected tool Harbor hasn't allowlisted for the site is never offered to the model
- For [page-analyzer.html](./page-analyzer.html): the `browserInteraction` or `browserControl` feature flag turned on in Harbor's sidebar (both are off by default) — `browser:activeTab.read` needs one of them

**Testing these examples or your own app?** See [Testing your app](../../docs/TESTING_YOUR_APP.md) — generate a test harness (mock + E2E) from the Harbor repo with `scripts/generate-test-harness.mjs`.

## Using in Your Own Projects

These examples are designed to be copy-paste friendly. Key patterns:

### Check for Web Agent API Availability

```javascript
function webAgentApiAvailable() {
  if (typeof window.agent === 'undefined' || !('LanguageModel' in self)) {
    console.log('Web Agent API not available');
    return false;
  }
  return true;
}
```

### Request Permissions

`LanguageModel.create()` shows its own permission prompt for `model:prompt`. Use `requestPermissions()` for scopes it doesn't cover, such as reading the active tab:

```javascript
const result = await window.agent.requestPermissions({
  scopes: ['browser:activeTab.read'],
  reason: 'Explain why you need this'
});

if (!result.granted) {
  console.log('Permission denied');
  return;
}
```

### Create a Session

```javascript
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are a helpful assistant.' }]
});

// Non-streaming
const response = await session.prompt('Hello');

// Streaming — a ReadableStream yielding plain string deltas (Prompt API compatible).
for await (const chunk of session.promptStreaming('Hello')) {
  document.body.textContent += chunk;
}

// Clean up
session.destroy();
```

### Run an Agent Task

`agent.run()` yields **typed events**, and requires the `toolCalling` feature flag in Harbor's sidebar, plus `requestPermissions()` for `model:prompt`/`model:tools` (and, to use an installed tool, `mcp:tools.list`/`mcp:tools.call` and a `tools` allowlist naming it).

```javascript
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['brave-search/search'],
  reason: 'Find information',
});

for await (const event of window.agent.run({
  task: 'Find information about...',
  maxToolCalls: 5
})) {
  switch (event.type) {
    case 'thinking':    console.log('thinking:', event.content); break;
    case 'tool_call':   console.log('calling:', event.tool, event.args); break;
    case 'tool_result': console.log('result:', event.tool, event.result); break;
    case 'final':       console.log('done:', event.output); break;
    case 'error':       console.error('error:', event.error); break;
  }
}
```

## License

These examples are part of the Web Agent API specification and are available under the same license.

---

**Author**: Raffi Krikorian

