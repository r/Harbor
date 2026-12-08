/**
 * `agent.requestPermissions(options)`: a call that breaks the WebIDL
 * (`required sequence<PermissionScope> scopes`, `DOMString reason`,
 * `sequence<DOMString> tools`) rejects with `TypeError` in the page, and
 * nothing reaches Harbor (maintainer decision, 2026-12-08).
 *
 * Runs the real page-side injected.ts in a VM, with a window whose
 * postMessage answers the page's requests the way Harbor's content script
 * would, and records what the page sent.
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { resolveFromModule } from './support/api-shape';

const INJECTED_PATH = resolveFromModule(import.meta.url, '../injected.ts');
const CHANNEL = 'harbor_page_api';

type Request = { id: string; type: string; payload: Record<string, unknown> };

function loadPage() {
  const { code } = transformSync(readFileSync(INJECTED_PATH, 'utf-8'), { loader: 'ts', format: 'iife', target: 'es2022' });
  const listeners: Array<(event: unknown) => void> = [];
  const requests: Request[] = [];
  let n = 0;
  const win: Record<string, unknown> = {
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (type === 'message') listeners.push(listener);
    },
    removeEventListener() {},
    dispatchEvent() { return true; },
    postMessage(message: { channel?: string; request?: Request }) {
      const request = message?.request;
      if (message?.channel !== CHANNEL || !request) return;
      requests.push(request);
      const result = { granted: true, scopes: {}, allowedTools: [] };
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({ source: win, data: { channel: CHANNEL, response: { id: request.id, ok: true, result } } });
        }
      });
    },
  };
  const sandbox = {
    window: win,
    document: {
      readyState: 'complete',
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    navigator: {},
    crypto: { randomUUID: () => `req-${++n}` },
    CustomEvent: class { constructor(public type: string, public detail?: unknown) {} },
    setTimeout, clearTimeout, queueMicrotask, console,
    EventTarget,
    Event,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: INJECTED_PATH });
  for (const listener of listeners) {
    listener({ source: win, data: { channel: CHANNEL, contentScriptReady: true } });
  }
  // The VM has its own TypeError, so compare by name, not instanceof.
  const pageTypeError = vm.runInContext('TypeError', sandbox) as ErrorConstructor;
  return {
    agent: win.agent as { requestPermissions(...args: unknown[]): Promise<unknown> },
    requests,
    pageTypeError,
  };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected the call to reject');
}

describe('agent.requestPermissions() with malformed options', () => {
  const malformed: Array<[string, unknown[]]> = [
    ['no options', []],
    ['null options', [null]],
    ['a string for options', ['model:prompt']],
    ['no scopes', [{}]],
    ['scopes that is a string', [{ scopes: 'model:prompt' }]],
    ['an empty scopes list', [{ scopes: [] }]],
    ['an unknown scope', [{ scopes: ['model:prompt', 'not:a-scope'] }]],
    ['a scope that is not a string', [{ scopes: [42] }]],
    ['a reason that is not a string', [{ scopes: ['model:prompt'], reason: 7 }]],
    ['tools that is a string', [{ scopes: ['mcp:tools.call'], tools: 'a/b' }]],
    ['tools holding a non-string', [{ scopes: ['mcp:tools.call'], tools: ['a/b', 3] }]],
  ];

  for (const [name, args] of malformed) {
    it(`rejects ${name} with the page's TypeError and sends nothing`, async () => {
      const { agent, requests, pageTypeError } = loadPage();
      const error = await rejection(agent.requestPermissions(...args));
      expect(error).toBeInstanceOf(pageTypeError);
      expect(requests.filter((r) => r.type === 'agent.requestPermissions')).toEqual([]);
    });
  }

  it('still sends a well-formed request, with only the fields the page gave', async () => {
    const { agent, requests } = loadPage();
    await agent.requestPermissions({ scopes: ['model:prompt', 'mcp:tools.call'], reason: 'why', tools: ['a/b'] });
    await agent.requestPermissions({ scopes: ['model:prompt'] });
    const sent = requests.filter((r) => r.type === 'agent.requestPermissions').map((r) => r.payload);
    expect(sent).toEqual([
      { scopes: ['model:prompt', 'mcp:tools.call'], reason: 'why', tools: ['a/b'] },
      { scopes: ['model:prompt'] },
    ]);
  });
});

describe('the scopes the page accepts', () => {
  it('are the scopes the background knows, and the ones capabilities() reports', async () => {
    const { SCOPE_DESCRIPTIONS } = await import('../../policy/permissions');
    const { agent } = loadPage();
    const reported = (agent as unknown as { capabilities(): Promise<{ scopes: string[] }> }).capabilities();
    const { scopes } = await reported;
    expect([...scopes].sort()).toEqual(Object.keys(SCOPE_DESCRIPTIONS).sort());
    for (const scope of scopes) {
      await agent.requestPermissions({ scopes: [scope] });
    }
  });
});
