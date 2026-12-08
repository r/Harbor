# Web Agent API Demos

Example code showing how web pages can use the **Web Agent API** (`LanguageModel` and `window.agent`) to interact with AI models and MCP tools.

These demos require **Harbor**, an implementation of the Web Agent API.

## Live Demo

Open the [Harbor demo directory](https://r.github.io/Harbor/demo/). The demos follow your system’s light or dark appearance. Shared colors, typography and controls live in `shared/styles.css`.

## Available Demos

| Demo | Description | Path |
|------|-------------|------|
| **Demo Index** | Index page linking to all demos | `/demo/index.html` |
| **Getting Started** | Interactive walkthrough of the Web Agent API | `/demo/web-agents/getting-started/` |
| **AAF Invoice** | Fill and review an invoice using the visitor’s Harbor-selected AI | `/demo/web-agents/aaf-invoice/` |
| **Page Summarizer** | Simple one-click page summarization | `/demo/web-agents/summarizer/` |
| **Time Agent** | Simple MCP time tool demo | `/demo/web-agents/time-agent/` |
| **Bring Your Own Chatbot** | A shop page that opens Harbor's chat with one `agent.chat.open()` call, no chat UI of its own | `/demo/web-agents/bring-your-chatbot/` |
| **Page Tools** | A page offers its own functions with `document.modelContext.registerTool()`, and your own agent calls them through Harbor. There's no Ask button: you ask your agent | `/demo/web-agents/page-tools/` |
| **Basic Actions** | Practice click, fill, and select | `/demo/web-agent-control/basic-actions/` |
| **Multi-step Form** | Form validation and step navigation | `/demo/web-agent-control/multi-step-form/` |
| **Research Agent** | Fetch-based search and synthesis across sites, no tabs or cookies | `/demo/web-agent-control/research-agent/` |

## Quick Start

1. **Build and install the Harbor extension** (see main README)

2. **Install dependencies and start the server**:
   ```bash
   cd demo
   npm install
   npm start
   ```

3. **Open a demo in your browser**:
   - Demo Index: `http://localhost:8000`
   - Getting Started: `http://localhost:8000/web-agents/getting-started/`
   - Page Summarizer: `http://localhost:8000/web-agents/summarizer/`
   - Bring Your Own Chatbot: `http://localhost:8000/web-agents/bring-your-chatbot/`

4. **Grant Permissions**:
   - The demo will request Web Agent API permissions
   - Select the permissions you want to grant
   - Harbor will show a permission prompt

5. **Chat**: open Bring Your Own Chatbot and click **Chat with Acme Shop**. Harbor opens its chat on the page.

## Features Demonstrated

- **Permission Request Flow**: Shows how to request and handle permissions
- **Text Generation**: Basic prompt → response using `LanguageModel`
- **Agent Tasks**: Run autonomous tasks with tool access using `window.agent.run()` — a page can't list the person's installed tools, only name one and ask the agent to use it
- **Streaming Responses**: Both research demos use the configured model through `promptStreaming()`, accumulating its text chunks. Their shared `shared/research.js` helper limits context to three 1,500-character source excerpts, allows two minutes for the stream, and closes the session on success, error or timeout. A failed model request shows an error, never a simulated article.
- **Chat Without Building One**: A page hands the conversation to your agent's chat with `window.agent.chat.open()`

## Demo verification

```bash
npm ci --prefix tests/e2e
cd tests/e2e
npx playwright install firefox
npx playwright test specs/demos/demo-layout.spec.ts specs/demos/demo-behavior.spec.ts
npm run test:browser
npm run test:demo-pages
```

The layout suite checks all 11 pages at 360px and 1280px in both system themes. Behavior tests use page-boundary API fakes to cover consent, tool names, wizard transitions, research streams, cleanup and failure states; they do not replace testing with Harbor, the bridge and a real model. Keep `playwright` and `@playwright/test` at the same version and install the matching Firefox build after updating them. `test:demo-pages` (`test-demo-pages.mjs`) is not a Playwright test: Playwright can't load Harbor into a Firefox tab it drives, so it launches a real Firefox with the built extension itself and checks that `window.agent`/`LanguageModel` actually reach Getting Started, the Summarizer, Time Agent and Bring Your Own Chatbot — a page merely loading proves nothing.

For real interactions, use a temporary Firefox profile and enable **Browser Interaction** for Basic Actions and Multi-step Form, and **Browser Control** for Research Agent. Reload after changing flags. Getting Started and Time Agent ask for the specific built-in time tool as well as its scope; listing a tool does not grant permission to call it. The wizard waits for its own DOM transitions locally—there is no `agent.browser.activeTab.waitForSelector()` API.

## Bring Your Own Chatbot Demo

The "Bring Your Own Chatbot" (BYOC) demo shows a site that doesn't want to build its own chat
UI: it calls `agent.chat.open({ systemPrompt, style })`, and Harbor opens the chat surface on
the page instead, running on the person's own model. The page writes no chat UI of its own.

1. **One call, no chat UI**: The page's only chat-related code is the `agent.chat.open()` call
2. **User Control**: Harbor's chat runs on the person's own model, with their own permissions
3. **Permission Flow**: Harbor asks for `chat:open` when the chat opens, and for `model:prompt` on the first message
4. **Graceful Degradation**: The chat button is hidden, with an explanatory banner, when `agent.chat.open` isn't available

See [`web-agents/bring-your-chatbot/README.md`](web-agents/bring-your-chatbot/README.md) for the full demo and `docs/WEB_AGENTS_API.md` for the API reference.

## API Usage Examples

### Basic Text Session

```javascript
const session = await LanguageModel.create();
const response = await session.prompt('Hello!');
console.log(response);
```

### Agent with Tools

`agent.run()` requires the `toolCalling` feature flag in Harbor's sidebar, plus `requestPermissions()` for `model:prompt` and `model:tools` (and, to use an installed tool, `mcp:tools.list`/`mcp:tools.call` and a `tools` allowlist naming it — with no allowlist, the agent sees no installed tools). It yields **typed events** (not raw tokens):

```javascript
await window.agent.requestPermissions({
  scopes: ['model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call'],
  tools: ['time-wasm/time.now'],
  reason: 'Let your agent check the current time'
});

for await (const event of window.agent.run({
  task: 'What time is it in Tokyo right now?',
  maxToolCalls: 5,
})) {
  if (event.type === 'thinking')    console.log('thinking:', event.content);
  if (event.type === 'tool_call')   console.log('calling:', event.tool, event.args);
  if (event.type === 'tool_result') console.log('result:', event.tool, event.result);
  if (event.type === 'final')       console.log('answer:', event.output);
  if (event.type === 'error')       console.error('error:', event.error.code, event.error.message);
}
```

### Streaming Text

`session.promptStreaming()` returns a `ReadableStream` of plain string deltas (Prompt API compatible):

```javascript
const session = await LanguageModel.create();
for await (const chunk of session.promptStreaming('Tell me a story')) {
  process.stdout.write(chunk);
}
session.destroy();
```

### Read Active Tab

Needs the `browser:activeTab.read` scope, and Browser Interaction or Browser Control enabled in the sidebar (both are off by default):

```javascript
const tab = await window.agent.browser.activeTab.readability();
console.log(tab.title, tab.text);
```

## Troubleshooting

**"Web Agent API not detected"**
- Make sure Harbor (or another Web Agent API implementation) is installed
- Reload the page after installing the extension
- Check `about:debugging` to verify the extension is loaded

**Permission denied**
- You may have previously denied permissions for this origin
- Check the extension settings to reset permissions

**No tools available**
- On a fresh install, the built-in Time Server starts automatically for the Getting Started checklist.
- Existing saved stop choices are preserved. If you previously stopped Time Server, start it under Settings → Harbor's built-in model → Tools in the Harbor sidebar.
- The final agent step also needs an available model. Ready Apple Intelligence works automatically; otherwise configure your preferred model using the [Quickstart](../QUICKSTART.md#configure-a-model).

