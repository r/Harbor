/**
 * registerTool()'s own promise and executeTool()'s abort handling
 * (reject → callback-signal AbortError → toolcancel) must not depend on a
 * real `setTimeout` actually firing. A real browser throttles
 * `setTimeout(fn, 0)` once a tab is backgrounded or a window is occluded —
 * exactly the shape of an agent calling a tool on a tab that isn't in
 * front — which can hold these up far longer than a caller, or a
 * `document.modelContext` listener, is willing to wait.
 *
 * These tests freeze fake timers (`vi.useFakeTimers()`, never advanced) to
 * stand in for a real timer that's clamped far into the future: any code
 * path that still needs a real `setTimeout` to fire will never settle
 * within a bounded number of microtask ticks, below. They never call
 * `vi.advanceTimersByTime()` — the whole point is to prove nothing here
 * is waiting on fake (or real) timer advancement at all.
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
const script = transformSync(source, { loader: 'ts', format: 'iife' }).code;

// Captured before any test fakes timers: injected.ts's own `scheduleTask`
// must keep using the real `MessageChannel`, not whatever `setTimeout`
// `vi.useFakeTimers()` installs, so the sandbox below is always given this
// same, real reference.
const RealMessageChannel = globalThis.MessageChannel;
// Also captured before any test fakes timers: a `MessageChannel` delivery
// is a real macrotask, not a microtask — observing it (as opposed to a
// fake, frozen `setTimeout` that must never fire below) needs a real
// macrotask turn, not just a `Promise.resolve()` microtask loop. This lets
// this file's own polling yield one for real, regardless of whatever
// `vi.useFakeTimers()` has installed as `setTimeout` by the time it runs.
const realSetTimeout = globalThis.setTimeout;
function yieldRealMacrotask() {
  return new Promise((resolve) => { realSetTimeout(resolve, 0); });
}

function page({ origin = 'https://tale.example' } = {}) {
  const listeners = [];
  const window = {
    addEventListener: (type, l) => { if (type === 'message') listeners.push(l); },
    dispatchEvent: vi.fn(),
    postMessage: vi.fn(),
  };
  const navigator = {};
  class Document {
    readyState = 'complete';
    querySelector() { return null; }
    getElementById() { return null; }
    addEventListener() {}
    removeEventListener() {}
    get implementation() {
      return { createHTMLDocument: () => new Document() };
    }
  }
  const document = new Document();
  runInNewContext(script, {
    window, navigator, document, Document, crypto: webcrypto,
    console: { debug() {}, warn() {} },
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    DOMException, AbortController, AbortSignal,
    // setTimeout/clearTimeout are whatever vi.useFakeTimers() has installed
    // on globalThis by the time page() runs — the point of these tests.
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
    MessageChannel: RealMessageChannel,
    queueMicrotask, Map, Set, Date, Math,
    EventTarget, Event,
    URL, location: { origin },
  });
  listeners.forEach((l) => l({ source: window, data: { channel: 'harbor_page_api', contentScriptReady: true } }));
  return { window, mc: document.modelContext };
}

/** Resolves `true` once `promise` settles, or `false` after `ticks` microtask turns with no real (or advanced fake) timer involved. */
async function settlesWithinMicrotasks(promise, turns = 50) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < turns && !settled; i++) {
    // A `MessageChannel` delivery needs a real macrotask turn; several
    // microtask resolves drain whatever that turn's own reactions chain
    // into, same as the real event loop would between two tasks. Nothing
    // here ever advances fake time — a path still waiting on the sandbox's
    // own (frozen) `setTimeout` never settles no matter how many of these
    // run.
    await yieldRealMacrotask();
    for (let j = 0; j < 10 && !settled; j++) await Promise.resolve();
  }
  return settled;
}

describe('registerTool()/executeTool() do not depend on a real timer firing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('registerTool() resolves without a real timer ever advancing', async () => {
    const { mc } = page();
    const registerPromise = mc.registerTool({
      name: 'no_timer_tool',
      description: 'Resolution must not depend on setTimeout firing',
      execute: async () => 'ok',
    });
    expect(await settlesWithinMicrotasks(registerPromise)).toBe(true);
  });

  it('executeTool() abort rejects, aborts the callback signal, and fires toolcancel without a real timer ever advancing', async () => {
    const { mc } = page();
    const execController = new AbortController();
    let signalAborted = false;
    let toolCanceled = false;
    mc.addEventListener('toolcancel', (e) => {
      if (e.toolName === 'async_self_cancel_tool') toolCanceled = true;
    });

    const registerPromise = mc.registerTool({
      name: 'async_self_cancel_tool',
      description: 'Asynchronously aborts caller controller during execute()',
      execute: async (input, options) => {
        options.signal.addEventListener('abort', () => { signalAborted = true; });
        await Promise.resolve(); // a microtask hop, not a setTimeout — matches the WPT subtest's own shape without needing fake-timer advancement to reach it.
        execController.abort('async self-cancel');
        return new Promise(() => {});
      },
    });
    expect(await settlesWithinMicrotasks(registerPromise)).toBe(true);

    const [tool] = await mc.getTools();
    const executePromise = mc.executeTool(tool, {}, { signal: execController.signal });

    let rejection;
    executePromise.catch((e) => { rejection = e; });
    expect(await settlesWithinMicrotasks(executePromise)).toBe(true);
    expect(rejection).toBe('async self-cancel');

    // The callback signal's own AbortError and toolcancel are deferred one
    // step further than the rejection itself (see injected.ts's own
    // comment on `onAbort`) — give them the same microtask-only budget,
    // never a real timer tick.
    for (let i = 0; i < 50 && !(signalAborted && toolCanceled); i++) {
      await yieldRealMacrotask();
      for (let j = 0; j < 10 && !(signalAborted && toolCanceled); j++) await Promise.resolve();
    }
    expect(signalAborted).toBe(true);
    expect(toolCanceled).toBe(true);
  });
});
