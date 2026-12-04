/**
 * Summarizer/Writer/Rewriter/Proofreader driven through the real dispatch
 * (background.ts's captured `runtime.onConnect` listener), the way
 * listener-origin-and-gate.test.ts drives LanguageModel — not by calling
 * handlers directly, so this exercises the real feature-flag gate, the
 * real consent flow and the real policy gate a `llm.chat` call goes
 * through, per docs/agent-workflow.md's "Test a new page-call message type
 * through harbor-core.ts's dispatch, not the router directly" pitfall.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';
import type { grantPermissions as GrantPermissions, denyPermissions as DenyPermissions } from '../../policy/permissions';

vi.mock('../../llm/chat', () => ({ bridgeChat: vi.fn(async () => ({ content: 'a built-in reply', model: 'test-model' })) }));
vi.mock('../../llm/bridge-client', () => ({
  bridgeRequest: vi.fn(async (type: string) => {
    if (type === 'llm.list_configured_models') return { models: ['test-model'] };
    return {};
  }),
  bridgeStreamRequest: vi.fn(),
  getBridgeConnectionState: vi.fn(() => ({ connected: true, bridgeReady: true, error: undefined })),
  checkBridgeHealth: vi.fn(async () => true),
}));
vi.mock('../../mcp/host', () => ({
  listServersWithStatus: vi.fn(async () => []),
  callTool: vi.fn(),
  stopServer: vi.fn(),
  listTools: vi.fn(async () => []),
}));
vi.mock('../../llm/native-bridge', () => ({ isNativeBridgeReady: vi.fn(() => true), rpcRequest: vi.fn() }));
vi.mock('../../llm/provider-registry', () => ({
  getRuntimeCapabilities: vi.fn(async () => ({ hasConfiguredModel: true })),
}));
vi.mock('../../sessions', () => ({
  SessionRegistry: {
    subscribe: vi.fn(),
    createExplicitSession: vi.fn(),
    createImplicitSession: vi.fn(),
    getSession: vi.fn(),
    getValidatedSession: vi.fn(),
    listSessions: vi.fn(() => []),
    terminateSession: vi.fn(),
    recordPrompt: vi.fn(),
    touchSession: vi.fn(),
  },
}));

type Listener = (port: unknown) => void;

let onConnect: Listener;
let grantPermissions: typeof GrantPermissions;
let denyPermissions: typeof DenyPermissions;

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
  ({ grantPermissions, denyPermissions } = await import('../../policy/permissions'));

  initializePageApi();
});

afterEach(() => {
  vi.resetModules();
});

interface TestPort {
  send: (message: unknown) => void;
  posted: Array<{ id?: string; ok: boolean; result?: unknown; error?: { code?: string; message: string } }>;
}

function connectPort(senderUrl: string, tabId = 9): TestPort {
  const messageListeners: Array<(m: unknown) => void> = [];
  const posted: TestPort['posted'] = [];
  const port = {
    name: 'harbor-page-api',
    sender: { url: senderUrl, tab: { id: tabId } },
    onMessage: { addListener: (l: (m: unknown) => void) => messageListeners.push(l) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m: TestPort['posted'][number]) => posted.push(m),
  };
  onConnect(port);
  return {
    send: (message: unknown) => messageListeners.forEach((l) => l(message)),
    posted,
  };
}

const ORIGIN = 'https://a.example';

describe('writingAssistance.availability', () => {
  it('reports "available" when a model is configured, with no grant and no prompt', async () => {
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.availability', payload: { api: 'summarizer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ ok: true, result: 'available' });
  });

  it('resolves "unavailable" — never a refusal — when Text Generation is off', async () => {
    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.availability', payload: { api: 'proofreader' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ id: 'r1', ok: true, result: 'unavailable' });
  });
});

describe('writingAssistance.create: consent and the policy gate', () => {
  it('reaches the real consent flow for an origin with no grant (permissions.request, not a bare refusal)', async () => {
    const log = vi.spyOn(console, 'log');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'summarizer' } });
    // permissions.request opens Harbor's real prompt window and waits on
    // it; this harness never answers it, so the call never resolves here.
    // The point of this test is that create() reached that real consent
    // flow at all (not a handler-level mock standing in for it) — checked
    // via the real prompt flow's own log line, not the response.
    await vi.waitFor(() => expect(
      log.mock.calls.some((args) => String(args[0]).includes('Opening permission prompt')),
    ).toBe(true));
    expect(posted).toHaveLength(0);
    log.mockRestore();
  });

  it('creates at once for an origin that already holds model:prompt, and run() reaches the real llm.chat policy gate', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'summarizer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].ok).toBe(true);
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;
    expect(instanceId).toBeTruthy();

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'summarizer', instanceId, input: 'Some long article text.' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(true);
    expect(posted[1].result).toBe('a built-in reply');
  });

  it('refuses writingAssistance.create for a feature-flagged-off Text Generation, without showing a prompt', async () => {
    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'writer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].ok).toBe(false);
    expect(posted[0].error?.code).toBe('ERR_FEATURE_DISABLED');
  });

  it('refuses writingAssistance.run once model:prompt is revoked, even on an already-open instance', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'rewriter' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    await denyPermissions(ORIGIN, ['model:prompt']);
    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'rewriter', instanceId, input: 'text' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(false);
    expect(posted[1].error?.code).toBe('ERR_PERMISSION_DENIED');
  });
});

describe('origin comes from the sender, never the message', () => {
  it("an instance made for a.example can't be reached by a message merely claiming a.example's origin from evil.example's own port", async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const a = connectPort(ORIGIN);
    a.send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'summarizer' } });
    await vi.waitFor(() => expect(a.posted).toHaveLength(1));
    const instanceId = (a.posted[0].result as { sessionId: string }).sessionId;

    const evil = connectPort('https://evil.example');
    evil.send({ id: 'r1', type: 'writingAssistance.run', payload: { api: 'summarizer', instanceId, input: 'steal this' }, origin: ORIGIN });
    await vi.waitFor(() => expect(evil.posted).toHaveLength(1));
    expect(evil.posted[0].ok).toBe(false);
    expect(evil.posted[0].error?.code).toBe('ERR_PERMISSION_DENIED');
  });
});
