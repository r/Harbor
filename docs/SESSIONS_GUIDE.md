# Sessions Guide

**Choosing Between `LanguageModel.create()` and `agent.sessions.create()`**

Harbor provides two ways to create AI sessions, each designed for different use cases. This guide helps you choose the right one.

---

## Quick Decision Tree

```
Do you need browser access or explicit limits?
│
├── NO  → Use LanguageModel.create()
│         (Simple, Prompt API, LLM-only)
│
└── YES → Use agent.sessions.create()
          (LLM + browser capabilities, a TTL)
```

Sessions carry LLM and browser capabilities only. Neither session type
calls tools directly. A page's own tools go through
`document.modelContext`; the person's installed tools are reachable only
through their agent, in `agent.run()` or `agent.chat.open()`.

---

## Summary Table

| Feature | `LanguageModel.create()` | `agent.sessions.create()` |
|---------|--------------------------------|---------------------------|
| **Purpose** | Simple text generation | LLM + browser capabilities |
| **Implements the Prompt API** | Yes | No |
| **LLM Access** | Yes | Yes |
| **Tool Calling** | No | No (reach tools via `agent.run()`/`agent.chat.open()` instead) |
| **Browser Access** | No | Yes (read, interact, screenshot) |
| **Explicit Limits** | No | Yes (TTL) |
| **Session Type** | Implicit | Explicit |
| **Permission Required** | `model:prompt` | Varies by capabilities |
| **Best For** | Chatbots, text generation | Agents, sandboxed execution |

---

## Implicit Sessions (`LanguageModel`)

### When to Use

- Building a simple chatbot or text completion feature
- You only need LLM prompting (no tools)
- You want standard Prompt API behavior
- You want the simplest possible API

### API

```javascript
// create() asks for model:prompt itself if you don't already have it
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are a helpful assistant.' }],
});

// Simple prompt
const response = await session.prompt('Hello!');

// Streaming — a ReadableStream of string deltas, readable with for-await
for await (const chunk of session.promptStreaming('Write a story')) {
  console.log(chunk);
}

// Clean up
session.destroy();
```

There's no `model` or `provider` option: the person picks what answers, in Harbor.

### Capabilities

Implicit sessions have **default capabilities**:
- **LLM**: Allowed (whichever the person has selected in Harbor)
- **Browser**: Not allowed
- **Limits**: None

### Permission

Requires the `model:prompt` permission. If not already granted, `LanguageModel.create()` asks for it itself, and rejects with `NotAllowedError` on Deny.

---

## Explicit Sessions (`agent.sessions`)

### When to Use

- You need browser access (read pages, interact, screenshots)
- You want to enforce a session TTL
- You need fine-grained control over what the session can do, short of tools

### API

```javascript
const session = await agent.sessions.create({
  name: 'Research Assistant',           // Human-readable name
  reason: 'Help user research topics',  // Shown in permission prompt
  capabilities: {
    llm: {
      provider: 'ollama',               // Optional: specific provider
      model: 'llama3.2:3b'              // Optional: specific model
    },
    browser: ['read', 'screenshot']     // 'read' | 'interact' | 'screenshot'
  },
  limits: {
    ttlMinutes: 30                      // Session expires after 30 minutes
  },
  options: {
    systemPrompt: 'You are a research assistant.',
    temperature: 0.7
  }
});

// Check granted capabilities
console.log('LLM allowed:', session.capabilities.llm.allowed);
console.log('Browser read:', session.capabilities.browser.readActiveTab);

// Use LLM
const response = await session.prompt('What should I research?');

// To use tools, ask the person's agent instead of this session:
// for await (const event of agent.run({ task: '…' })) { … }

// Clean up
await session.terminate();
```

### Capabilities

Explicit sessions have **requested capabilities** bounded by the origin's permissions:
- **LLM**: Allowed if requested and origin has `model:prompt`
- **Browser**: Only the requested browser capabilities
- **Limits**: `ttlMinutes` ends the session when it runs out. There's no session-side tool budget; `agent.run()`'s own `maxToolCalls` governs tool calls the agent makes on the person's behalf.

### Permissions

The session's effective capabilities are the **intersection** of:
1. What you request in `capabilities`
2. What the origin has permission to use

Harbor checks that a session is still alive, and belongs to your origin, before every `prompt()` and `promptStreaming()`. A terminated or expired session fails with `ERR_SESSION_NOT_FOUND`.

Each session also keeps its own internal information-flow labels. Output from a site-owned tool, including tool error text, adds the sensitivity labels Harbor assigns to that site. Those labels carry into later tool calls and model prompts, including streaming and ACP prompts. A destination that does not accept them is refused with `ERR_LABEL_FLOW_BLOCKED`. Pages cannot clear these labels or supply trusted labels themselves; separate sessions keep separate label state. This does not associate native browser reads with a session.

---

## Comparison Examples

### Example 1: Simple Chatbot

**Use `LanguageModel.create()`** — You only need text generation.

```javascript
// Simple and sufficient
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are a friendly chatbot.' }],
});

const response = await session.prompt(userMessage);
displayMessage(response);
```

### Example 2: Research Agent with Tools

**Use `agent.run()`**, not a session — tool calls go through the person's
agent, with its own `maxToolCalls` limiting the run.

```javascript
await agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['brave-search/search', 'memory/save'],
  reason: 'Find and save AI news',
});

for await (const event of agent.run({
  task: 'Find the latest AI developments and save a note about them',
  maxToolCalls: 5  // Prevent runaway tool loops
})) {
  if (event.type === 'final') console.log(event.output);
  if (event.type === 'error') console.error(event.error.code, event.error.message);
}
```

### Example 3: Page Analyzer

**Use `agent.sessions.create()`** — You need browser access.

```javascript
const session = await agent.sessions.create({
  name: 'Page Analyzer',
  capabilities: {
    llm: {},
    browser: ['read', 'screenshot']
  }
});

// Now you can read the active tab within this session's context
```

### Example 4: Prompt API–compatible app

**Use `LanguageModel.create()`** — You want code that works with a browser's native Prompt API too.

```javascript
// This code works with both Harbor and a browser that ships LanguageModel natively
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'Be concise.' }],
});

const response = await session.prompt('Explain quantum computing');
```

---

## Session Management

### Listing Sessions

```javascript
// List all active sessions for this origin
const sessions = await agent.sessions.list();

for (const summary of sessions) {
  console.log(`${summary.sessionId}: ${summary.name || 'Unnamed'}`);
  console.log(`  Type: ${summary.type}`);  // always 'explicit' — only agent.sessions.create() sessions are listed here
  console.log(`  Status: ${summary.status}`);
  console.log(`  Prompts: ${summary.usage.promptCount}`);
}
```

### Getting Session Info

```javascript
const info = await agent.sessions.get(sessionId);
if (info) {
  console.log('Session found:', info.name);
}
```

### Terminating Sessions

```javascript
// For LanguageModel sessions
await session.destroy();

// For agent.sessions sessions
await session.terminate();

// Or by ID
await agent.sessions.terminate(sessionId);
```

---

## Best Practices

1. **Start Simple**: Use `LanguageModel.create()` unless you need explicit capabilities.

2. **Request Minimum Capabilities**: Only request the browser access you actually need.

3. **Set Limits**: For `agent.run()`, always set `maxToolCalls` to prevent runaway agents.

4. **Clean Up**: Always destroy/terminate sessions when done to free resources.

5. **Handle Errors**: Check if capabilities were actually granted before using them.

```javascript
const session = await agent.sessions.create({
  capabilities: { browser: ['read'] }
});

// Check before using
if (session.capabilities.browser.readActiveTab) {
  await agent.browser.activeTab.readability();
} else {
  console.log('Browser access was not granted');
}
```

---

## Related Documentation

- [Developer Guide](./DEVELOPER_GUIDE.md) — Full API reference
- [Web Agent API Explainer](../spec/explainer.md) — Detailed API specification
- [Permission Model](../spec/explainer.md#permission-model) — How permissions work
