# Harbor User Guide

Welcome to Harbor! This guide will help you install, configure, and start using Harbor to bring AI capabilities to your browser.

## What is Harbor?

Harbor is a browser extension that implements the **Web Agent API** — a proposed standard for bringing AI agent capabilities to web applications.

**The Web Agent API** lets websites use AI models and tools (with your permission).

**Browser Support:**
| Browser | Status |
|---------|--------|
| **Firefox** | ✅ Primary — recommended for development |
| **Chrome** | ✅ Supported — also works with Edge, Brave, Arc |
| **Safari** | ⚠️ Experimental — macOS only |

**With Harbor, you can:**
- Use AI-powered features on websites that support the Web Agent API
- Run local AI models (like Ollama) without sending data to the cloud
- Connect MCP servers to extend AI capabilities with tools (file access, GitHub, databases, etc.)
- Control exactly which sites can access which capabilities

---

## Installation and First-Time Setup

Follow **[the canonical Quickstart](../QUICKSTART.md)** for requirements, installation, model configuration, permissions and demo verification. It covers all browsers and explicitly adds and tests a default model under **Settings → Harbor's built-in model → Model** before the first agent run.

Once setup is verified, continue here for everyday use and server management.

### Chrome's built-in model (Chrome only)

In Chrome, **Your models** also lists Chrome's own on-device model. If Chrome hasn't downloaded it yet, press **Download**; it takes a few minutes and several GB. Make it the default and Harbor's sidebar and `window.agent` run on it, on your device, without the bridge. It answers text only, so it doesn't use tools.

Chrome also answers sites' Prompt API requests (`LanguageModel`) with that model itself, without Harbor. Harbor leaves that alone unless you choose something else to run sites on, such as your own agent or a model through the bridge; then Harbor answers those requests instead and asks before each site uses them. The note under **Run sites on** says which applies. Reload open tabs after a change.

### Bring your own agent (optional)

The sidebar's welcome card names the agent sites run on. **Settings → Your agent** (also reached with **Change** on that card) lets you run sites on an agent you already use instead of Harbor's built-in model: pick a preset (goose, Claude Code, Codex) or add a custom command line, then select it under "Run sites on." Harbor starts the agent without your shell environment, so give its tools their own keys in the agent's own settings — each preset links to its own settings docs for that. Press "Check" to confirm the agent starts; it reports "Ready (\<agent name\> vN)" using the name you gave it here, not whatever package name the agent itself reports. A site still asks for the same permissions either way; selecting an agent only changes who answers.

Once you've selected an agent, everything a site asks of a model goes to it, including a site's own chat (the kind opened with `agent.chat.open`, as in [Bring Your Own Chatbot](../demo/web-agents/bring-your-chatbot/)). Nothing uses Harbor's built-in model then, so Settings hides the **Harbor's built-in model** group (Model, Tools and App credentials). Selecting Harbor's built-in model again brings it back. Switching ends any conversation a site had open, so the site starts a new one on whatever you picked.

### Let your agent use pages (optional)

If you talk to your own agent outside the browser (goose, Claude Code, Codex), it can open pages and use the tools those pages offer, such as a reader's "play" and "pause".

1. In the sidebar's **Agent** panel, turn on **Let your agent open and use pages**.
2. Copy the command shown there and add it to your agent as an MCP server that runs a command:
   - **goose:** for one session, `goose session --with-extension "harbor:<command>"`. To keep it, add this to `~/.config/goose/config.yaml` (`args` is required even when empty, and `cmd` must be the absolute path):
     ```yaml
     extensions:
       harbor:
         enabled: true
         type: stdio
         name: harbor
         description: Use pages open in your browser through Harbor
         cmd: <command>
         args: []
         envs: {}
         timeout: 300
     ```
     Or use `goose configure` → Add Extension → Command-line Extension, or the desktop app's Settings → Extensions → Add custom extension (STDIO). goose shows the tools as `harbor__open_page` and so on.
   - **Claude Code:** `claude mcp add harbor -- <command>`.
3. Ask your agent to open a page. It can use the pages it opens, and any page you share with **Share this tab with your agent**. It can't see your other tabs.

Your agent can only call the tools a page offers. It can't click, type or read the page. Firefox has to be running with Harbor for your agent to reach it.

### Install Your First MCP Server

MCP servers give the AI tools like file access, memory, or web search.

1. In "Curated Servers", find **"Memory"** (a good starter)
2. Click **"Install"**
3. Wait for installation to complete
4. Click **"Start"** to run the server
5. The server should show a green "Running" status

---

## Using Harbor

### On Websites

When you visit a website that uses the Web Agent API, it may request permissions:

1. **Permission Prompt**: A Harbor popup appears asking for access
2. **Review Scopes**: See what capabilities the site is requesting:
   - `model:prompt` — Generate text with AI
   - `model:tools` — Use AI with tool calling
   - `mcp:tools.list` — Let your agent see your installed tools for this site
   - `mcp:tools.call` — Let your agent use your installed tools for this site
   - `browser:activeTab.read` — Read the current page
3. **Allow or refuse**:
   - **Allow for 10 minutes** — Temporary permission, for the requesting tab
   - **Allow these permissions for this site without asking** — Lasts until you revoke it in the sidebar
   - **Deny** — Refuse, and remember it, so the site doesn't keep asking
   - **Not now** — Shown instead of Deny when Harbor asked on its own, when the site tried to do something rather than asking for permission first. Refuses this request only; nothing is remembered

### In the Sidebar

The Harbor sidebar lets you:

- **Chat** — Send messages to the AI directly
- **Manage Servers** — Install, start, stop MCP servers
- **View Tools** — See all available tools from connected servers
- **Configure Settings** — LLM provider, debug options

### Demo

Try the included demos to see Harbor in action:

1. Make sure you have MCP servers running
2. Open a new tab and go to: `http://localhost:8000` (if demo server is running)
3. Or open the demo from the sidebar by clicking **"API Demo"**

---

## Managing MCP Servers

### Installing Servers

**From Curated List:**
1. Find a server in "Curated Servers"
2. Click "Install"
3. Wait for download/installation

**From GitHub URL:**
1. Click "Install from URL"
2. Paste the GitHub repository URL
3. Harbor detects the package type and installs

**Import from Claude/Cursor:**
1. Click "Import JSON"
2. Paste your Claude Desktop or Cursor MCP configuration
3. Servers are added to "My Servers"

### Server Status

| Status | Meaning |
|--------|---------|
| 🟢 Running | Server is connected and operational |
| ⚪ Stopped | Installed but not running |
| 🟡 Starting | Server is starting up |
| 🔴 Crashed | Server exited unexpectedly |

### API Keys

Some MCP servers require API keys (e.g., GitHub, Brave Search):

1. Click the **key icon** next to the server
2. Enter the required credentials
3. Click "Save"
4. Restart the server

---

## Troubleshooting

### "Bridge Disconnected"

**Firefox:**

1. **Check the native messaging manifest exists**:
   ```bash
   cat ~/Library/Application\ Support/Mozilla/NativeMessagingHosts/harbor_bridge.json
   ```

2. **Reinstall the bridge**:
   ```bash
   cd bridge-rs
   ./install.sh
   ```

3. **Restart Firefox completely** (quit and reopen)

4. **Check Browser Console** (`Cmd+Shift+J`) for errors

**Chrome:**

1. **Check the native messaging manifest**:
   ```bash
   cat ~/Library/Application\ Support/Google/Chrome/NativeMessagingHosts/harbor_bridge.json
   ```

2. **Verify the extension ID** in `allowed_origins` matches your Harbor extension ID from `chrome://extensions`

3. **Reinstall the bridge** and update the manifest:
   ```bash
   cd bridge-rs
   ./install.sh
   # Then edit the manifest to add your extension ID
   ```

4. **Restart Chrome completely**

→ See [Chrome Setup](QUICKSTART_CHROME.md#step-5-configure-native-messaging) for detailed extension ID instructions.

**Safari:**

1. **Make sure the bridge is running in HTTP mode:** `harbor-bridge --http-server`. Safari reaches it at `127.0.0.1:8766`; nothing starts it for you.

→ See [Safari Setup](QUICKSTART_SAFARI.md) for details.

### Safari: "Extension not enabled"

1. Open **Safari → Settings → Extensions**
2. Make sure it's checked:
   - ☑️ Harbor
3. For unsigned extensions, first enable: **Safari → Develop → Developer Settings… → Allow Unsigned Extensions**. Safari turns it off when it quits.
   - If the Develop menu is missing: **Safari → Settings → Advanced → Show features for web developers**

### "No LLM Provider Found"

1. Make sure Ollama or llamafile is running:
   ```bash
   # Check Ollama
   curl http://localhost:11434/api/tags
   
   # Check llamafile
   curl http://localhost:8080/v1/models
   ```

2. Click **"Detect"** again in Harbor settings

### "Server Won't Start"

1. **Check for missing dependencies**:
   - Some servers need API keys configured first
   - Click the key icon to see required credentials

2. **Check runtime availability**:
   - npm servers need Node.js
   - Python servers need Python + uvx
   - Check sidebar "Runtimes" section

3. **View server logs**:
   - Click the server name → "Logs"
   - Look for error messages

### "Permission Denied" on Websites

1. You may have previously denied permission
2. Go to Harbor sidebar → Settings → Permissions
3. Find the site and remove the denial
4. Refresh the page and try again

---

## Data Storage

Harbor stores data in `~/.harbor/`:

| File | Contents |
|------|----------|
| `harbor.db` | Server configurations |
| `catalog.db` | Cached server catalog |
| `installed_servers.json` | Installed server metadata |
| `secrets/credentials.json` | API keys (encrypted) |
| `sessions/*.json` | Chat history |

To completely reset Harbor:
```bash
rm -rf ~/.harbor
```

---

## Uninstalling

### Firefox/Chrome

1. **Remove extensions:**
   - Firefox: Go to `about:debugging#/runtime/this-firefox` → click "Remove" on each extension
   - Chrome: Go to `chrome://extensions` → click "Remove" on each extension

2. **Remove native messaging:**
   ```bash
   # Firefox
   rm ~/Library/Application\ Support/Mozilla/NativeMessagingHosts/harbor_bridge.json
   
   # Chrome
   rm ~/Library/Application\ Support/Google/Chrome/NativeMessagingHosts/harbor_bridge.json
   ```

3. **Remove user data:**
   ```bash
   rm -rf ~/.harbor
   ```

### Safari

1. Delete the `installer/safari/build/` directory, which holds the app
2. Safari unregisters the extension when the app is deleted
3. Remove user data:
   ```bash
   rm -rf ~/.harbor
   ```

---

## Getting Help

- **GitHub Issues**: Report bugs or request features
- **Developer Guide**: [docs/DEVELOPER_GUIDE.md](DEVELOPER_GUIDE.md) for technical details
- **Browser Console**: `Cmd+Shift+J` for debugging

---

## Next Steps

- Try the [Getting Started demo](../demo/web-agents/getting-started/) for a walkthrough of the API, and [Bring Your Own Chatbot](../demo/web-agents/bring-your-chatbot/) to see a page open your agent's chat
- Read the [Developer Guide](DEVELOPER_GUIDE.md) to build apps with Harbor
- Explore the [MCP Servers](../mcp-servers/) for examples and templates


