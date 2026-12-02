/**
 * No surface's *shape* depends on the feature flags.
 * `window.agent.run`, `window.agent.browser.*` etc. always exist and
 * always call through, whatever their flag is — the background is what
 * refuses the call (handlers/index.ts's featureRefusal), not this script.
 * `window.agent.capabilities().features` still reports the page's live
 * copy of the flags, now delivered by the content script over the page
 * message channel (content-script.ts's sendCurrentFlags) rather than read
 * from a `harbor-page-api-flags` DOM element.
 *
 * Runs the real injected.ts in a VM, the way injected-stream-errors.test.js
 * does, and plays Harbor's side of the page message channel.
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
    window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn() },
    document: { readyState: 'complete', querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    setTimeout, clearTimeout, MessageChannel, Map, Set, Date, Math,
    // `LanguageModel extends EventTarget`, evaluated when the class
    // declaration runs, regardless of whether a test ever touches it.
    EventTarget, Event, DOMException,
  });
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  // The content script's readiness ping, so injected.ts flushes any
  // request it queued while waiting for it.
  deliver({ contentScriptReady: true });
  return { window, deliver };
}

describe('page-facing Agentic Tool Use exposure', () => {
  it('agent.run exists and calls through even with toolCalling off — the background refuses it, not this script', () => {
    const { window, deliver } = page();
    deliver({ flags: { toolCalling: false } });
    expect(window.agent.capabilities().features.toolCalling).toBe(false);
    const run = window.agent.run({ task: 'What time is it?' });
    expect(run[Symbol.asyncIterator]).toBeTypeOf('function');
    run[Symbol.asyncIterator]().next();
    expect(window.postMessage).toHaveBeenCalled();
  });

  it('agent.browser.navigate stays callable with browserControl off', () => {
    const { window, deliver } = page();
    deliver({ flags: { browserControl: false } });
    expect(window.agent.capabilities().features.browserControl).toBe(false);
    expect(window.agent.browser.navigate).toBeTypeOf('function');
    expect(window.agent.browser.tabs.list).toBeTypeOf('function');
  });

  it('LanguageModel stays defined with textGeneration off, and availability()/create() still reach for the content script (the background is what answers "unavailable"/rejects — receiver-feature-flags.test.ts)', () => {
    const { window, deliver } = page();
    deliver({ flags: { textGeneration: false } });
    expect(window.agent.capabilities().features.textGeneration).toBe(false);
    expect(window.LanguageModel).toBeTypeOf('function');
    window.LanguageModel.availability();
    window.LanguageModel.create().catch(() => {});
    expect(window.postMessage).toHaveBeenCalled();
  });
});

describe('the page keeps the same flags as the extension', () => {
  it('starts from the same defaults as DEFAULT_FLAGS before any flags message arrives', async () => {
    const { DEFAULT_FLAGS } = await import('../policy/feature-flag-set');
    const { window } = page();
    expect(window.agent.capabilities().features).toEqual(DEFAULT_FLAGS);
  });

  it('updates live when the content script delivers changed flags, without a reload', () => {
    const { window, deliver } = page();
    expect(window.agent.capabilities().features.toolCalling).toBe(true);
    deliver({ flags: { toolCalling: false } });
    expect(window.agent.capabilities().features.toolCalling).toBe(false);
    deliver({ flags: { toolCalling: true } });
    expect(window.agent.capabilities().features.toolCalling).toBe(true);
  });

  it('ignores a flags-shaped message from the page itself the same way as one from the content script — it only ever updates this script\'s own best-known copy, never a grant', () => {
    // There's no way for this script to tell the two apart (both arrive as
    // window messages on the same channel — see the comment on the flags
    // listener in injected.ts), which is fine: a forged flags message
    // can't grant anything, because the background re-checks the real
    // flags for every call that needs one.
    const { window, deliver } = page();
    deliver({ flags: { toolAccess: false } });
    expect(window.agent.capabilities().features.toolAccess).toBe(false);
    expect(window.agent.mcp.register).toBeTypeOf('function');
  });
});
