/**
 * A page restored from the back/forward cache sends a fresh
 * `page_tools.sync` so the background re-learns its page tools — Harbor
 * forgets a tab's tools when it leaves (docs/PAGE_TOOLS_FOR_AGENTS.md), and
 * the page itself never unregistered anything.
 *
 * Runs the real injected.ts in a VM, as injected-bfcache-mcp.test.js does.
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
  class Document {
    readyState = 'complete';
    querySelector() { return null; }
    getElementById() { return null; }
    addEventListener() {}
    removeEventListener() {}
  }
  const document = new Document();
  runInNewContext(script, {
    window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn(), log: vi.fn(), error: vi.fn() },
    document, Document,
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    setTimeout, clearTimeout, queueMicrotask, MessageChannel, Map, Set, Date, Math, AbortController, AbortSignal,
    // `LanguageModel extends EventTarget`, evaluated when the class
    // declaration runs, regardless of whether a test ever touches it.
    EventTarget, Event, DOMException,
    URL, location: { origin: 'https://tale.example' },
  });
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  // The content script's readiness ping (so injected.ts flushes any
  // request it queued while waiting for it), the way content-script.ts
  // delivers flags, not the old `harbor-page-api-flags` DOM element
  // injected.ts no longer reads.
  deliver({ contentScriptReady: true });
  deliver({ flags: {} });
  const requests = (type) => window.postMessage.mock.calls.map(([m]) => m.request).filter((r) => r?.type === type);
  return { window, document, mc: document.modelContext, deliver, requests };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const tool = (name) => ({ name, description: `${name} tool`, inputSchema: { type: 'object' }, execute: async () => 'ok' });

describe('a page restored from the back/forward cache, with page tools', () => {
  it('sends a fresh page_tools.sync carrying its registered tool', async () => {
    const p = page();
    await p.mc.registerTool(tool('go_to'));
    await tick();
    expect(p.requests('page_tools.sync')).toHaveLength(1);

    p.deliver({ pageRestored: true });
    await vi.waitFor(() => expect(p.requests('page_tools.sync')).toHaveLength(2));
    expect(p.requests('page_tools.sync').at(-1).payload).toEqual({
      tools: [{ name: 'go_to', description: 'go_to tool', inputSchema: { type: 'object' } }],
    });
  });
});
