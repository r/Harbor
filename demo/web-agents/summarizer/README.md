# Page Summarizer Demo

A simple demonstration of the Web Agent API that summarizes any webpage using AI.

## How It Works

This demo showcases the minimal Web Agent API usage needed to:

1. **Request Permissions** — Ask for access to the AI model and browser tab
2. **Read Page Content** — Extract readable text from the active tab
3. **Generate Summary** — Create a text session and prompt the AI

## API Usage

```javascript
// Request the one permission LanguageModel.create() doesn't ask for itself
await window.agent.requestPermissions({
  scopes: ['browser:activeTab.read'],
  reason: 'Summarize the current page'
});

// Get page content using Readability
const tab = await window.agent.browser.activeTab.readability();

// Create a session with a summarization prompt; this shows its own
// permission prompt for model:prompt
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'Summarize clearly and concisely.' }]
});

// Generate the summary
const summary = await session.prompt(tab.text);

// Clean up
session.destroy();
```

## Running the Demo

1. Start the demo server from the `demo/` directory:
   ```bash
   npm install
   npm start
   ```

2. Open `http://localhost:8000/web-agents/summarizer/` in Firefox

3. Make sure a Web Agent API implementation (like Harbor) is installed and running

4. Navigate to any webpage, then click "Summarize Current Page"

## Required Permissions

| Scope | Description |
|-------|-------------|
| `model:prompt` | Basic text generation using the configured LLM; `LanguageModel.create()` requests this itself |
| `browser:activeTab.read` | Read the content of the currently active tab |

## Files

- `index.html` — Complete self-contained demo with HTML, CSS, and JavaScript

