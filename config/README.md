# Harbor Configuration

This directory holds one template: `oauth.env.example`, the OAuth client credentials the native bridge can use for MCP servers that sign in with Google or GitHub (`bridge-rs/src/oauth/mod.rs`). With them, people don't have to register their own OAuth app.

The bridge reads `HARBOR_GOOGLE_CLIENT_ID`/`HARBOR_GOOGLE_CLIENT_SECRET` and `HARBOR_GITHUB_CLIENT_ID`/`HARBOR_GITHUB_CLIENT_SECRET` from its process environment, or from `~/.harbor/oauth_credentials.json`. Nothing sources `config/oauth.env` automatically:

```bash
cp config/oauth.env.example config/oauth.env   # fill in the values
set -a && source config/oauth.env && set +a
cd bridge-rs && cargo run
```

Release signing credentials live elsewhere: the packaging scripts under `installer/` read `installer/credentials.env` (see `installer/credentials.env.example`).

## Security notes

- `*.env` files in this directory are gitignored. Never commit real credentials.
- Google's flow uses PKCE, so its client ID isn't secret. GitHub's doesn't support PKCE; treat its client ID and secret with the same care.
