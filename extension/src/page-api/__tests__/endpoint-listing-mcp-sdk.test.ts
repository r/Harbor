/**
 * What the person's own ACP agent's MCP client gets from the page's MCP
 * endpoint, judged by the real MCP SDK rather than by Harbor's own idea of
 * a valid listing. An MCP SDK client rejects a whole `tools/list` when one
 * tool is malformed, so one bad site or page tool would cost the agent every
 * tool on the page.
 *
 * Nothing between the site and the listing is mocked: a site server
 * (`support/fake-mcp-server.ts`) is registered with `registerSiteServer`,
 * listed by `listSiteTools`, policy-checked by `siteToolsForAgent`, and
 * served by `handlePageToolsHostRequest('page_tools.list')`, next to the
 * page's own tools from the real registry. Only the bridge RPC that opens
 * the endpoint is stubbed. The bridge's `normalize_tool` passes these fields
 * on as listed (bridge-rs/src/page_tools.rs).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { resetMockBrowser } from '../../__tests__/test-setup';
import { installFakeMcpServer } from '../../mcp/__tests__/support/fake-mcp-server';

const mocks = vi.hoisted(() => ({ rpcRequest: vi.fn() }));
vi.mock('../../llm/native-bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../llm/native-bridge')>()),
  rpcRequest: mocks.rpcRequest,
}));

const ORIGIN = 'https://shop.example';
const TAB = 4;
const PROVENANCE = { 'harbor/provenance': { source: 'site-server', origin: ORIGIN, server: 'site:shop.example:shop' } };

let core: typeof import('../harbor-core');
let pageTools: typeof import('../../mcp/page-tools');
let siteServers: typeof import('../../mcp/site-servers');

beforeEach(async () => {
  resetMockBrowser();
  mocks.rpcRequest.mockReset();
  mocks.rpcRequest.mockImplementation(async (method: string) => {
    if (method === 'page_tools.open') return { endpointId: 'pt-1', url: 'http://127.0.0.1:4555/mcp/token1' };
    if (method === 'page_tools.close') return { closed: true };
    throw new Error(`unexpected ${method}`);
  });
  core = await import('../harbor-core');
  pageTools = await import('../../mcp/page-tools');
  siteServers = await import('../../mcp/site-servers');
  pageTools.__resetPageToolsForTests();
  core.__resetPageToolEndpointsForTests();
  siteServers.resetSiteMcpServersForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  siteServers.resetSiteMcpServersForTests();
});

async function registerShop(tools: unknown[]) {
  installFakeMcpServer({ tools: tools as never });
  const result = await siteServers.registerSiteServer({
    origin: ORIGIN, tabId: TAB, url: 'https://shop.example/mcp', name: 'Shop', transport: 'sse',
  });
  expect(result.ok).toBe(true);
}

function syncPage(tools: unknown[]) {
  const ok = pageTools.syncPageTools(
    { tabId: TAB, origin: ORIGIN, connection: 1, port: { postMessage: () => {} } },
    { tools },
  );
  expect(ok).toBe(true);
}

/** The endpoint's tools/list, as the agent's MCP SDK client parses it. Throws as the client would. */
async function agentSees() {
  const endpoint = await core.openPageToolEndpointForAcp(ORIGIN, TAB);
  expect(endpoint).not.toBeNull();
  const listed = await core.handlePageToolsHostRequest('page_tools.list', { endpointId: endpoint!.endpointId });
  return ListToolsResultSchema.parse(listed).tools;
}

describe("a site server tool's MCP fields, as a real MCP client gets them", () => {
  it('keeps the title, outputSchema and MCP hints, and lists a tool without them as before', async () => {
    await registerShop([
      {
        name: 'search',
        title: 'Search the shop',
        description: 'Search products',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        outputSchema: { type: 'object', properties: { hits: { type: 'array' } } },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, consequentialHint: true },
      },
      { name: 'cart', description: 'The cart', inputSchema: { type: 'object' } },
    ]);
    const tools = await agentSees();
    expect(tools).toEqual([
      {
        name: 'shop__search',
        title: 'Search the shop',
        description: 'From shop.example: Search products',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        outputSchema: { type: 'object', properties: { hits: { type: 'array' } } },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: PROVENANCE,
      },
      { name: 'shop__cart', description: 'From shop.example: The cart', inputSchema: { type: 'object' }, _meta: PROVENANCE },
    ]);
  });

  it("degrades a malformed tool instead of losing the agent's whole list", async () => {
    await registerShop([
      {
        name: 'broken',
        title: 42,
        description: { text: 'not a string' },
        inputSchema: { type: 'string' },
        outputSchema: { type: 'array' },
        annotations: { readOnlyHint: 'yes', openWorldHint: true },
      },
      { name: 'listy', description: 'Array schema', inputSchema: ['q'] },
      { name: 'search', description: 'Search', inputSchema: { type: 'object' } },
    ]);
    const tools = await agentSees();
    expect(tools).toEqual([
      { name: 'shop__broken', description: 'From shop.example.', inputSchema: { type: 'object' }, annotations: { openWorldHint: true }, _meta: PROVENANCE },
      { name: 'shop__listy', description: 'From shop.example: Array schema', inputSchema: { type: 'object' }, _meta: PROVENANCE },
      { name: 'shop__search', description: 'From shop.example: Search', inputSchema: { type: 'object' }, _meta: PROVENANCE },
    ]);
  });
});

describe("a page tool's fields, as a real MCP client gets them", () => {
  it("gives a page tool whose inputSchema isn't object-typed the empty object schema, keeping the site's other tools", async () => {
    syncPage([
      { name: 'count', description: 'Count words', inputSchema: { type: 'string' } },
      {
        name: 'go_to', title: 'Go to a section', description: 'Scroll to an anchor',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        outputSchema: { type: 'object' },
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
    ]);
    await registerShop([{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }]);
    const tools = await agentSees();
    expect(tools.map((t) => [t.name, t.inputSchema])).toEqual([
      ['count', { type: 'object' }],
      ['go_to', { type: 'object', properties: { id: { type: 'string' } } }],
      ['shop__search', { type: 'object' }],
    ]);
    expect(tools[1]).toMatchObject({ title: 'Go to a section', outputSchema: { type: 'object' } });
  });

  it("states a page tool's WebMCP-only hints in its description, which an MCP SDK client keeps, and still sends all four as annotations", async () => {
    // The official MCP TypeScript SDK's ToolAnnotations schema knows only
    // MCP's hints, so parsing drops consequentialHint, untrustedContentHint
    // and debugging from `annotations`. The description carries them instead.
    // readOnlyHint, which MCP shares, survives as a field and isn't repeated.
    syncPage([
      {
        name: 'buy', description: 'Buy the item', inputSchema: { type: 'object' },
        annotations: { readOnlyHint: false, consequentialHint: true, untrustedContentHint: true, debugging: true },
      },
      {
        name: 'peek', description: 'Look at the cart', inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
      },
    ]);
    const listed = await core.handlePageToolsHostRequest('page_tools.list', {
      endpointId: (await core.openPageToolEndpointForAcp(ORIGIN, TAB))!.endpointId,
    }) as { tools: Array<{ annotations?: unknown }> };
    expect(listed.tools[0].annotations).toEqual({ readOnlyHint: false, consequentialHint: true, untrustedContentHint: true, debugging: true });

    const [buy, peek] = ListToolsResultSchema.parse(listed).tools;
    expect(buy.annotations).toEqual({ readOnlyHint: false });
    expect(buy.description).toBe(
      'From shop.example: Buy the item. The site says this tool has consequences the person should confirm, such as purchases or sending messages; '
      + 'returns content from outside the site that may be untrusted; is for debugging.',
    );
    expect(peek.annotations).toEqual({ readOnlyHint: true });
    expect(peek.description).toBe('From shop.example: Look at the cart');
  });
});
