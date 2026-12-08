# OAuth Guide for Harbor

This guide covers how OAuth authentication works in Harbor, how to set it up, and how to integrate it into MCP servers.

## Table of Contents

1. [Overview](#overview)
2. [For End Users](#for-end-users)
3. [For Developers Setting Up Harbor](#for-developers-setting-up-harbor)
4. [For MCP Server Authors](#for-mcp-server-authors)
5. [Troubleshooting](#troubleshooting)
6. [Known Limitations & Open Questions](#known-limitations--open-questions)

---

## Overview

Harbor can handle OAuth flows on behalf of MCP servers, so users don't need to create their own OAuth apps for every service — when whoever runs the bridge has supplied app credentials for that provider (see [Who owns the OAuth credentials?](#1-who-owns-the-oauth-credentials) below; Harbor ships none of its own). When an MCP server needs to access an API like Gmail or GitHub, Harbor:

1. Initiates the OAuth authorization flow
2. Opens the provider's login page
3. Handles the callback
4. Securely stores tokens
5. Refreshes the token when the server next starts
6. Injects tokens into MCP server environments

### Supported Providers

| Provider | Status | PKCE Support |
|----------|--------|--------------|
| Google   | Supported | Yes |
| GitHub   | Supported | No |
| Microsoft | Not implemented | - |
| Slack    | Not implemented | - |

(`bridge-rs/src/oauth/providers.rs` only defines `google` and `github`; `config/oauth.env.example` lists env vars for Microsoft and Slack too, but nothing reads them yet.)

### How It Works

```
┌────────────┐     ┌────────────┐     ┌──────────────────┐
│  MCP       │     │  Harbor    │     │  OAuth Provider  │
│  Server    │     │  Bridge    │     │  (Google, etc.)  │
└─────┬──────┘     └─────┬──────┘     └────────┬─────────┘
      │                  │                     │
      │  needs token     │                     │
      │─────────────────>│                     │
      │                  │  authorization URL  │
      │                  │────────────────────>│
      │                  │                     │
      │                  │    user authorizes  │
      │                  │<────────────────────│
      │                  │                     │
      │                  │  exchange code      │
      │                  │────────────────────>│
      │                  │                     │
      │                  │  access + refresh   │
      │                  │<────────────────────│
      │                  │                     │
      │   token          │                     │
      │<─────────────────│                     │
      │                  │                     │
```

---

## For End Users

### When Do I Need OAuth?

You need to sign in via OAuth when installing an MCP server whose manifest includes an `oauth` section — today that means the bundled Gmail server, installed from the Directory's bundled-server card.

### Before you install: Google credentials

Google OAuth needs a client ID/secret configured first — Harbor doesn't ship its own. Open Settings → Harbor's built-in model → **App credentials** (shown only while Harbor's built-in model is selected) and enter a Google Client ID/secret before installing Gmail (see [For Developers Setting Up Harbor](#for-developers-setting-up-harbor) for where to get one). Without this, installing fails with "OAuth provider 'google' is not configured".

### How It Happens

There's no separate "Authorize" step you click through: click **Install** on the Gmail card in the Directory, and Harbor opens a sign-in tab for you automatically. Sign in, grant the requested scopes, and the tab closes back to Harbor, which finishes installing the server.

This only works for the Directory's bundled Gmail card today. Installing an `oauth`-declaring server from a URL or a dropped file doesn't start a sign-in flow — it either refuses the install (if you're not already signed in) or installs the server in a degraded, tokenless state. Build your own OAuth server as a bundled Directory card, or wait for that path to be supported generally.

### Removing Your Sign-In

The sidebar manages the Client ID/secret an OAuth app uses, not a per-server "revoke" for a signed-in session. In Settings → **App credentials**, click the **×** next to a provider to remove your configured credentials.

To actually revoke what a provider's app can access, go to the provider's own settings:
- **Google**: https://myaccount.google.com/permissions
- **GitHub**: https://github.com/settings/applications

---

## For Developers Setting Up Harbor

If you're building Harbor from source or deploying it, you'll need to configure OAuth credentials.

### Quick Setup

The sidebar's Settings → **App credentials** panel is the reliable way to set OAuth credentials (see [Runtime Overrides](#runtime-overrides-for-end-users) below) — it works no matter how the bridge was started, and takes effect immediately.

Exporting env vars works too, but only if they reach the same process the browser launches. The bridge (`bridge-rs`, a native process, not the `npm run build` extension bundle) reads OAuth credentials from its process environment at startup — `HARBOR_GOOGLE_CLIENT_ID`/`HARBOR_GOOGLE_CLIENT_SECRET` and the GitHub equivalents (`bridge-rs/src/oauth/mod.rs`). Firefox and Chrome launch the bridge binary themselves as a native-messaging host; a `cargo run` in your own terminal starts a *different* process that the browser never talks to. So export the vars in the shell you launch the browser from, for example:

```bash
cp config/oauth.env.example config/oauth.env
# edit config/oauth.env with your credentials, then:
set -a; source config/oauth.env; set +a
firefox   # or your browser's launch command
```

`config/oauth.env.example` documents the variable names; nothing loads that file automatically. Env vars are read once, at the bridge's startup, and only take precedence over the sidebar's saved credentials until the bridge next restarts — saving through the sidebar replaces the in-memory credentials immediately, so it wins from that point on, even with the env vars still set.

For Safari, which doesn't launch the bridge for you, export the vars before you start it yourself: `set -a; source config/oauth.env; set +a; bridge-rs/target/release/harbor-bridge --http-server`. See the warning about `--http-server` under [OAuth Callback Port](#oauth-callback-port) below.

### Google OAuth Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
2. Create a new project (or select existing)
3. Configure OAuth consent screen:
   - User type: External
   - App name: Harbor
   - Add scopes as needed (e.g., `gmail.readonly`, `gmail.send`)
4. Create OAuth client:
   - Type: **Desktop app**
   - Name: Harbor Desktop
5. Copy Client ID and Client Secret to `config/oauth.env`:

```bash
HARBOR_GOOGLE_CLIENT_ID="your-client-id.apps.googleusercontent.com"
HARBOR_GOOGLE_CLIENT_SECRET="your-client-secret"
```

**Important:** For production use, submit your app for Google verification to remove the "unverified app" warning.

### GitHub OAuth Setup

1. Go to [GitHub Developer Settings](https://github.com/settings/developers)
2. Click "New OAuth App"
3. Fill in:
   - Application name: Harbor
   - Homepage URL: `https://github.com/r/harbor`
   - Authorization callback URL: `http://127.0.0.1:8765/oauth/callback`
4. Copy Client ID and generate a Client Secret:

```bash
HARBOR_GITHUB_CLIENT_ID="your-client-id"
HARBOR_GITHUB_CLIENT_SECRET="your-client-secret"
```

**Note:** GitHub does not support PKCE, so a client secret is required.

### OAuth Callback Port

Harbor's OAuth callback server always listens on `127.0.0.1:8765`, at `/oauth/callback` (`bridge-rs/src/oauth/server.rs`, `flow.rs`). The port isn't configurable today — there's no callback-port variable the bridge reads, so if something else on your machine holds port 8765, free it rather than trying to redirect Harbor to another one.

**A separate warning, if you run `bridge-rs/target/release/harbor-bridge --http-server` (the Safari build's mode):** that mode accepts requests, including `oauth.get_tokens`, from any web origin, not just the extension. Run it only while you need it, and not while browsing untrusted sites.

### Runtime Overrides (for end users)

End users don't edit env files. The sidebar's Settings → **App credentials** panel has a Client ID / Client secret form per provider; saving it calls `oauth.set_credentials`, which writes `~/.harbor/oauth_credentials.json` and takes effect immediately, no rebuild or restart needed. A developer's env vars only win if they were set before the bridge's current run started; saving in the sidebar replaces the in-memory credentials right away and wins from then on, even with those env vars still exported. (Harbor's OAuth *tokens* — `~/.harbor/oauth_tokens.json` — do get mode 600; the credentials file doesn't yet.)

---

## For MCP Server Authors

### Adding OAuth to Your MCP Server

If your server needs OAuth, add an `oauth` section to your manifest:

```json
{
  "id": "my-gmail-server",
  "name": "my-gmail-server",
  "version": "1.0.0",

  "oauth": {
    "provider": "google",
    "scopes": [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.send"
    ],
    "tokenEnvVar": "GMAIL_ACCESS_TOKEN"
  },

  "capabilities": {
    "network": {
      "hosts": ["gmail.googleapis.com"]
    }
  }
}
```

### Using OAuth Tokens

Harbor injects the access token as an environment variable. This only works for a **JS** server — WASM servers get no OAuth support at all (they run with an empty environment):

```javascript
const token = process.env.GMAIL_ACCESS_TOKEN;

const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages', {
  headers: {
    'Authorization': `Bearer ${token}`
  }
});
```

### OAuth Manifest Options

This is the full shape (`McpServerOAuth`, `extension/src/wasm/types.ts`) — there's no `supportedSources`, `hostMode`/`userMode`, or per-source negotiation; Harbor always handles the OAuth flow and injects the token.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `provider` | string | Yes | `"google"` or `"github"` — the only two implemented (see [Supported Providers](#supported-providers)) |
| `scopes` | string[] | Yes | OAuth scopes to request |
| `tokenEnvVar` | string | Yes | Env var name the access token is injected under |
| `refreshTokenEnvVar` | string | No | Declared for completeness; destructured but never used — Harbor doesn't currently inject a refresh token through it |

### Token Refresh

Harbor refreshes a token when the server starts (on Start, or on an autostart) — not while it keeps running. A long-running server's token can expire before the server is restarted; your server should handle 401 responses, since retrying alone won't fix an expired token:

```javascript
async function callApi() {
  const token = process.env.GMAIL_ACCESS_TOKEN;
  const response = await fetch(url, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  
  if (response.status === 401) {
    // The token has likely expired. Harbor only refreshes it when the
    // server (re)starts, so retrying here won't help — surface the
    // failure and ask the person to stop and start the server.
    throw new Error('Token expired; stop and start this server to refresh it');
  }
  
  return response.json();
}
```

---

## Troubleshooting

### "OAuth credentials not configured"

Harbor doesn't have OAuth credentials for this provider.

**Solutions:**
1. As an end user: open the sidebar's Settings → **App credentials** and enter a Client ID/secret for the provider. This takes effect immediately.
2. As a developer running from source: export `HARBOR_GOOGLE_CLIENT_ID`/`HARBOR_GOOGLE_CLIENT_SECRET` (or the GitHub equivalents) in the shell you launch the browser from, then relaunch the browser so it starts a fresh bridge process with those vars set (see [Quick Setup](#quick-setup) above).

### "Invalid redirect URI"

The OAuth callback URL doesn't match what's configured in the provider.

**Solutions:**
1. Ensure your OAuth app's callback URL is exactly `http://127.0.0.1:8765/oauth/callback` — this is the same path for every provider, including GitHub.

### "Port already in use" during OAuth

The OAuth callback port (8765) is being used by another application.

**Solutions:**
1. Close the conflicting application. The port isn't configurable — there's no setting that moves Harbor off 8765.

### "Token expired" errors

Starting the server refreshes its token, but sometimes a restart alone won't fix it:
- The refresh token itself has expired (user must re-authorize)
- Network issues prevented refresh
- Provider revoked the token

**Solutions:**
1. First, try stopping and starting the server — that alone refreshes its token.
2. Uninstalling and reinstalling the server does *not* force a new sign-in: removal doesn't touch stored tokens, and `oauth.status` still reports you as authenticated on reinstall. To force a real re-auth: quit the bridge (quit the browser — Firefox or Chrome — or stop the `--http-server` process on Safari), delete the server's entry from `~/.harbor/oauth_tokens.json`, then reinstall the server.
3. Check if the app still has access in the provider's settings

### "Unverified app" warning (Google)

Google shows this warning for OAuth apps that haven't completed verification.

**For development:** Click "Advanced" → "Go to [app name] (unsafe)"

**For production:** Submit your app for Google verification.

---

## Known Limitations & Open Questions

### Current Limitations

1. **Limited Provider Support**: Only Google and GitHub are fully implemented. Microsoft and Slack are documented but not yet functional.

2. **No Custom Providers**: `McpServerOAuth.provider` is typed `'google' | 'github'` only — there's no `"custom"` option in the schema today.

3. **Single User Model**: Harbor currently assumes a single user. There's no multi-user token isolation.

4. **WASM Servers**: OAuth is not supported for WASM MCP servers. Use JavaScript servers for OAuth-requiring integrations.

5. **Token Storage**: Tokens are stored in `~/.harbor/oauth_tokens.json` with file permissions set to 600; `oauth_credentials.json` isn't restricted to the owner yet. This may not be sufficient for all security requirements.

6. **No Revocation on Removal**: Uninstalling a server doesn't revoke or delete its stored tokens. Use the provider's own settings page (above) or delete the entry from `~/.harbor/oauth_tokens.json` directly.

---

### Open Questions: User Authentication Model

> **This section documents architectural decisions that need to be made for Harbor's OAuth and authentication approach.**

The current OAuth implementation works for the "Harbor manages tokens for the user" model, but several open questions remain:

#### 1. Who owns the OAuth credentials?

Currently Harbor supports two modes, neither of which ships credentials in the release itself:
- **Host mode**: a developer exports Harbor's OAuth app credentials as env vars for the bridge
- **User mode**: a person enters their own OAuth app's credentials in the sidebar

**Questions:**
- Should Harbor ship with official OAuth credentials for common providers?
- What happens when many users share the same OAuth app (rate limits, abuse)?
- How do we handle provider verification requirements (Google requires verification for sensitive scopes)?

#### 2. Multi-user scenarios

Harbor currently assumes single-user desktop use.

**Questions:**
- How should tokens be isolated in shared environments?
- Should there be per-profile token storage?
- How do web deployments (if any) handle multi-tenancy?

#### 3. Token lifecycle and security

**Questions:**
- Should tokens be encrypted at rest? (Currently plaintext JSON)
- How long should refresh tokens be cached?
- How do we handle refresh token rotation (some providers rotate on each use)?
- Should there be automatic token revocation on uninstall?

#### 4. MCP Server trust model

When an MCP server requests OAuth tokens, we inject them into its environment.

**Questions:**
- Should users approve token sharing per-server?
- Can we scope tokens more narrowly than what the server requests?
- How do we audit which servers accessed which tokens?

#### 5. Alternative approaches to consider

- **Server-side OAuth proxy**: Instead of desktop OAuth flows, route through a server
- **Per-server OAuth apps**: Each MCP server brings its own OAuth credentials
- **WebAuthn/Passkeys**: For Harbor's own authentication (if needed)
- **OAuth 2.1 / GNAP**: Newer standards that may address some issues

---

### Contributing

If you have opinions or expertise on these authentication questions, please:
1. Open an issue on GitHub with the `auth` label
2. Reference this document
3. Share your use case and requirements

We want to get authentication right, and community input is valuable.

---

## See Also

- [MCP Authoring Guide](../mcp-servers/AUTHORING_GUIDE.md) - Full guide to creating MCP servers
- [MCP Manifest Spec](MCP_MANIFEST_SPEC.md) - Complete manifest reference
- [Gmail Example](../mcp-servers/examples/gmail/) - Real-world OAuth integration
- [Configuration README](../config/README.md) - Overview of all configuration files
