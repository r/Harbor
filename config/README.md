# Harbor Configuration

This directory contains configuration templates and documentation for Harbor's credentials and settings.

## Directory Structure

```
config/
├── README.md                    # This file
├── build.env.example           # Build-time credentials (signing, publishing)
├── oauth.env.example           # OAuth provider credentials (baked into releases)
└── runtime.env.example         # User runtime settings (optional)
```

## Credential Types

### 1. Build Credentials (`build.env`)

**Used during**: Signing and publishing a packaged release  
**Who sets these**: Project maintainer  
**Examples**: Mozilla AMO keys, Apple signing certificates

The packaging scripts under `installer/` (`installer/firefox/build-pkg.sh`, `installer/chrome/build-pkg.sh`) source their own `installer/credentials.env` (see `installer/credentials.env.example`) for these, not this file. `config/build.env` isn't read by any script in this repo today; treat the fields it describes as documentation of what a release needs, not a working build input.

### 2. OAuth Provider Credentials (`oauth.env`)

**Used during**: Runtime, by the Rust bridge  
**Who sets these**: Project maintainer (defaults), Users (overrides)  
**Examples**: Google Client ID, GitHub Client ID

These enable Harbor to supply its own OAuth client credentials for an MCP server's OAuth flow (`google` and `github` today — `bridge-rs/src/oauth/mod.rs`), instead of each person registering their own app. The bridge reads them from `HARBOR_GOOGLE_CLIENT_ID`/`HARBOR_GOOGLE_CLIENT_SECRET` and `HARBOR_GITHUB_CLIENT_ID`/`HARBOR_GITHUB_CLIENT_SECRET` in its process environment, or from `~/.harbor/oauth_credentials.json`. Nothing in this repo sources `config/oauth.env` automatically; `source` it yourself (or export the variables another way) before starting the bridge.

### 3. Runtime Settings (`~/.harbor/config.env`)

Documents the same environment variables a user could set to override the maintainer's defaults. Nothing in this repo reads `~/.harbor/config.env` itself; set the variables in your own shell or process manager.

## Setup for Developers

```bash
# 1. Copy the file you need and fill in your credentials
cp config/oauth.env.example config/oauth.env

# 2. Load it into your shell before building or running the bridge
set -a && source config/oauth.env && set +a
cd bridge-rs && cargo run
```

## Security Notes

- `*.env` files in this directory are gitignored
- Never commit actual credentials
- OAuth client IDs aren't generally treated as secrets (Google's flow here also uses PKCE; GitHub's doesn't support PKCE, so treat its client ID the same as its secret)
- OAuth client secrets should be treated carefully
- See each `.example` file for specific guidance

