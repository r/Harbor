/**
 * `window.agent.tools` and the session's own direct tool-call
 * surface (`session.callTool()`/`listAllowedTools()`) are gone.
 * `agent.tools.list()`/`agent.tools.call()` are replaced by WebMCP
 * (`document.modelContext`); sessions lost direct tool access for
 * the same reason: a page shouldn't call the person's tools itself. `agent.mcp.register/discover/unregister`,
 * `agent.run()`'s own tool use, and the `mcp:tools.*` scopes are unaffected
 * — see docs/PERMISSIONS.md and the other tests that cover those.
 *
 * The page-facing API shape is checked by running the real `injected.ts` in
 * a VM (as `support/api-shape.ts` and `request-capabilities-optional.test.ts`
 * do); the removed message types are checked by driving the real port
 * listener (`background.ts`'s `onConnect`), per docs/agent-workflow.md's
 * "test a new/removed page-call type through harbor-core dispatch, not the
 * router directly" pitfall — calling `routeAgentMessage`/`routeMessage`
 * directly would skip the split in `harbor-core.ts`'s `dispatch()` and could
 * pass even if a real page could never reach this behavior.
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';
import { resolveFromModule, loadInjectedApi, ALL_FLAGS_TRUE } from './support/api-shape';

const INJECTED_PATH = resolveFromModule(import.meta.url, '../injected.ts');
const CHANNEL = 'harbor_page_api';

// =============================================================================
// Page-facing shape: window.agent.tools, and a session's own methods
// =============================================================================

type Request = { id: string; type: string; payload: Record<string, unknown> };
type Answer = (request: Request) => { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

/** The same VM harness `request-capabilities-optional.test.ts` uses: a real injected.ts, with a fake content script that answers its requests. */
function loadPage(answer: Answer) {
  const { code } = transformSync(readFileSync(INJECTED_PATH, 'utf-8'), { loader: 'ts', format: 'iife', target: 'es2022' });
  const listeners: Array<(event: unknown) => void> = [];
  const requests: Request[] = [];
  let n = 0;
  const win: Record<string, unknown> = {
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (type === 'message') listeners.push(listener);
    },
    removeEventListener() {},
    dispatchEvent() { return true; },
    postMessage(message: { channel?: string; request?: Request }) {
      const request = message?.request;
      if (message?.channel !== CHANNEL || !request) return;
      requests.push(request);
      const reply = answer(request);
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({ source: win, data: { channel: CHANNEL, response: { id: request.id, ...reply } } });
        }
      });
    },
  };
  const sandbox = {
    window: win,
    document: {
      readyState: 'complete',
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    navigator: {},
    crypto: { randomUUID: () => `req-${++n}` },
    CustomEvent: class { constructor(public type: string, public detail?: unknown) {} },
    setTimeout, clearTimeout, queueMicrotask, console,
    EventTarget,
    Event,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: INJECTED_PATH });
  // The content script's readiness ping; injected.ts holds requests until it.
  for (const listener of listeners) listener({ source: win, data: { channel: CHANNEL, contentScriptReady: true } });
  return {
    agent: win.agent as {
      requestCapabilities(opts: unknown): Promise<Record<string, unknown>>;
      sessions: { create(opts: unknown): Promise<Record<string, unknown>> };
    },
    requests,
  };
}

/** Harbor answers: session creation always succeeds with the capabilities asked for. */
const sessionCreateSucceeds: Answer = (request) => {
  if (request.type === 'agent.sessions.create') {
    return { ok: true, result: { success: true, sessionId: 's1', capabilities: request.payload.capabilities } };
  }
  if (request.type === 'agent.permissions.list') {
    return { ok: true, result: { origin: 'https://example.com', scopes: {}, allowedTools: [] } };
  }
  return { ok: false, error: { code: 'ERR_UNEXPECTED', message: request.type } };
};

describe('window.agent has no tools surface', () => {
  it('agent.tools is gone, not a feature-disabled stub', () => {
    const { agent } = loadInjectedApi(INJECTED_PATH, ALL_FLAGS_TRUE);
    expect('tools' in (agent as object)).toBe(false);
  });

  it('capabilities().surfaces has no tools entry', () => {
    const { agent } = loadInjectedApi(INJECTED_PATH, ALL_FLAGS_TRUE);
    const caps = (agent as { capabilities(): { surfaces: Record<string, unknown> } }).capabilities();
    expect('tools' in caps.surfaces).toBe(false);
  });
});

describe('a session has no direct tool-call surface', () => {
  it('agent.sessions.create returns a session with no callTool or listAllowedTools', async () => {
    const { agent } = loadPage(sessionCreateSucceeds);
    const session = await agent.sessions.create({ capabilities: { llm: {} } });
    expect('callTool' in session).toBe(false);
    expect('listAllowedTools' in session).toBe(false);
  });

  it('agent.requestCapabilities with a tool.call action grants no tool access', async () => {
    const { agent, requests } = loadPage(sessionCreateSucceeds);
    const session = await agent.requestCapabilities({
      require: [{ action: 'tool.call', server: 'github', toolNames: ['create_issue'] }],
    });
    expect('callTool' in session).toBe(false);
    expect('listAllowedTools' in session).toBe(false);
    // The session-creation payload itself carries nothing derived from the
    // tool.call action: no `tools` field at all.
    const created = requests.find((r) => r.type === 'agent.sessions.create');
    expect(created?.payload.capabilities).not.toHaveProperty('tools');
  });
});

// =============================================================================
// The message types reach no handler, driven through the real port
// (background.ts's onConnect), as docs/agent-workflow.md's pitfall asks.
// =============================================================================

vi.mock('../../llm/chat', () => ({ bridgeChat: vi.fn() }));
vi.mock('../../llm/bridge-client', () => ({
  bridgeRequest: vi.fn(),
  bridgeStreamRequest: vi.fn(),
  getBridgeConnectionState: vi.fn(() => ({ connected: false, bridgeReady: false, error: undefined })),
  checkBridgeHealth: vi.fn(async () => false),
}));
vi.mock('../../mcp/host', () => ({
  listServersWithStatus: vi.fn(async () => []),
  callTool: vi.fn(async () => ({ ok: true, result: { content: [{ type: 'text', text: 'noon' }] } })),
  startServer: vi.fn(),
  stopServer: vi.fn(),
  listTools: vi.fn(async () => []),
}));
vi.mock('../../llm/native-bridge', () => ({ isNativeBridgeReady: vi.fn(() => false), rpcRequest: vi.fn() }));
vi.mock('../../llm/provider-registry', () => ({
  listAllProviders: vi.fn(async () => []),
  getRuntimeCapabilities: vi.fn(async () => ({})),
}));

type Listener = (port: unknown) => void;
type Reply = { id?: string; ok: boolean; result?: unknown; error?: { code?: string; message: string } };

let onConnect: Listener;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  resetMockBrowser();

  const chromeGlobal = globalThis as unknown as { chrome: Record<string, unknown> };
  chromeGlobal.chrome.runtime = {
    ...(chromeGlobal.chrome.runtime as Record<string, unknown>),
    onConnect: { addListener: (l: Listener) => { onConnect = l; } },
    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
  };
  chromeGlobal.chrome.tabs = {
    ...(chromeGlobal.chrome.tabs as Record<string, unknown>),
    onRemoved: { addListener: vi.fn() },
    get: vi.fn(async () => { throw new Error('no tab'); }),
  };

  const { initializePageApi } = await import('../background');
  const { grantPermissions } = await import('../../policy/permissions');
  // Grant every scope these message types could possibly need, so a
  // permission denial can't be mistaken for the removal itself.
  await grantPermissions('https://a.example', ['mcp:tools.list', 'mcp:tools.call'], 'granted-always', undefined, ['clock/now']);
  initializePageApi();
});

afterEach(() => {
  vi.resetModules();
});

function connectPort(senderUrl: string) {
  const listeners: Array<(m: unknown) => void> = [];
  const posted: Reply[] = [];
  onConnect({
    name: 'harbor-page-api',
    sender: { url: senderUrl, tab: { id: 9 } },
    onMessage: { addListener: (l: (m: unknown) => void) => listeners.push(l) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m: Reply) => posted.push(m),
  });
  let n = 0;
  return async (type: string, payload: unknown): Promise<Reply> => {
    const id = `r${++n}`;
    listeners.forEach((l) => l({ id, type, payload }));
    await vi.waitFor(() => expect(posted.some((p) => p.id === id)).toBe(true));
    return posted.find((p) => p.id === id)!;
  };
}

describe('agent.tools.* reach no handler through the real dispatch path', () => {
  it.each(['agent.tools.list', 'agent.tools.call'])(
    '%s is an unknown message type, not a feature-disabled or permission refusal',
    async (type) => {
      const request = connectPort('https://a.example/page');
      const reply = await request(type, { tool: 'clock/now', args: {} });
      expect(reply.ok).toBe(false);
      expect(reply.error?.code).not.toBe('ERR_FEATURE_DISABLED');
      expect(reply.error?.code).not.toBe('ERR_PERMISSION_DENIED');
      expect(reply.error?.message).toMatch(new RegExp(`Unknown message type: ${type}`));
    },
  );
});
