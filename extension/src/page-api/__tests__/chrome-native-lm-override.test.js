/**
 * Chrome only: when the person has chosen a backend other than Chrome's
 * native model, a MAIN-world marker script (native-lm-override.ts) runs
 * immediately before this one and sets a flag on `window`. injected.ts
 * must read that flag, delete it before anything else happens, and only
 * then decide whether to replace a native `LanguageModel` it finds.
 * Without the marker, a native `LanguageModel` is left alone exactly as
 * before (HBR-185 unit 1). The marker itself must never survive long
 * enough for a page script to see it.
 *
 * Runs the real injected.ts in a VM, the way injected-stream-errors.test.js
 * does. The marker is set on the sandbox `window` object before
 * `runInNewContext` evaluates the script, the same way the fake native
 * `LanguageModel` is — both stand in for what the two MAIN-world content
 * scripts (native-lm-override.js, then injected.js) would have done to a
 * real page's `window` in order, before any page script runs.
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
const script = transformSync(source, { loader: 'ts', format: 'iife' }).code;
const CHANNEL = 'harbor_page_api';

// Must match the literal in native-lm-override.ts and in injected.ts's own
// registration block exactly — there's no shared module between them (both
// are classic scripts), so this is the contract the two sides are keeping.
const OVERRIDE_MARKER = '__harborChromeNativeLMOverride';

/**
 * @param {object} [opts]
 * @param {unknown} [opts.nativeLanguageModel] - set on `window.LanguageModel`
 *   before the script runs, standing in for a browser-native implementation.
 * @param {boolean} [opts.marker] - whether native-lm-override.ts's marker is
 *   present on `window` before injected.ts runs.
 */
function page(opts = {}) {
  const listeners = [];
  const window = {
    addEventListener: vi.fn((type, l) => { if (type === 'message') listeners.push(l); }),
    dispatchEvent: vi.fn(),
    postMessage: vi.fn(),
  };
  if (opts.nativeLanguageModel !== undefined) {
    window.LanguageModel = opts.nativeLanguageModel;
  }
  if (opts.marker) {
    window[OVERRIDE_MARKER] = true;
  }
  runInNewContext(script, {
    window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn(), log: vi.fn() },
    document: { readyState: 'complete', querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    performance: { getEntriesByType: () => [] },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout, clearTimeout, MessageChannel, Map, Set, Date, Math,
    // `LanguageModel extends EventTarget`, evaluated when the class
    // declaration runs, regardless of whether a test ever touches it.
    EventTarget, Event, DOMException, ReadableStream, AbortController,
  });
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  deliver({ contentScriptReady: true });
  /** The `detail` of the most recently dispatched `agent-ready` event. */
  const agentReadyDetail = () =>
    window.dispatchEvent.mock.calls.map(([e]) => e).filter((e) => e.type === 'agent-ready').at(-1)?.detail;
  return { window, deliver, agentReadyDetail };
}

describe('a native LanguageModel with no override marker', () => {
  it('is left exactly as the page set it', () => {
    const native = { create: vi.fn(), toString: () => '[native code]' };
    const { window } = page({ nativeLanguageModel: native });
    expect(window.LanguageModel).toBe(native);
  });

  it('still reports languageModelDetected: true on agent-ready', () => {
    const native = { create: vi.fn() };
    const { deliver, agentReadyDetail } = page({ nativeLanguageModel: native });
    deliver({ flags: { toolCalling: true } });
    expect(agentReadyDetail()?.languageModelDetected).toBe(true);
  });
});

describe('a native LanguageModel with the override marker set', () => {
  it("is replaced by Harbor's own LanguageModel", () => {
    const native = { create: vi.fn(), toString: () => '[native code]' };
    const { window } = page({ nativeLanguageModel: native, marker: true });
    expect(window.LanguageModel).not.toBe(native);
    expect(window.LanguageModel).toBeTypeOf('function');
  });

  it('removes the marker before any page script could see it', () => {
    const native = { create: vi.fn() };
    const { window } = page({ nativeLanguageModel: native, marker: true });
    expect(OVERRIDE_MARKER in window).toBe(false);
  });

  it('still reports languageModelDetected: true on agent-ready — a native one did exist', () => {
    const native = { create: vi.fn() };
    const { deliver, agentReadyDetail } = page({ nativeLanguageModel: native, marker: true });
    deliver({ flags: { toolCalling: true } });
    expect(agentReadyDetail()?.languageModelDetected).toBe(true);
  });

  it("replacing a non-configurable native property fails closed and leaves the native one in place", () => {
    const window = {
      addEventListener: vi.fn((type, l) => { void l; }),
      dispatchEvent: vi.fn(),
      postMessage: vi.fn(),
    };
    const native = { create: vi.fn() };
    Object.defineProperty(window, 'LanguageModel', { value: native, configurable: false, writable: false, enumerable: true });
    window[OVERRIDE_MARKER] = true;
    const listeners = [];
    window.addEventListener = vi.fn((type, l) => { if (type === 'message') listeners.push(l); });
    runInNewContext(script, {
      window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn(), log: vi.fn() },
      document: { readyState: 'complete', querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} },
      performance: { getEntriesByType: () => [] },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      setTimeout, clearTimeout, MessageChannel, Map, Set, Date, Math,
      EventTarget, Event, DOMException, ReadableStream, AbortController,
    });
    expect(window.LanguageModel).toBe(native);
    expect(OVERRIDE_MARKER in window).toBe(false);
  });
});

describe('no native LanguageModel at all', () => {
  it("defines Harbor's own LanguageModel whether or not the marker is set", () => {
    const withMarker = page({ marker: true });
    expect(withMarker.window.LanguageModel).toBeTypeOf('function');
    expect(OVERRIDE_MARKER in withMarker.window).toBe(false);

    const withoutMarker = page();
    expect(withoutMarker.window.LanguageModel).toBeTypeOf('function');
  });

  it('reports languageModelDetected: false on agent-ready', () => {
    const { deliver, agentReadyDetail } = page();
    deliver({ flags: { toolCalling: true } });
    expect(agentReadyDetail()?.languageModelDetected).toBe(false);
  });
});
