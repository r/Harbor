/**
 * A refused stream must reach the page as a rejection with Harbor's error
 * code. If the error arrives while the page is already awaiting the next
 * token, the waiting promise has to settle, or the page hangs forever.
 *
 * Runs the real injected.ts in a VM, the way injected-flags.test.js does,
 * and plays Harbor's side of the page message channel.
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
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
    // `LanguageModel extends EventTarget`, evaluated when the class
    // declaration runs, regardless of whether a test ever touches it.
    EventTarget, Event, DOMException, ReadableStream, AbortController,
  });
  /** Deliver a message from Harbor's side of the channel. */
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  // The content script's readiness ping, so injected.ts flushes any
  // request it queued while waiting for it.
  deliver({ contentScriptReady: true });
  /** The id of the most recent request of `type` the page sent. */
  const lastRequestId = (type) =>
    window.postMessage.mock.calls.map(([m]) => m.request).filter((r) => r?.type === type).at(-1)?.id;
  return { window, deliver, lastRequestId };
}

const denied = { type: 'error', error: { code: 'ERR_PERMISSION_DENIED', message: 'Permission model:prompt required' } };

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Resolve to the outcome of `promise`, or 'pending' if it hasn't settled. */
async function settled(promise) {
  const pending = Symbol('pending');
  const result = await Promise.race([
    promise.then((value) => ({ value }), (error) => ({ error })),
    new Promise((r) => setTimeout(() => r(pending), 50)),
  ]);
  return result === pending ? 'pending' : result;
}

describe('a stream refused while the page awaits the next token', () => {
  it('rejects languageModel.promptStreaming with the permission error', async () => {
    const { window, deliver, lastRequestId } = page();
    const creating = window.LanguageModel.create();
    deliver({ response: { id: lastRequestId('languageModel.create'), ok: true, result: { sessionId: 'session-1', samplingMode: 'balanced' } } });
    const session = await creating;

    const iterator = session.promptStreaming('Hi')[Symbol.asyncIterator]();
    const next = iterator.next();
    deliver({ streamEvent: { id: lastRequestId('languageModel.promptStreaming'), event: denied, done: true } });

    const outcome = await settled(next);
    expect(outcome).not.toBe('pending');
    expect(outcome.error).toMatchObject({ name: 'NotAllowedError', message: 'Permission model:prompt required' });
  });

  it('ends agent.run with an error event carrying the permission error', async () => {
    const { window, deliver, lastRequestId } = page();
    const iterator = window.agent.run({ task: 'What time is it?' })[Symbol.asyncIterator]();
    const next = iterator.next();
    deliver({ streamEvent: { id: lastRequestId('agent.run'), event: denied, done: true } });

    const outcome = await settled(next);
    expect(outcome).not.toBe('pending');
    expect(outcome.value).toEqual({
      done: false,
      value: { type: 'error', error: { code: 'ERR_PERMISSION_DENIED', message: 'Permission model:prompt required' } },
    });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it('still delivers tokens that arrive while the page waits', async () => {
    const { window, deliver, lastRequestId } = page();
    const creating = window.LanguageModel.create();
    deliver({ response: { id: lastRequestId('languageModel.create'), ok: true, result: { sessionId: 'session-1', samplingMode: 'balanced' } } });
    const session = await creating;

    const iterator = session.promptStreaming('Hi')[Symbol.asyncIterator]();
    const next = iterator.next();
    const id = lastRequestId('languageModel.promptStreaming');
    deliver({ streamEvent: { id, event: { type: 'token', token: 'Hel' } } });
    expect(await next).toEqual({ done: false, value: 'Hel' });
    deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });
});

describe('promptStreaming(): pull() keeps reading past an empty token (coordinator review, 2026-12-04 — L1)', () => {
  // An agent backend can forward an empty-string token mid-run — this is
  // a real token the model/agent sends, not a short circuit. pull() used
  // to return without enqueueing or closing for one, and a pull() that
  // does neither is never called again on its own, so the stream would
  // stall forever.
  async function createdSession() {
    const { window, deliver, lastRequestId } = page();
    const creating = window.LanguageModel.create();
    deliver({ response: { id: lastRequestId('languageModel.create'), ok: true, result: { sessionId: 'session-1', samplingMode: 'balanced' } } });
    const session = await creating;
    return { session, deliver, lastRequestId };
  }

  it("['a', ''] then done: the empty token never blocks reaching done", async () => {
    const { session, deliver, lastRequestId } = await createdSession();
    const iterator = session.promptStreaming('Hi')[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = lastRequestId('languageModel.promptStreaming');
    deliver({ streamEvent: { id, event: { type: 'token', token: 'a' } } });
    expect(await first).toEqual({ done: false, value: 'a' });
    const second = iterator.next();
    deliver({ streamEvent: { id, event: { type: 'token', token: '' } } });
    await tick();
    deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await second).toEqual({ done: true, value: undefined });
  });

  it("['', ''] then done: an all-empty stream still reaches done", async () => {
    const { session, deliver, lastRequestId } = await createdSession();
    const iterator = session.promptStreaming('Hi')[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = lastRequestId('languageModel.promptStreaming');
    deliver({ streamEvent: { id, event: { type: 'token', token: '' } } });
    await tick();
    deliver({ streamEvent: { id, event: { type: 'token', token: '' } } });
    await tick();
    deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await first).toEqual({ done: true, value: undefined });
  });

  it("['a', '', 'b'] then done: an empty token in the middle doesn't drop 'b'", async () => {
    const { session, deliver, lastRequestId } = await createdSession();
    const iterator = session.promptStreaming('Hi')[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = lastRequestId('languageModel.promptStreaming');
    deliver({ streamEvent: { id, event: { type: 'token', token: 'a' } } });
    expect(await first).toEqual({ done: false, value: 'a' });
    const second = iterator.next();
    deliver({ streamEvent: { id, event: { type: 'token', token: '' } } });
    await tick();
    deliver({ streamEvent: { id, event: { type: 'token', token: 'b' } } });
    expect(await second).toEqual({ done: false, value: 'b' });
    const third = iterator.next();
    deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    expect(await third).toEqual({ done: true, value: undefined });
  });
});

describe("destroy() aborts a LanguageModel session's own work in flight", () => {
  async function createdSession() {
    const { window, deliver, lastRequestId } = page();
    const creating = window.LanguageModel.create();
    deliver({ response: { id: lastRequestId('languageModel.create'), ok: true, result: { sessionId: 'session-1', samplingMode: 'balanced' } } });
    const session = await creating;
    return { window, deliver, lastRequestId, session };
  }

  it('rejects a pending prompt() with an AbortError, the same reason a later call gets', async () => {
    const { session } = await createdSession();

    const pending = session.prompt('Hi'); // never answered — only destroy() settles it
    session.destroy();

    const outcome = await settled(pending);
    expect(outcome).not.toBe('pending');
    expect(outcome.error).toBeInstanceOf(DOMException);
    expect(outcome.error.name).toBe('AbortError');

    const later = await settled(session.prompt('Hi again'));
    expect(later.error).toBe(outcome.error); // destroy()'s reason, not a fresh one
  });

  it('errors a pending promptStreaming() with the same AbortError, ending the read loop', async () => {
    const { session } = await createdSession();

    const iterator = session.promptStreaming('Hi')[Symbol.asyncIterator](); // never answered
    const next = iterator.next();
    session.destroy();

    const outcome = await settled(next);
    expect(outcome).not.toBe('pending');
    expect(outcome.error).toBeInstanceOf(DOMException);
    expect(outcome.error.name).toBe('AbortError');
  });

  it("tells the background to stop a prompt() it's aborting, not just the page's own promise", async () => {
    const { session, window, lastRequestId } = await createdSession();

    const pending = session.prompt('Hi');
    const id = lastRequestId('languageModel.prompt');
    session.destroy();
    await settled(pending);

    const aborted = window.postMessage.mock.calls.map(([m]) => m.abort).filter(Boolean).map((a) => a.id);
    expect(aborted).toContain(id);
  });
});

describe('agent.run reports every failure as an error event', () => {
  const runEvent = (event) => ({ type: 'token', token: JSON.stringify(event) });

  it('when the run is refused before the page reads', async () => {
    const { window, deliver, lastRequestId } = page();
    const iterator = window.agent.run({ task: 'Hi' })[Symbol.asyncIterator]();
    deliver({ streamEvent: { id: lastRequestId('agent.run'), event: denied, done: true } });

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'error', error: { code: 'ERR_PERMISSION_DENIED', message: 'Permission model:prompt required' } },
    });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it('when the model fails partway through, after earlier events', async () => {
    const { window, deliver, lastRequestId } = page();
    const events = [];
    const running = (async () => {
      for await (const event of window.agent.run({ task: 'Hi' })) events.push(event);
    })();
    const id = lastRequestId('agent.run');
    deliver({ streamEvent: { id, event: runEvent({ type: 'thinking', content: 'Planning' }) } });
    deliver({ streamEvent: { id, event: { type: 'error', error: { code: 'ERR_MODEL_FAILED', message: 'LLM request failed: boom' } }, done: true } });
    await running;

    expect(events).toEqual([
      { type: 'thinking', content: 'Planning' },
      { type: 'error', error: { code: 'ERR_MODEL_FAILED', message: 'LLM request failed: boom' } },
    ]);
  });
});

// The docs tell a page to stop a run by calling return() on its iterator,
// for example from a Stop button. That has to end a next() the page is
// already waiting on, not only the next one, and tell Harbor to stop.
describe('stopping agent.run while the page awaits the next event', () => {
  it('return() ends the waiting next() at once and sends Harbor an abort', async () => {
    const { window, lastRequestId } = page();
    const run = window.agent.run({ task: 'What time is it?' })[Symbol.asyncIterator]();
    const next = run.next();
    const id = lastRequestId('agent.run');

    await run.return();

    expect(await settled(next)).toEqual({ value: { done: true, value: undefined } });
    const aborted = window.postMessage.mock.calls.map(([m]) => m.abort).filter(Boolean).map((a) => a.id);
    expect(aborted).toEqual([id]);
    expect(await run.next()).toEqual({ done: true, value: undefined });
  });
});
