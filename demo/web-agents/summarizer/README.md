# Page Summarizer Demo

A bookmarklet that summarizes the page you're on, using the Prompt API's `LanguageModel`.

## How It Works

This demo page gives you a "Summarize Page" bookmarklet to drag to your
bookmarks bar. Click it from your bookmarks bar on any page, and it:

1. **Checks for the API** — Confirms `window.agent` and `LanguageModel` exist on the page.
2. **Reads page text** — Takes `document.body.innerText` directly, no permission request needed.
3. **Generates a summary** — Creates a `LanguageModel` session and prompts it; `create()` asks for the `model:prompt` grant itself.

## API Usage

```javascript
// "unavailable" means no model or agent is set up to answer.
if (await LanguageModel.availability() === 'unavailable') {
  throw new Error('No model is available. Set one up in Harbor first.');
}

// Get page text directly — no permission needed for this
const text = document.body.innerText.slice(0, 15000);

// Create a session with a summarization prompt; this shows its own
// permission prompt for model:prompt
const session = await LanguageModel.create({
  initialPrompts: [{ role: 'system', content: 'You are a helpful assistant that summarizes web pages.' }]
});

// Generate the summary
const summary = await session.prompt('Please summarize this page content:\n\n' + text);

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

4. Drag the "Summarize Page" button to your bookmarks bar, visit any page, then click it

## Required Permissions

| Scope | Description |
|-------|-------------|
| `model:prompt` | Basic text generation using the configured LLM; `LanguageModel.create()` requests this itself |

## Files

- `index.html` — Complete self-contained demo with HTML, CSS, and JavaScript

