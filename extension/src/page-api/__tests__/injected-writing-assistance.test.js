/**
 * `globalThis.Summarizer`/`Writer`/`Rewriter`/`Proofreader` driven through
 * the real injected.ts in a VM, the way injected-idl-surface.test.js and
 * injected-stream-errors.test.js drive `LanguageModel`: globals registered,
 * `new X()` throws, option validation errors, native-deferral vs marker
 * override, and the streaming iterator ending and erroring correctly.
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
const script = transformSync(source, { loader: 'ts', format: 'iife' }).code;
const CHANNEL = 'harbor_page_api';
const OVERRIDE_MARKER = '__harborChromeNativeLMOverride';

function page(opts = {}) {
  const listeners = [];
  const window = {
    addEventListener: vi.fn((type, l) => { if (type === 'message') listeners.push(l); }),
    dispatchEvent: vi.fn(),
    postMessage: vi.fn(),
  };
  for (const [name, value] of Object.entries(opts.natives ?? {})) window[name] = value;
  if (opts.marker) window[OVERRIDE_MARKER] = true;
  runInNewContext(script, {
    window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn(), log: vi.fn() },
    document: { readyState: 'complete', querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    performance: { getEntriesByType: () => [] },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout, clearTimeout, MessageChannel, Map, Set, Date, Math, Intl,
    EventTarget, Event, DOMException, ReadableStream, AbortController,
  });
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  deliver({ contentScriptReady: true });
  const lastRequest = (type) => window.postMessage.mock.calls.map(([m]) => m.request).filter((r) => r?.type === type).at(-1);
  return { window, deliver, lastRequest };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function mkInstance(p, Ctor, options) {
  const { deliver, lastRequest } = p;
  const creating = Ctor.create(options);
  await tick();
  deliver({ response: { id: lastRequest('writingAssistance.create').id, ok: true, result: { sessionId: 'wa-1' } } });
  return creating;
}

describe('globals are registered', () => {
  it('Summarizer, Writer, Rewriter and Proofreader are all functions extending EventTarget', () => {
    const { window } = page();
    for (const name of ['Summarizer', 'Writer', 'Rewriter', 'Proofreader']) {
      expect(typeof window[name]).toBe('function');
      expect(window[name].prototype instanceof EventTarget).toBe(true);
    }
  });

  it('each has exactly availability and create as static members', () => {
    const { window } = page();
    for (const name of ['Summarizer', 'Writer', 'Rewriter', 'Proofreader']) {
      const statics = Object.getOwnPropertyNames(window[name]).filter((k) => !['length', 'name', 'prototype'].includes(k));
      expect(statics.sort()).toEqual(['availability', 'create']);
    }
  });

  it('throws on direct construction for all four', () => {
    const { window } = page();
    for (const name of ['Summarizer', 'Writer', 'Rewriter', 'Proofreader']) {
      let error;
      try { new window[name](); } catch (e) { error = e; }
      expect(error?.constructor?.name).toBe('TypeError');
    }
  });

  it('agent.capabilities().surfaces.writingAssistance follows Text Generation', () => {
    const { window, deliver } = page();
    deliver({ flags: { textGeneration: false } });
    expect(window.agent.capabilities().surfaces.writingAssistance).toBe(false);
    deliver({ flags: { textGeneration: true } });
    expect(window.agent.capabilities().surfaces.writingAssistance).toBe(true);
  });
});

describe('Summarizer IDL surface', () => {
  it('has exactly the IDL-declared instance members', () => {
    const { window } = page();
    const proto = Object.getOwnPropertyNames(window.Summarizer.prototype).filter((k) => k !== 'constructor');
    expect(proto.sort()).toEqual([
      'destroy', 'expectedContextLanguages', 'expectedInputLanguages', 'format', 'inputQuota',
      'length', 'measureInputUsage', 'outputLanguage', 'sharedContext', 'summarize', 'summarizeStreaming', 'type',
    ].sort());
  });

  it('read-only attributes are getter-only', () => {
    const { window } = page();
    for (const key of ['sharedContext', 'type', 'format', 'length', 'expectedInputLanguages', 'expectedContextLanguages', 'outputLanguage', 'inputQuota']) {
      const d = Object.getOwnPropertyDescriptor(window.Summarizer.prototype, key);
      expect(typeof d.get).toBe('function');
      expect(d.set).toBeUndefined();
    }
  });

  it('inputQuota is Infinity, following LanguageModel.contextWindow', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    expect(instance.inputQuota).toBe(Infinity);
  });

  it('defaults type to "key-points", format to "markdown" and length to "short"', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    expect(instance.type).toBe('key-points');
    expect(instance.format).toBe('markdown');
    expect(instance.length).toBe('short');
  });

  it('create() sends the normalized options to the background', async () => {
    const p = page();
    const creating = p.window.Summarizer.create({ type: 'tldr', length: 'long', sharedContext: 'about ducks' });
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    expect(req.payload).toMatchObject({ api: 'summarizer', type: 'tldr', length: 'long', sharedContext: 'about ducks', format: 'markdown' });
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    await creating;
  });

  it('create() rejects an unknown type value with a TypeError, and sends nothing', async () => {
    const p = page();
    const callsBefore = p.window.postMessage.mock.calls.length;
    await expect(p.window.Summarizer.create({ type: 'nonsense' })).rejects.toMatchObject({ name: 'TypeError' });
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('create() rejects a malformed BCP 47 outputLanguage with a RangeError, and sends nothing', async () => {
    const p = page();
    const callsBefore = p.window.postMessage.mock.calls.length;
    // Thrown inside the VM's own realm, so it isn't `instanceof` this
    // file's RangeError — check by name/constructor instead, the same way
    // injected-idl-surface.test.js checks a cross-realm TypeError.
    let error;
    await p.window.Summarizer.create({ outputLanguage: 'not a tag!!' }).catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('RangeError');
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('create() accepts any well-formed BCP 47 tag', async () => {
    const p = page();
    const creating = p.window.Summarizer.create({ outputLanguage: 'pt-BR', expectedInputLanguages: ['en', 'fr'] });
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    const instance = await creating;
    expect(instance.outputLanguage).toBe('pt-BR');
    expect([...instance.expectedInputLanguages]).toEqual(['en', 'fr']);
  });

  it('outputLanguage, expectedInputLanguages and expectedContextLanguages are null when never set, per the specs', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    expect(instance.outputLanguage).toBeNull();
    expect(instance.expectedInputLanguages).toBeNull();
    expect(instance.expectedContextLanguages).toBeNull();
  });

  it('expectedContextLanguages is a frozen array of tags when set', async () => {
    const p = page();
    const creating = p.window.Summarizer.create({ expectedContextLanguages: ['de', 'ja'] });
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    const instance = await creating;
    expect([...instance.expectedContextLanguages]).toEqual(['de', 'ja']);
    expect(Object.isFrozen(instance.expectedContextLanguages)).toBe(true);
  });

  it('availability() reports "unavailable" for a bad option, never throwing', async () => {
    const { window } = page();
    await expect(window.Summarizer.availability({ type: 'nonsense' })).resolves.toBe('unavailable');
  });

  it('summarize() sends input and context, and returns the plain string the background answers with', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    const summarizing = instance.summarize('long text here', { context: 'a news article' });
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req.payload).toEqual({ api: 'summarizer', instanceId: 'wa-1', input: 'long text here', context: 'a news article' });
    p.deliver({ response: { id: req.id, ok: true, result: 'a short summary' } });
    await expect(summarizing).resolves.toBe('a short summary');
  });

  it.each([
    ['ERR_PERMISSION_DENIED', 'NotAllowedError'],
    ['ERR_FEATURE_DISABLED', 'NotAllowedError'],
    ['ERR_NOT_SUPPORTED', 'NotSupportedError'],
    ['ERR_MODEL_FAILED', 'OperationError'],
  ])('maps background code %s to DOMException %s', async (code, name) => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    const summarizing = instance.summarize('x');
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    p.deliver({ response: { id: req.id, ok: false, error: { code, message: `harbor says ${code}` } } });
    await summarizing.catch((e) => expect(e.name).toBe(name));
    await expect(summarizing).rejects.toThrow();
  });

  it('destroy() aborts an in-flight summarize(), and any later call, with AbortError', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    const summarizing = instance.summarize('x');
    await tick();
    instance.destroy();
    await expect(summarizing).rejects.toMatchObject({ name: 'AbortError' });
    await expect(instance.summarize('y')).rejects.toThrow(/AbortError|destroyed/);
  });

  it('measureInputUsage() estimates usage without a round trip', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const usage = await instance.measureInputUsage('abcd', { context: 'ab' });
    expect(usage).toBeGreaterThan(0);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });
});

describe('create(): monitor and signal, shared by all four classes', () => {
  it('calls monitor with an EventTarget, synchronously available before create() resolves', async () => {
    const p = page();
    let monitorTarget;
    const creating = p.window.Summarizer.create({ monitor: (m) => { monitorTarget = m; } });
    await tick();
    expect(monitorTarget).toBeInstanceOf(p.window.EventTarget ?? EventTarget);
    expect(typeof monitorTarget.addEventListener).toBe('function');
    const req = p.lastRequest('writingAssistance.create');
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    await creating;
  });

  it('create() rejects an already-aborted signal with its reason, without sending a request', async () => {
    const { window } = page();
    const callsBefore = window.postMessage.mock.calls.length;
    const controller = new AbortController();
    const reason = new Error('gave up before creating');
    controller.abort(reason);
    await expect(window.Writer.create({ signal: controller.signal })).rejects.toBe(reason);
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('aborting create()\'s own signal mid-call rejects it', async () => {
    const { window } = page();
    const controller = new AbortController();
    const creating = window.Rewriter.create({ signal: controller.signal });
    await tick();
    const reason = new DOMException('cancelled', 'AbortError');
    controller.abort(reason);
    await expect(creating).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('aborting the signal after create() resolves destroys the instance', async () => {
    const p = page();
    const controller = new AbortController();
    const creating = p.window.Summarizer.create({ signal: controller.signal });
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    const instance = await creating;

    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(instance.summarize('x')).rejects.toThrow(/AbortError|destroyed/);
  });
});

describe('signal on summarize()/write()/rewrite() and their streaming equivalents', () => {
  const cases = [
    ['Summarizer', 'summarize', 'summarizeStreaming'],
    ['Writer', 'write', 'writeStreaming'],
    ['Rewriter', 'rewrite', 'rewriteStreaming'],
  ];

  it.each(cases)('%s.%s() rejects an already-aborted signal without sending a request', async (ctorName, method) => {
    const p = page();
    const instance = await mkInstance(p, p.window[ctorName]);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const controller = new AbortController();
    const reason = new Error('gave up before calling');
    controller.abort(reason);
    await expect(instance[method]('x', { signal: controller.signal })).rejects.toBe(reason);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it.each(cases)('%s.%s() aborting mid-call rejects it', async (ctorName, method) => {
    const p = page();
    const instance = await mkInstance(p, p.window[ctorName]);
    const controller = new AbortController();
    const calling = instance[method]('x', { signal: controller.signal });
    await tick();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(calling).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each(cases)('%s.%s() rejects an already-aborted signal without sending a request', async (ctorName, _method, streamingMethod) => {
    const p = page();
    const instance = await mkInstance(p, p.window[ctorName]);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const controller = new AbortController();
    const reason = new Error('gave up before streaming');
    controller.abort(reason);
    const reader = instance[streamingMethod]('x', { signal: controller.signal }).getReader();
    await expect(reader.read()).rejects.toBe(reason);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it.each(cases)('%s.%s() aborting mid-stream rejects the next read', async (ctorName, _method, streamingMethod) => {
    const p = page();
    const instance = await mkInstance(p, p.window[ctorName]);
    const controller = new AbortController();
    const reader = instance[streamingMethod]('x', { signal: controller.signal }).getReader();
    const reading = reader.read();
    await tick();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('Writer and Rewriter', () => {
  it.each(['Writer', 'Rewriter'])('%s has exactly the IDL-declared instance members', (ctorName) => {
    const { window } = page();
    const verb = ctorName === 'Writer' ? 'write' : 'rewrite';
    const proto = Object.getOwnPropertyNames(window[ctorName].prototype).filter((k) => k !== 'constructor');
    expect(proto.sort()).toEqual([
      'destroy', 'expectedContextLanguages', 'expectedInputLanguages', 'format', 'inputQuota',
      'length', 'measureInputUsage', 'outputLanguage', 'sharedContext', 'tone', verb, `${verb}Streaming`,
    ].sort());
  });

  it.each(['Writer', 'Rewriter'])('%s.inputQuota is Infinity, following LanguageModel.contextWindow', async (ctorName) => {
    const p = page();
    const instance = await mkInstance(p, p.window[ctorName]);
    expect(instance.inputQuota).toBe(Infinity);
  });

  it.each(['Writer', 'Rewriter'])('%s.measureInputUsage() estimates usage without a round trip', async (ctorName) => {
    const p = page();
    const instance = await mkInstance(p, p.window[ctorName]);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const usage = await instance.measureInputUsage('abcd', { context: 'ab' });
    expect(usage).toBeGreaterThan(0);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('Writer defaults tone to "neutral", and write() round-trips', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Writer);
    expect(instance.tone).toBe('neutral');
    const writing = instance.write('a thank-you note');
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req.payload).toMatchObject({ api: 'writer', input: 'a thank-you note' });
    p.deliver({ response: { id: req.id, ok: true, result: 'Dear friend...' } });
    await expect(writing).resolves.toBe('Dear friend...');
  });

  it('Rewriter defaults tone/format/length to "as-is"', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Rewriter);
    expect(instance.tone).toBe('as-is');
    expect(instance.format).toBe('as-is');
    expect(instance.length).toBe('as-is');
  });

  it("Writer create() rejects a tone that's valid for Rewriter but not Writer", async () => {
    const { window } = page();
    await expect(window.Writer.create({ tone: 'more-formal' })).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('streaming works for Writer: tokens arrive, then the stream ends', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Writer);
    const iterator = instance.writeStreaming('a poem')[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'Once' } } });
    expect(await first).toEqual({ done: false, value: 'Once' });
    const second = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'token', token: ' upon a time' } } });
    expect(await second).toEqual({ done: false, value: ' upon a time' });
    const third = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await third).toEqual({ done: true, value: undefined });
  });

  it('a stream refused while the page awaits the next token rejects with the permission error', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Rewriter);
    const iterator = instance.rewriteStreaming('text')[Symbol.asyncIterator]();
    const next = iterator.next();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'error', error: { code: 'ERR_PERMISSION_DENIED', message: 'Permission model:prompt required' } }, done: true } });
    await expect(next).rejects.toMatchObject({ name: 'NotAllowedError', message: 'Permission model:prompt required' });
  });

  describe('writeStreaming(): pull() keeps reading past an empty token (coordinator review, 2026-12-04 — L1)', () => {
    // An agent backend can forward an empty-string token mid-run — real,
    // not just a short-circuit artifact. pull() used to return without
    // enqueueing or closing for one, and a pull() that does neither is
    // never called again on its own, so the stream would stall forever.
    it("['a', ''] then done: the empty token never blocks reaching done", async () => {
      const p = page();
      const instance = await mkInstance(p, p.window.Writer);
      const iterator = instance.writeStreaming('a poem')[Symbol.asyncIterator]();
      const first = iterator.next();
      await tick();
      const id = p.lastRequest('writingAssistance.runStreaming').id;
      p.deliver({ streamEvent: { id, event: { type: 'token', token: 'a' } } });
      expect(await first).toEqual({ done: false, value: 'a' });
      const second = iterator.next();
      p.deliver({ streamEvent: { id, event: { type: 'token', token: '' } } });
      await tick();
      p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
      expect(await second).toEqual({ done: true, value: undefined });
    });

    it("['', ''] then done: an all-empty stream still reaches done", async () => {
      const p = page();
      const instance = await mkInstance(p, p.window.Writer);
      const iterator = instance.writeStreaming('a poem')[Symbol.asyncIterator]();
      const first = iterator.next();
      await tick();
      const id = p.lastRequest('writingAssistance.runStreaming').id;
      p.deliver({ streamEvent: { id, event: { type: 'token', token: '' } } });
      await tick();
      p.deliver({ streamEvent: { id, event: { type: 'token', token: '' } } });
      await tick();
      p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
      expect(await first).toEqual({ done: true, value: undefined });
    });

    it("['a', '', 'b'] then done: an empty token in the middle doesn't drop 'b'", async () => {
      const p = page();
      const instance = await mkInstance(p, p.window.Writer);
      const iterator = instance.writeStreaming('a poem')[Symbol.asyncIterator]();
      const first = iterator.next();
      await tick();
      const id = p.lastRequest('writingAssistance.runStreaming').id;
      p.deliver({ streamEvent: { id, event: { type: 'token', token: 'a' } } });
      expect(await first).toEqual({ done: false, value: 'a' });
      const second = iterator.next();
      p.deliver({ streamEvent: { id, event: { type: 'token', token: '' } } });
      await tick();
      p.deliver({ streamEvent: { id, event: { type: 'token', token: 'b' } } });
      expect(await second).toEqual({ done: false, value: 'b' });
      const third = iterator.next();
      p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
      expect(await third).toEqual({ done: true, value: undefined });
    });
  });

  it('streaming works for Summarizer: tokens arrive, then the stream ends', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    const iterator = instance.summarizeStreaming('a long article')[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'In' } } });
    expect(await first).toEqual({ done: false, value: 'In' });
    const second = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'token', token: ' summary' } } });
    expect(await second).toEqual({ done: false, value: ' summary' });
    const third = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await third).toEqual({ done: true, value: undefined });
  });

  it('streaming works for Rewriter: tokens arrive, then the stream ends', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Rewriter);
    const iterator = instance.rewriteStreaming('make this formal')[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'Dear' } } });
    expect(await first).toEqual({ done: false, value: 'Dear' });
    const second = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await second).toEqual({ done: true, value: undefined });
  });
});

describe('Proofreader', () => {
  it('has no streaming call, no measureInputUsage/inputQuota, and no outputLanguage', () => {
    const { window } = page();
    const proto = Object.getOwnPropertyNames(window.Proofreader.prototype).filter((k) => k !== 'constructor');
    expect(proto.sort()).toEqual([
      'correctionExplanationLanguage', 'destroy', 'expectedInputLanguages',
      'includeCorrectionExplanations', 'includeCorrectionTypes', 'proofread',
    ].sort());
  });

  it('includeCorrectionTypes/includeCorrectionExplanations default to false', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Proofreader);
    expect(instance.includeCorrectionTypes).toBe(false);
    expect(instance.includeCorrectionExplanations).toBe(false);
  });

  it('expectedInputLanguages and correctionExplanationLanguage are null when never set', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Proofreader);
    expect(instance.expectedInputLanguages).toBeNull();
    expect(instance.correctionExplanationLanguage).toBeNull();
  });

  it('correctionExplanationLanguage is settable, independent of outputLanguage not existing at all', async () => {
    const p = page();
    const creating = p.window.Proofreader.create({ correctionExplanationLanguage: 'es' });
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    expect(req.payload.correctionExplanationLanguage).toBe('es');
    expect(req.payload.outputLanguage).toBeUndefined();
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    const instance = await creating;
    expect(instance.correctionExplanationLanguage).toBe('es');
  });

  it('create() rejects a malformed correctionExplanationLanguage with a RangeError, and sends nothing', async () => {
    const p = page();
    const callsBefore = p.window.postMessage.mock.calls.length;
    let error;
    await p.window.Proofreader.create({ correctionExplanationLanguage: 'not a tag!!' }).catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('RangeError');
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it("outputLanguage isn't a declared member of Proofreader's create() options, so create() neither throws nor sends it, and the instance exposes no such attribute — translating the input would make the diff-derived corrections nonsense", async () => {
    const p = page();
    const creating = p.window.Proofreader.create({ outputLanguage: 'fr' });
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    expect(req.payload.outputLanguage).toBeUndefined();
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    const instance = await creating;
    expect('outputLanguage' in instance).toBe(false);
  });

  it('create() throws NotSupportedError when includeCorrectionTypes is true', async () => {
    const { window } = page();
    await expect(window.Proofreader.create({ includeCorrectionTypes: true })).rejects.toMatchObject({ name: 'NotSupportedError' });
  });

  it('create() throws NotSupportedError when includeCorrectionExplanations is true', async () => {
    const { window } = page();
    await expect(window.Proofreader.create({ includeCorrectionExplanations: true })).rejects.toMatchObject({ name: 'NotSupportedError' });
  });

  it('availability() reports "unavailable" for the same options, without a round trip', async () => {
    const p = page();
    const callsBefore = p.window.postMessage.mock.calls.length;
    await expect(p.window.Proofreader.availability({ includeCorrectionTypes: true })).resolves.toBe('unavailable');
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('proofread() returns the background\'s correctedInput/corrections object as-is', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Proofreader);
    const proofreading = instance.proofread('The cat sot.');
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req.payload).toEqual({ api: 'proofreader', instanceId: 'wa-1', input: 'The cat sot.', context: undefined });
    const result = { correctedInput: 'The cat sat.', corrections: [{ startIndex: 8, endIndex: 11, correction: 'sat' }] };
    p.deliver({ response: { id: req.id, ok: true, result } });
    await expect(proofreading).resolves.toEqual(result);
  });

  it('proofread() rejects an already-aborted signal without sending a request', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Proofreader);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const controller = new AbortController();
    const reason = new Error('aborted before the call');
    controller.abort(reason);
    await expect(instance.proofread('text', { signal: controller.signal })).rejects.toBe(reason);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('aborting proofread()\'s own signal mid-call rejects it', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Proofreader);
    const controller = new AbortController();
    const proofreading = instance.proofread('text', { signal: controller.signal });
    await tick();
    const reason = new DOMException('cancelled', 'AbortError');
    controller.abort(reason);
    await expect(proofreading).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('proofread(input, null) sends the request rather than throwing', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Proofreader);
    const proofreading = instance.proofread('text', null);
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req).toBeTruthy();
    const result = { correctedInput: 'text', corrections: [] };
    p.deliver({ response: { id: req.id, ok: true, result } });
    await expect(proofreading).resolves.toEqual(result);
  });
});

// WebIDL converts `null` (not just an omitted argument) to an empty
// dictionary for `optional dictionary = {}` — a page that explicitly
// passes `null` must get the same behaviour as passing nothing at all,
// not a TypeError from a parameter default that only fires on
// `undefined`. Exercised once per entry point shared across all four
// classes (create/availability/the per-call options), using Summarizer as
// the representative instance — the underlying normalization
// (`options ?? {}`) is the same shared code for all four (injected.ts's
// waAvailability/waCreate/waRun/waRunStreaming/waMeasureInputUsage), and
// proofread(input, null) above already covers Proofreader's own
// non-shared wrapper around waRun.
describe('a null options argument is treated as {}, not a TypeError, across all four classes', () => {
  it('availability(null) behaves like availability(): it reaches the real round trip rather than being forced unavailable', async () => {
    const p = page();
    const checking = p.window.Summarizer.availability(null);
    await tick();
    const req = p.lastRequest('writingAssistance.availability');
    expect(req).toBeTruthy();
    p.deliver({ response: { id: req.id, ok: true, result: 'available' } });
    await expect(checking).resolves.toBe('available');
  });

  it('create(null) behaves like create() rather than throwing', async () => {
    const p = page();
    const creating = p.window.Summarizer.create(null);
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    expect(req).toBeTruthy();
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    await expect(creating).resolves.toBeTruthy();
  });

  it('summarize(input, null) sends the request rather than throwing', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    const summarizing = instance.summarize('x', null);
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req).toBeTruthy();
    p.deliver({ response: { id: req.id, ok: true, result: 'a summary' } });
    await expect(summarizing).resolves.toBe('a summary');
  });

  it('summarizeStreaming(input, null) streams rather than throwing', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    const reader = instance.summarizeStreaming('x', null).getReader();
    const first = reader.read();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'hi' } } });
    expect(await first).toEqual({ done: false, value: 'hi' });
  });

  it('measureInputUsage(input, null) estimates usage rather than throwing', async () => {
    const p = page();
    const instance = await mkInstance(p, p.window.Summarizer);
    await expect(instance.measureInputUsage('x', null)).resolves.toBeGreaterThan(0);
  });
});

describe('native globals: deferral and the Chrome override marker', () => {
  it('a native Summarizer with no override marker is left exactly as the page set it', () => {
    const native = { create: () => {} };
    const { window } = page({ natives: { Summarizer: native } });
    expect(window.Summarizer).toBe(native);
  });

  it("a native Proofreader with the override marker set is replaced by Harbor's own", () => {
    const native = { create: () => {} };
    const { window } = page({ natives: { Proofreader: native }, marker: true });
    expect(window.Proofreader).not.toBe(native);
    expect(window.Proofreader).toBeTypeOf('function');
  });

  it('the marker is removed before any page script could see it, and still applies to a global with no native implementation', () => {
    const { window } = page({ marker: true });
    expect(OVERRIDE_MARKER in window).toBe(false);
    expect(window.Writer).toBeTypeOf('function');
  });

  it('a native Writer and a native Rewriter are each decided independently of LanguageModel', () => {
    const nativeWriter = { create: () => {} };
    const { window } = page({ natives: { Writer: nativeWriter } }); // no marker, no native LanguageModel
    expect(window.Writer).toBe(nativeWriter);
    expect(window.LanguageModel).toBeTypeOf('function'); // unaffected
    expect(window.Rewriter).toBeTypeOf('function'); // unaffected, no native present
  });
});
