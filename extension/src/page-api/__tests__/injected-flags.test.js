import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
const script = transformSync(source, { loader: 'ts', format: 'iife' }).code;

function page(flags) {
  const window = {
    addEventListener: vi.fn(), dispatchEvent: vi.fn(), postMessage: vi.fn(),
  };
  runInNewContext(script, {
    window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn() },
    document: {
      querySelector: () => null,
      getElementById: () => flags === undefined ? null : { textContent: flags },
    },
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    setTimeout, clearTimeout, Map, Set, Date, Math,
    // `LanguageModel extends EventTarget`, evaluated when the class
    // declaration runs, regardless of whether a test ever touches it.
    EventTarget, Event, DOMException,
  });
  return window;
}

describe('page-facing Agentic Tool Use exposure', () => {
  it.each([undefined, '{invalid', '{}'])('enables runs with absent or incomplete flags: %s', (flags) => {
    const window = page(flags);
    expect(window.agent.capabilities().features.toolCalling).toBe(true);
    expect(window.agent.capabilities().features.browserControl).toBe(false);
    const run = window.agent.run({ task: 'What time is it?' });
    expect(run[Symbol.asyncIterator]).toBeTypeOf('function');
  });

  it('honors a saved opt-out at the actual page API', () => {
    const window = page('{"toolCalling":false}');
    expect(window.agent.capabilities().features.toolCalling).toBe(false);
    expect(() => window.agent.run({ task: 'What time is it?' })).toThrow(/not enabled/);
    expect(window.postMessage).not.toHaveBeenCalled();
  });
});

describe('the page keeps the same flags as the extension', () => {
  it('starts from the same defaults when no flags reach the page', async () => {
    const { DEFAULT_FLAGS } = await import('../policy/feature-flag-set');
    const features = page(undefined).agent.capabilities().features;
    expect(features).toEqual(DEFAULT_FLAGS);
  });
});
