/**
 * `agent-ready` has to actually reach a listener a page adds in its own
 * first `<head>` script. That script runs synchronously during parsing,
 * before anything later in the page, including the content script's own
 * flags delivery (an async round trip to chrome.storage) in most loads.
 * Firing `agent-ready` at registration (document_start) would be posted
 * before that listener exists — lost, the same way a `window.postMessage`
 * nothing is listening for is lost — and would carry only this script's
 * module-load defaults, not the person's real settings, even if it were
 * heard.
 *
 * The fix: the first `agent-ready` waits for both the real flags to have
 * arrived and the document to have finished parsing (`readyState !==
 * 'loading'`, else `DOMContentLoaded`) — by which point every classic
 * script in `<head>` and `<body>` has already run and had its chance to
 * add a listener. Every later firing (a flag change) has neither
 * condition, since both already held once.
 *
 * Runs the real injected.ts in a VM, with a `window`/`document` that
 * actually dispatch to listeners (unlike the mocked `dispatchEvent` other
 * injected.ts tests use, which can't observe this at all).
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
const script = transformSync(source, { loader: 'ts', format: 'iife' }).code;
const CHANNEL = 'harbor_page_api';

/**
 * A page whose document starts "loading" (document_start's own state) and
 * only reaches `DOMContentLoaded` when the test calls `finishParsing()` —
 * simulating a page's first `<head>` script adding a real `agent-ready`
 * listener (`addReadyListener`, called right after this returns, exactly
 * as a page's own first script would) before either condition holds.
 */
function page() {
  const windowListeners = new Map(); // type -> Set<fn>
  const documentListeners = new Map();
  let readyState = 'loading';

  const window = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of windowListeners.get(event.type) ?? []) fn(event);
      return true;
    },
    postMessage() {},
  };

  const document = {
    get readyState() {
      return readyState;
    },
    addEventListener(type, fn, options) {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      const wrapped = options?.once
        ? (...args) => { documentListeners.get(type).delete(wrapped); fn(...args); }
        : fn;
      documentListeners.get(type).add(wrapped);
    },
    removeEventListener(type, fn) {
      documentListeners.get(type)?.delete(fn);
    },
    querySelector: () => null,
    getElementById: () => null,
  };

  class CustomEventImpl {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  runInNewContext(script, {
    window, document, navigator: {}, crypto: webcrypto,
    console: { debug() {}, warn() {}, log() {} },
    CustomEvent: CustomEventImpl,
    setTimeout, clearTimeout, Map, Set, Date, Math,
    EventTarget, Event, DOMException, ReadableStream, AbortController,
  });

  const messageListeners = windowListeners.get('message') ?? new Set();
  const deliver = (data) => {
    for (const fn of messageListeners) fn({ source: window, data: { channel: CHANNEL, ...data } });
  };

  return {
    window,
    /** A page's own `<head>` script, run immediately after this returns, before either condition holds. */
    addReadyListener(fn) {
      window.addEventListener('agent-ready', fn);
    },
    deliverFlags: (flags) => deliver({ flags }),
    /** Simulates the parser reaching the end of the document (DOMContentLoaded). */
    finishParsing() {
      readyState = 'complete';
      for (const fn of [...(documentListeners.get('DOMContentLoaded') ?? [])]) fn();
    },
  };
}

describe('agent-ready reaches a listener added at parse time, with the real flags', () => {
  it('fires only once both the real flags have arrived and parsing has finished, carrying the real flags', () => {
    const { addReadyListener, deliverFlags, finishParsing } = page();
    const events = [];
    // A page's own first <head> script, added immediately — before this
    // script has delivered flags or the document has finished parsing.
    addReadyListener((e) => events.push(e));

    // Neither condition holds yet.
    expect(events).toHaveLength(0);

    // Flags arrive while the document is still "loading" (the common
    // case: the content script's chrome.storage round trip usually beats
    // DOMContentLoaded, not the reverse). Still no event: parsing isn't
    // done.
    deliverFlags({ multiAgent: true });
    expect(events).toHaveLength(0);

    // Parsing finishes. Now both conditions hold, exactly once — the
    // listener added at parse time receives it.
    finishParsing();
    expect(events).toHaveLength(1);
    expect(events[0].detail.features.multiAgent).toBe(true);
  });

  it('fires once flags arrive, if parsing finished first', () => {
    const { addReadyListener, deliverFlags, finishParsing } = page();
    const events = [];
    addReadyListener((e) => events.push(e));

    finishParsing();
    expect(events).toHaveLength(0); // flags still unknown

    deliverFlags({ toolCalling: false });
    expect(events).toHaveLength(1);
    expect(events[0].detail.features.toolCalling).toBe(false);
  });

  it('never fires with the default flags: no event at all if flags never arrive, even once parsing finishes', () => {
    const { addReadyListener, finishParsing } = page();
    const events = [];
    addReadyListener((e) => events.push(e));

    finishParsing();
    expect(events).toHaveLength(0);
  });

  it('fires again on every later flag change, same as before', () => {
    const { addReadyListener, deliverFlags, finishParsing } = page();
    const events = [];
    addReadyListener((e) => events.push(e));

    deliverFlags({ toolAccess: true });
    finishParsing();
    expect(events).toHaveLength(1);

    deliverFlags({ toolAccess: false });
    expect(events).toHaveLength(2);
    expect(events[1].detail.features.toolAccess).toBe(false);

    deliverFlags({ toolAccess: true });
    expect(events).toHaveLength(3);
    expect(events[2].detail.features.toolAccess).toBe(true);
  });
});
