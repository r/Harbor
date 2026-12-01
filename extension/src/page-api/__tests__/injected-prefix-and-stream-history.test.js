/**
 * Regression coverage at the real page boundary (the real injected.ts,
 * run in a VM, the way injected-stream-errors.test.js does): a prefix
 * message's effect on later calls, a failed responseConstraint JSON
 * check, and history staying put across every way a stream can end
 * early. One probe-only addition to the loaded source: a `__probeHistory`
 * getter exposing `#history`, since every claim here is about what ends
 * up in that private field.
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

let source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
const hook = '  get contextWindow(): number {';
if (!source.includes(hook)) throw new Error('hook anchor not found in injected.ts — did its contextWindow getter move or get renamed?');
source = source.replace(hook, '  get __probeHistory() { return JSON.parse(JSON.stringify(this.#history)); }\n' + hook);
const script = transformSync(source, { loader: 'ts', format: 'iife' }).code;
const CHANNEL = 'harbor_page_api';

function page() {
  const listeners = [];
  const window = {
    addEventListener: vi.fn((type, l) => { if (type === 'message') listeners.push(l); }),
    dispatchEvent: vi.fn(),
    postMessage: vi.fn(),
  };
  runInNewContext(script, {
    window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn(), log: vi.fn() },
    document: { readyState: 'complete', querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    setTimeout, clearTimeout, MessageChannel, Map, Set, Date, Math,
    EventTarget, Event, DOMException, ReadableStream, AbortController,
  });
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  // The content script's readiness ping, so injected.ts flushes any
  // request it queued while waiting for it.
  deliver({ contentScriptReady: true });
  const lastRequest = (type) => window.postMessage.mock.calls.map(([m]) => m.request).filter((r) => r?.type === type).at(-1);
  return { window, deliver, lastRequest };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function mkSession(p, opts) {
  const creating = p.window.LanguageModel.create(opts);
  await tick();
  p.deliver({ response: { id: p.lastRequest('languageModel.create').id, ok: true, result: { sessionId: 'session-1', samplingMode: 'balanced' } } });
  return creating;
}

async function answerPrompt(p, text) {
  await tick();
  p.deliver({ response: { id: p.lastRequest('languageModel.prompt').id, ok: true, result: text } });
}

describe('a prefix message', () => {
  it("doesn't break the next, ordinary prompt() call", async () => {
    const p = page();
    const session = await mkSession(p);
    const first = session.prompt([{ role: 'user', content: 'Q' }, { role: 'assistant', content: 'PRE', prefix: true }]);
    await answerPrompt(p, '-FILL');
    await expect(first).resolves.toBe('-FILL');
    expect(session.__probeHistory.at(-1)).toEqual({ role: 'assistant', content: 'PRE-FILL' });

    const second = session.prompt('next message');
    await answerPrompt(p, 'second reply');
    await expect(second).resolves.toBe('second reply');
  });

  it('is a SyntaxError in append() input, even as the only message', async () => {
    const p = page();
    const session = await mkSession(p);
    let error;
    try { await session.append([{ role: 'assistant', content: 'a', prefix: true }]); } catch (e) { error = e; }
    expect(error?.constructor?.name).toBe('DOMException');
    expect(error?.name).toBe('SyntaxError');
  });

  it('is a SyntaxError in initialPrompts, even as the only message', async () => {
    const p = page();
    let error;
    try { await p.window.LanguageModel.create({ initialPrompts: [{ role: 'assistant', content: 'a', prefix: true }] }); } catch (e) { error = e; }
    expect(error?.constructor?.name).toBe('DOMException');
    expect(error?.name).toBe('SyntaxError');
  });
});

describe('a failed responseConstraint JSON check', () => {
  it("adds nothing to history or contextUsage, on prompt()", async () => {
    const p = page();
    const session = await mkSession(p);
    const before = session.contextUsage;
    const historyBefore = session.__probeHistory.length;
    const prompting = session.prompt('x', { responseConstraint: { type: 'object' } });
    await answerPrompt(p, 'not json');
    await expect(prompting).rejects.toThrow();
    expect(session.contextUsage).toBe(before);
    expect(session.__probeHistory.length).toBe(historyBefore);
  });

  it('adds nothing to history or contextUsage, on promptStreaming()', async () => {
    const p = page();
    const session = await mkSession(p);
    const before = session.contextUsage;
    const historyBefore = session.__probeHistory.length;
    const iterator = session.promptStreaming('x', { responseConstraint: { type: 'object' } })[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = p.lastRequest('languageModel.promptStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'not json' } } });
    await first;
    const second = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    let error;
    try { await second; } catch (e) { error = e; }
    expect(error?.name).toBe('SyntaxError');
    expect(session.contextUsage).toBe(before);
    expect(session.__probeHistory.length).toBe(historyBefore);
  });
});

describe('a responseConstraint JSON check with a prefix', () => {
  it("validates the whole response — prefix plus continuation — not just the continuation, on prompt()", async () => {
    const p = page();
    const session = await mkSession(p);
    // '{"k":' alone isn't valid JSON, and neither is '1}' alone — only
    // the two together are. The page still gets back just the
    // continuation, '1}'.
    const prompting = session.prompt([{ role: 'user', content: 'Q' }, { role: 'assistant', content: '{"k":', prefix: true }], { responseConstraint: { type: 'object' } });
    await answerPrompt(p, '1}');
    await expect(prompting).resolves.toBe('1}');
    expect(session.__probeHistory.at(-1)).toEqual({ role: 'assistant', content: '{"k":1}' });
  });

  it('validates the whole response on promptStreaming() too', async () => {
    const p = page();
    const session = await mkSession(p);
    const iterator = session.promptStreaming([{ role: 'user', content: 'Q' }, { role: 'assistant', content: '{"k":', prefix: true }], { responseConstraint: { type: 'object' } })[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = p.lastRequest('languageModel.promptStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: '1}' } } });
    await first;
    const second = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    await expect(second).resolves.toEqual({ value: undefined, done: true });
    expect(session.__probeHistory.at(-1)).toEqual({ role: 'assistant', content: '{"k":1}' });
  });
});

describe('history stays put when a stream ends early', () => {
  async function run(how) {
    const p = page();
    const session = await mkSession(p);
    const seed = session.prompt('seed');
    await answerPrompt(p, 'ok');
    await seed;
    const before = session.contextUsage;
    const historyBefore = session.__probeHistory.length;

    const ac = new AbortController();
    const reader = session.promptStreaming('go', { signal: ac.signal }).getReader();
    const first = reader.read();
    await tick();
    const id = p.lastRequest('languageModel.promptStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'partial' } } });
    await first;
    const second = reader.read();
    await tick();

    if (how === 'abort') ac.abort(new DOMException('mine', 'AbortError'));
    if (how === 'destroy') session.destroy();
    if (how === 'cancel') await reader.cancel();

    await second.catch(() => {});
    await tick();
    await tick();
    return { before, historyBefore, after: session.contextUsage, historyAfter: session.__probeHistory.length };
  }

  it('stays unchanged after an AbortSignal fires mid-stream', async () => {
    const { before, after, historyBefore, historyAfter } = await run('abort');
    expect(after).toBe(before);
    expect(historyAfter).toBe(historyBefore);
  });

  it('stays unchanged after destroy() fires mid-stream', async () => {
    const { before, after, historyBefore, historyAfter } = await run('destroy');
    expect(after).toBe(before);
    expect(historyAfter).toBe(historyBefore);
  });

  it("stays unchanged after the reader's own cancel() fires mid-stream", async () => {
    const { before, after, historyBefore, historyAfter } = await run('cancel');
    expect(after).toBe(before);
    expect(historyAfter).toBe(historyBefore);
  });

  it('stays unchanged even when a genuine "done" was already queued the instant an abort fires (the same-task race)', async () => {
    const p = page();
    const session = await mkSession(p);
    const seed = session.prompt('seed');
    await answerPrompt(p, 'ok');
    await seed;
    const before = session.contextUsage;
    const historyBefore = session.__probeHistory.length;

    const ac = new AbortController();
    const reader = session.promptStreaming('go', { signal: ac.signal }).getReader();
    const first = reader.read();
    await tick();
    const id = p.lastRequest('languageModel.promptStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'whole' } } });
    await first;
    const second = reader.read();
    await tick();
    // The 'done' event lands (and is queued, since pull() isn't awaiting
    // yet), then the abort fires before pull() ever resumes to process it.
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    ac.abort(new DOMException('mine', 'AbortError'));
    await second.catch(() => {});
    await tick();
    await tick();
    expect(session.contextUsage).toBe(before);
    expect(session.__probeHistory.length).toBe(historyBefore);
  });
});
