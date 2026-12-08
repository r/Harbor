# Harbor User Guide

Welcome to Harbor! This guide will help you install, configure, and start using Harbor to bring AI capabilities to your browser.

## What is Harbor?

Harbor is a browser extension that implements the **Web Agent API** — a proposed standard for bringing AI agent capabilities to web applications.

**The Web Agent API** lets websites use AI models and tools (with your permission).

**Browser Support:**
| Browser | Status |
|---------|--------|
| **Firefox** | Primary — recommended for development |
| **Chrome** | Supported — also works with Edge, Brave, Arc |
| **Safari** | Experimental — macOS only, built and loaded locally, not distributed |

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

### Apple Intelligence (macOS, Apple Silicon)

On a Mac with Apple Silicon, **Your models** also lists Apple's on-device model, through a small helper the bridge runs alongside itself — no extra setup beyond having the bridge installed. Make it the default (it shows up as **Apple Intelligence**) and sites run on it, on your device, like any other local model. It answers text only, so it doesn't use tools.

### Bring your own agent (optional)

The sidebar's welcome card names the agent sites run on. **Settings → Your agent** (also reached with **Change** on that card) lets you run sites on an agent you already use instead of Harbor's built-in model: pick a preset (goose, Claude Code, Codex) or add a custom command line, then select it under "Run sites on." Harbor starts the agent without your shell environment, so give its tools their own keys in the agent's own settings — each preset links to its own settings docs for that. Press "Check" to confirm the agent starts; it reports "Ready (\<agent name\> vN)" using the name you gave it here, not whatever package name the agent itself reports. A site still asks for the same permissions either way; selecting an agent only changes who answers.

Once you've selected an agent, everything a site asks of a model goes to it, including a site's own chat (the kind opened with `agent.chat.open`, as in [Bring Your Own Chatbot](../demo/web-agents/bring-your-chatbot/)). Nothing uses Harbor's built-in model then, so Settings hides the **Harbor's built-in model** group (Model, Tools and App credentials). Selecting Harbor's built-in model again brings it back. Switching ends any conversation a site had open, so the site starts a new one on whatever you picked.

### Let your agent use pages (optional)

If you talk to your own agent outside the browser (goose, Claude Code, Codex), it can open pages and use the tools those pages offer, such as a reader's "play" and "pause".

1. In **Settings → Your agent**, turn on **Let your agent open and use pages**.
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

MCP servers give the AI tools like timezone conversion, email, or a server of your own.

1. Open **Settings → Harbor's built-in model → Tools** and click **Directory** to browse the bundled servers (Time Server, Echo Server, Gmail). This panel is shown only while Harbor's built-in model is selected; switch to it first if you've picked your own agent.
2. Time Server and Echo Server are both pre-installed. Time Server starts automatically on a fresh install. Echo Server starts when you press **Start**. Gmail is the one that needs an **Install** click, which also takes you through Google sign-in (see [OAUTH_GUIDE.md](OAUTH_GUIDE.md)).
3. To try starting and stopping a server yourself, use the Tools panel directly: find Time Server or Echo Server in the list and use its Stop/Start control.

---

## Using Harbor

### On Websites

When you visit a website that uses the Web Agent API, it may request permissions:

1. **Permission Prompt**: A Harbor popup appears asking for access
2. **Review Scopes**: See what capabilities the site is requesting — for example:
   - `model:prompt` — Generate text with AI
   - `model:tools` — Use AI with tool calling
   - `mcp:tools.list` — Let your agent see your installed tools for this site
   - `mcp:tools.call` — Let your agent use your installed tools for this site
   - `browser:activeTab.read` — Read the current page

   See [PERMISSIONS.md](PERMISSIONS.md) for the full list of scopes.
3. **Allow or refuse**:
   - **Allow for 10 minutes** — Temporary permission, for the requesting tab
   - **Allow these permissions for this site without asking** — Lasts until you revoke it in the sidebar
   - **Deny** — Refuse, and remember it, so the site doesn't keep asking
   - **Not now** — Shown instead of Deny when Harbor asked on its own, when the site tried to do something rather than asking for permission first. Refuses this request only; nothing is remembered

### In the Sidebar

The Harbor sidebar lets you:

- **Agent sessions** — See every site with a session open, and stop it with **Terminate** (shown only while one exists)
- **Activity** — Every permission decision, newest first, with a **Why?** link; above it, every turn a site ran on your own agent, with its tool calls
- **Site permissions** — What you've allowed or denied, site by site, with **Revoke All**
- **Browser agent capabilities** — Switches for whole families of the API: Text generation, Tool access, Agentic tool use, Browser interaction, Browser control
- **Settings** — Your agent (built-in model or an ACP agent); and, nested under **Harbor's built-in model** and shown only while it's selected, **Model**, **Tools** (install, start and stop MCP servers, and open the Directory to browse bundled ones) and **App credentials** for OAuth

A site's own chat (opened with `agent.chat.open()`) appears on the page itself, not in the sidebar.

### Demo

The demos are static pages, not something the sidebar opens. Follow [Quickstart § Run the Demos](../QUICKSTART.md#run-the-demos) to serve and open them, for example `http://localhost:8000/web-agents/getting-started/`.

---

## Managing MCP Servers

### Installing Servers

**From the bundled list:** open the sidebar's **Tools** panel, click **Directory**, then **Install** on a server. Harbor starts it automatically.

**From a URL or file:** in the Directory's "Install from URL or File" section, give the address of an MCP server package — a single-file distributable manifest (`.json`/`.mcp.json`), a `.zip` package, or a URL whose manifest points at hosted files — or drop the file itself. This isn't a generic "paste a GitHub repo" installer: the URL or file has to be one of these package shapes. A manifest you drop here needs `runtime` set, and either its code embedded or an absolute `scriptUrl`/`moduleUrl` — a manifest that only names a relative file won't resolve.

**A remote server you run yourself:** in the sidebar's **Tools** panel, click **+ Remote** and give its address (SSE or WebSocket) and, if it needs one, an authorization header.

### Server Status

A server's status is one of two states, plus one variant:

| Status | Meaning |
|--------|---------|
| Running | Server is connected and operational |
| Running (Stub) | A JS-runtime server with no bridge connected. For Echo Server, this still runs real tools — it falls back to an in-browser Worker (the sidebar labels it "(Stub)" too, but it isn't one). Every other JS server falls back to an actual stub: it lists its declared tools, but answers each call with a message explaining the bridge isn't connected. |
| Stopped | Installed but not running |

### API Keys

Some MCP servers need credentials (an API key, for example):

1. Click **Configure** next to the server (shown when it declares required secrets)
2. Enter the required credentials
3. Click **Save**
4. Restart the server so it picks up the new secret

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

2. **Verify the extension ID** in `allowed_origins` matches your Harbor extension ID from `chrome://extensions`. `install.sh` writes the stable ID from `manifest.chrome.json`'s `key`, so no manual edit is needed for a normal build — only a custom build without that key would need one.

3. **Reinstall the bridge**:
   ```bash
   cd bridge-rs
   ./install.sh
   ```

4. **Restart Chrome completely**

→ See [Chrome Setup](QUICKSTART_CHROME.md#step-5-configure-native-messaging) for detailed extension ID instructions.

**Safari:**

1. **Make sure the bridge is running in HTTP mode:** `bridge-rs/target/release/harbor-bridge --http-server`. Safari reaches it at `127.0.0.1:8766`; nothing starts it for you. This mode accepts requests from any web origin, not just Safari's extension, so run it only while you need it and not while browsing untrusted sites.

→ See [Safari Setup](QUICKSTART_SAFARI.md) for details.

### Safari: "Extension not enabled"

1. Open **Safari → Settings → Extensions**
2. Make sure **Harbor** is checked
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

2. Click **Refresh** next to **Your models** in Harbor settings

### "Server Won't Start"

1. **Check for missing credentials**: some servers need a secret configured first. Click **Configure** next to the server to see what it needs.
2. **Check the server's runtime**: a `js`-runtime server needs the native bridge connected — if it isn't, the server shows as **Running (Stub)** instead of failing outright. A `wasm`-runtime server needs no bridge. A `js` server can also fall back to a stub with the bridge connected (a relative `scriptUrl` that 404s, or an `oauth` server that isn't signed in) — in that case the sidebar still shows plain **Running**, not "(Stub)", so **Running** alone doesn't guarantee the server's real tools are there.
3. **Check the Browser Console** (`Cmd+Shift+J`) for errors — there's no separate per-server log view yet.

### "Permission Denied" on Websites

1. You may have previously denied permission
2. Go to Harbor sidebar → **Site permissions**
3. Find the site and click **Revoke All**, so it's asked again
4. Refresh the page and try again

---

## Data Storage

Most of what Harbor remembers — installed servers and their secrets, permissions, feature-flag switches, chat sessions — lives in the extension's own storage (`browser.storage.local`), not on disk. Removing the extension (below) clears it.

The native bridge keeps a smaller set of files under `~/.harbor/`:

| File | Contents |
|------|----------|
| `oauth_tokens.json` | OAuth access/refresh tokens |
| `oauth_credentials.json` | OAuth client ID/secret you've configured, per provider |
| `agent.sock` | The socket your outside agent uses to reach pages |
| `acp/workspaces/` | Per-site working directories for your ACP agent |

To clear just the bridge's data:
```bash
rm -rf ~/.harbor
```

---

## Uninstalling

### Firefox/Chrome

1. **Remove the extension:**
   - Firefox: Go to `about:debugging#/runtime/this-firefox` → click "Remove" on Harbor
   - Chrome: Go to `chrome://extensions` → click "Remove" on Harbor

   This also clears everything the extension stored (servers, permissions, sessions).

2. **Remove native messaging:**
   ```bash
   # Firefox
   rm ~/Library/Application\ Support/Mozilla/NativeMessagingHosts/harbor_bridge.json
   
   # Chrome
   rm ~/Library/Application\ Support/Google/Chrome/NativeMessagingHosts/harbor_bridge.json
   ```

3. **Remove the bridge's own data:**
   ```bash
   rm -rf ~/.harbor
   ```

### Safari

1. Delete the `installer/safari/build/` directory, which holds the app
2. Safari unregisters the extension when the app is deleted, clearing what it stored
3. Remove the bridge's own data:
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


