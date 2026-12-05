/**
 * `globalThis.Translator`/`LanguageDetector` driven through the real
 * injected.ts in a VM, the same way injected-writing-assistance.test.js
 * drives Summarizer/Writer/Rewriter/Proofreader.
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
const script = transformSync(source, { loader: 'ts', format: 'iife' }).code;
const CHANNEL = 'harbor_page_api';

function page(opts = {}) {
  const listeners = [];
  const window = {
    addEventListener: vi.fn((type, l) => { if (type === 'message') listeners.push(l); }),
    dispatchEvent: vi.fn(),
    postMessage: vi.fn(),
  };
  for (const [name, value] of Object.entries(opts.natives ?? {})) window[name] = value;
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

async function mkTranslator(p, options = { sourceLanguage: 'en', targetLanguage: 'fr' }) {
  const { deliver, lastRequest } = p;
  const creating = p.window.Translator.create(options);
  await tick();
  deliver({ response: { id: lastRequest('writingAssistance.create').id, ok: true, result: { sessionId: 'wa-1' } } });
  return creating;
}

async function mkDetector(p, options) {
  const { deliver, lastRequest } = p;
  const creating = p.window.LanguageDetector.create(options);
  await tick();
  deliver({ response: { id: lastRequest('writingAssistance.create').id, ok: true, result: { sessionId: 'wa-1' } } });
  return creating;
}

describe('globals are registered', () => {
  it('Translator and LanguageDetector are functions extending EventTarget', () => {
    const { window } = page();
    for (const name of ['Translator', 'LanguageDetector']) {
      expect(typeof window[name]).toBe('function');
      expect(window[name].prototype instanceof EventTarget).toBe(true);
    }
  });

  it('each has exactly availability and create as static members', () => {
    const { window } = page();
    for (const name of ['Translator', 'LanguageDetector']) {
      const statics = Object.getOwnPropertyNames(window[name]).filter((k) => !['length', 'name', 'prototype'].includes(k));
      expect(statics.sort()).toEqual(['availability', 'create']);
    }
  });

  it('throws on direct construction for both', () => {
    const { window } = page();
    for (const name of ['Translator', 'LanguageDetector']) {
      let error;
      try { new window[name](); } catch (e) { error = e; }
      expect(error?.constructor?.name).toBe('TypeError');
    }
  });
});

describe('Translator IDL surface', () => {
  it('has exactly the IDL-declared instance members', () => {
    const { window } = page();
    const proto = Object.getOwnPropertyNames(window.Translator.prototype).filter((k) => k !== 'constructor');
    expect(proto.sort()).toEqual([
      'destroy', 'inputQuota', 'measureInputUsage', 'sourceLanguage', 'targetLanguage', 'translate', 'translateStreaming',
    ].sort());
  });

  it('read-only attributes are getter-only', () => {
    const { window } = page();
    for (const key of ['sourceLanguage', 'targetLanguage', 'inputQuota']) {
      const d = Object.getOwnPropertyDescriptor(window.Translator.prototype, key);
      expect(typeof d.get).toBe('function');
      expect(d.set).toBeUndefined();
    }
  });

  it('inputQuota is Infinity', async () => {
    const p = page();
    const instance = await mkTranslator(p);
    expect(instance.inputQuota).toBe(Infinity);
  });

  it('sourceLanguage/targetLanguage return the page\'s original inputs, uncanonicalized', async () => {
    // 'en-US'/'fr' are already canonical, so a version of this test using
    // them would pass whether the getter returned the original input or
    // Intl's own canonicalized form — it couldn't tell the two apart.
    // 'EN-us' canonicalizes to 'en-US', and 'iw' (deprecated) canonicalizes
    // to 'he' — both distinguish the two.
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'EN-us', targetLanguage: 'iw' });
    expect(instance.sourceLanguage).toBe('EN-us');
    expect(instance.targetLanguage).toBe('iw');
  });

  it('create() throws TypeError when sourceLanguage is missing, and sends nothing', async () => {
    const { window } = page();
    const callsBefore = window.postMessage.mock.calls.length;
    let error;
    await window.Translator.create({ targetLanguage: 'fr' }).catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('TypeError');
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('create() throws TypeError when targetLanguage is missing, and sends nothing', async () => {
    const { window } = page();
    const callsBefore = window.postMessage.mock.calls.length;
    let error;
    await window.Translator.create({ sourceLanguage: 'en' }).catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('TypeError');
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('create() throws TypeError when both are missing entirely', async () => {
    const { window } = page();
    let error;
    await window.Translator.create().catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('TypeError');
  });

  it('create() throws RangeError for a malformed sourceLanguage, and sends nothing', async () => {
    const { window } = page();
    const callsBefore = window.postMessage.mock.calls.length;
    let error;
    await window.Translator.create({ sourceLanguage: 'not a tag!!', targetLanguage: 'fr' }).catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('RangeError');
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('create() throws RangeError for a malformed targetLanguage, and sends nothing', async () => {
    const { window } = page();
    const callsBefore = window.postMessage.mock.calls.length;
    let error;
    await window.Translator.create({ sourceLanguage: 'en', targetLanguage: 'not a tag!!' }).catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('RangeError');
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('create() sends sourceLanguage/targetLanguage to the background for a non-identity pair', async () => {
    const p = page();
    const creating = p.window.Translator.create({ sourceLanguage: 'en', targetLanguage: 'fr' });
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    expect(req.payload).toMatchObject({ api: 'translator', sourceLanguage: 'en', targetLanguage: 'fr' });
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    await creating;
  });

  it('measureInputUsage() estimates usage without a round trip', async () => {
    const p = page();
    const instance = await mkTranslator(p);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const usage = await instance.measureInputUsage('abcd');
    expect(usage).toBeGreaterThan(0);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });
});

describe('Translator.availability()', () => {
  it('reports "unavailable" without a round trip when sourceLanguage/targetLanguage are missing', async () => {
    const { window } = page();
    const callsBefore = window.postMessage.mock.calls.length;
    await expect(window.Translator.availability({ sourceLanguage: 'en' })).resolves.toBe('unavailable');
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('reports "unavailable" without a round trip for a malformed tag', async () => {
    const { window } = page();
    const callsBefore = window.postMessage.mock.calls.length;
    await expect(window.Translator.availability({ sourceLanguage: 'not a tag!!', targetLanguage: 'fr' })).resolves.toBe('unavailable');
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('asks the background for an identity arc too, so Text Generation still gates it', async () => {
    // An identity arc used to answer locally, with no round trip at all —
    // which meant it reported "available" even with Text Generation off.
    // It's the background's call now (see writing-assistance-handlers.test.ts
    // and -real-dispatch.test.ts for that check); this only confirms the
    // page always asks.
    const p = page();
    const checking = p.window.Translator.availability({ sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
    await tick();
    const req = p.lastRequest('writingAssistance.availability');
    expect(req).toBeTruthy();
    expect(req.payload).toMatchObject({ api: 'translator', sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
    p.deliver({ response: { id: req.id, ok: true, result: 'available' } });
    await expect(checking).resolves.toBe('available');
  });

  it('a non-identity pair reaches the real round trip', async () => {
    const p = page();
    const checking = p.window.Translator.availability({ sourceLanguage: 'en', targetLanguage: 'fr' });
    await tick();
    const req = p.lastRequest('writingAssistance.availability');
    expect(req).toBeTruthy();
    p.deliver({ response: { id: req.id, ok: true, result: 'available' } });
    await expect(checking).resolves.toBe('available');
  });
});

describe('Translator.prototype.translate()/translateStreaming(): identity and empty-input short circuits', () => {
  it('translate() of an identity arc still asks the background, which answers with the input unchanged', async () => {
    // This used to short-circuit on the page side, with no request at all
    // — which skipped the live model:prompt re-check and the Text
    // Generation flag along with the model call. Now it's an ordinary
    // writingAssistance.run request; the background decides to skip the
    // model call (writing-assistance-handlers.test.ts covers that this
    // still runs the checks first).
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
    const translating = instance.translate('hello there');
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req.payload).toMatchObject({ api: 'translator', instanceId: 'wa-1', input: 'hello there' });
    p.deliver({ response: { id: req.id, ok: true, result: 'hello there' } });
    await expect(translating).resolves.toBe('hello there');
  });

  it('translate() of empty/whitespace-only input still asks the background, which answers with the input unchanged', async () => {
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'en', targetLanguage: 'fr' });
    const translatingBlank = instance.translate('   ');
    await tick();
    const blankReq = p.lastRequest('writingAssistance.run');
    expect(blankReq.payload).toMatchObject({ api: 'translator', input: '   ' });
    p.deliver({ response: { id: blankReq.id, ok: true, result: '   ' } });
    await expect(translatingBlank).resolves.toBe('   ');

    const translatingEmpty = instance.translate('');
    await tick();
    const emptyReq = p.lastRequest('writingAssistance.run');
    expect(emptyReq.payload).toMatchObject({ api: 'translator', input: '' });
    p.deliver({ response: { id: emptyReq.id, ok: true, result: '' } });
    await expect(translatingEmpty).resolves.toBe('');
  });

  it('translate() of a non-identity, non-empty input sends a request and returns the background\'s answer', async () => {
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'en', targetLanguage: 'fr' });
    const translating = instance.translate('hello');
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req.payload).toMatchObject({ api: 'translator', instanceId: 'wa-1', input: 'hello' });
    p.deliver({ response: { id: req.id, ok: true, result: 'bonjour' } });
    await expect(translating).resolves.toBe('bonjour');
  });

  it('translateStreaming() of an identity arc still asks the background, which streams the input back as a single chunk', async () => {
    // See the translate() test above for why this now goes through a real
    // writingAssistance.runStreaming request.
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
    const reader = instance.translateStreaming('colour check').getReader();
    const reading = reader.read();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'colour check' } } });
    expect(await reading).toEqual({ done: false, value: 'colour check' });
    const draining = reader.read();
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await draining).toEqual({ done: true, value: undefined });
  });

  it('translateStreaming() of empty input still asks the background, which closes the stream with no chunks', async () => {
    // The background skips the token event entirely for an empty-string
    // short circuit (background.ts), rather than sending one with an
    // empty token: injected.ts's own stream relay (waRunStreaming's
    // pull()) treats a falsy token the same as no token at all and never
    // re-pulls on its own, so a lone empty-string token would leave this
    // stream open forever, never reaching 'done'. Zero chunks concatenate
    // to the same "" a single empty chunk would.
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'en', targetLanguage: 'fr' });
    const reader = instance.translateStreaming('').getReader();
    const reading = reader.read();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await reading).toEqual({ done: true, value: undefined });
  });

  it('translateStreaming() of a non-identity, non-empty input streams real tokens', async () => {
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'en', targetLanguage: 'fr' });
    const iterator = instance.translateStreaming('hello')[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'bon' } } });
    expect(await first).toEqual({ done: false, value: 'bon' });
    const second = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await second).toEqual({ done: true, value: undefined });
  });

  describe('translateStreaming(): pull() keeps reading past an empty token', () => {
    // An agent backend can forward an empty-string token mid-run — this
    // is about a real token the model/agent sends, not the identity/
    // empty-input short circuit above. pull() used to return without
    // enqueueing or closing for one, and a pull() that does neither is
    // never called again on its own, so the stream would stall forever.
    it("['a', ''] then done: the empty token never blocks reaching done", async () => {
      const p = page();
      const instance = await mkTranslator(p, { sourceLanguage: 'en', targetLanguage: 'fr' });
      const iterator = instance.translateStreaming('hello')[Symbol.asyncIterator]();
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
      const instance = await mkTranslator(p, { sourceLanguage: 'en', targetLanguage: 'fr' });
      const iterator = instance.translateStreaming('hello')[Symbol.asyncIterator]();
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
      const instance = await mkTranslator(p, { sourceLanguage: 'en', targetLanguage: 'fr' });
      const iterator = instance.translateStreaming('hello')[Symbol.asyncIterator]();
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

  it('a destroyed instance throws on translate(), even for an identity arc', async () => {
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
    instance.destroy();
    await expect(instance.translate('x')).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('an already-aborted signal rejects translate(), even for an identity arc, without sending a request', async () => {
    const p = page();
    const instance = await mkTranslator(p, { sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
    const callsBefore = p.window.postMessage.mock.calls.length;
    const controller = new AbortController();
    const reason = new Error('gave up before translating');
    controller.abort(reason);
    await expect(instance.translate('x', { signal: controller.signal })).rejects.toBe(reason);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });
});

describe('Translator: signal on translate()/translateStreaming()/measureInputUsage(), and destroy()', () => {
  it('translate() rejects an already-aborted signal without sending a request', async () => {
    const p = page();
    const instance = await mkTranslator(p);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const controller = new AbortController();
    const reason = new Error('gave up before calling');
    controller.abort(reason);
    await expect(instance.translate('x', { signal: controller.signal })).rejects.toBe(reason);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('translate() aborting mid-call rejects it', async () => {
    const p = page();
    const instance = await mkTranslator(p);
    const controller = new AbortController();
    const translating = instance.translate('x', { signal: controller.signal });
    await tick();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(translating).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('translateStreaming() aborting mid-stream rejects the next read', async () => {
    const p = page();
    const instance = await mkTranslator(p);
    const controller = new AbortController();
    const reader = instance.translateStreaming('x', { signal: controller.signal }).getReader();
    const reading = reader.read();
    await tick();
    const id = p.lastRequest('writingAssistance.runStreaming').id;
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    // The background needs this to actually stop the agent/model: without
    // it, the page gives up locally but the backend keeps running.
    expect(p.window.postMessage.mock.calls.map(([m]) => m)).toContainEqual(
      expect.objectContaining({ abort: { id } }),
    );
  });

  it('destroy() aborts an in-flight translate(), and any later call, with AbortError', async () => {
    const p = page();
    const instance = await mkTranslator(p);
    const translating = instance.translate('x');
    await tick();
    instance.destroy();
    await expect(translating).rejects.toMatchObject({ name: 'AbortError' });
    await expect(instance.translate('y')).rejects.toThrow(/AbortError|destroyed/);
  });

  it('create() calls monitor with an EventTarget, synchronously available before create() resolves', async () => {
    const p = page();
    let monitorTarget;
    const creating = p.window.Translator.create({ sourceLanguage: 'en', targetLanguage: 'fr', monitor: (m) => { monitorTarget = m; } });
    await tick();
    expect(monitorTarget).toBeInstanceOf(p.window.EventTarget ?? EventTarget);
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
    await expect(window.Translator.create({ sourceLanguage: 'en', targetLanguage: 'fr', signal: controller.signal })).rejects.toBe(reason);
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('aborting create()\'s own signal mid-call rejects it', async () => {
    const { window } = page();
    const controller = new AbortController();
    const creating = window.Translator.create({ sourceLanguage: 'en', targetLanguage: 'fr', signal: controller.signal });
    await tick();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(creating).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('LanguageDetector IDL surface', () => {
  it('has exactly the IDL-declared instance members', () => {
    const { window } = page();
    const proto = Object.getOwnPropertyNames(window.LanguageDetector.prototype).filter((k) => k !== 'constructor');
    expect(proto.sort()).toEqual([
      'destroy', 'detect', 'expectedInputLanguages', 'inputQuota', 'measureInputUsage',
    ].sort());
  });

  it('has no streaming form', () => {
    const { window } = page();
    expect('detectStreaming' in window.LanguageDetector.prototype).toBe(false);
  });

  it('read-only attributes are getter-only', () => {
    const { window } = page();
    for (const key of ['expectedInputLanguages', 'inputQuota']) {
      const d = Object.getOwnPropertyDescriptor(window.LanguageDetector.prototype, key);
      expect(typeof d.get).toBe('function');
      expect(d.set).toBeUndefined();
    }
  });

  it('inputQuota is Infinity', async () => {
    const p = page();
    const instance = await mkDetector(p);
    expect(instance.inputQuota).toBe(Infinity);
  });

  it('expectedInputLanguages is null when never set', async () => {
    const p = page();
    const instance = await mkDetector(p);
    expect(instance.expectedInputLanguages).toBeNull();
  });

  it('expectedInputLanguages is a frozen array of tags when set', async () => {
    const p = page();
    const instance = await mkDetector(p, { expectedInputLanguages: ['en', 'fr'] });
    expect([...instance.expectedInputLanguages]).toEqual(['en', 'fr']);
    expect(Object.isFrozen(instance.expectedInputLanguages)).toBe(true);
  });

  it('create() rejects a malformed expectedInputLanguages tag with a RangeError, and sends nothing', async () => {
    const { window } = page();
    const callsBefore = window.postMessage.mock.calls.length;
    let error;
    await window.LanguageDetector.create({ expectedInputLanguages: ['not a tag!!'] }).catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('RangeError');
    expect(window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('availability() reports "unavailable" for a bad option, never throwing', async () => {
    const { window } = page();
    await expect(window.LanguageDetector.availability({ expectedInputLanguages: ['not a tag!!'] })).resolves.toBe('unavailable');
  });

  it('measureInputUsage() estimates usage without a round trip', async () => {
    const p = page();
    const instance = await mkDetector(p);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const usage = await instance.measureInputUsage('abcd');
    expect(usage).toBeGreaterThan(0);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });
});

describe('LanguageDetector.prototype.detect()', () => {
  it('detect() of empty/whitespace-only input still asks the background, which answers [{ detectedLanguage: "und", confidence: 1 }]', async () => {
    // Extended from Translator's own fix, to match: this used to
    // short-circuit locally too, bypassing the live model:prompt re-check
    // and the Text Generation flag. Now it's an ordinary
    // writingAssistance.run request; the background decides to skip the
    // model call (writing-assistance-handlers.test.ts covers that this
    // still runs the checks first).
    const p = page();
    const instance = await mkDetector(p);
    const detectingBlank = instance.detect('   ');
    await tick();
    const blankReq = p.lastRequest('writingAssistance.run');
    expect(blankReq.payload).toMatchObject({ api: 'languageDetector', input: '   ' });
    p.deliver({ response: { id: blankReq.id, ok: true, result: [{ detectedLanguage: 'und', confidence: 1 }] } });
    await expect(detectingBlank).resolves.toEqual([{ detectedLanguage: 'und', confidence: 1 }]);

    const detectingEmpty = instance.detect('');
    await tick();
    const emptyReq = p.lastRequest('writingAssistance.run');
    expect(emptyReq.payload).toMatchObject({ api: 'languageDetector', input: '' });
    p.deliver({ response: { id: emptyReq.id, ok: true, result: [{ detectedLanguage: 'und', confidence: 1 }] } });
    await expect(detectingEmpty).resolves.toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
  });

  it('detect() of non-empty input sends a request and returns the background\'s parsed array', async () => {
    const p = page();
    const instance = await mkDetector(p);
    const detecting = instance.detect('Bonjour le monde');
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req.payload).toMatchObject({ api: 'languageDetector', instanceId: 'wa-1', input: 'Bonjour le monde' });
    const result = [{ detectedLanguage: 'fr', confidence: 0.9 }, { detectedLanguage: 'und', confidence: 0.1 }];
    p.deliver({ response: { id: req.id, ok: true, result } });
    await expect(detecting).resolves.toEqual(result);
  });

  it('detect() rejects an already-aborted signal without sending a request', async () => {
    const p = page();
    const instance = await mkDetector(p);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const controller = new AbortController();
    const reason = new Error('gave up before detecting');
    controller.abort(reason);
    await expect(instance.detect('x', { signal: controller.signal })).rejects.toBe(reason);
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('aborting detect()\'s own signal mid-call rejects it', async () => {
    const p = page();
    const instance = await mkDetector(p);
    const controller = new AbortController();
    const detecting = instance.detect('x', { signal: controller.signal });
    await tick();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(detecting).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('destroy() aborts an in-flight detect(), and any later call, with AbortError', async () => {
    const p = page();
    const instance = await mkDetector(p);
    const detecting = instance.detect('x');
    await tick();
    instance.destroy();
    await expect(detecting).rejects.toMatchObject({ name: 'AbortError' });
    await expect(instance.detect('y')).rejects.toThrow(/AbortError|destroyed/);
  });
});

describe('a null options argument is treated as {}, not a TypeError', () => {
  it('Translator.create(null) throws TypeError for missing sourceLanguage/targetLanguage, not a crash on null', async () => {
    const { window } = page();
    let error;
    await window.Translator.create(null).catch((e) => { error = e; });
    expect(error?.constructor?.name).toBe('TypeError');
  });

  it('LanguageDetector.create(null) behaves like create() rather than throwing', async () => {
    const p = page();
    const creating = p.window.LanguageDetector.create(null);
    await tick();
    const req = p.lastRequest('writingAssistance.create');
    expect(req).toBeTruthy();
    p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'wa-1' } } });
    await expect(creating).resolves.toBeTruthy();
  });

  it('LanguageDetector.availability(null) reaches the real round trip rather than being forced unavailable', async () => {
    const p = page();
    const checking = p.window.LanguageDetector.availability(null);
    await tick();
    const req = p.lastRequest('writingAssistance.availability');
    expect(req).toBeTruthy();
    p.deliver({ response: { id: req.id, ok: true, result: 'available' } });
    await expect(checking).resolves.toBe('available');
  });

  it('detect(input, null) sends the request rather than throwing', async () => {
    const p = page();
    const instance = await mkDetector(p);
    const detecting = instance.detect('x', null);
    await tick();
    const req = p.lastRequest('writingAssistance.run');
    expect(req).toBeTruthy();
    p.deliver({ response: { id: req.id, ok: true, result: [{ detectedLanguage: 'und', confidence: 1 }] } });
    await expect(detecting).resolves.toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
  });

  it('measureInputUsage(input, null) estimates usage rather than throwing, for both classes', async () => {
    const p = page();
    const translator = await mkTranslator(p);
    await expect(translator.measureInputUsage('x', null)).resolves.toBeGreaterThan(0);
    const detector = await mkDetector(p);
    await expect(detector.measureInputUsage('x', null)).resolves.toBeGreaterThan(0);
  });
});
