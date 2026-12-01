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

  it('rejects a duplicate or invalid name, or a whitespace-only description, with InvalidStateError', async () => {
    await globalThis.document.modelContext.registerTool({ name: 'dup', description: 'd', execute: async () => {} });
    await expect(globalThis.document.modelContext.registerTool({ name: 'dup', description: 'd', execute: async () => {} }))
      .rejects.toMatchObject({ name: 'InvalidStateError' });
    await expect(globalThis.document.modelContext.registerTool({ name: 'has space', description: 'd', execute: async () => {} }))
      .rejects.toMatchObject({ name: 'InvalidStateError' });
    await expect(globalThis.document.modelContext.registerTool({ name: 'ws', description: ' \t\n ', execute: async () => {} }))
      .rejects.toMatchObject({ name: 'InvalidStateError' });
  });

  it('validates each exposedTo entry, but a valid one has no effect, since there is no other frame to reach', async () => {
    await expect(globalThis.document.modelContext.registerTool({
      name: 'cross_frame_invalid',
      description: 'An invalid origin',
      execute: async () => {},
    }, { exposedTo: ['http://insecure.example'] })).rejects.toMatchObject({ name: 'SecurityError' });

    await expect(globalThis.document.modelContext.registerTool({
      name: 'cross_frame_valid',
      description: 'A valid, trustworthy origin',
      execute: async () => {},
    }, { exposedTo: ['https://example.com'] })).resolves.toBeUndefined();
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

  it('executeTool() accepts an array input (arrays are objects), and rejects a non-object with TypeError', async () => {
    const execute = async (input) => input;
    await globalThis.document.modelContext.registerTool({ name: 'typed_tool', description: 'Expects an object', execute });
    const [tool] = await globalThis.document.modelContext.getTools();

    await expect(globalThis.document.modelContext.executeTool(tool, [1, 2, 3])).resolves.toBe(JSON.stringify([1, 2, 3]));
    await expect(globalThis.document.modelContext.executeTool(tool, 'not an object'))
      .rejects.toThrow(TypeError);
    await expect(globalThis.document.modelContext.executeTool(tool, null))
      .rejects.toThrow(TypeError);
  });

  it('fires toolactivated for every execution, right as it starts', async () => {
    await globalThis.document.modelContext.registerTool({
      name: 'activated_tool',
      description: 'Triggers toolactivated',
      execute: async () => 'done',
    });
    const [tool] = await globalThis.document.modelContext.getTools();

    const activations = [];
    globalThis.document.modelContext.addEventListener('toolactivated', (e) => activations.push(e.toolName));
    await globalThis.document.modelContext.executeTool(tool, {});
    expect(activations).toEqual(['activated_tool']);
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

  it('title is "" when missing, and annotations is null when omitted entirely', async () => {
    await globalThis.document.modelContext.registerTool({
      name: 'plain_tool',
      description: 'No title or annotations',
      execute: async () => ({}),
    });
    const [tool] = await globalThis.document.modelContext.getTools();
    expect(tool.title).toBe('');
    expect(tool.annotations).toBeNull();
  });

  it('waitForToolsUntil() requires an argument', () => {
    expect(() => globalThis.document.modelContext.waitForToolsUntil()).toThrow(TypeError);
  });

  it('title is a USVString: a lone surrogate is replaced with U+FFFD, and a non-string is converted with String(), not dropped to ""', async () => {
    await globalThis.document.modelContext.registerTool({
      name: 'lone_tool', description: 'd', execute: async () => ({}), title: 'x\uD800y',
    });
    await globalThis.document.modelContext.registerTool({
      name: 'num_tool', description: 'd', execute: async () => ({}), title: 42,
    });
    const tools = Object.fromEntries((await globalThis.document.modelContext.getTools()).map((t) => [t.name, t]));
    expect(tools.lone_tool.title).toBe('x�y');
    expect(tools.num_tool.title).toBe('42');
  });

  it("registerTool()'s promise settles in a later task, so an abort right after the call still rejects it", async () => {
    const mc = globalThis.document.modelContext;
    const controller = new AbortController();
    const call = mc.registerTool({ name: 'deferred_tool', description: 'd', execute: async () => ({}) }, { signal: controller.signal });
    controller.abort('why');
    await expect(call).rejects.toBe('why');
    expect((await mc.getTools()).some((t) => t.name === 'deferred_tool')).toBe(false);
  });

  it('executeTool() abort window A: abort, then the callback resolves in the same task — rejects, not resolves; toolcancel still fires', async () => {
    const mc = globalThis.document.modelContext;
    let resolveCb;
    await mc.registerTool({ name: 'win_a', description: 'd', execute: () => new Promise((r) => { resolveCb = r; }) });
    const [tool] = await mc.getTools();
    const cancels = [];
    mc.addEventListener('toolcancel', () => cancels.push(1));
    const controller = new AbortController();
    const call = mc.executeTool(tool, {}, { signal: controller.signal });
    controller.abort('caller abort');
    resolveCb('late');
    await expect(call).rejects.toBe('caller abort');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(cancels.length).toBe(1);
  });

  it('executeTool() abort window B: a synchronous result, then abort in the same task — rejects, not resolves', async () => {
    const mc = globalThis.document.modelContext;
    await mc.registerTool({ name: 'win_b', description: 'd', execute: () => 'sync value' });
    const [tool] = await mc.getTools();
    const cancels = [];
    mc.addEventListener('toolcancel', () => cancels.push(1));
    const controller = new AbortController();
    const call = mc.executeTool(tool, {}, { signal: controller.signal });
    controller.abort('caller abort');
    await expect(call).rejects.toBe('caller abort');
    await new Promise((r) => setTimeout(r, 0));
    expect(cancels.length).toBe(1);
  });

  it("executeTool() abort window C: abort right after the call already finished fires neither toolcancel nor the finished callback's own abort", async () => {
    const mc = globalThis.document.modelContext;
    let cbSignal;
    await mc.registerTool({
      name: 'win_c', description: 'd', execute: async (_input, { signal }) => { cbSignal = signal; return 'done'; },
    });
    const [tool] = await mc.getTools();
    const cancels = [];
    mc.addEventListener('toolcancel', () => cancels.push(1));
    const controller = new AbortController();
    let result;
    await new Promise((done) => {
      mc.executeTool(tool, {}, { signal: controller.signal }).then((r) => {
        result = r;
        controller.abort('cleanup after completion');
        done();
      });
    });
    expect(result).toBe('"done"');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(cancels.length).toBe(0);
    expect(cbSignal.aborted).toBe(false);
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
