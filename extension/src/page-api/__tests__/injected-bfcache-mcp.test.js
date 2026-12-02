/**
 * A page restored from the back/forward cache re-registers its MCP
 * servers with the same options it used before — unless it had already
 * unregistered one, in which case that one stays gone.
 *
 * Runs the real injected.ts in a VM, as injected-request-timeouts.test.js does.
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
    window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn(), log: vi.fn(), error: vi.fn() },
    document: {
      readyState: 'complete',
      querySelector: () => null,
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    setTimeout, clearTimeout, MessageChannel, Map, Set, Date, Math, AbortController,
    // `LanguageModel extends EventTarget`, evaluated when the class
    // declaration runs, regardless of whether a test ever touches it.
    EventTarget, Event, DOMException,
  });
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  // The content script's readiness ping (so injected.ts flushes any
  // request it queued while waiting for it), the way content-script.ts
  // delivers flags, not the old `harbor-page-api-flags` DOM element
  // injected.ts no longer reads.
  deliver({ contentScriptReady: true });
  deliver({ flags: {} });
  const requests = (type) => window.postMessage.mock.calls.map(([m]) => m.request).filter((r) => r?.type === type);
  return { window, deliver, requests };
}

/** Answer the page's latest request of `type`. */
function answer(p, type, result, index = -1) {
  const all = p.requests(type);
  const request = all.at(index);
  p.deliver({ response: { id: request.id, ok: true, result } });
}

describe('a page restored from the back/forward cache, with MCP servers', () => {
  it('registers its MCP servers again with the same options', async () => {
    const p = page();
    const registering = p.window.agent.mcp.register({ url: 'http://localhost:3001/mcp', name: 'Shop', transport: 'sse' });
    await vi.waitFor(() => expect(p.requests('agent.mcp.register')).toHaveLength(1));
    answer(p, 'agent.mcp.register', { success: true, serverId: 'site:localhost:Shop', tools: [] });
    await registering;

    p.deliver({ pageRestored: true });
    await vi.waitFor(() => expect(p.requests('agent.mcp.register')).toHaveLength(2));
    expect(p.requests('agent.mcp.register')[1].payload).toEqual({ url: 'http://localhost:3001/mcp', name: 'Shop', transport: 'sse' });
  });

  it("doesn't register a server again once the page unregistered it", async () => {
    const p = page();
    const registering = p.window.agent.mcp.register({ url: 'http://localhost:3001/mcp', name: 'Shop' });
    await vi.waitFor(() => expect(p.requests('agent.mcp.register')).toHaveLength(1));
    answer(p, 'agent.mcp.register', { success: true, serverId: 'site:localhost:Shop', tools: [] });
    await registering;
    const unregistering = p.window.agent.mcp.unregister('site:localhost:Shop');
    await vi.waitFor(() => expect(p.requests('agent.mcp.unregister')).toHaveLength(1));
    answer(p, 'agent.mcp.unregister', { success: true });
    await unregistering;

    p.deliver({ pageRestored: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(p.requests('agent.mcp.register')).toHaveLength(1);
  });
});
