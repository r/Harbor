/**
 * Handler-level coverage for language-model-handlers.ts: create()'s
 * consent path, history bookkeeping on both backends (including
 * append()ed messages reaching an ACP agent with the next turn),
 * clone() independence, and destroy() cleanup. Driven through the
 * exported handlers with `harborRequest` and the ACP module mocked —
 * not through routeMessage/the generic router, so each assertion is
 * about this file's own behaviour, not the policy gate's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const acp = vi.hoisted(() => ({
  sessions: new Set<string>(),
  createCalls: [] as Array<{ sessionId: string; agentId: string }>,
  destroyCalls: [] as string[],
  promptReplies: new Map<string, string>(),
  promptFails: new Set<string>(),
}));

const llm = vi.hoisted(() => ({
  calls: [] as Array<{ messages: Array<{ role: string; content: string }> }>,
  reply: null as string | null,
}));

vi.mock('../harbor-core', () => ({
  harborRequest: vi.fn(async (type: string, payload?: unknown) => {
    if (type === 'system.getCapabilities') return { bridgeReady: true, hasConfiguredModel: true };
    if (type === 'llm.chat') {
      const call = payload as { messages: Array<{ role: string; content: string }> };
      llm.calls.push(call);
      return { content: llm.reply ?? `built-in reply to: ${call.messages.map((m) => m.content).join(' | ')}` };
    }
    return {};
  }),
  createLabelFlow: () => ({}),
}));

const consent = vi.hoisted(() => ({ result: null as null | { code: string; message: string } }));
vi.mock('../handlers/permission-handlers', () => ({
  hasPermission: vi.fn(async () => true),
  ensureConsent: vi.fn(async () => consent.result),
}));

const backend = vi.hoisted(() => ({ setting: null as null | { type: 'acp'; agentId: string } }));
vi.mock('../agent-backend-setting', () => ({
  readAgentBackendSetting: vi.fn(async () => backend.setting),
}));

vi.mock('../acp-text-session-registry', () => ({
  isAcpTextSession: vi.fn((id: string) => acp.sessions.has(id)),
}));
vi.mock('../acp-backend-generation', () => ({
  acpBackendChangeSignal: vi.fn(() => ({ aborted: false })),
}));
vi.mock('../handlers/ai-handlers', () => ({ AGENT_CHANGED_MESSAGE: 'the agent was changed' }));

vi.mock('../acp-text-session', () => ({
  createAcpTextSession: vi.fn(async (sessionId: string, agentId: string) => {
    acp.sessions.add(sessionId);
    acp.createCalls.push({ sessionId, agentId });
  }),
  destroyAcpTextSession: vi.fn(async (sessionId: string) => {
    acp.sessions.delete(sessionId);
    acp.destroyCalls.push(sessionId);
  }),
  promptAcpTextSession: vi.fn(async (sessionId: string, input: string) => {
    if (acp.promptFails.has(sessionId)) {
      return { ok: false, error: { error: { code: 'ERR_AGENT_FAILED', message: 'agent turn failed' } } };
    }
    const text = acp.promptReplies.get(sessionId) ?? `agent reply to: ${input}`;
    return { ok: true, text };
  }),
}));

import {
  handleLanguageModelCreate,
  handleLanguageModelPrompt,
  handleLanguageModelAppend,
  handleLanguageModelClone,
  handleLanguageModelDestroy,
  __lmSessionsForTests,
} from '../handlers/language-model-handlers';

const ORIGIN = 'https://a.example';

function ctx(type: string, payload: unknown, overrides: Partial<{ id: string; tabId: number }> = {}) {
  return { id: overrides.id ?? 'r1', type, origin: ORIGIN, tabId: overrides.tabId ?? 1, payload } as never;
}

async function create(payload: unknown = {}) {
  const res = await handleLanguageModelCreate(ctx('languageModel.create', payload));
  return res as { ok: boolean; result?: { sessionId: string }; error?: { code: string; message: string } };
}

beforeEach(() => {
  acp.sessions.clear();
  acp.createCalls.length = 0;
  acp.destroyCalls.length = 0;
  acp.promptReplies.clear();
  acp.promptFails.clear();
  llm.calls.length = 0;
  llm.reply = null;
  consent.result = null;
  backend.setting = null;
  __lmSessionsForTests().clear();
  vi.clearAllMocks();
});

describe('create() consent path', () => {
  it('creates a session once consent is granted', async () => {
    const res = await create();
    expect(res.ok).toBe(true);
    expect(res.result?.sessionId).toBeTruthy();
  });

  it('refuses to create a session when consent is denied, and leaves no session behind', async () => {
    consent.result = { code: 'ERR_PERMISSION_DENIED', message: 'denied' };
    const res = await create();
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_PERMISSION_DENIED');
    expect(__lmSessionsForTests().size).toBe(0);
  });

  it("doesn't leak an ACP agent process when the agent backend changes while consent was pending", async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { acpBackendChangeSignal } = await import('../acp-backend-generation');
    vi.mocked(acpBackendChangeSignal).mockReturnValueOnce({ aborted: true } as never);
    const res = await create();
    expect(res.ok).toBe(false);
    expect((res as { error?: { message: string } }).error?.message).toMatch(/agent was changed/i);
    // The ACP session this create() started was torn down, not left running.
    expect(acp.createCalls).toHaveLength(1);
    expect(acp.destroyCalls).toHaveLength(1);
    expect(acp.sessions.size).toBe(0);
    expect(__lmSessionsForTests().size).toBe(0);
  });
});

describe('history bookkeeping on both backends', () => {
  it("records the built-in model's turn in history", async () => {
    const { sessionId } = (await create()).result!;
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'hi' }));
    const session = __lmSessionsForTests().get(sessionId)!;
    expect(session.history).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'built-in reply to: hi' },
    ]);
  });

  it("records an ACP agent's turn in history", async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create()).result!;
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'hi' }));
    const session = __lmSessionsForTests().get(sessionId)!;
    expect(session.history).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'agent reply to: hi' },
    ]);
  });

  it("delivers an append()ed message to the ACP agent with the next turn, then clears it", async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create()).result!;
    await handleLanguageModelAppend(ctx('languageModel.append', { sessionId, input: [{ role: 'user', content: 'earlier context' }] }));

    const { promptAcpTextSession } = await import('../acp-text-session');
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'the real question' }));
    // Both reach the agent together, in order, on this one turn.
    const sentText = vi.mocked(promptAcpTextSession).mock.calls[0][1] as string;
    expect(sentText).toContain('earlier context');
    expect(sentText).toContain('the real question');
    expect(sentText.indexOf('earlier context')).toBeLessThan(sentText.indexOf('the real question'));

    // A second turn doesn't resend the already-delivered append.
    vi.mocked(promptAcpTextSession).mockClear();
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'a follow-up' }));
    expect(vi.mocked(promptAcpTextSession)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(promptAcpTextSession).mock.calls[0][1]).not.toContain('earlier context');
  });
});

describe('prefix on the built-in backend', () => {
  it('merges the prefix text and the reply into one stored assistant turn', async () => {
    const { sessionId } = (await create({ initialPrompts: [{ role: 'system', content: 'S' }] })).result!;
    llm.reply = '-FILL';
    await handleLanguageModelPrompt(ctx('languageModel.prompt', {
      sessionId, input: [{ role: 'user', content: 'Q' }, { role: 'assistant', content: 'PRE', prefix: true }],
    }));
    const session = __lmSessionsForTests().get(sessionId)!;
    expect(session.history).toEqual([
      { role: 'system', content: 'S' },
      { role: 'user', content: 'Q' },
      { role: 'assistant', content: 'PRE-FILL' },
    ]);
    // Sent to the model as the trailing assistant message, unmodified —
    // that's what makes it a continuation, not a second-guessed rewrite.
    expect(llm.calls[0].messages.at(-1)).toEqual({ role: 'assistant', content: 'PRE', prefix: true });
  });

  it("puts the responseConstraint schema instruction on the user's own input, never into the prefix text", async () => {
    const { sessionId } = (await create()).result!;
    llm.reply = '1}';
    await handleLanguageModelPrompt(ctx('languageModel.prompt', {
      sessionId,
      input: [{ role: 'user', content: 'Q' }, { role: 'assistant', content: '{"k":', prefix: true }],
      responseConstraint: { type: 'object' },
    }));
    const sent = llm.calls[0].messages;
    const prefixMsg = sent.at(-1)!;
    expect(prefixMsg.content).toBe('{"k":'); // untouched — the model sees exactly what the page gave it
    const userMsg = sent.at(-2)!;
    expect(userMsg.content).toContain('Q');
    expect(userMsg.content).toContain('Respond only with JSON matching this schema');
  });

  it("adds the schema instruction as a transient message, never gluing it onto a past turn's stored reply, when this turn's own input is only a prefix", async () => {
    const { sessionId } = (await create()).result!;
    llm.reply = 'first reply';
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'Q1' }));
    llm.reply = '2}';
    await handleLanguageModelPrompt(ctx('languageModel.prompt', {
      sessionId,
      input: [{ role: 'assistant', content: '{"k":', prefix: true }],
      responseConstraint: { type: 'object' },
    }));
    const sent = llm.calls[1].messages;
    // The previous turn's own stored reply, untouched.
    expect(sent.find((m) => m.content === 'first reply')).toEqual({ role: 'assistant', content: 'first reply' });
    const prefixMsg = sent.at(-1)!;
    expect(prefixMsg.content).toBe('{"k":');
    const transient = sent.at(-2)!;
    expect(transient.role).toBe('user');
    expect(transient.content).toContain('Respond only with JSON matching this schema');
    // Never recorded in history.
    const session = __lmSessionsForTests().get(sessionId)!;
    expect(session.history.some((m) => m.content.includes('Respond only with JSON'))).toBe(false);
  });

  it('validates the whole response — prefix plus reply — on the built-in backend, not just the reply', async () => {
    const { sessionId } = (await create()).result!;
    llm.reply = '1}'; // invalid alone; '{"k":' + '1}' is valid together
    await handleLanguageModelPrompt(ctx('languageModel.prompt', {
      sessionId,
      input: [{ role: 'user', content: 'Q' }, { role: 'assistant', content: '{"k":', prefix: true }],
      responseConstraint: { type: 'object' },
    }));
    const session = __lmSessionsForTests().get(sessionId)!;
    expect(session.history.at(-1)).toEqual({ role: 'assistant', content: '{"k":1}' });
  });

  it('validates the whole response on an ACP session too', async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create()).result!;
    acp.promptReplies.set(sessionId, '1}');
    await handleLanguageModelPrompt(ctx('languageModel.prompt', {
      sessionId,
      input: [{ role: 'user', content: 'Q' }, { role: 'assistant', content: '{"k":', prefix: true }],
      responseConstraint: { type: 'object' },
    }));
    const session = __lmSessionsForTests().get(sessionId)!;
    expect(session.history.at(-1)).toEqual({ role: 'assistant', content: '{"k":1}' });
  });
});

describe('a failed responseConstraint JSON check', () => {
  it("adds nothing to the built-in backend's stored history", async () => {
    const { sessionId } = (await create()).result!;
    llm.reply = 'not json';
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'x', responseConstraint: { type: 'object' } }));
    expect(__lmSessionsForTests().get(sessionId)!.history).toEqual([]);
  });

  it("adds nothing to an ACP session's stored history, but still clears its append queue", async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create()).result!;
    await handleLanguageModelAppend(ctx('languageModel.append', { sessionId, input: [{ role: 'user', content: 'APPENDED' }] }));
    acp.promptReplies.set(sessionId, 'not json');
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'y', responseConstraint: { type: 'object' } }));
    // Only the append (not the turn that failed its JSON check) is in history.
    expect(__lmSessionsForTests().get(sessionId)!.history).toEqual([{ role: 'user', content: 'APPENDED' }]);

    const { promptAcpTextSession } = await import('../acp-text-session');
    vi.mocked(promptAcpTextSession).mockClear();
    acp.promptReplies.delete(sessionId);
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'z' }));
    // The appended message was already sent on the failed turn above — a
    // later turn must not resend it and duplicate it for the agent.
    expect(vi.mocked(promptAcpTextSession).mock.calls[0][1]).not.toContain('APPENDED');
  });
});

describe('ACP append queue', () => {
  it("is cleared once the queued messages are sent, even when that turn's agent call itself fails", async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create()).result!;
    await handleLanguageModelAppend(ctx('languageModel.append', { sessionId, input: [{ role: 'user', content: 'APPENDED' }] }));
    acp.promptFails.add(sessionId);
    const failed = await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'y' }));
    expect((failed as { ok: boolean }).ok).toBe(false);

    const { promptAcpTextSession } = await import('../acp-text-session');
    vi.mocked(promptAcpTextSession).mockClear();
    acp.promptFails.delete(sessionId);
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'z' }));
    expect(vi.mocked(promptAcpTextSession).mock.calls[0][1]).not.toContain('APPENDED');
  });
});

describe('clone()', () => {
  it("gives the clone an independent history copy — mutating one session's history doesn't affect the other", async () => {
    const { sessionId } = (await create()).result!;
    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId, input: 'hi' }));

    const cloneRes = await handleLanguageModelClone(ctx('languageModel.clone', { sessionId }));
    const cloneId = (cloneRes as { result: { sessionId: string } }).result.sessionId;
    expect(cloneId).not.toBe(sessionId);

    await handleLanguageModelPrompt(ctx('languageModel.prompt', { sessionId: cloneId, input: 'only on the clone' }));

    const original = __lmSessionsForTests().get(sessionId)!;
    const clone = __lmSessionsForTests().get(cloneId)!;
    expect(original.history.some((m) => m.content === 'only on the clone')).toBe(false);
    expect(clone.history.some((m) => m.content === 'only on the clone')).toBe(true);
    // The clone started from a copy, not a shared reference.
    expect(clone.history).not.toBe(original.history);
  });
});

describe('destroy()', () => {
  it('removes the session and tears down its ACP agent, leaving nothing running', async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create()).result!;
    expect(acp.sessions.has(sessionId)).toBe(true);

    await handleLanguageModelDestroy(ctx('languageModel.destroy', { sessionId }));

    expect(__lmSessionsForTests().has(sessionId)).toBe(false);
    expect(acp.sessions.has(sessionId)).toBe(false);
    expect(acp.destroyCalls).toContain(sessionId);
  });
});
