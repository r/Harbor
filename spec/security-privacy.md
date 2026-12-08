# Security and Privacy Considerations

This document describes the security and privacy aspects of the Web Agent API specification.

---

## Table of Contents

1. [Threat Model](#threat-model)
2. [Permission System](#permission-system)
3. [Origin Isolation](#origin-isolation)
4. [Tool Security](#tool-security)
5. [Data Flow](#data-flow)
6. [Privacy Considerations](#privacy-considerations)
7. [Mitigations](#mitigations)

---

## Threat Model

### Adversaries

| Adversary | Goal | Capability |
|-----------|------|------------|
| **Malicious Website** | Abuse AI resources, exfiltrate data | JavaScript execution in browser |
| **Compromised MCP Server** | Execute unauthorized actions | Process execution on user machine |
| **Man-in-the-Middle** | Intercept AI responses | Network access (if using cloud providers) |

### Assets Protected

| Asset | Protection Mechanism |
|-------|---------------------|
| User consent | Explicit permission prompts |
| User data (browsing) | Origin isolation, permission gates |
| AI resources | Rate limiting, budget controls |
| Tool access | Allowlisting, per-call validation |
| Credentials | Stored in the browser's own extension storage (`storage.local`, `harbor_server_secrets`), alongside Harbor's other local data — Harbor doesn't separately encrypt them |

---

## Permission System

### Principle of Least Privilege

Each permission scope grants the minimum access needed:

| Scope | Access Level | Justification |
|-------|-------------|---------------|
| `model:prompt` | Text generation only | No tool execution, no browser access. Asked for by `LanguageModel.create()` itself |
| `model:tools` | AI decides tool usage | User controls which tools via `mcp:tools.call` |
| `mcp:tools.list` | Read-only metadata | Discovery without execution |
| `mcp:tools.call` | Execute specific tools | Subject to allowlist |
| `browser:activeTab.read` | Read current tab | No modification, no other tabs |
| `browser:navigate` | Navigate the calling tab | http(s) only; the calling page is replaced |
| `browser:tabs.read` | URLs and titles of open tabs | No page content |
| `browser:tabs.create` | Open tabs; read and close the tabs this origin opened | Reads only while the tab shows this origin's own pages |
| `web:fetch` | Fetch a URL from the extension | No cookies sent; the user's device and private networks refused (see Browser Control) |

### Permission Persistence

| Grant Type | Storage | Duration | Use Case |
|------------|---------|----------|----------|
| `granted-always` | Persistent | Until revoked | Trusted apps |
| `granted-once` | Memory | 10 min or tab close | One-time use |
| `denied` | Persistent | Until cleared | Block unwanted access |

### Denial Behavior

When a user denies a permission:
- The decision is persisted
- The origin will NOT be re-prompted automatically
- User must manually clear the denial to re-request

This prevents permission fatigue attacks where malicious sites repeatedly prompt users.

---

## Origin Isolation

### Per-Origin State

Each origin has completely isolated:
- Permission grants
- Tool allowlists
- Session state
- Rate limit budgets

```
https://trusted-app.com     https://untrusted-site.com
        │                            │
        ▼                            ▼
┌─────────────────┐          ┌─────────────────┐
│ Permissions:    │          │ Permissions:    │
│  model:prompt ✓ │          │  (none)         │
│  mcp:tools.call ✓│         │                 │
│                 │          │                 │
│ Allowed Tools:  │          │ Allowed Tools:  │
│  memory/*       │          │  (none)         │
│  github/*       │          │                 │
└─────────────────┘          └─────────────────┘
        │                            │
        │ Can use AI + tools         │ Cannot access any APIs
        ▼                            ▼
```

### Browser Control

An origin can't use the browser scopes to read another site's pages with the user's credentials. Navigation, fetch and the tab APIs are behind the `browserControl` feature flag, which is off by default; the background enforces it, not only the injected API. The `browser:activeTab.*` scopes are behind the `browserInteraction` flag (`activeTab.readability` is also available under `browserControl`), which the background also enforces. They read and act on the calling tab. `activeTab.screenshot` captures the calling tab, and only while it is the visible tab in its window.

- **Tabs an origin opens.** `browser:tabs.create` can open a tab on any http(s) URL, and the extension records which origin opened it. That origin can read the tab (`agent.browser.tab.getHtml`, `agent.browser.tab.readability`) only while the tab shows a page on the same origin. The extension checks the tab's origin on every call, and again inside the page when the read runs, because the tab can navigate at any time. A tab on another origin returns `ERR_PERMISSION_DENIED`, so an origin can't read another site's signed-in page through a tab it opened.
- **Capture requested by tools.** An MCP tool can ask the browser to open a page and return its content or cookies. Only tool calls from Harbor's own extension pages (the sidebar and Tool Tester) can do this. A tool call that a page started can't, so a page can't use a tool to read another site with the user's login.
- **Fetch.** `agent.browser.fetch` never sends the user's cookies, and it won't return responses from the user's own device or local network. It refuses loopback, private, link-local, multicast, documentation and other special-use IPv4 and IPv6 ranges, including IPv4 written inside IPv6 addresses. It also refuses names that only work locally, such as `localhost`, `.local`, `.localdomain`, `.home.arpa`, `.internal` and `.lan`, and single-label names such as `router`. Redirects are followed, but if the final address is refused, the response is discarded and the call returns `ERR_PERMISSION_DENIED`. In Firefox, the extension also resolves the name and refuses it if any of its addresses is refused. Limits:
  - A redirect can still make a request reach a local address. The page never sees the response, but a 307 or 308 redirect carries the request's method, body and headers there. The error code also shows whether that address answered.
  - Chrome and Safari have no DNS check, so a public name that points at a local address isn't caught there.
  - A name's answer can change between the check and the request (DNS rebinding).

### Session Isolation

Text sessions are bound to their creating origin:
- Session IDs are opaque tokens
- Requests include origin verification
- Cross-origin session access returns `ERR_PERMISSION_DENIED`

---

## Tool Security

### Tool Namespacing

All tools are namespaced by server ID to prevent collisions and enable fine-grained control:

```
{serverId}/{toolName}

Examples:
  filesystem/read_file
  github/create_issue
  memory-server/save_memory
```

### Tool Allowlisting

Users can restrict which tools each origin may call:

```
┌─────────────────────────────────────────────────────────┐
│  Permission Request: mcp:tools.call                      │
│                                                          │
│  https://example.com wants to execute tools:             │
│                                                          │
│  ☑ memory-server/save_memory                            │
│  ☑ memory-server/search_memories                        │
│  ☐ filesystem/read_file                                 │
│  ☐ filesystem/write_file                                │
│  ☐ github/create_issue                                  │
│                                                          │
│  [Select All] [Select None]                              │
│                                                          │
│  [Allow Always] [Allow Once] [Deny]                      │
└─────────────────────────────────────────────────────────┘
```

### Per-Call Validation

A page can't call the person's installed tools itself. When the person's agent calls one while working for a site, in `agent.run()`, every call is checked:

```
agent wants "filesystem/read_file"
        │
        ▼
┌─────────────────────────────┐
│ 1. Check mcp:tools.call     │──▶ the agent is told tools aren't
│    permission               │    allowed, and answers without them
└─────────────────────────────┘
        │ ✓
        ▼
┌─────────────────────────────┐
│ 2. Check tool in allowlist  │──▶ not listed: Harbor asks the person
└─────────────────────────────┘
        │ ✓
        ▼
    Execute tool
```

---

## Data Flow

### Local-First Architecture

Implementations SHOULD support local AI backends:

```
┌──────────────┐                    ┌──────────────┐
│   Web Page   │                    │   Ollama     │
│              │   All data stays   │   (local)    │
│  prompt()    │─────────────────▶  │              │
│              │   on the machine   │   LLM        │
└──────────────┘                    └──────────────┘
```

### Cloud Provider Path

When using cloud providers (OpenAI, Anthropic), data leaves the machine:

```
┌──────────────┐    ┌──────────────┐    ┌──────────────┐
│   Web Page   │───▶│    Bridge    │───▶│   OpenAI     │
│              │    │              │    │   (cloud)    │
└──────────────┘    └──────────────┘    └──────────────┘
                           │
                           │ User-configured
                           │ API keys
                           ▼
                    User is responsible
                    for provider's privacy policy
```

### Logging Policy

Harbor's own debug/console logging does not include:
- Prompt content
- AI responses
- Tool arguments
- Tool results
- Page content from `activeTab.readability()`

Console logs MAY include metadata for debugging:
- Tool names (not arguments)
- Error codes (not details)
- Timing information

This is separate from the **agent turn record** Harbor keeps for the person's own review — see [Data Retained](#data-retained), below. That record is not a debug log: it exists so the person can see, in the sidebar's activity feed, what a site asked their own agent to do, including while the page that started it is gone or the turn was never shown.

---

## Privacy Considerations

### Data Retained

| Data | Location | Duration | Purpose |
|------|----------|----------|---------|
| Permission grants | Extension storage (`storage.local`, `harbor_origin_permissions`) | Until revoked | Remember user choices |
| Tool allowlists | Extension storage (part of `harbor_origin_permissions`) | Until revoked | Access control |
| Server configs and credentials | Extension storage (`harbor_mcp_servers`, `harbor_server_secrets`) | Until removed | MCP server management |
| Agent turn records, kept only when the person's own agent (not Harbor's built-in model) answers a `LanguageModel`, `agent.sessions` or `agent.run` turn: site origin, which API started the turn, the prompt (truncated to 4,000 characters), each tool call's title and kind (not its arguments or result), and how the turn ended | Extension storage (`storage.local`, `harbor_agent_turns`) | Newest 200 turns; oldest drop as new ones are recorded | The sidebar's activity feed, so the person can see what a site asked their agent to do |
| Policy audit records: origin, the typed action, resource identifiers (server/tool/host/path — not tool arguments or results), the decision and its reason, information-flow labels | In-memory ring buffer (default capacity 5,000 records) | Until the buffer rolls over, or the background page restarts | The activity feed, the "Why?" trace, and the watchdog's rolling stats |

### Data NOT Retained

| Data | Reason |
|------|--------|
| AI responses | Privacy - could contain sensitive info |
| Tool call arguments | Privacy - could contain credentials |
| Tool results | Privacy - could contain private data |
| Active tab content | Privacy - user browsing data |
| Conversation history | Privacy - destroyed with session |

The prompt sent to the person's own agent is the one exception: it is kept, truncated, in the agent turn record above, for the person's own activity feed — not sent anywhere else, and not part of Harbor's own debug logging (see [Logging Policy](#logging-policy), above).

### Third-Party Data Sharing

Data is shared with third parties only when:
1. User explicitly chooses a cloud AI provider (OpenAI, Anthropic, etc.)
2. User executes an MCP tool that makes external requests

Users control both of these through:
- Provider selection in settings
- Tool allowlisting per-origin

---

## Mitigations

### Against Prompt Injection

A page that calls the Web Agent API directs the agent on purpose. It writes the task, and it can set the system prompt (`systemPrompt` on `agent.run()`, a `"system"` message in `LanguageModel.create()`'s `initialPrompts`). Page text reaching the model isn't a flaw in the API; it is the API. Injection becomes an attack when text from the page, or from a tool result, gets the agent to act against the user.

This spec assumes the model will sometimes be tricked. The defense is scope, not filtering: whatever text the model was given, a page's session can only reach what the user granted that origin.

#### What a page's session can reach

| Limit | Implemented in |
|-------|----------------|
| The origin comes from the browser, not from the page. Calls without an origin are refused. | `extension/src/page-api/background.ts` (`originFromSender`), `extension/src/agents/background-router.ts` (`routeAgentMessage`) |
| `agent.run()` offers the model only the tools the user allowed for that origin. With no allowlist, it offers none. | `extension/src/page-api/background.ts` (the `agent.run` handler) |
| A page has no direct way to call the person's installed tools. Only the person's agent can call them, through `agent.run()`. | `extension/src/page-api/injected.ts` (no `agent.tools`), `extension/src/page-api/agent-backend.ts` |
| Each session keeps its own history. Every prompt is checked against the origin that created the session, so one origin can't read or extend another's session. | `extension/src/page-api/handlers/ai-handlers.ts` (`resolveTextSession`), `extension/src/sessions/registry.ts` (`getValidatedSession`) |
| The model sees what the page passes in, the results of granted tools, and page content read through a granted browser API. It doesn't see other sessions, or tabs the site didn't open. | — |

#### What scope doesn't cover

- **Exfiltration through a granted tool.** If an origin holds a tool that writes or sends data (email, files, HTTP), injected text can get the model to call it with arguments the attacker chose. The allowlist limits which channels exist, not what goes through them.
- **Instructions in tool results.** Tool results go back to the model as they are (`extension/src/page-api/tool-messages.ts`). Harbor doesn't wrap or label them, and doesn't tell the model to treat them as data. A tool that returns attacker-written text, such as an email or a web page, can steer the rest of the run, within the same allowlist.
- **The page's own system prompt.** A page's `systemPrompt` becomes the system message word for word. Nothing the model sees says which origin is asking.
- **Browser-control APIs.** These let an agent act in pages under the user's login, so they reach further than scoped tools. They are a stopgap for sites that don't offer scoped APIs yet. Tabs a site opens are readable only while they stay on that site's origin; see [Against Data Exfiltration](#against-data-exfiltration).

#### Planned layers

| Layer | Status |
|-------|--------|
| **User confirmation.** Before a tool call that can't be undone, the browser's own interface asks the user, naming the origin and the action: "paypa1.com wants to send $1,000 to billing@paypa1-support.com." Text from the page or from a tool can't give this approval. | Planned. Today the user's grant to the origin covers each call. A separate prompt appears only when a policy rule or the watchdog asks for one. For agents run over the Agent Client Protocol, [`docs/ACP_BACKEND_DESIGN.md`](../docs/ACP_BACKEND_DESIGN.md) proposes approval for every tool call. |
| **Origin in the prompt.** A system message the page can't override tells the model which origin is asking. | Planned. |
| **Data-flow checks.** The policy engine tracks where data came from, so data from one source can't reach a sending tool without consent. | Within a run or session, Harbor carries labels from a site's tool results into later policy checks. A destination that refuses any carried label is blocked. Separate runs, sessions and standalone calls have independent scope. |

**For site developers:** Ask only for the tools the task needs. Every extra tool you request widens what an injected instruction can do. Treat what the agent returns as untrusted input: escape it before you render it, and never run it.

### Against Resource Abuse

| Attack | Mitigation |
|--------|------------|
| Infinite tool loops | `maxToolCalls` limit (default: 5) |
| Denial of service | Rate limiting per origin |
| Concurrent abuse | At most 2 live agent processes per origin at once (`agent.run()` while running, plus a `LanguageModel` session for its whole life, counted together), when the person's own agent is selected over ACP (`extension/src/page-api/acp-agent-limits.ts`) |
| Slow tool calls | Timeouts per call: 60 seconds for a page's own tools (`extension/src/mcp/page-tools.ts`), 120 seconds for an installed MCP tool reached through the native bridge (`extension/src/llm/native-bridge.ts`) |

### Against Data Exfiltration

| Attack | Mitigation |
|--------|------------|
| Read arbitrary tabs | `browser:activeTab.read` only reads current tab |
| Read another site through an opened tab | Opened tabs are readable only while on the opener's origin, checked per call and in the page |
| Read privileged pages | Cannot read `about:`, `chrome:`, extension pages |
| Exfil via tools | Tool allowlisting restricts available exfil channels |
| Exfil via AI response | User sees responses; suspicious activity visible |

### Against Privilege Escalation

| Attack | Mitigation |
|--------|------------|
| Forge origin | Origin attached by extension, not page |
| Forge session ID | Sessions bound to origin, validated on each request |
| Escape allowlist | Tool name validated before every call |
| Bypass permission | Permissions checked at every API boundary |

---

## Security Checklist for Web Developers

When building applications with Harbor APIs:

### Do

- Request only the permissions you need
- Provide a clear `reason` in permission requests
- Handle permission denials gracefully
- Treat agent output as untrusted: escape it before rendering, never run it
- Destroy sessions when done
- Use `AbortSignal` for cancellable operations

### Don't

- Request all permissions upfront "just in case"
- Include sensitive data in prompts without user awareness
- Store AI responses containing user data
- Assume tool calls will always succeed
- Ignore rate limit errors

---

## Reporting Security Issues

### For the Specification

Report suspected security vulnerabilities in the Web Agent API specification privately to [harbor-sec@mozilla.org](mailto:harbor-sec@mozilla.org). Follow the [security reporting policy](../SECURITY.md) for what to include in your report.

**Do not** open a public GitHub issue for a security vulnerability. Please allow reasonable time for a fix before public disclosure.

### For Implementations

Report implementation-specific vulnerabilities to the relevant implementation maintainers. For Harbor, report privately to [harbor-sec@mozilla.org](mailto:harbor-sec@mozilla.org) using the [security reporting policy](../SECURITY.md).

---

**Author**: Raffi Krikorian

