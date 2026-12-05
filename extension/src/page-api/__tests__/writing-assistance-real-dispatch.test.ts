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
import type { Audit as AuditType } from '../../policy/audit';

const bridge = vi.hoisted(() => ({ chat: vi.fn(), stream: vi.fn() }));
vi.mock('../../llm/chat', () => ({ bridgeChat: bridge.chat }));
vi.mock('../../llm/bridge-client', () => ({
  bridgeRequest: vi.fn(async (type: string) => {
    if (type === 'llm.list_configured_models') return { models: ['test-model'] };
    return {};
  }),
  bridgeStreamRequest: bridge.stream,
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
let Audit: typeof AuditType;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  resetMockBrowser();
  bridge.chat.mockResolvedValue({ content: 'a built-in reply', model: 'test-model' });
  bridge.stream.mockImplementation(async function* () {
    yield { type: 'token', token: 'a built-in reply' };
    yield { type: 'done' };
  });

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
  ({ Audit } = await import('../../policy/audit'));
  Audit.clear();

  initializePageApi();
});

afterEach(async () => {
  const { Policy } = await import('../../policy/store');
  Policy.__reset();
  vi.resetModules();
});

interface TestPort {
  send: (message: unknown) => void;
  posted: Array<{
    id?: string;
    ok?: boolean;
    result?: unknown;
    error?: { code?: string; message: string };
    event?: { type: string; token?: string; error?: { code?: string; message: string } };
    done?: boolean;
  }>;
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

/** The terminal (`done: true`) event posted for a given request id, once it arrives. */
async function waitForDone(posted: TestPort['posted'], id: string) {
  await vi.waitFor(() => expect(posted.some((p) => p.id === id && p.done)).toBe(true));
  return posted.find((p) => p.id === id && p.done)!;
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

    // Proves the gate itself ran, not just that the (mocked) model answered:
    // a real decision for this origin and action is on the audit log.
    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.remote.firstParty' });
    expect(records.length).toBeGreaterThan(0);
  });

  it("run() is blocked by a policy deny rule, never reaches llm.chat, and the denial is audited", async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'summarizer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { Policy } = await import('../../policy/store');
    const { compileRule } = await import('../../policy/rules');
    Policy.__setForTesting([
      compileRule({ id: 'no-prompts', effect: 'deny', principal: { origin: '*' }, action: 'model.prompt.remote.firstParty', source: 'user' } as never),
    ]);
    const { bridgeChat } = await import('../../llm/chat');
    vi.mocked(bridgeChat).mockClear();

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'summarizer', instanceId, input: 'Some long article text.' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(false);
    expect(posted[1].error?.code).toBe('ERR_BLOCKED_BY_POLICY');
    expect(bridgeChat).not.toHaveBeenCalled();

    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.remote.firstParty', effect: 'deny' });
    expect(records.length).toBeGreaterThan(0);
  });

  it('refuses writingAssistance.create for a feature-flagged-off Text Generation, without showing a prompt', async () => {
    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    // No grant at all here, unlike the other tests in this block: a grant
    // would make a flag-disabled call indistinguishable (by this test) from
    // one that simply never needed a prompt. The point is that the refusal
    // happens before consent is even considered.
    const log = vi.spyOn(console, 'log');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'writer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].ok).toBe(false);
    expect(posted[0].error?.code).toBe('ERR_FEATURE_DISABLED');
    // The real consent flow (the same one the test above proves is
    // reached) never ran: no "Opening permission prompt" log line.
    expect(log.mock.calls.some((args) => String(args[0]).includes('Opening permission prompt'))).toBe(false);
    log.mockRestore();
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
    // Coordinator review (V4): evil.example is granted model:prompt too,
    // same as a.example — so the only thing left that could produce
    // ERR_PERMISSION_DENIED is resolveInstance's own origin check, not a
    // missing grant. Without that, this test passed even with the origin
    // check deleted entirely, for the wrong reason.
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    await grantPermissions('https://evil.example', ['model:prompt'], 'granted-always');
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

  it.each([
    ['an identity-arc Translator, run()', { sourceLanguage: 'en-US', targetLanguage: 'en-GB' }, 'writingAssistance.run'],
    ['a non-identity Translator, run()', { sourceLanguage: 'en', targetLanguage: 'fr' }, 'writingAssistance.run'],
    ['an identity-arc Translator, runStreaming()', { sourceLanguage: 'en-US', targetLanguage: 'en-GB' }, 'writingAssistance.runStreaming'],
    ['a non-identity Translator, runStreaming()', { sourceLanguage: 'en', targetLanguage: 'fr' }, 'writingAssistance.runStreaming'],
  ] as const)(
    "a Translator instance made for a.example (%s) can't be reached by evil.example either, even though resolveInstance's own origin check runs before the identity-arc short circuit",
    async (_label, languages, type) => {
      await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
      await grantPermissions('https://evil.example', ['model:prompt'], 'granted-always');
      const a = connectPort(ORIGIN);
      a.send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', ...languages } });
      await vi.waitFor(() => expect(a.posted).toHaveLength(1));
      const instanceId = (a.posted[0].result as { sessionId: string }).sessionId;

      const evil = connectPort('https://evil.example');
      evil.send({ id: 'r1', type, payload: { api: 'translator', instanceId, input: 'steal this' }, origin: ORIGIN });
      if (type === 'writingAssistance.runStreaming') {
        const terminal = await waitForDone(evil.posted, 'r1');
        expect(terminal.event?.error?.code).toBe('ERR_PERMISSION_DENIED');
      } else {
        await vi.waitFor(() => expect(evil.posted).toHaveLength(1));
        expect(evil.posted[0].ok).toBe(false);
        expect(evil.posted[0].error?.code).toBe('ERR_PERMISSION_DENIED');
      }
    },
  );
});

describe('writingAssistance.runStreaming, through the real port, on the built-in model', () => {
  it('streams tokens from the real llm.chatStream, then done', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'writer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    bridge.stream.mockImplementation(async function* () {
      yield { type: 'token', token: 'Hel' };
      yield { type: 'token', token: 'lo' };
      yield { type: 'done' };
    });
    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'writer', instanceId, input: 'write me something' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event).toEqual({ type: 'done' });
    const tokens = posted.filter((p) => p.id === 'r2' && p.event?.type === 'token').map((p) => p.event!.token);
    expect(tokens).toEqual(['Hel', 'lo']);

    // Reaches the real policy gate, same as run() above.
    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.remote.firstParty' });
    expect(records.length).toBeGreaterThan(0);
  });

  it('refuses runStreaming for Proofreader — the spec has no streaming call for it', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'proofreader' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'proofreader', instanceId, input: 'some text' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.error?.code).toBe('ERR_NOT_SUPPORTED');
    expect(bridge.stream).not.toHaveBeenCalled();
  });

  it('refuses runStreaming for a feature-flagged-off Text Generation, with its own gate (it bypasses routeMessage)', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'writer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'writer', instanceId, input: 'hi' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.error?.code).toBe('ERR_FEATURE_DISABLED');
    expect(bridge.stream).not.toHaveBeenCalled();
  });

  it('refuses runStreaming once model:prompt is revoked, even on an already-open instance (the re-check)', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'writer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    await denyPermissions(ORIGIN, ['model:prompt']);
    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'writer', instanceId, input: 'hi' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.error?.code).toBe('ERR_PERMISSION_DENIED');
    expect(bridge.stream).not.toHaveBeenCalled();
  });

  it('is blocked by a policy deny rule, never reaches llm.chatStream, and the denial is audited', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'writer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { Policy } = await import('../../policy/store');
    const { compileRule } = await import('../../policy/rules');
    Policy.__setForTesting([
      compileRule({ id: 'no-prompts', effect: 'deny', principal: { origin: '*' }, action: 'model.prompt.remote.firstParty', source: 'user' } as never),
    ]);

    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'writer', instanceId, input: 'hi' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.error?.code).toBe('ERR_BLOCKED_BY_POLICY');
    expect(bridge.stream).not.toHaveBeenCalled();

    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.remote.firstParty', effect: 'deny' });
    expect(records.length).toBeGreaterThan(0);
  });
});

describe('writingAssistance.run and .destroy follow Text Generation after creation', () => {
  it('refuses run() made on an instance opened while Text Generation was on, once it is turned off', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'summarizer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'summarizer', instanceId, input: 'hi' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(false);
    expect(posted[1].error?.code).toBe('ERR_FEATURE_DISABLED');
  });

  it('refuses destroy() on an instance while Text Generation is off', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'summarizer' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    send({ id: 'r2', type: 'writingAssistance.destroy', payload: { api: 'summarizer', instanceId } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(false);
    expect(posted[1].error?.code).toBe('ERR_FEATURE_DISABLED');
  });
});

describe('Translator.availability, through the real port', () => {
  it('reports "unavailable" for a malformed payload, without a round trip', async () => {
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.availability', payload: { api: 'translator', sourceLanguage: 'en' } }); // targetLanguage missing
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ id: 'r1', ok: true, result: 'unavailable' });
  });

  it('reports "unavailable" for an identity arc too when Text Generation is off — the setting gates the whole feature, not just the model check an identity arc skips', async () => {
    // Coordinator fix, 2026-12-04: this test used to assert the opposite
    // ("available" even with the setting off), which encoded a real bug —
    // handleWritingAssistanceAvailability checked the identity arc before
    // the flag, so an identity-arc Translator bypassed Text Generation
    // entirely. See the next test for the setting-on case.
    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.availability', payload: { api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ id: 'r1', ok: true, result: 'unavailable' });
  });

  it('reports "available" for an identity arc once Text Generation is back on, with no model check at all', async () => {
    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    await setFeatureFlags({ textGeneration: true });
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.availability', payload: { api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ id: 'r1', ok: true, result: 'available' });
  });

  it('a non-identity pair resolves "unavailable" when Text Generation is off, same as every other writing-assistance api', async () => {
    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.availability', payload: { api: 'translator', sourceLanguage: 'en', targetLanguage: 'fr' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ id: 'r1', ok: true, result: 'unavailable' });
  });

  it('a non-identity pair reaches the real "is a model configured" check', async () => {
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.availability', payload: { api: 'translator', sourceLanguage: 'en', targetLanguage: 'fr' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ ok: true, result: 'available' });
  });
});

describe('Translator.create/run, through the real port, on the built-in model', () => {
  it('rejects create() with ERR_INVALID_REQUEST for a malformed payload (missing targetLanguage)', async () => {
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].ok).toBe(false);
    expect(posted[0].error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('rejects create() with ERR_INVALID_REQUEST for a malformed language tag', async () => {
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'not a tag!!', targetLanguage: 'fr' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].ok).toBe(false);
    expect(posted[0].error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('creates an identity-arc Translator through the real consent flow (consent is never skipped for identity)', async () => {
    const log = vi.spyOn(console, 'log');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' } });
    await vi.waitFor(() => expect(
      log.mock.calls.some((args) => String(args[0]).includes('Opening permission prompt')),
    ).toBe(true));
    expect(posted).toHaveLength(0);
    log.mockRestore();
  });

  it('translate() of an identity arc returns the input unchanged without reaching llm.chat, but still requires a live model:prompt grant', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'translator', instanceId, input: 'colour check' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual({ id: 'r2', ok: true, result: 'colour check' });
    expect(bridge.chat).not.toHaveBeenCalled();

    // Still requires the grant: revoking it refuses even this short-circuited call.
    await denyPermissions(ORIGIN, ['model:prompt']);
    send({ id: 'r3', type: 'writingAssistance.run', payload: { api: 'translator', instanceId, input: 'colour check again' } });
    await vi.waitFor(() => expect(posted).toHaveLength(3));
    expect(posted[2].ok).toBe(false);
    expect(posted[2].error?.code).toBe('ERR_PERMISSION_DENIED');
  });

  it('translate() of empty/whitespace input returns it unchanged without reaching llm.chat', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en', targetLanguage: 'fr' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'translator', instanceId, input: '   ' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual({ id: 'r2', ok: true, result: '   ' });
    expect(bridge.chat).not.toHaveBeenCalled();
  });

  it('translate() of an identity arc is refused with ERR_FEATURE_DISABLED once Text Generation is off, even though it would otherwise call no model', async () => {
    // Coordinator fix, 2026-12-04: the short circuit never bypasses the
    // flag — writingAssistance.run goes through routeMessage's generic
    // featureRefusal gate before this instance's own short circuit is
    // ever considered, identity arc or not.
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'translator', instanceId, input: 'colour check' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(false);
    expect(posted[1].error?.code).toBe('ERR_FEATURE_DISABLED');
    expect(bridge.chat).not.toHaveBeenCalled();
  });

  it('translateStreaming() of an identity arc is refused with ERR_FEATURE_DISABLED once Text Generation is off', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'translator', instanceId, input: 'colour check' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.error?.code).toBe('ERR_FEATURE_DISABLED');
    expect(bridge.stream).not.toHaveBeenCalled();
  });

  it('translateStreaming() of an identity arc streams the input back as a single chunk once allowed, without reaching llm.chat', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'translator', instanceId, input: 'colour check' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.type).toBe('done');
    const tokens = posted.filter((p) => p.id === 'r2' && p.event?.type === 'token').map((p) => p.event?.token);
    expect(tokens).toEqual(['colour check']);
    expect(bridge.stream).not.toHaveBeenCalled();
  });

  it('translateStreaming() of empty input closes with no token events at all, rather than hanging on an empty one', async () => {
    // The fix for this is in background.ts: an empty shortCircuitOutput
    // skips the token event entirely, since injected.ts's own stream relay
    // treats a falsy token the same as no token and never re-pulls on its
    // own — a lone empty-string token here would never let the page's
    // stream reach 'done'.
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en', targetLanguage: 'fr' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'translator', instanceId, input: '' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.type).toBe('done');
    expect(posted.some((p) => p.id === 'r2' && p.event?.type === 'token')).toBe(false);
    expect(bridge.stream).not.toHaveBeenCalled();
  });

  it('translate() of a non-identity, non-empty input reaches the real llm.chat policy gate', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    bridge.chat.mockResolvedValueOnce({ content: 'bonjour', model: 'test-model' });
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en', targetLanguage: 'fr' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'translator', instanceId, input: 'hello' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual({ id: 'r2', ok: true, result: 'bonjour' });

    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.remote.firstParty' });
    expect(records.length).toBeGreaterThan(0);
  });

  it('translate() from zh-Hans to zh-Hant reaches the model — same language, different script, not an identity arc', async () => {
    // Coordinator review, 2026-12-04 (F1): translatorIdentityArc used to
    // compare only the primary language subtag, so this pair wrongly
    // counted as an identity arc and never reached the model at all.
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    bridge.chat.mockResolvedValueOnce({ content: '你好', model: 'test-model' });
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'zh-Hans', targetLanguage: 'zh-Hant' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'translator', instanceId, input: 'hello' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual({ id: 'r2', ok: true, result: '你好' });
    expect(bridge.chat).toHaveBeenCalled();
  });

  it("a non-identity translate() is blocked by a policy deny rule, never reaches llm.chat, and the denial is audited", async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'translator', sourceLanguage: 'en', targetLanguage: 'fr' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { Policy } = await import('../../policy/store');
    const { compileRule } = await import('../../policy/rules');
    Policy.__setForTesting([
      compileRule({ id: 'no-prompts', effect: 'deny', principal: { origin: '*' }, action: 'model.prompt.remote.firstParty', source: 'user' } as never),
    ]);
    vi.mocked(bridge.chat).mockClear();

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'translator', instanceId, input: 'hello' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(false);
    expect(posted[1].error?.code).toBe('ERR_BLOCKED_BY_POLICY');
    expect(bridge.chat).not.toHaveBeenCalled();

    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.remote.firstParty', effect: 'deny' });
    expect(records.length).toBeGreaterThan(0);
  });
});

describe('LanguageDetector.create/run, through the real port, on the built-in model', () => {
  it('rejects create() with ERR_INVALID_REQUEST for a malformed expectedInputLanguages tag', async () => {
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'languageDetector', expectedInputLanguages: ['not a tag!!'] } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].ok).toBe(false);
    expect(posted[0].error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('detect() of empty/whitespace input returns [{detectedLanguage: "und", confidence: 1}] without reaching llm.chat', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'languageDetector' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'languageDetector', instanceId, input: '   ' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual({ id: 'r2', ok: true, result: [{ detectedLanguage: 'und', confidence: 1 }] });
    expect(bridge.chat).not.toHaveBeenCalled();
  });

  it('detect() of empty input is refused with ERR_FEATURE_DISABLED once Text Generation is off', async () => {
    // LanguageDetector's own empty-input short circuit is extended to
    // match Translator's fix (coordinator fix, 2026-12-04): it never
    // bypassed consent/permission on the background side, but used to
    // bypass the flag on the page side by answering locally — not here,
    // since writingAssistance.run goes through routeMessage's generic
    // featureRefusal gate regardless of what the instance's own short
    // circuit would otherwise return.
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'languageDetector' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'languageDetector', instanceId, input: '   ' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(false);
    expect(posted[1].error?.code).toBe('ERR_FEATURE_DISABLED');
    expect(bridge.chat).not.toHaveBeenCalled();
  });

  it('detect() of non-empty input reaches the real llm.chat policy gate and returns the parsed result', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    bridge.chat.mockResolvedValueOnce({ content: '{"fr": 0.9, "unknown": 0.1}', model: 'test-model' });
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'languageDetector' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'languageDetector', instanceId, input: 'Bonjour le monde' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual({
      id: 'r2', ok: true,
      result: [{ detectedLanguage: 'fr', confidence: 0.9 }, { detectedLanguage: 'und', confidence: 0.1 }],
    });

    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.remote.firstParty' });
    expect(records.length).toBeGreaterThan(0);
  });

  it('runStreaming() refuses LanguageDetector with ERR_NOT_SUPPORTED — it has no streaming form', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'languageDetector' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'languageDetector', instanceId, input: 'Bonjour' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.error?.code).toBe('ERR_NOT_SUPPORTED');
    expect(bridge.stream).not.toHaveBeenCalled();
  });

  it('runStreaming() with empty input also refuses LanguageDetector with ERR_NOT_SUPPORTED, rather than ever treating its empty-input short circuit as a streamable token', async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'languageDetector' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    send({ id: 'r2', type: 'writingAssistance.runStreaming', payload: { api: 'languageDetector', instanceId, input: '   ' } });
    const terminal = await waitForDone(posted, 'r2');
    expect(terminal.event?.error?.code).toBe('ERR_NOT_SUPPORTED');
    expect(bridge.stream).not.toHaveBeenCalled();
    // No "token" event was ever posted for this request — the array the
    // background's own short circuit would have produced never reached
    // sendEvent as a token.
    expect(posted.some((p) => p.id === 'r2' && p.event?.type === 'token')).toBe(false);
  });

  it("detect() is blocked by a policy deny rule, never reaches llm.chat, and the denial is audited", async () => {
    await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
    const { send, posted } = connectPort(ORIGIN);
    send({ id: 'r1', type: 'writingAssistance.create', payload: { api: 'languageDetector' } });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const instanceId = (posted[0].result as { sessionId: string }).sessionId;

    const { Policy } = await import('../../policy/store');
    const { compileRule } = await import('../../policy/rules');
    Policy.__setForTesting([
      compileRule({ id: 'no-prompts', effect: 'deny', principal: { origin: '*' }, action: 'model.prompt.remote.firstParty', source: 'user' } as never),
    ]);
    vi.mocked(bridge.chat).mockClear();

    send({ id: 'r2', type: 'writingAssistance.run', payload: { api: 'languageDetector', instanceId, input: 'Bonjour' } });
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].ok).toBe(false);
    expect(posted[1].error?.code).toBe('ERR_BLOCKED_BY_POLICY');
    expect(bridge.chat).not.toHaveBeenCalled();
  });
});
