import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Harbor must not write what a page sends (prompts, tasks, system prompts,
// URLs, whole messages) to the console. Logs may name the request, its IDs,
// the origin and sizes, but never the content.

const SECRET = 'MARKER-7f3a-private-content';

const mocks = vi.hoisted(() => ({ hasPermission: vi.fn() }));
vi.mock('../handlers/permission-handlers', async (importOriginal) => ({
  ...(await importOriginal<object>()), hasPermission: mocks.hasPermission,
  // The real ensureConsent's own internal hasPermission call is bound to
  // permission-handlers.ts's own module-scope function, not this mock's
  // override, so languageModel.create needs its own stand-in here too.
  ensureConsent: async (ctx: { origin: string; tabId?: number }, scope: string) =>
    (await mocks.hasPermission(ctx.origin, scope, ctx.tabId))
      ? null : { code: 'ERR_PERMISSION_DENIED', message: `Permission ${scope} required` },
}));
vi.mock('../harbor-core', async () => {
  const { LabelFlow } = await import('../../policy/label-flow');
  return ({
  createLabelFlow: () => new LabelFlow(),
  describedBySite: (_origin: string, d?: string) => d,
  siteToolsForAgent: vi.fn(async () => []),
  openPageToolEndpointForAcp: vi.fn(async () => null), closePageToolEndpoint: vi.fn(async () => {}),
  syncPageTools: vi.fn(), resolvePageToolResult: vi.fn(), forgetPageToolsForConnection: vi.fn(), forgetPageToolsInTab: vi.fn(),
  pageToolsForAgent: vi.fn(async () => null),
  onHarborSessionEnded: vi.fn(() => () => {}),
  harborRequest: vi.fn(async (method: string) => method === 'mcp.listTools'
    ? { tools: [] } : { content: 'ok' }),
  harborStreamRequest: vi.fn(),
  checkPageAction: vi.fn(async () => null),
  });
});
vi.mock('../policy/feature-flags', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getFeatureFlags: async () => ({
    textGeneration: true, toolCalling: true, toolAccess: true,
    browserInteraction: true, browserControl: true, multiAgent: true,
  }),
}));

let logged: string[];

function captureConsole() {
  logged = [];
  for (const level of ['log', 'debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
}

function expectNoSecretLogged() {
  expect(logged.filter((line) => line.includes(SECRET))).toEqual([]);
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.hasPermission.mockResolvedValue(true);
  vi.stubGlobal('chrome', {
    storage: { local: { set: vi.fn(async () => {}), get: vi.fn(async () => ({})) } },
    tabs: {
      get: vi.fn(async () => ({ windowId: 1, incognito: false })),
      create: vi.fn(async ({ url }: { url: string }) => ({ id: 7, url, status: 'complete' })),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onRemoved: { addListener: vi.fn() },
    },
    windows: { onRemoved: { addListener: vi.fn() } },
    runtime: {
      getURL: () => 'chrome-extension://harbor/',
      onConnect: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn() },
      onMessageExternal: { addListener: vi.fn() },
    },
  });
  captureConsole();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ctx = (type: string, payload: unknown) => ({
  id: 'req-1', type, origin: 'https://site.example', tabId: 3, payload,
});

describe('page requests are not logged with their content', () => {
  it('languageModel.create does not log the system prompt', async () => {
    const { handleLanguageModelCreate } = await import('../handlers/language-model-handlers');
    await handleLanguageModelCreate(ctx('languageModel.create', {
      initialPrompts: [{ role: 'system', content: SECRET }],
    }) as never);
    expectNoSecretLogged();
  });

  it('tabs.create does not log the URL the page asked for', async () => {
    const { handleTabsCreate } = await import('../handlers/tab-handlers');
    const response = await handleTabsCreate(
      ctx('tabs.create', { url: `https://dest.example/?q=${SECRET}` }) as never,
    );
    expect(response).toMatchObject({ ok: true });
    expectNoSecretLogged();
  });

  it('agent.run does not log the task', async () => {
    const { initializePageApi } = await import('../background');
    initializePageApi();
    const onConnect = (chrome.runtime.onConnect.addListener as ReturnType<typeof vi.fn>);
    let receive!: (message: unknown) => Promise<void>;
    onConnect.mock.calls[0][0]({
      name: 'harbor-page-api', sender: { url: 'https://site.example/page', tab: { id: 3 } },
      postMessage: vi.fn(),
      onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
    });
    await receive({ id: 'run-1', type: 'agent.run', payload: { task: SECRET } });
    expectNoSecretLogged();
  });
});

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

describe('message logging at the extension boundaries', () => {
  it("Harbor's background has no listener that logs every runtime message", () => {
    expect(read('../../background.ts')).not.toMatch(/Incoming message:/);
  });

  it('the content script does not log an invocation task', () => {
    expect(read('../content-script.ts')).not.toMatch(/console\.\w+\([^;]*message\.task/);
  });

  it('the multi-agent invoke path does not log the task', () => {
    expect(read('../../multi-agent/messaging.ts')).not.toMatch(/console\.\w+\([^;]*request\.task/);
  });

  it("the permission prompt is not logged with the page's reason or the prompt URL", () => {
    const source = read('../../policy/permissions.ts');
    expect(source).not.toMatch(/console\.\w+\([^;]*\breason\b/);
    expect(source).not.toMatch(/console\.\w+\([^;]*promptUrl/);
  });
});

describe('logs outside the page API', () => {
  it("Safari's HTTP bridge transport does not log response bodies", () => {
    expect(read('../../llm/native-bridge.ts')).not.toMatch(/console\.\w+\([^;]*JSON\.stringify\(data\)/);
  });
});
