/**
 * `window.agent.agents.subscribe(eventType, handler)` records `eventType`
 * as subscribed *before* the background confirms it (so a handler added
 * meanwhile isn't lost), then sends `agent.agents.subscribe`. If the
 * background refuses that — Multi-Agent off, a permission denial, a
 * timeout, anything sendRequest rejects with — the optimistic record has
 * to come back out: left in place, `has(eventType)` would already be
 * true on a *later* `subscribe(eventType)` call, which would then skip
 * sending the request at all and resolve locally without ever reaching
 * the background.
 *
 * Runs the real injected.ts in a VM, as injected-agent-invocation.test.js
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
    EventTarget, Event, DOMException,
  });
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  // The content script's readiness ping, so injected.ts flushes any
  // request it queued while waiting for it. Multi-Agent starts off
  // (the default) — this file's own concern is what happens around that.
  deliver({ contentScriptReady: true });
  const requests = (type) => window.postMessage.mock.calls.map(([m]) => m.request).filter((r) => r?.type === type);
  const respond = (type, index, outcome) => {
    const req = requests(type)[index];
    deliver({ response: { id: req.id, ...outcome } });
  };
  return { window, deliver, requests, respond };
}

describe('a refused agent.agents.subscribe() does not block a later, successful one', () => {
  it('subscribe(sameType) reaches the background again after Multi-Agent turns on, following a refusal', async () => {
    const { window, deliver, requests, respond } = page();

    // First call: Multi-Agent is off. The call always reaches the
    // background (this page never gates on the flag itself), which
    // refuses it — so there's one request to answer.
    const first = window.agent.agents.subscribe('probe-evt', () => {});
    await vi.waitFor(() => expect(requests('agent.agents.subscribe')).toHaveLength(1));
    respond('agent.agents.subscribe', 0, { ok: false, error: { code: 'ERR_FEATURE_DISABLED', message: 'Multi-Agent is disabled' } });
    await expect(first).rejects.toMatchObject({ code: 'ERR_FEATURE_DISABLED' });

    // Multi-Agent turns on.
    deliver({ flags: { multiAgent: true } });

    // A second subscribe() for the *same* event type must send its own
    // agent.agents.subscribe — not resolve locally off the first,
    // refused attempt's left-behind record.
    const second = window.agent.agents.subscribe('probe-evt', () => {});
    await vi.waitFor(() => expect(requests('agent.agents.subscribe')).toHaveLength(2));
    respond('agent.agents.subscribe', 1, { ok: true, result: undefined });
    await expect(second).resolves.toBeUndefined();
  });

  it('a permission denial rolls back the same way (the same bug existed on base for this reason too)', async () => {
    const { window, deliver, requests, respond } = page();
    deliver({ flags: { multiAgent: true } });

    const first = window.agent.agents.subscribe('probe-evt-2', () => {});
    await vi.waitFor(() => expect(requests('agent.agents.subscribe')).toHaveLength(1));
    respond('agent.agents.subscribe', 0, { ok: false, error: { code: 'ERR_PERMISSION_DENIED', message: 'Permission model:tools required' } });
    await expect(first).rejects.toMatchObject({ code: 'ERR_PERMISSION_DENIED' });

    const second = window.agent.agents.subscribe('probe-evt-2', () => {});
    await vi.waitFor(() => expect(requests('agent.agents.subscribe')).toHaveLength(2));
    respond('agent.agents.subscribe', 1, { ok: true, result: undefined });
    await expect(second).resolves.toBeUndefined();
  });

  it('a timeout-style rejection rolls back the same way', async () => {
    const { window, deliver, requests, respond } = page();
    deliver({ flags: { multiAgent: true } });

    const first = window.agent.agents.subscribe('probe-evt-3', () => {});
    await vi.waitFor(() => expect(requests('agent.agents.subscribe')).toHaveLength(1));
    respond('agent.agents.subscribe', 0, { ok: false, error: { code: 'ERR_TIMEOUT', message: 'Request timeout' } });
    await expect(first).rejects.toMatchObject({ code: 'ERR_TIMEOUT' });

    const second = window.agent.agents.subscribe('probe-evt-3', () => {});
    await vi.waitFor(() => expect(requests('agent.agents.subscribe')).toHaveLength(2));
    respond('agent.agents.subscribe', 1, { ok: true, result: undefined });
    await expect(second).resolves.toBeUndefined();
  });

  it('a successful subscribe still only sends one request for repeated handlers on the same type', async () => {
    const { window, deliver, requests, respond } = page();
    deliver({ flags: { multiAgent: true } });

    const first = window.agent.agents.subscribe('probe-evt-4', () => {});
    await vi.waitFor(() => expect(requests('agent.agents.subscribe')).toHaveLength(1));
    respond('agent.agents.subscribe', 0, { ok: true, result: undefined });
    await expect(first).resolves.toBeUndefined();

    // A second handler for the same, already-subscribed type adds
    // locally with no new request.
    await window.agent.agents.subscribe('probe-evt-4', () => {});
    expect(requests('agent.agents.subscribe')).toHaveLength(1);
  });
});
