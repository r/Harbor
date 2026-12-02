/**
 * `window.agent.agents.*` (multi-agent: register/discover/invoke/message/
 * subscribe/broadcast/orchestrate), the `multiAgent` feature flag, the
 * `agents:*` permission scopes and `agentOrigins` are gone. A page reaches
 * other work only through its own origin's agent (`agent.run()`,
 * `agent.chat.open()`) or WebMCP (`document.modelContext`); it never reaches
 * another page's agent directly. `agent.run`, `agent.sessions`, `agent.chat`,
 * `agent.mcp`, `agent.browser.*` and `LanguageModel` are unaffected — see
 * docs/PERMISSIONS.md and the other tests that cover those.
 *
 * The page-facing API shape is checked by running the real `injected.ts` in
 * a VM (as `support/api-shape.ts` and `request-capabilities-optional.test.ts`
 * do); the removed message types are checked by driving the real port
 * listener (`background.ts`'s `onConnect`), per docs/agent-workflow.md's
 * "test a new/removed page-call type through harbor-core dispatch, not the
 * router directly" pitfall — calling `routeAgentMessage`/`routeMessage`
 * directly would skip the split in `harbor-core.ts`'s `dispatch()` and could
 * pass even if a real page could never reach this behavior. One case does
 * drive `routeAgentMessage` directly anyway, to pin the exact shape of the
 * removal in the router that used to dispatch these.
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
// Page-facing shape: window.agent.agents, capabilities(), agent-ready
// =============================================================================

describe('window.agent has no agents surface', () => {
  it('agents is gone, not a feature-disabled stub', () => {
    const { agent } = loadInjectedApi(INJECTED_PATH, ALL_FLAGS_TRUE);
    expect('agents' in (agent as object)).toBe(false);
  });

  it('capabilities() has no surfaces.agents, no features.multiAgent and no agents:* scopes', () => {
    const { agent } = loadInjectedApi(INJECTED_PATH, ALL_FLAGS_TRUE);
    const caps = (agent as {
      capabilities(): {
        features: Record<string, unknown>;
        surfaces: Record<string, unknown>;
        scopes: string[];
      };
    }).capabilities();
    expect('agents' in caps.surfaces).toBe(false);
    expect('multiAgent' in caps.features).toBe(false);
    expect(caps.scopes.some((s) => s.startsWith('agents:'))).toBe(false);
  });

  it('the agent-ready event detail.features has no multiAgent', () => {
    const source = readFileSync(INJECTED_PATH, 'utf-8');
    const { code } = transformSync(source, { loader: 'ts', format: 'iife', target: 'es2022' });
    const messageListeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
    let readyDetail: { features: Record<string, unknown> } | undefined;
    const win: Record<string, unknown> = {
      addEventListener(type: string, listener: (event: { source: unknown; data: unknown }) => void) {
        if (type === 'message') messageListeners.push(listener);
      },
      removeEventListener() {},
      dispatchEvent(event: { type: string; detail?: unknown }) {
        if (event.type === 'agent-ready') readyDetail = event.detail as typeof readyDetail;
        return true;
      },
      postMessage() {},
    };
    class Doc {
      readyState = 'complete';
      getElementById() { return null; }
      querySelector() { return null; }
      addEventListener() {}
      removeEventListener() {}
    }
    const doc = new Doc();
    const sandbox = {
      window: win,
      document: doc,
      Document: Doc,
      navigator: {},
      location: { origin: 'https://harbor-test.example' },
      crypto: { randomUUID: () => 'test-uuid' },
      CustomEvent: class CustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init && init.detail;
        }
      },
      console,
      EventTarget,
      Event,
      DOMException,
      ReadableStream,
      AbortController,
      URL,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      MessageChannel,
    };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: INJECTED_PATH });
    const deliver = (data: Record<string, unknown>) =>
      messageListeners.forEach((l) => l({ source: win, data: { channel: CHANNEL, ...data } }));
    deliver({ contentScriptReady: true });
    deliver({ flags: ALL_FLAGS_TRUE });

    expect(readyDetail).toBeDefined();
    expect('multiAgent' in (readyDetail?.features ?? {})).toBe(false);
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
  callTool: vi.fn(),
  startServer: vi.fn(),
  stopServer: vi.fn(),
  listTools: vi.fn(async () => []),
}));
vi.mock('../../llm/native-bridge', () => ({ isNativeBridgeReady: vi.fn(() => false), rpcRequest: vi.fn() }));
vi.mock('../../llm/provider-registry', () => ({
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

describe('agent.agents.* reach no handler through the real dispatch path', () => {
  it.each([
    'agent.agents.register',
    'agent.agents.unregister',
    'agent.agents.getInfo',
    'agent.agents.discover',
    'agent.agents.list',
    'agent.agents.invoke',
    'agent.agents.send',
    'agent.agents.subscribe',
    'agent.agents.unsubscribe',
    'agent.agents.broadcast',
    'agent.agents.orchestrate.pipeline',
    'agent.agents.orchestrate.parallel',
    'agent.agents.orchestrate.route',
  ])(
    '%s is an unknown message type, not a feature-disabled or permission refusal',
    async (type) => {
      const request = connectPort('https://a.example/page');
      const reply = await request(type, { agentId: 'x' });
      expect(reply.ok).toBe(false);
      expect(reply.error?.code).not.toBe('ERR_FEATURE_DISABLED');
      expect(reply.error?.code).not.toBe('ERR_PERMISSION_DENIED');
      expect(reply.error?.message).toMatch(new RegExp(`Unknown message type: ${type.replace(/\./g, '\\.')}`));
    },
  );
});

describe('routeAgentMessage (the router that used to dispatch agents.*)', () => {
  it("'agents.invoke' is ERR_NOT_IMPLEMENTED, not routed to a multi-agent handler", async () => {
    const { routeAgentMessage } = await import('../../agents/background-router');
    const response = await new Promise<{ ok: boolean; error?: string; code?: string }>((resolve) => {
      routeAgentMessage({ type: 'agents.invoke', payload: { origin: 'https://a.example' } }, resolve);
    });
    expect(response.ok).toBe(false);
    expect(response.code).toBe('ERR_NOT_IMPLEMENTED');
  });
});

// =============================================================================
// Flags: DEFAULT_FLAGS / FEATURE_LABELS have no multiAgent
// =============================================================================

describe('feature flags', () => {
  it('DEFAULT_FLAGS and FEATURE_LABELS have no multiAgent', async () => {
    const { DEFAULT_FLAGS, FEATURE_LABELS } = await import('../policy/feature-flag-set');
    expect('multiAgent' in DEFAULT_FLAGS).toBe(false);
    expect('multiAgent' in FEATURE_LABELS).toBe(false);
  });
});

// =============================================================================
// Scopes: an agents:* scope behaves like an unknown scope, the same as
// the earlier removed model:list.
// =============================================================================

describe('agents:* permission scopes', () => {
  it('requesting an agents:* scope fails as an unknown scope, not a known one', async () => {
    const { checkPermissions } = await import('../../policy/permissions');
    type Scope = Parameters<typeof checkPermissions>[1][number];
    const unknown = 'agents:invoke' as Scope;

    const result = await checkPermissions('https://site.example', [unknown]);

    expect(result.granted).toBe(false);
    expect(result.missingScopes).toEqual([unknown]);
    expect(result.deniedScopes).toEqual([]);
  });

  it('requesting it through the real request path fails the same way as the earlier removed model:list', async () => {
    // Through the page port, the way a page actually asks: agent.requestPermissions
    // forwards to harbor-core's 'permissions.request', which routes to
    // extension-api.ts's handler — the same real dispatch path
    // docs/agent-workflow.md's harbor-core pitfall asks for, so this can't
    // pass by only checking the grant store directly (checkPermissions
    // above can't tell an unknown scope from one simply never granted).
    const request = connectPort('https://site.example/page');
    const reply = await request('agent.requestPermissions', { scopes: ['agents:invoke'] });

    expect(reply.ok).toBe(false);
    expect(reply.error?.code).toBe('ERR_HARBOR_NOT_FOUND');
    expect(reply.error?.message).toBe('permissions.request requires a non-empty list of known scopes');
  });
});

// =============================================================================
// Decision (b): stale stored agents:* grants and a stale multiAgent flag are
// filtered on read, not migrated.
// =============================================================================

describe('stale stored state is filtered on read', () => {
  it('a stored stale agents:* grant is not in grantPermissionsNow\'s result', async () => {
    const { grantPermissions } = await import('../../policy/permissions');
    const origin = 'https://stale-grant.example';

    // Simulate a grant stored before the scope was removed: write directly
    // to the same storage key permissions.ts uses, with an agents:* entry
    // alongside a scope that still exists.
    const { browserAPI } = await import('../../browser-compat');
    await browserAPI.storage.local.set({
      harbor_origin_permissions: {
        [origin]: {
          origin,
          scopes: {
            'agents:invoke': { grant: 'granted-always', grantedAt: Date.now() },
            'model:prompt': { grant: 'granted-always', grantedAt: Date.now() },
          },
          allowedTools: [],
        },
      },
    });

    const result = await grantPermissions(origin, ['model:prompt'], 'granted-always');
    expect(Object.keys(result.scopes)).not.toContain('agents:invoke');
    expect(Object.keys(result.scopes)).toContain('model:prompt');
  });

  it('a stored multiAgent flag is not in getFeatureFlags()', async () => {
    const { browserAPI } = await import('../../browser-compat');
    await browserAPI.storage.local.set({
      'harbor-page-api-flags': { multiAgent: true, textGeneration: false },
    });
    const { getFeatureFlags } = await import('../policy/feature-flags');

    const flags = await getFeatureFlags();
    expect('multiAgent' in flags).toBe(false);
    expect(flags.textGeneration).toBe(false);
  });
});
