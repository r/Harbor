/**
 * Summarizer/Writer/Rewriter instances backed by the person's own ACP
 * agent, driven through the real port (background.ts's captured
 * `runtime.onConnect`/`tabs.onRemoved`/`storage.onChanged` listeners and
 * the real writing-assistance-handlers.ts), against a fake bridge whose
 * "agent" side is a real `@agentclientprotocol/sdk` `AgentApp` — the same
 * approach acp-model-prompt-agent-policy.test.ts uses, scoped here to
 * writingAssistance's own create/run/runStreaming and its cleanup paths
 * (tab close, port disconnect, the back/forward-cache timeout, and a
 * backend switch).
 *
 * One module graph for the whole file (`beforeAll`), not reset per test:
 * `vi.mock('../harbor-core', ...)`'s factory calls `importOriginal()`, and
 * resetting modules between tests here made a *later* test's
 * `checkAgentPromptAction` call (reached through that still-live
 * `importOriginal()` reference) read a stale `policy/store.ts` singleton
 * instead of the fresh one that test's own `Policy.__setForTesting` had
 * just written to — the deny rule was really set, but the code path that
 * mattered couldn't see it. Resetting state (`Policy.__reset()`,
 * `Audit.clear()`, storage data, a fresh fake bridge) between tests avoids
 * that, the way acp-model-prompt-agent-policy.test.ts and
 * acp-text-session.test.ts already do for the same reason. Clearing
 * storage data directly (not the generic `resetMockBrowser()`) keeps
 * background.ts's own `storage.onChanged` listener registered — wiping it
 * would break the backend-switch cleanup tests below, which depend on it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { agent as buildAgentApp, AGENT_METHODS, CLIENT_METHODS, type AgentApp, type StopReason } from '@agentclientprotocol/sdk';
import { getMockStorage } from '../../__tests__/test-setup';
import { createFakeAcpBridge } from './support/fake-acp-bridge';

const mocks = vi.hoisted(() => ({
  bridge: { current: null as null | ReturnType<typeof import('./support/fake-acp-bridge').createFakeAcpBridge> },
}));

vi.mock('../harbor-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../harbor-core')>()),
  acpOpenStream: (agentId: string, workspace: string) => mocks.bridge.current!.acpOpenStream(agentId, workspace),
  acpSend: (channel: string, message: unknown) => mocks.bridge.current!.acpSend(channel, message),
  acpClose: (channel: string) => mocks.bridge.current!.acpClose(channel),
}));

const ORIGIN = 'https://example.test';
const AGENT_ID = 'wa-test-agent';

interface FakeAgentOptions {
  onPrompt: (ctx: {
    params: { sessionId: string };
    client: { notify: (method: string, params: unknown) => Promise<void>; request: (method: string, params: unknown, options?: unknown) => Promise<unknown> };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) => Promise<{ stopReason: StopReason }>;
}

function buildFakeAgent(opts: FakeAgentOptions): AgentApp {
  return buildAgentApp({ name: 'fake-wa-agent' })
    .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: 1 }))
    .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: 'sess-1' }))
    .onNotification(AGENT_METHODS.session_cancel, async () => {})
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .onRequest(AGENT_METHODS.session_prompt, async (ctx) => opts.onPrompt(ctx as any));
}

/** Registers a fresh fake bridge/agent and makes it this test's current bridge. */
function registerFakeAgent(opts: FakeAgentOptions) {
  const fakeBridge = createFakeAcpBridge();
  mocks.bridge.current = fakeBridge;
  fakeBridge.registerAgent(AGENT_ID, buildFakeAgent(opts), {});
  return fakeBridge;
}

/** An onPrompt that streams a chunk per given string, then ends the turn. */
function streamsChunks(...chunks: string[]) {
  return async (promptCtx: { params: { sessionId: string }; client: { notify: (method: string, params: unknown) => Promise<void> } }) => {
    for (const text of chunks) {
      await promptCtx.client.notify(CLIENT_METHODS.session_update, {
        sessionId: promptCtx.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      });
    }
    return { stopReason: 'end_turn' as StopReason };
  };
}

type Listener = (port: unknown) => void;
let onConnectListener: Listener;
let onTabRemovedListener: (tabId: number) => void | Promise<void>;
let nextTabId = 200;

beforeAll(async () => {
  const onConnect = { addListener: vi.fn() };
  const onTabRemoved = { addListener: vi.fn() };
  vi.stubGlobal('chrome', {
    storage: getMockStorage(),
    tabs: { onRemoved: onTabRemoved, get: vi.fn(async () => { throw new Error('no tab'); }) },
    windows: { onRemoved: { addListener: vi.fn() } },
    runtime: {
      onConnect, onMessage: { addListener: vi.fn() }, onMessageExternal: { addListener: vi.fn() },
      sendMessage: vi.fn(async () => undefined),
      getURL: (path: string) => `chrome-extension://harbor-test/${path}`,
    },
  });
  const { initializePageApi } = await import('../background');
  initializePageApi();
  onConnectListener = onConnect.addListener.mock.calls[0][0] as Listener;
  onTabRemovedListener = onTabRemoved.addListener.mock.calls[0][0] as (tabId: number) => void | Promise<void>;
});

beforeEach(async () => {
  // Not resetMockBrowser(): that also wipes storage.onChanged's listener
  // list, which would silently break the backend-switch tests below (see
  // the file header comment).
  const storage = getMockStorage();
  storage.local.data = {};
  storage.managed.data = {};
  mocks.bridge.current = createFakeAcpBridge();
});

afterEach(async () => {
  const { Policy } = await import('../../policy/store');
  Policy.__reset();
  const { Audit } = await import('../../policy/audit');
  Audit.clear();
});

async function setAgentBackend() {
  await getMockStorage().local.set({ harbor_agent_backend: { type: 'acp', agentId: AGENT_ID } });
}

/**
 * Granted *after* `setAgentBackend()`, not before — policy/backend-grant.ts
 * records which backend a `model:prompt` grant was given for, so granting
 * it under the built-in backend first and then switching to the ACP agent
 * makes it stop counting. Same ordering acp-model-prompt-agent-policy.test.ts
 * uses, for the same reason.
 */
async function grantPrompting() {
  const { grantPermissions } = await import('../../policy/permissions');
  await grantPermissions(ORIGIN, ['model:prompt'], 'granted-always');
}

async function denyAgentPrompts() {
  const { Policy } = await import('../../policy/store');
  const { compileRule } = await import('../../policy/rules');
  Policy.__setForTesting([
    compileRule({ id: 'deny-agent-prompt', effect: 'deny', principal: { origin: '*' }, action: 'model.prompt.agent', source: 'user' } as never),
  ]);
}

type Posted = {
  id?: string;
  ok?: boolean;
  result?: unknown;
  error?: { code?: string; message: string };
  event?: { type: string; token?: string; error?: { code?: string; message: string } };
  done?: boolean;
};

function connectPort(origin = ORIGIN, tabId = nextTabId++) {
  const listeners: Array<(m: unknown) => void> = [];
  const posted: Posted[] = [];
  let disconnectFn: () => void = () => {};
  onConnectListener({
    name: 'harbor-page-api',
    sender: { url: `${origin}/page`, tab: { id: tabId } },
    onMessage: { addListener: (l: (m: unknown) => void) => listeners.push(l) },
    onDisconnect: { addListener: (l: () => void) => { disconnectFn = l; } },
    postMessage: (m: Posted) => posted.push(m),
  });
  const receive = async (message: unknown) => { await Promise.all(listeners.map((l) => l(message))); };
  return {
    posted,
    tabId,
    disconnect: () => disconnectFn(),
    receive,
    /** A one-shot request's reply. */
    request: async (type: string, payload: unknown, id = crypto.randomUUID()): Promise<Posted> => {
      await receive({ id, type, payload });
      await vi.waitFor(() => expect(posted.some((p) => p.id === id)).toBe(true));
      return posted.find((p) => p.id === id)!;
    },
    /** The terminal (`done: true`) event for a streaming request. */
    requestStream: async (type: string, payload: unknown, id = crypto.randomUUID()) => {
      await receive({ id, type, payload });
      await vi.waitFor(() => expect(posted.some((p) => p.id === id && p.done)).toBe(true));
      return {
        terminal: posted.find((p) => p.id === id && p.done)!,
        tokens: posted.filter((p) => p.id === id && p.event?.type === 'token').map((p) => p.event!.token),
      };
    },
  };
}

async function createInstance(port: ReturnType<typeof connectPort>, api = 'writer', extraPayload: Record<string, unknown> = {}) {
  const created = await port.request('writingAssistance.create', { api, ...extraPayload });
  expect(created.ok, created.error?.message).toBe(true);
  const instanceId = (created.result as { sessionId: string }).sessionId;
  const { isAcpTextSession } = await import('../acp-text-session-registry');
  expect(isAcpTextSession(instanceId)).toBe(true);
  return instanceId;
}

describe('writingAssistance on the ACP backend, through the real port', () => {
  it('run() sends the input to the agent and returns its reply', async () => {
    await setAgentBackend();
    await grantPrompting();
    let promptInput: unknown;
    registerFakeAgent({
      onPrompt: async (ctx) => {
        const prompt = (ctx as unknown as { params: { prompt: Array<{ text: string }> } }).params.prompt;
        promptInput = prompt?.map((block) => block.text).join('\n');
        return { stopReason: 'end_turn' };
      },
    });
    const port = connectPort();
    const instanceId = await createInstance(port);

    const reply = await port.request('writingAssistance.run', { api: 'writer', instanceId, input: 'write me a haiku' });
    expect(reply.ok).toBe(true);
    expect(String(promptInput)).toContain('write me a haiku');
  });

  it('runStreaming() delivers each agent_message_chunk as a token, then done', async () => {
    await setAgentBackend();
    await grantPrompting();
    registerFakeAgent({ onPrompt: streamsChunks('Hel', 'lo') });
    const port = connectPort();
    const instanceId = await createInstance(port);

    const { terminal, tokens } = await port.requestStream('writingAssistance.runStreaming', { api: 'writer', instanceId, input: 'hi' });
    expect(terminal.event).toEqual({ type: 'done' });
    expect(tokens).toEqual(['Hel', 'lo']);
  });

  it('denies run() with ERR_PERMISSION_DENIED, never sends session/prompt, and audits the deny', async () => {
    await setAgentBackend();
    await grantPrompting();
    let promptCalled = false;
    registerFakeAgent({ onPrompt: async () => { promptCalled = true; return { stopReason: 'end_turn' }; } });
    const port = connectPort();
    const instanceId = await createInstance(port);

    await denyAgentPrompts();
    const reply = await port.request('writingAssistance.run', { api: 'writer', instanceId, input: 'hi' });
    expect(reply.ok).toBe(false);
    expect(reply.error?.code).toBe('ERR_PERMISSION_DENIED');
    expect(promptCalled).toBe(false);

    const { Audit } = await import('../../policy/audit');
    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.agent', effect: 'deny' });
    expect(records.length).toBeGreaterThan(0);
    expect(records[0].errorCode).toBe('ERR_BLOCKED_BY_POLICY');
  });

  it('denies runStreaming() the same way, never sends session/prompt, and audits the deny', async () => {
    await setAgentBackend();
    await grantPrompting();
    let promptCalled = false;
    registerFakeAgent({ onPrompt: async () => { promptCalled = true; return { stopReason: 'end_turn' }; } });
    const port = connectPort();
    const instanceId = await createInstance(port);

    await denyAgentPrompts();
    const { terminal } = await port.requestStream('writingAssistance.runStreaming', { api: 'writer', instanceId, input: 'hi' });
    expect(terminal.event?.error?.code).toBe('ERR_PERMISSION_DENIED');
    expect(promptCalled).toBe(false);

    const { Audit } = await import('../../policy/audit');
    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.agent', effect: 'deny' });
    expect(records.length).toBeGreaterThan(0);
  });

  it('an abort mid-stream reaches the agent as session/cancel, and the stream ends with ERR_ABORTED', async () => {
    // No committed test exercised this before: this drives the port
    // directly with {type:'abort', id} (the message content-script.ts
    // relays once the page side has already sent it), so it covers the
    // background's own half of an abort — that the id reaches the right
    // AbortController and the agent sees session/cancel — not whether the
    // page side sends that message in the first place. That's covered
    // separately, in injected-translation.test.js.
    await setAgentBackend();
    await grantPrompting();
    let cancelReceived = false;
    let promptStarted = false;
    const fakeBridge = createFakeAcpBridge();
    mocks.bridge.current = fakeBridge;
    const agentApp = buildAgentApp({ name: 'fake-wa-agent' })
      .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: 1 }))
      .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: 'sess-1' }))
      .onNotification(AGENT_METHODS.session_cancel, async () => { cancelReceived = true; })
      .onRequest(AGENT_METHODS.session_prompt, async () => {
        promptStarted = true;
        // Never resolves on its own: the backend's own cancellationSignal
        // (passed with stopWaitingOnCancel: true) is what ends the wait,
        // exactly as it would if the real agent process just kept running
        // past the point Harbor gave up on it.
        return new Promise(() => { /* never settles */ });
      });
    fakeBridge.registerAgent(AGENT_ID, agentApp, {});

    const port = connectPort();
    const instanceId = await createInstance(port);

    const id = crypto.randomUUID();
    const runPromise = port.receive({ id, type: 'writingAssistance.runStreaming', payload: { api: 'writer', instanceId, input: 'hi' } });
    await vi.waitFor(() => expect(promptStarted).toBe(true));

    // The same message content-script.ts relays when the page breaks its
    // for-await loop (injected.ts's createStreamIterable.return()).
    await port.receive({ type: 'abort', id });
    await runPromise;

    await vi.waitFor(() => expect(port.posted.some((p) => p.id === id && p.done)).toBe(true));
    const terminal = port.posted.find((p) => p.id === id && p.done)!;
    expect(terminal.event?.error?.code).toBe('ERR_ABORTED');
    expect(cancelReceived).toBe(true);
  });
});

describe('Translator on the ACP backend, through the real port', () => {
  it("translate() of an identity arc never opens a prompt turn with the agent, even on the ACP backend — the short circuit is backend-agnostic", async () => {
    await setAgentBackend();
    await grantPrompting();
    let promptCalled = false;
    registerFakeAgent({ onPrompt: async () => { promptCalled = true; return { stopReason: 'end_turn' }; } });
    const port = connectPort();
    const instanceId = await createInstance(port, 'translator', { sourceLanguage: 'en-US', targetLanguage: 'en-GB' });

    const reply = await port.request('writingAssistance.run', { api: 'translator', instanceId, input: 'colour check' });
    expect(reply.ok).toBe(true);
    expect(reply.result).toBe('colour check');
    expect(promptCalled).toBe(false);
  });

  it('translate() of a non-identity pair reaches the agent for its reply', async () => {
    await setAgentBackend();
    await grantPrompting();
    let promptInput: unknown;
    registerFakeAgent({
      onPrompt: async (ctx) => {
        const prompt = (ctx as unknown as { params: { prompt: Array<{ text: string }> } }).params.prompt;
        promptInput = prompt?.map((block) => block.text).join('\n');
        return { stopReason: 'end_turn' };
      },
    });
    const port = connectPort();
    const instanceId = await createInstance(port, 'translator', { sourceLanguage: 'en', targetLanguage: 'fr' });

    const reply = await port.request('writingAssistance.run', { api: 'translator', instanceId, input: 'hello' });
    expect(reply.ok).toBe(true);
    expect(String(promptInput)).toContain('hello');
  });

  it("denies a non-identity translate() with ERR_PERMISSION_DENIED, never sends session/prompt, and audits the deny — the identity short circuit doesn't bypass this", async () => {
    await setAgentBackend();
    await grantPrompting();
    let promptCalled = false;
    registerFakeAgent({ onPrompt: async () => { promptCalled = true; return { stopReason: 'end_turn' }; } });
    const port = connectPort();
    const instanceId = await createInstance(port, 'translator', { sourceLanguage: 'en', targetLanguage: 'fr' });

    await denyAgentPrompts();
    const reply = await port.request('writingAssistance.run', { api: 'translator', instanceId, input: 'hello' });
    expect(reply.ok).toBe(false);
    expect(reply.error?.code).toBe('ERR_PERMISSION_DENIED');
    expect(promptCalled).toBe(false);

    const { Audit } = await import('../../policy/audit');
    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.agent', effect: 'deny' });
    expect(records.length).toBeGreaterThan(0);
  });

  it('refuses an identity-arc translate() with ERR_FEATURE_DISABLED once Text Generation is off, never sends session/prompt, on the ACP backend too', async () => {
    // The identity-arc short circuit never bypasses the Text Generation
    // flag, on either backend — this is the ACP-side counterpart to
    // writing-assistance-real-dispatch.test.ts's own test for the
    // built-in backend.
    await setAgentBackend();
    await grantPrompting();
    let promptCalled = false;
    registerFakeAgent({ onPrompt: async () => { promptCalled = true; return { stopReason: 'end_turn' }; } });
    const port = connectPort();
    const instanceId = await createInstance(port, 'translator', { sourceLanguage: 'en-US', targetLanguage: 'en-GB' });

    const { setFeatureFlags } = await import('../policy/feature-flags');
    await setFeatureFlags({ textGeneration: false });
    try {
      const reply = await port.request('writingAssistance.run', { api: 'translator', instanceId, input: 'colour check' });
      expect(reply.ok).toBe(false);
      expect(reply.error?.code).toBe('ERR_FEATURE_DISABLED');
      expect(promptCalled).toBe(false);
    } finally {
      // This file's own beforeEach doesn't vi.resetModules() between tests
      // (see its header comment), so the flag has to be put back by hand —
      // left off, every test after this one would run with Text Generation
      // off too.
      await setFeatureFlags({ textGeneration: true });
    }
  });

  it('create() for an identity-arc Translator still opens a real agent session (consent and the agent session are never skipped for identity)', async () => {
    await setAgentBackend();
    await grantPrompting();
    registerFakeAgent({ onPrompt: async () => ({ stopReason: 'end_turn' }) });
    const port = connectPort();
    // createInstance() itself already asserts isAcpTextSession(instanceId)
    // is true — this test's point is that that holds for an identity arc too.
    await createInstance(port, 'translator', { sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
  });
});

describe('LanguageDetector on the ACP backend, through the real port', () => {
  it('detect() sends the input to the agent and returns its parsed reply', async () => {
    await setAgentBackend();
    await grantPrompting();
    registerFakeAgent({ onPrompt: async () => ({ stopReason: 'end_turn' }) });
    const port = connectPort();
    const instanceId = await createInstance(port, 'languageDetector');

    // The fake agent above replies with nothing (no session/update chunks),
    // so promptAcpTextSession's own text is empty — detect() still returns
    // a well-formed result (unparseable output is "und" at full
    // confidence), proving this reaches the agent at all without crashing.
    const reply = await port.request('writingAssistance.run', { api: 'languageDetector', instanceId, input: 'Bonjour le monde' });
    expect(reply.ok).toBe(true);
    expect(reply.result).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
  });

  it('detect() of empty input never opens a prompt turn with the agent', async () => {
    await setAgentBackend();
    await grantPrompting();
    let promptCalled = false;
    registerFakeAgent({ onPrompt: async () => { promptCalled = true; return { stopReason: 'end_turn' }; } });
    const port = connectPort();
    const instanceId = await createInstance(port, 'languageDetector');

    const reply = await port.request('writingAssistance.run', { api: 'languageDetector', instanceId, input: '   ' });
    expect(reply.ok).toBe(true);
    expect(reply.result).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
    expect(promptCalled).toBe(false);
  });

  it('denies detect() with ERR_PERMISSION_DENIED, never sends session/prompt, and audits the deny', async () => {
    await setAgentBackend();
    await grantPrompting();
    let promptCalled = false;
    registerFakeAgent({ onPrompt: async () => { promptCalled = true; return { stopReason: 'end_turn' }; } });
    const port = connectPort();
    const instanceId = await createInstance(port, 'languageDetector');

    await denyAgentPrompts();
    const reply = await port.request('writingAssistance.run', { api: 'languageDetector', instanceId, input: 'Bonjour' });
    expect(reply.ok).toBe(false);
    expect(reply.error?.code).toBe('ERR_PERMISSION_DENIED');
    expect(promptCalled).toBe(false);

    const { Audit } = await import('../../policy/audit');
    const records = Audit.query({ origin: ORIGIN, action: 'model.prompt.agent', effect: 'deny' });
    expect(records.length).toBeGreaterThan(0);
  });

  it('runStreaming() refuses LanguageDetector with ERR_NOT_SUPPORTED — it has no streaming form, on either backend', async () => {
    await setAgentBackend();
    await grantPrompting();
    registerFakeAgent({ onPrompt: async () => ({ stopReason: 'end_turn' }) });
    const port = connectPort();
    const instanceId = await createInstance(port, 'languageDetector');

    const { terminal } = await port.requestStream('writingAssistance.runStreaming', { api: 'languageDetector', instanceId, input: 'Bonjour' });
    expect(terminal.event?.error?.code).toBe('ERR_NOT_SUPPORTED');
  });
});

describe('ACP writing-assistance instance cleanup', () => {
  it('tab close ends the agent session and makes the instance unusable', async () => {
    await setAgentBackend();
    await grantPrompting();
    const fakeBridge = registerFakeAgent({ onPrompt: async () => ({ stopReason: 'end_turn' }) });
    const closeSpy = vi.spyOn(fakeBridge, 'acpClose');
    const port = connectPort();
    const instanceId = await createInstance(port);

    await onTabRemovedListener(port.tabId);
    await new Promise((r) => setTimeout(r, 10));

    const { isAcpTextSession } = await import('../acp-text-session-registry');
    expect(isAcpTextSession(instanceId)).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const reply = await port.request('writingAssistance.run', { api: 'writer', instanceId, input: 'hi' });
    expect(reply.ok).toBe(false);
    expect(reply.error?.code).toBe('ERR_SESSION_NOT_FOUND');
  });

  it("the page's port disconnecting (navigation/reload) ends the agent session and makes the instance unusable, with no tabs.onRemoved event", async () => {
    await setAgentBackend();
    await grantPrompting();
    const fakeBridge = registerFakeAgent({ onPrompt: async () => ({ stopReason: 'end_turn' }) });
    const closeSpy = vi.spyOn(fakeBridge, 'acpClose');
    const port = connectPort();
    const instanceId = await createInstance(port);

    port.disconnect();
    await new Promise((r) => setTimeout(r, 10));

    const { isAcpTextSession } = await import('../acp-text-session-registry');
    expect(isAcpTextSession(instanceId)).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const reply = await port.request('writingAssistance.run', { api: 'writer', instanceId, input: 'hi' });
    expect(reply.ok).toBe(false);
    expect(reply.error?.code).toBe('ERR_SESSION_NOT_FOUND');
  });

  it("a page cached in the back/forward cache keeps its instance's agent session for 30 minutes, then ends it", async () => {
    await setAgentBackend();
    await grantPrompting();
    const fakeBridge = registerFakeAgent({ onPrompt: async () => ({ stopReason: 'end_turn' }) });
    const closeSpy = vi.spyOn(fakeBridge, 'acpClose');
    const port = connectPort();
    const instanceId = await createInstance(port);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await port.receive({ type: 'page_hidden', token: 'page-a' });
      port.disconnect();
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      const { isAcpTextSession } = await import('../acp-text-session-registry');
      expect(isAcpTextSession(instanceId)).toBe(true);
      expect(closeSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(isAcpTextSession(instanceId)).toBe(false);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('switching the agent backend ends a live writing-assistance instance on the old agent', async () => {
    await setAgentBackend();
    await grantPrompting();
    const fakeBridge = registerFakeAgent({ onPrompt: async () => ({ stopReason: 'end_turn' }) });
    const closeSpy = vi.spyOn(fakeBridge, 'acpClose');
    const port = connectPort();
    const instanceId = await createInstance(port);

    // Re-selecting a (possibly different) agent fires storage.onChanged,
    // which background.ts treats as "the backend changed" regardless.
    await setAgentBackend();

    const { isAcpTextSession } = await import('../acp-text-session-registry');
    await vi.waitFor(() => expect(isAcpTextSession(instanceId)).toBe(false));
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const reply = await port.request('writingAssistance.run', { api: 'writer', instanceId, input: 'hi' });
    expect(reply.ok).toBe(false);
    expect(reply.error?.code).toBe('ERR_SESSION_NOT_FOUND');
  });
});
