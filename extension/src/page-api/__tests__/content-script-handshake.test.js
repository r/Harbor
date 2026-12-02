/**
 * The content script's half of the readiness handshake with injected.ts
 * (a separate, main-world content script whose relative injection order
 * isn't guaranteed): it sends `contentScriptReady` right after its own
 * page-message listener attaches — not as this module's last statement,
 * so a throw further down doesn't leave every page call queued behind a
 * ping that never arrives — and answers a `pageScriptReady` announcement
 * (injected.ts posting that it's listening, in case this script's own
 * first ping went unheard) with another `contentScriptReady` plus the
 * current flags.
 */
import { buildSync } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const bundled = buildSync({
  entryPoints: [new URL('../content-script.ts', import.meta.url).pathname],
  bundle: true, write: false, format: 'iife', platform: 'browser',
}).outputFiles[0].text;

const CHANNEL = 'harbor_page_api';

function load(flags = { textGeneration: true, toolCalling: true, toolAccess: true, browserInteraction: true, browserControl: false, multiAgent: false }) {
  const windowListeners = new Map(); // type -> Set<fn>
  const window = {
    location: { origin: 'https://a.example' },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    postMessage: vi.fn(),
  };
  const chrome = {
    runtime: {
      connect: vi.fn(() => ({ name: 'harbor-page-api', postMessage: vi.fn(), onMessage: { addListener: vi.fn() }, onDisconnect: { addListener: vi.fn() } })),
      // Resolves synchronously (the callback fires immediately), so a
      // `sendCurrentFlags()` await still yields one microtask before its
      // own postMessage happens — letting a test observe what's already
      // been sent before that, versus after.
      sendMessage: vi.fn((m, cb) => {
        if (m?.type === 'getFeatureFlags') cb(flags);
      }),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      getURL: (p) => `moz-extension://x/${p}`,
      lastError: undefined,
    },
    storage: { onChanged: { addListener: vi.fn() } },
  };
  const document = {
    documentElement: { setAttribute: vi.fn() },
    head: null,
    createElement: () => ({}),
    getElementById: () => null,
    addEventListener: vi.fn(),
  };
  runInNewContext(bundled, {
    window, chrome, document,
    console: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    setTimeout, clearTimeout, Promise, crypto: globalThis.crypto,
  });

  const deliver = (data) => {
    for (const fn of windowListeners.get('message') ?? []) fn({ source: window, data: { channel: CHANNEL, ...data } });
  };
  /** Delivers a raw message event with whatever `data` the caller supplies, channel included (or not). */
  const deliverRaw = (data) => {
    for (const fn of windowListeners.get('message') ?? []) fn({ source: window, data });
  };
  const posts = () => window.postMessage.mock.calls.map(([m]) => m);
  const readyPings = () => posts().filter((m) => m?.contentScriptReady === true);
  const flagsPosts = () => posts().filter((m) => 'flags' in m);
  return { window, deliver, deliverRaw, posts, readyPings, flagsPosts };
}

describe('content-script.ts readiness handshake', () => {
  it('sends contentScriptReady synchronously, before the (async) flags fetch has resolved', () => {
    const { readyPings, flagsPosts } = load();
    // Synchronous: already true the moment this module finished loading,
    // before any awaited promise (sendCurrentFlags's chrome.runtime.
    // sendMessage round trip) could have settled.
    expect(readyPings()).toHaveLength(1);
    expect(flagsPosts()).toHaveLength(0);
  });

  it('sends the current flags once the (async) flags fetch resolves', async () => {
    const { flagsPosts } = load({ textGeneration: true, toolCalling: true, toolAccess: true, browserInteraction: true, browserControl: false, multiAgent: false });
    await vi.waitFor(() => expect(flagsPosts()).toHaveLength(1));
    expect(flagsPosts()[0].flags.browserInteraction).toBe(true);
  });

  it('answers a pageScriptReady announcement with another contentScriptReady and the current flags', async () => {
    const { deliver, readyPings, flagsPosts } = load();
    await vi.waitFor(() => expect(flagsPosts()).toHaveLength(1)); // the startup send has already gone out

    deliver({ pageScriptReady: true });

    expect(readyPings()).toHaveLength(2); // the startup ping, then this reply
    await vi.waitFor(() => expect(flagsPosts()).toHaveLength(2)); // the startup send, then this reply
  });

  it('ignores a pageScriptReady-shaped message on another channel', async () => {
    const { window, deliverRaw, readyPings, flagsPosts } = load();
    await vi.waitFor(() => expect(flagsPosts()).toHaveLength(1));
    window.postMessage.mockClear();

    deliverRaw({ channel: 'some-other-channel', pageScriptReady: true });

    expect(readyPings()).toHaveLength(0);
    expect(flagsPosts()).toHaveLength(0);
  });
});
