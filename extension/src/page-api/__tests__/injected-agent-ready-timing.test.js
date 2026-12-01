/**
 * `agent-ready` has to actually reach a listener a page adds in its own
 * first `<head>` script, deferred script, or module script, and must not
 * fire more than once for the same flags.
 *
 * The first firing waits for both the real flags to have arrived and the
 * DOMContentLoaded event to have actually fired (`document.readyState ===
 * 'complete'` is the fallback for a script starting that late) — not
 * merely for `document.readyState !== 'loading'`, which becomes true at
 * "interactive", the same point deferred and `type="module"` scripts are
 * about to run but strictly before they actually do and strictly before
 * DOMContentLoaded fires. A flags delivery landing in that window would
 * otherwise fire early and miss a deferred or module script's own
 * listener. Every later firing only happens if the flags actually
 * changed from what the last firing carried — two deliveries with the
 * same values (the content script's own startup send plus its reply to
 * this script's pageScriptReady, or a bfcache restore resending the same
 * flags) must not double-fire.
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
 * A page whose document starts "loading" (document_start's own state).
 * `setInteractive()` models the parser finishing — readyState becomes
 * "interactive" — without DOMContentLoaded having fired yet: the window
 * a deferred or module script actually runs in, in a real browser.
 * `fireDOMContentLoaded()` fires it (readyState stays "interactive", as
 * in a real browser; it only reaches "complete" after the load event,
 * which these tests don't need).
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
    /** The parser has finished, but DOMContentLoaded hasn't fired — the window a deferred/module script actually runs in. */
    setInteractive() {
      readyState = 'interactive';
    },
    /** Fires DOMContentLoaded, as the real event does once every deferred/module script has already run. */
    fireDOMContentLoaded() {
      for (const fn of [...(documentListeners.get('DOMContentLoaded') ?? [])]) fn();
    },
    /** `setInteractive()` then `fireDOMContentLoaded()` — the common case, with no deferred/module script to model. */
    finishParsing() {
      readyState = 'interactive';
      for (const fn of [...(documentListeners.get('DOMContentLoaded') ?? [])]) fn();
    },
  };
}

describe('agent-ready reaches a listener added at parse time, with the real flags', () => {
  it('fires only once both the real flags have arrived and DOMContentLoaded has fired, carrying the real flags', () => {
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

  it('does not fire for a deferred/module script\'s window: readyState "interactive" alone (no DOMContentLoaded yet) must not fire it, even with flags already known', () => {
    const { addReadyListener, deliverFlags, setInteractive, fireDOMContentLoaded } = page();
    const events = [];
    addReadyListener((e) => events.push(e));

    // The parser has finished — readyState is "interactive" — but
    // DOMContentLoaded hasn't fired, so a deferred or module script
    // hasn't run yet either. Flags arriving in exactly this window must
    // not fire early: readyState alone is not "parsing is done" for this
    // purpose.
    setInteractive();
    deliverFlags({ browserControl: true });
    expect(events).toHaveLength(0);

    // Only once DOMContentLoaded actually fires (after every deferred/
    // module script has run, in a real browser) does it go out.
    fireDOMContentLoaded();
    expect(events).toHaveLength(1);
    expect(events[0].detail.features.browserControl).toBe(true);
  });

  it('a deferred/module script\'s own listener, added after DOMContentLoaded already fired once (simulating it running right after), still gets the already-delivered flags via capabilities(), and a later real change', () => {
    // This mirrors how a deferred script would feature-detect: it runs
    // after DOMContentLoaded, so it may have missed the one agent-ready
    // firing that happened for an earlier listener — it reads
    // capabilities() directly instead, then listens for further changes.
    const { window, addReadyListener, deliverFlags, finishParsing } = page();
    deliverFlags({ toolAccess: false });
    finishParsing();

    expect(window.agent.capabilities().features.toolAccess).toBe(false);

    const events = [];
    addReadyListener((e) => events.push(e)); // the deferred script's own listener
    deliverFlags({ toolAccess: true });
    expect(events).toHaveLength(1);
    expect(events[0].detail.features.toolAccess).toBe(true);
  });
});

describe('agent-ready never double-fires for the same flags', () => {
  it('a second delivery with identical values (the handshake\'s own re-send) fires nothing', () => {
    const { addReadyListener, deliverFlags, finishParsing } = page();
    const events = [];
    addReadyListener((e) => events.push(e));

    deliverFlags({ multiAgent: true, browserInteraction: true });
    finishParsing();
    expect(events).toHaveLength(1);

    // The content script's reply to this script's own pageScriptReady
    // (or any other re-send) carrying the exact same six flags.
    deliverFlags({ multiAgent: true, browserInteraction: true });
    expect(events).toHaveLength(1);
  });

  it('a bfcache restore resending unchanged flags fires nothing', () => {
    const { addReadyListener, deliverFlags, finishParsing } = page();
    const events = [];
    addReadyListener((e) => events.push(e));

    deliverFlags({ toolCalling: false });
    finishParsing();
    expect(events).toHaveLength(1);

    // pageshow's own flags re-send (content-script.ts), with nothing
    // actually different.
    deliverFlags({ toolCalling: false });
    expect(events).toHaveLength(1);
  });

  it('still fires when a later delivery actually changes a flag, even after a same-flags no-op delivery', () => {
    const { addReadyListener, deliverFlags, finishParsing } = page();
    const events = [];
    addReadyListener((e) => events.push(e));

    deliverFlags({ toolCalling: false });
    finishParsing();
    expect(events).toHaveLength(1);

    deliverFlags({ toolCalling: false }); // no-op
    expect(events).toHaveLength(1);

    deliverFlags({ toolCalling: true }); // a real change
    expect(events).toHaveLength(2);
    expect(events[1].detail.features.toolCalling).toBe(true);
  });
});
