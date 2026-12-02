// A real MCP SDK server (the low-level `Server` class, not the high-level
// `McpServer`/`registerTool`), used by test-site-tools-mcp-client.mjs as the
// "site's own MCP server" a page registers with `window.agent.mcp.register`.
//
// docs/agent-workflow.md's "Known pitfalls" warns that a hand-rolled fake
// protocol peer passes a client's own bugs, so this is the real
// `@modelcontextprotocol/sdk` server (the same one
// demo/web-agents/bring-your-chatbot/mcp-server/http-server.js uses),
// wired directly to `ListToolsRequestSchema`/`CallToolRequestSchema`
// handlers. That low-level escape is what lets `malformed_tool` below ship
// fields the high-level `registerTool` API would refuse to construct (a
// non-object inputSchema, an array outputSchema, a non-boolean hint) -
// exactly the server-side counterpart of the SDK's own client-side
// `listTools()` validation the test relies on elsewhere.
//
// Listens on 127.0.0.1:0 (an OS-assigned free port) rather than a fixed one:
// that is the race-free version of checking `lsof` for a free port first,
// and it can never collide with the demo's own server (:8000), Ollama
// (:11434), or the Acme Shop MCP server another e2e test uses (:3001).
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/**
 * The three tools this server offers, exported so the test can assert
 * against the same literal names/shapes it configured here.
 *
 * - `rich_tool`: a title, an object `outputSchema`, and all four of MCP's
 *   boolean tool-annotation hints, plus `bogusHint`, which isn't one of
 *   them and must be dropped before the tool reaches the agent.
 * - `plain_tool`: none of the above - the baseline a tool with nothing set
 *   still works.
 * - `malformed_tool`: three independently malformed optional fields in one
 *   tool, each of which Harbor must drop or default rather than reject the
 *   tool, or the whole site server, outright:
 *     - `inputSchema` isn't object-typed (MCP/WebMCP both require `type:
 *       "object"` at the root);
 *     - `outputSchema` is an array, not even an object;
 *     - `annotations.readOnlyHint` is a string, not a boolean.
 */
export const TOOLS = Object.freeze([
  {
    name: 'rich_tool',
    title: 'Rich Tool',
    description: 'Every optional MCP Tool field set: title, outputSchema, and all four hints.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    outputSchema: {
      type: 'object',
      properties: { result: { type: 'string' } },
      required: ['result'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
      // Not one of MCP's four hints - Harbor's site-servers.ts must drop it.
      bogusHint: true,
    },
  },
  {
    name: 'plain_tool',
    description: 'No title, outputSchema, or annotations at all.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'malformed_tool',
    title: 'Malformed Tool',
    description: 'A non-object inputSchema, an array outputSchema, and a non-boolean hint.',
    inputSchema: { type: 'string' },
    outputSchema: ['not', 'an', 'object'],
    annotations: { readOnlyHint: 'yes' },
  },
]);

function createMcpServer() {
  const server = new Server(
    { name: 'harbor-e2e-site-mcp-server', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map((t) => ({ ...t })) }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    switch (name) {
      case 'rich_tool': {
        const result = `rich:${String(args?.query ?? '')}`;
        return { content: [{ type: 'text', text: JSON.stringify({ result }) }], structuredContent: { result } };
      }
      case 'plain_tool':
        return { content: [{ type: 'text', text: 'plain-ok' }] };
      case 'malformed_tool':
        return { content: [{ type: 'text', text: 'malformed-ok' }] };
      default:
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Unknown tool: ${name}` }) }], isError: true };
    }
  });

  return server;
}

/**
 * Starts the server on a free loopback port and returns its `/mcp` URL and
 * a `close()` to stop it. One `StreamableHTTPServerTransport`/`Server` pair
 * per initialized session, matching the MCP SDK's own streamable-http
 * example (`simpleStreamableHttp.js`) - this test only ever has one client
 * (the probe agent's real MCP SDK `Client`), so there's no need for the
 * idle-session sweep that example adds for a long-lived, multi-client
 * server.
 */
export async function startSiteMcpServer() {
  const sessions = new Map();

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/mcp') {
        res.writeHead(404).end();
        return;
      }

      const sessionId = req.headers['mcp-session-id'];
      if (sessionId) {
        const transport = sessions.get(sessionId);
        if (!transport) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }));
          return;
        }
        await transport.handleRequest(req, res);
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Missing session ID' } }));
        return;
      }

      // No session header: treat this POST as the initialize request that
      // starts a new session. `handleRequest` reads and parses the body
      // itself (it converts `req` to a Web Standard Request internally),
      // so this test never needs its own body-parsing middleware.
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => sessions.set(id, transport),
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id) sessions.delete(id);
      };
      const server = createMcpServer();
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } }));
      }
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  const { port } = httpServer.address();

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise((resolve) => httpServer.close(() => resolve())),
  };
}
