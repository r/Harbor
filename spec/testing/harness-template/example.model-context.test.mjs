/**
 * Example tests for document.modelContext against the Web Agent API mock.
 * Run with: npx vitest run example.model-context.test.mjs
 *
 * document.modelContext follows the current WebMCP draft
 * (https://webmachinelearning.github.io/webmcp/). The page registers its
 * own tools and calls them directly, with no permission prompt.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { installWebAgentsMock } from './mock.js';

describe('document.modelContext in the mock', () => {
  let mock;

  beforeEach(() => {
    mock = installWebAgentsMock(globalThis);
  });

  afterEach(() => {
    mock.uninstall();
  });

  it('registers a tool and lists it from getTools(), sorted by name', async () => {
    await globalThis.document.modelContext.registerTool({
      name: 'z_tool',
      description: 'Second alphabetically',
      execute: async () => ({ ok: true }),
    });
    await globalThis.document.modelContext.registerTool({
      name: 'a_tool',
      description: 'First alphabetically',
      execute: async () => ({ ok: true }),
    });

    const tools = await globalThis.document.modelContext.getTools();
    expect(tools.map((t) => t.name)).toEqual(['a_tool', 'z_tool']);
    expect(tools[0].origin).toBe('http://localhost');
  });

  it('requires an execute callback, with no "handler" alias', async () => {
    await expect(globalThis.document.modelContext.registerTool({
      name: 'bad_tool',
      description: 'Missing execute',
      handler: async () => {},
    })).rejects.toThrow(TypeError);
  });

  it('fires toolchange on registration and on unregistration', async () => {
    const seen = [];
    globalThis.document.modelContext.addEventListener('toolchange', () => seen.push('change'));

    const controller = new AbortController();
    await globalThis.document.modelContext.registerTool({
      name: 'cart_items',
      description: 'Returns the cart',
      execute: async () => [],
    }, { signal: controller.signal });
    expect(seen).toEqual(['change']);

    controller.abort();
    expect(seen).toEqual(['change', 'change']);
    expect(await globalThis.document.modelContext.getTools()).toEqual([]);
  });

  it('rejects a non-empty exposedTo with NotSupportedError, since there is no other frame to reach', async () => {
    await expect(globalThis.document.modelContext.registerTool({
      name: 'cross_frame',
      description: 'Would need another frame',
      execute: async () => {},
    }, { exposedTo: ['https://example.com'] })).rejects.toMatchObject({ name: 'NotSupportedError' });
  });

  it('executeTool() runs a registered tool and resolves to a JSON string', async () => {
    await globalThis.document.modelContext.registerTool({
      name: 'get_cart_items',
      description: 'Returns the cart',
      execute: async (input) => ({ items: [], query: input }),
    });
    const [tool] = await globalThis.document.modelContext.getTools();

    const result = await globalThis.document.modelContext.executeTool(tool, { q: 1 });
    expect(JSON.parse(result)).toEqual({ items: [], query: { q: 1 } });
  });

  it('executeTool() rejects with NotFoundError once the tool is unregistered', async () => {
    const controller = new AbortController();
    await globalThis.document.modelContext.registerTool({
      name: 'gone_tool',
      description: 'Will be removed',
      execute: async () => ({}),
    }, { signal: controller.signal });
    const [tool] = await globalThis.document.modelContext.getTools();
    controller.abort();

    await expect(globalThis.document.modelContext.executeTool(tool, {}))
      .rejects.toMatchObject({ name: 'NotFoundError' });
  });

  it('executeTool() rejects a non-object input with DataError', async () => {
    await globalThis.document.modelContext.registerTool({
      name: 'typed_tool',
      description: 'Expects an object',
      execute: async () => ({}),
    });
    const [tool] = await globalThis.document.modelContext.getTools();

    await expect(globalThis.document.modelContext.executeTool(tool, 'not an object'))
      .rejects.toMatchObject({ name: 'DataError' });
  });

  it('fires toolcancel and rejects with the abort reason when the caller aborts executeTool()', async () => {
    let sawSignal;
    await globalThis.document.modelContext.registerTool({
      name: 'slow_tool',
      description: 'Waits to be cancelled',
      execute: (input, { signal }) => new Promise((resolve, reject) => {
        sawSignal = signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    });
    const [tool] = await globalThis.document.modelContext.getTools();

    const cancels = [];
    globalThis.document.modelContext.addEventListener('toolcancel', (e) => cancels.push(e.toolName));

    const controller = new AbortController();
    const call = globalThis.document.modelContext.executeTool(tool, {}, { signal: controller.signal });
    controller.abort('stopped');

    await expect(call).rejects.toBe('stopped');
    expect(cancels).toEqual(['slow_tool']);
    expect(sawSignal.aborted).toBe(true);
  });

  it('keeps only the spec\'s four hints on a registered tool\'s annotations', async () => {
    await globalThis.document.modelContext.registerTool({
      name: 'hinted_tool',
      description: 'Has hints',
      execute: async () => ({}),
      annotations: { readOnlyHint: true, consequentialHint: true, destructiveHint: true, idempotentHint: true },
    });
    const [tool] = await globalThis.document.modelContext.getTools();
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      untrustedContentHint: false,
      consequentialHint: true,
      debugging: false,
    });
  });

  it('ontoolchange assigns a single handler, like an EventHandler IDL attribute', async () => {
    const calls = [];
    globalThis.document.modelContext.ontoolchange = () => calls.push('first');
    globalThis.document.modelContext.ontoolchange = () => calls.push('second');

    await globalThis.document.modelContext.registerTool({
      name: 'one_tool',
      description: 'Triggers the handler',
      execute: async () => ({}),
    });

    expect(calls).toEqual(['second']);
  });
});
