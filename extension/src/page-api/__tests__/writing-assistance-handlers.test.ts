/**
 * Handler-level coverage for writing-assistance-handlers.ts: create()'s
 * consent path, each call's own statelessness (unlike LanguageModel, no
 * earlier call's input/output is folded into a later one — on the
 * built-in model this means no history at all; on the person's own agent,
 * the agent keeps its own session/conversation the way any ACP session
 * does, but each call is still phrased to it as an independent task, not
 * a continuation), the backend choice, Proofreader's correction-type/
 * explanation refusal, and destroy() cleanup. Driven through the exported
 * handlers with `harborRequest` and the ACP module mocked — not through
 * routeMessage/the generic router, so each assertion is about this file's
 * own behaviour, not the policy gate's (that's
 * writing-assistance-real-dispatch.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const acp = vi.hoisted(() => ({
  sessions: new Set<string>(),
  createCalls: [] as Array<{ sessionId: string; agentId: string; systemPrompt?: string }>,
  destroyCalls: [] as string[],
  promptCalls: [] as Array<{ sessionId: string; input: string }>,
  promptReplies: new Map<string, string>(),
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
  createAcpTextSession: vi.fn(async (sessionId: string, agentId: string, _origin: string, _tabId: number | undefined, systemPrompt: string | undefined) => {
    acp.sessions.add(sessionId);
    acp.createCalls.push({ sessionId, agentId, systemPrompt });
  }),
  destroyAcpTextSession: vi.fn(async (sessionId: string) => {
    acp.sessions.delete(sessionId);
    acp.destroyCalls.push(sessionId);
  }),
  promptAcpTextSession: vi.fn(async (sessionId: string, input: string) => {
    acp.promptCalls.push({ sessionId, input });
    const text = acp.promptReplies.get(sessionId) ?? `agent reply to: ${input}`;
    return { ok: true, text };
  }),
}));

import {
  handleWritingAssistanceAvailability,
  handleWritingAssistanceCreate,
  handleWritingAssistanceRun,
  handleWritingAssistanceDestroy,
  translatorIdentityArc,
  __writingAssistanceInstancesForTests,
} from '../handlers/writing-assistance-handlers';

const ORIGIN = 'https://a.example';

function ctx(type: string, payload: unknown, overrides: Partial<{ id: string; tabId: number }> = {}) {
  return { id: overrides.id ?? 'r1', type, origin: ORIGIN, tabId: overrides.tabId ?? 1, payload } as never;
}

async function create(api: string, payload: Record<string, unknown> = {}) {
  const res = await handleWritingAssistanceCreate(ctx('writingAssistance.create', { api, ...payload }));
  return res as { ok: boolean; result?: { sessionId: string }; error?: { code: string; message: string } };
}

async function run(api: string, instanceId: string, input: string, context?: string) {
  return handleWritingAssistanceRun(ctx('writingAssistance.run', { api, instanceId, input, context })) as Promise<
    { ok: boolean; result?: unknown; error?: { code: string; message: string } }
  >;
}

beforeEach(() => {
  acp.sessions.clear();
  acp.createCalls.length = 0;
  acp.destroyCalls.length = 0;
  acp.promptCalls.length = 0;
  acp.promptReplies.clear();
  llm.calls.length = 0;
  llm.reply = null;
  consent.result = null;
  backend.setting = null;
  __writingAssistanceInstancesForTests().clear();
  vi.clearAllMocks();
});

describe('create() consent path', () => {
  it('creates an instance once consent is granted', async () => {
    const res = await create('summarizer');
    expect(res.ok).toBe(true);
    expect(res.result?.sessionId).toBeTruthy();
  });

  it('refuses to create when consent is denied, and leaves no instance behind', async () => {
    consent.result = { code: 'ERR_PERMISSION_DENIED', message: 'denied' };
    const res = await create('writer');
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_PERMISSION_DENIED');
    expect(__writingAssistanceInstancesForTests().size).toBe(0);
  });

  it('names the API in the consent reason', async () => {
    const { ensureConsent } = await import('../handlers/permission-handlers');
    await create('rewriter');
    expect(vi.mocked(ensureConsent)).toHaveBeenCalledWith(
      expect.anything(), 'model:prompt', expect.stringContaining('Rewriter'),
    );
  });

  it("doesn't leak an ACP agent process when the agent backend changes while consent was pending", async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { acpBackendChangeSignal } = await import('../acp-backend-generation');
    vi.mocked(acpBackendChangeSignal).mockReturnValueOnce({ aborted: true } as never);
    const res = await create('summarizer');
    expect(res.ok).toBe(false);
    expect((res as { error?: { message: string } }).error?.message).toMatch(/agent was changed/i);
    expect(acp.createCalls).toHaveLength(1);
    expect(acp.destroyCalls).toHaveLength(1);
    expect(__writingAssistanceInstancesForTests().size).toBe(0);
  });

  it('rejects an unknown api value', async () => {
    const res = await handleWritingAssistanceCreate(ctx('writingAssistance.create', { api: 'frobnicator' }));
    expect((res as { ok: boolean }).ok).toBe(false);
  });
});

describe('Proofreader correction-type/explanation refusal', () => {
  it('rejects create() with NotSupportedError-mapped code when includeCorrectionTypes is true', async () => {
    const res = await create('proofreader', { includeCorrectionTypes: true });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_NOT_SUPPORTED');
  });

  it('rejects create() when includeCorrectionExplanations is true', async () => {
    const res = await create('proofreader', { includeCorrectionExplanations: true });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_NOT_SUPPORTED');
  });

  it('availability() reports unavailable for the same options, without a round trip', async () => {
    const { harborRequest } = await import('../harbor-core');
    vi.mocked(harborRequest).mockClear();
    const res = await handleWritingAssistanceAvailability(ctx('writingAssistance.availability', { api: 'proofreader', includeCorrectionTypes: true }));
    expect((res as { ok: boolean; result?: string }).result).toBe('unavailable');
    expect(harborRequest).not.toHaveBeenCalled();
  });

  it('creates normally when both flags are left false', async () => {
    const res = await create('proofreader');
    expect(res.ok).toBe(true);
  });
});

describe('statelessness: no history accumulates across calls', () => {
  it("sends only this call's own system+user messages on the built-in backend — a second call carries nothing from the first", async () => {
    const { sessionId } = (await create('summarizer', { sharedContext: 'about ducks' })).result!;
    await run('summarizer', sessionId, 'first input');
    await run('summarizer', sessionId, 'second input');

    expect(llm.calls).toHaveLength(2);
    for (const call of llm.calls) {
      expect(call.messages).toHaveLength(2);
      expect(call.messages[0].role).toBe('system');
      expect(call.messages[1].role).toBe('user');
    }
    // The first call's own input never leaks into the second's messages.
    expect(llm.calls[1].messages.some((m) => m.content.includes('first input'))).toBe(false);
    // The system message (built once from create() options) is identical across calls.
    expect(llm.calls[0].messages[0].content).toBe(llm.calls[1].messages[0].content);
  });

  it('on an ACP instance, each call is sent to the agent as just that call\'s own input — not literally stateless (the agent keeps its own session/conversation), but phrased as an independent task each time, with no earlier input folded in', async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create('writer')).result!;
    await run('writer', sessionId, 'first task');
    await run('writer', sessionId, 'second task');

    expect(acp.promptCalls).toHaveLength(2);
    expect(acp.promptCalls[1].input).not.toContain('first task');
  });

  it("folds this call's own context into the user message, not into the stored system prompt", async () => {
    const { sessionId } = (await create('rewriter')).result!;
    await run('rewriter', sessionId, 'rewrite me', 'a formal letter');
    const sent = llm.calls[0].messages;
    expect(sent[1].content).toContain('a formal letter');
    expect(sent[1].content).toContain('rewrite me');
    expect(sent[0].content).not.toContain('a formal letter');
  });
});

describe('backend choice', () => {
  it('runs on the built-in model when no agent is selected', async () => {
    const { sessionId } = (await create('summarizer')).result!;
    const res = await run('summarizer', sessionId, 'text to summarize');
    expect(res.ok).toBe(true);
    expect(llm.calls).toHaveLength(1);
    expect(acp.promptCalls).toHaveLength(0);
  });

  it("runs on the person's own agent when one is selected", async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create('summarizer')).result!;
    const res = await run('summarizer', sessionId, 'text to summarize');
    expect(res.ok).toBe(true);
    expect(acp.promptCalls).toHaveLength(1);
    expect(llm.calls).toHaveLength(0);
  });
});

describe('Proofreader output', () => {
  it('returns correctedInput and corrections computed from the diff', async () => {
    llm.reply = 'The cat sat.';
    const { sessionId } = (await create('proofreader')).result!;
    const res = await run('proofreader', sessionId, 'The cat sot.');
    expect(res.ok).toBe(true);
    const result = res.result as { correctedInput: string; corrections: Array<{ startIndex: number; endIndex: number; correction: string }> };
    expect(result.correctedInput).toBe('The cat sat.');
    expect(result.corrections).toHaveLength(1);
    expect(result.corrections[0].correction).toBe('sat.');
  });

  it('trims a trailing newline the model adds, without affecting the diff', async () => {
    llm.reply = 'The cat sat.\n';
    const { sessionId } = (await create('proofreader')).result!;
    const res = await run('proofreader', sessionId, 'The cat sat.');
    const result = res.result as { correctedInput: string; corrections: unknown[] };
    expect(result.correctedInput).toBe('The cat sat.');
    expect(result.corrections).toEqual([]);
  });
});

describe('Proofreader has no outputLanguage', () => {
  it("create()'s outputLanguage never reaches Proofreader's system prompt, whatever the payload carries — it would tell the model to translate, not proofread", async () => {
    const { sessionId } = (await create('proofreader', { outputLanguage: 'fr' })).result!;
    await run('proofreader', sessionId, 'The cat sot.');
    const systemPrompt = llm.calls[0].messages[0].content;
    expect(systemPrompt).not.toMatch(/french|respond in|"fr"/i);
  });

  it('accepts and validates correctionExplanationLanguage for proofreader, even though it has no effect on output', async () => {
    const res = await create('proofreader', { correctionExplanationLanguage: 'es' });
    expect(res.ok).toBe(true);
  });

  it('rejects a malformed correctionExplanationLanguage', async () => {
    const res = await create('proofreader', { correctionExplanationLanguage: 'not a tag!!' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('rejects correctionExplanationLanguage given to an api other than proofreader', async () => {
    const res = await create('summarizer', { correctionExplanationLanguage: 'es' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_INVALID_REQUEST');
  });
});

describe('every call re-checks model:prompt', () => {
  it('refuses run() when the permission was revoked after create()', async () => {
    const { hasPermission } = await import('../handlers/permission-handlers');
    const { sessionId } = (await create('summarizer')).result!;
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    const res = await run('summarizer', sessionId, 'text');
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_PERMISSION_DENIED');
  });
});

describe('destroy()', () => {
  it('removes the instance and tears down its ACP agent, leaving nothing running', async () => {
    backend.setting = { type: 'acp', agentId: 'agent-1' };
    const { sessionId } = (await create('writer')).result!;
    expect(acp.sessions.has(sessionId)).toBe(true);

    await handleWritingAssistanceDestroy(ctx('writingAssistance.destroy', { instanceId: sessionId }));

    expect(__writingAssistanceInstancesForTests().has(sessionId)).toBe(false);
    expect(acp.sessions.has(sessionId)).toBe(false);
    expect(acp.destroyCalls).toContain(sessionId);
  });

  it('a call on a destroyed instance gets ERR_SESSION_NOT_FOUND', async () => {
    const { sessionId } = (await create('summarizer')).result!;
    await handleWritingAssistanceDestroy(ctx('writingAssistance.destroy', { instanceId: sessionId }));
    const res = await run('summarizer', sessionId, 'text');
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_SESSION_NOT_FOUND');
  });
});

describe('instance isolation across apis', () => {
  it('an instance created for one api is not found under another', async () => {
    const { sessionId } = (await create('summarizer')).result!;
    const res = await run('writer', sessionId, 'text');
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_SESSION_NOT_FOUND');
  });
});

describe('Translator: required fields', () => {
  it('rejects create() missing sourceLanguage', async () => {
    const res = await create('translator', { targetLanguage: 'fr' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('rejects create() missing targetLanguage', async () => {
    const res = await create('translator', { sourceLanguage: 'en' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('rejects a malformed sourceLanguage/targetLanguage', async () => {
    expect((await create('translator', { sourceLanguage: 'not a tag!!', targetLanguage: 'fr' })).ok).toBe(false);
    expect((await create('translator', { sourceLanguage: 'en', targetLanguage: 'not a tag!!' })).ok).toBe(false);
  });

  it('rejects sourceLanguage/targetLanguage given to an api other than translator', async () => {
    const res = await create('summarizer', { sourceLanguage: 'en', targetLanguage: 'fr' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('expectedInputLanguages given to translator — a field it has no IDL member for — is simply never read, not rejected (the same forgiving-dictionary stance Proofreader\'s own outputLanguage gets)', async () => {
    const res = await create('translator', { sourceLanguage: 'en', targetLanguage: 'fr', expectedInputLanguages: ['en'] });
    expect(res.ok).toBe(true);
  });
});

describe('translatorIdentityArc: script has to match too, not just language (coordinator review, 2026-12-04)', () => {
  const cases: Array<[string, string, boolean, string]> = [
    ['en-US', 'en-GB', true, 'same language and script once maximized, different region — identity'],
    ['en', 'en', true, 'two copies of the same tag — identity'],
    ['pt-BR', 'pt-PT', true, 'same language and script, different region — identity'],
    ['zh-Hans', 'zh-CN', true, 'zh-CN maximizes to Hans — identity'],
    ['zh-Hans', 'zh-Hant', false, 'Simplified vs. Traditional script — not an identity translation'],
    ['zh-CN', 'zh-TW', false, 'zh-CN/zh-TW maximize to Hans/Hant — not an identity translation'],
    ['sr-Latn', 'sr-Cyrl', false, 'Latin vs. Cyrillic Serbian — not an identity translation'],
    ['sr', 'sr-Latn', false, 'bare "sr" maximizes to Cyrl, not Latn — not an identity translation'],
    ['pa-Arab', 'pa-Guru', false, 'Arabic vs. Gurmukhi script Punjabi — not an identity translation'],
    ['zxx', 'zxx', true, 'maximize() cannot add a script to "zxx" (no linguistic content); two copies of it still compare equal'],
  ];
  for (const [source, target, expected, why] of cases) {
    it(`${source} -> ${target}: ${expected} (${why})`, () => {
      expect(translatorIdentityArc(source, target)).toBe(expected);
    });
  }
});

describe('Translator.availability: the identity arc never reaches checkAvailability', () => {
  it('reports "available" for an identity arc without calling system.getCapabilities at all', async () => {
    const { harborRequest } = await import('../harbor-core');
    vi.mocked(harborRequest).mockClear();
    const res = await handleWritingAssistanceAvailability(
      ctx('writingAssistance.availability', { api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' }),
    );
    expect((res as { ok: boolean; result?: string }).result).toBe('available');
    expect(harborRequest).not.toHaveBeenCalledWith('system.getCapabilities');
  });

  it('a non-identity pair does reach the real "is a model configured" check', async () => {
    const { harborRequest } = await import('../harbor-core');
    vi.mocked(harborRequest).mockClear();
    const res = await handleWritingAssistanceAvailability(
      ctx('writingAssistance.availability', { api: 'translator', sourceLanguage: 'en', targetLanguage: 'fr' }),
    );
    expect((res as { ok: boolean; result?: string }).result).toBe('available');
    expect(harborRequest).toHaveBeenCalledWith('system.getCapabilities');
  });

  it('create() for an identity arc skips the "is a model configured" check too, but still asks for consent', async () => {
    const { harborRequest } = await import('../harbor-core');
    vi.mocked(harborRequest).mockClear();
    const res = await create('translator', { sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
    expect(res.ok).toBe(true);
    expect(harborRequest).not.toHaveBeenCalledWith('system.getCapabilities');
    const { ensureConsent } = await import('../handlers/permission-handlers');
    expect(vi.mocked(ensureConsent)).toHaveBeenCalledWith(expect.anything(), 'model:prompt', expect.stringContaining('Translator'));
  });
});

describe('Translator.prototype.translate(): the background\'s own identity/empty short circuit', () => {
  it("translate() of an identity arc returns the input unchanged without calling llm.chat", async () => {
    const { sessionId } = (await create('translator', { sourceLanguage: 'en-US', targetLanguage: 'en-GB' })).result!;
    const res = await run('translator', sessionId, 'colour check');
    expect(res.ok).toBe(true);
    expect(res.result).toBe('colour check');
    expect(llm.calls).toHaveLength(0);
  });

  it('translate() of empty/whitespace input returns it unchanged without calling llm.chat', async () => {
    const { sessionId } = (await create('translator', { sourceLanguage: 'en', targetLanguage: 'fr' })).result!;
    const res = await run('translator', sessionId, '   ');
    expect(res.ok).toBe(true);
    expect(res.result).toBe('   ');
    expect(llm.calls).toHaveLength(0);
  });

  it('translate() of a non-identity, non-empty input calls llm.chat with a translation system prompt', async () => {
    llm.reply = 'bonjour';
    const { sessionId } = (await create('translator', { sourceLanguage: 'en', targetLanguage: 'fr' })).result!;
    const res = await run('translator', sessionId, 'hello');
    expect(res.ok).toBe(true);
    expect(res.result).toBe('bonjour');
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].messages[0].content).toMatch(/translat/i);
    expect(llm.calls[0].messages[1].content).toBe('hello');
  });

  it('still requires a live model:prompt grant for an identity-arc translate(), even though it never calls the model', async () => {
    const { hasPermission } = await import('../handlers/permission-handlers');
    const { sessionId } = (await create('translator', { sourceLanguage: 'en-US', targetLanguage: 'en-GB' })).result!;
    vi.mocked(hasPermission).mockResolvedValueOnce(false);
    const res = await run('translator', sessionId, 'colour check');
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_PERMISSION_DENIED');
  });
});

describe('LanguageDetector', () => {
  it('rejects a malformed expectedInputLanguages tag', async () => {
    const res = await create('languageDetector', { expectedInputLanguages: ['not a tag!!'] });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('rejects sourceLanguage/targetLanguage given to languageDetector — it has no such fields', async () => {
    const res = await create('languageDetector', { sourceLanguage: 'en', targetLanguage: 'fr' });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('ERR_INVALID_REQUEST');
  });

  it('detect() of empty/whitespace input returns [{detectedLanguage: "und", confidence: 1}] without calling llm.chat', async () => {
    const { sessionId } = (await create('languageDetector')).result!;
    const res = await run('languageDetector', sessionId, '   ');
    expect(res.ok).toBe(true);
    expect(res.result).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
    expect(llm.calls).toHaveLength(0);
  });

  it("detect() of non-empty input calls llm.chat and returns the model's reply parsed into a result list", async () => {
    llm.reply = '{"fr": 0.9, "unknown": 0.1}';
    const { sessionId } = (await create('languageDetector')).result!;
    const res = await run('languageDetector', sessionId, 'Bonjour le monde');
    expect(res.ok).toBe(true);
    expect(res.result).toEqual([{ detectedLanguage: 'fr', confidence: 0.9 }, { detectedLanguage: 'und', confidence: 0.1 }]);
    expect(llm.calls).toHaveLength(1);
  });

  it('an unparseable model reply becomes [{detectedLanguage: "und", confidence: 1}]', async () => {
    llm.reply = 'not json at all';
    const { sessionId } = (await create('languageDetector')).result!;
    const res = await run('languageDetector', sessionId, 'some text');
    expect(res.result).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
  });
});
