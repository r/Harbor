// The conformance site: static test pages, an agent guide, and two small MCP
// servers on the site's own origin (one named by <link rel="mcp-server">, one
// registered from script). No dependencies, so any host's runner can start it.
//
// The MCP servers are hand-rolled rather than built on the MCP SDK, so the
// suite has no install step. They answer streamable-HTTP POSTs with plain JSON
// (initialize, ping, tools/list, tools/call), which the spec allows. Real
// clients check them: in every Skink run, Skink's own MCP client connects to
// them and goose calls their tools, and a mismatch shows up as a failed
// site-server case, not a pass.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), 'pages');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
};

export const SERVER_TOOLS = {
  '/mcp': {
    name: 'conformance_server_ping',
    description: 'Answers pong. Offered by the server the page names with <link rel="mcp-server">.',
    reply: 'pong:link',
  },
  '/mcp-js': {
    name: 'conformance_script_ping',
    description:
      'Answers pong. Offered by the server the page registers with agent.mcp.register().',
    reply: 'pong:script',
  },
};

function mcpAnswer(server, message) {
  const { id, method } = message;
  if (id === undefined) return null;
  if (method === 'initialize') {
    return {
      protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'conformance-site', version: '1' },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') {
    return {
      tools: [
        {
          name: server.name,
          description: server.description,
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    };
  }
  if (method === 'tools/call' && message.params?.name === server.name) {
    return { content: [{ type: 'text', text: server.reply }] };
  }
  return { error: { code: -32601, message: `Unknown method or tool: ${method}` } };
}

async function handleMcp(server, req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  const answer = mcpAnswer(server, message);
  if (answer === null) {
    res.writeHead(202).end();
    return;
  }
  const payload = answer.error
    ? { jsonrpc: '2.0', id: message.id, error: answer.error }
    : { jsonrpc: '2.0', id: message.id, result: answer };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
}

export function startSite(port = 0) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://site').pathname;
    try {
      if (SERVER_TOOLS[path]) return await handleMcp(SERVER_TOOLS[path], req, res);
      const file = normalize(join(ROOT, path.endsWith('/') ? `${path}index.html` : path));
      if (!file.startsWith(ROOT)) return res.writeHead(404).end();
      const content = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      res.end(content);
    } catch {
      if (!res.headersSent) res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { origin } = await startSite(Number(process.argv[2] ?? 0));
  console.log(`Conformance site at ${origin}/`);
}
