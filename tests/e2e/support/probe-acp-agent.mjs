#!/usr/bin/env node
// A minimal, deterministic ACP agent for test-site-tools-mcp-client.mjs,
// using the real `@agentclientprotocol/sdk` (the same package and version
// the extension uses, 2.8.0) as the agent side of the protocol. The bridge
// (bridge-rs/src/acp/mod.rs) spawns this over stdio exactly as it would a
// real agent, driven by a temp `acp.json` the test points at with
// `HARBOR_ACP_CONFIG` (bridge-rs/src/acp/config.rs).
//
// What it does, and nothing else:
//   - `initialize`: answers with protocol version 1 and
//     `agentCapabilities.mcpCapabilities.http: true`, which is what makes
//     Harbor's `mcpServersForAgent` (page-api/acp-connection.ts) hand this
//     agent its MCP endpoint at all (docs/PAGE_TOOLS_FOR_AGENTS.md §5's
//     "Agents without HTTP MCP" limit). That alone is also everything the
//     sidebar's "Check" (extension/src/handlers/acp-agent-check.ts) needs
//     to report this agent Ready, since it stops at `initialize`.
//   - `session/new`: records the `mcpServers` Harbor offered and returns a
//     fixed session id. No real session state - this agent serves exactly
//     one prompt per process (the bridge starts a fresh one per `acp.open`).
//   - `session/prompt`: connects to the first offered MCP server with a
//     real `@modelcontextprotocol/sdk` `Client` over streamable HTTP
//     (never a hand-rolled client - docs/agent-workflow.md's "Known
//     pitfalls" on protocol fakes applies to probes as much as to site
//     servers) and calls `listTools()`. That call's own schema validation
//     is the thing under test: a malformed tool list throws there. Either
//     way - success or the caught error - the outcome is reported back as
//     the turn's only message text, wrapped in sentinel markers so the
//     test can pull the JSON out of the demo page's log regardless of
//     whatever other lines precede it, then the turn ends with stopReason
//     `end_turn`.
//
// Never logs the page-tool endpoint's URL (it carries an unguessable
// token - docs/PAGE_TOOLS_FOR_AGENTS.md §5): the report below carries only
// each offered server's `name`, never its `url`.
import { Readable, Writable } from 'node:stream';
import {
  agent,
  ndJsonStream,
  AGENT_METHODS,
  CLIENT_METHODS,
} from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const REPORT_BEGIN = 'HBR188_PROBE_REPORT_BEGIN';
export const REPORT_END = 'HBR188_PROBE_REPORT_END';

const app = agent({ name: 'hbr-188-probe-agent' });

/** Set by `session/new`, read by `session/prompt`. One session at a time, matching this process's one-session-per-run lifetime. */
let lastMcpServers = [];

app.onRequest(AGENT_METHODS.initialize, async () => ({
  protocolVersion: 1,
  agentCapabilities: { mcpCapabilities: { http: true } },
  agentInfo: { name: 'hbr-188-probe-agent', version: '0.0.0' },
}));

app.onRequest(AGENT_METHODS.session_new, async (ctx) => {
  lastMcpServers = ctx.params.mcpServers ?? [];
  return { sessionId: 'hbr-188-probe-session' };
});

app.onNotification(AGENT_METHODS.session_cancel, async () => {
  // Nothing to cancel: `session/prompt`'s handler below never awaits
  // anything slower than one local HTTP round trip.
});

/** Connects a real MCP SDK client to `url` and lists its tools, or reports why that failed. */
async function listToolsFrom(url) {
  const client = new Client({ name: 'hbr-188-probe-mcp-client', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  try {
    await client.connect(transport);
    const result = await client.listTools();
    return { ok: true, tools: result.tools };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    await client.close().catch(() => { /* best-effort */ });
  }
}

app.onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
  const sessionId = ctx.params.sessionId;
  const serverNames = lastMcpServers.map((s) => s.name);
  let report;
  if (lastMcpServers.length === 0) {
    report = { ok: false, error: 'session/new offered no mcpServers', serverNames };
  } else {
    const outcome = await listToolsFrom(lastMcpServers[0].url);
    report = { ...outcome, serverNames };
  }

  await ctx.client.notify(CLIENT_METHODS.session_update, {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `${REPORT_BEGIN}${JSON.stringify(report)}${REPORT_END}` },
    },
  });

  return { stopReason: 'end_turn' };
});

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
app.connect(stream);
