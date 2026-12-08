# Harbor Configuration

This directory holds one template: `oauth.env.example`, the OAuth client credentials the native bridge can use for MCP servers that sign in with Google or GitHub (`bridge-rs/src/oauth/mod.rs`). With them supplied by whoever runs the bridge, people don't have to register their own OAuth app.

The bridge reads `HARBOR_GOOGLE_CLIENT_ID`/`HARBOR_GOOGLE_CLIENT_SECRET` and `HARBOR_GITHUB_CLIENT_ID`/`HARBOR_GITHUB_CLIENT_SECRET` from its process environment, once, at its own startup, or from `~/.harbor/oauth_credentials.json`. Nothing sources `config/oauth.env` automatically, and the browser launches the bridge itself — a `cargo run` in your own terminal starts a separate process the browser never talks to. For an end user, the reliable way to set these is Settings → Harbor's built-in model → **App credentials** (shown only while Harbor's built-in model is selected), not an env file; see [docs/OAUTH_GUIDE.md](../docs/OAUTH_GUIDE.md). To set them for a bridge your browser launches, export them in the shell you launch the browser from:

```bash
cp config/oauth.env.example config/oauth.env   # fill in the values
set -a && source config/oauth.env && set +a
firefox   # or your browser's launch command
```

Release signing credentials live elsewhere: the packaging scripts under `installer/` read `installer/credentials.env` (see `installer/credentials.env.example`).

## Security notes

- `*.env` files in this directory are gitignored. Never commit real credentials.
- Google's flow uses PKCE, but the bridge still sends a `client_secret` on Google's token exchange (`bridge-rs/src/oauth/flow.rs`) — the Desktop-app client secret Google issues is required, PKCE or not. GitHub doesn't support PKCE at all, so its client ID and secret both matter. Treat both providers' secrets with the same care.
