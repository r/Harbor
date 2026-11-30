/**
 * document.modelContext, run against the real injected.ts. Follows the
 * WebMCP draft (https://webmachinelearning.github.io/webmcp/): an
 * EventTarget that is a [SameObject], async registerTool with an `execute`
 * callback, unregistration by aborting the registration's signal,
 * getTools()/executeTool(), waitForToolsUntil(), and the toolchange /
 * toolactivated / toolcancel events. `navigator.modelContext`, `addTool`,
 * `removeTool`, the `tools` getter and the `handler` alias — Harbor's older
 * surface, from before the draft settled — are gone, with no replacement.
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../injected.ts', import.meta.url), 'utf8');
const script = transformSync(source, { loader: 'ts', format: 'iife' }).code;

function page({ origin = 'https://tale.example' } = {}) {
  const window = { addEventListener: vi.fn(), dispatchEvent: vi.fn(), postMessage: vi.fn() };
  const navigator = {};
  const document = { querySelector: () => null, getElementById: () => null };
  runInNewContext(script, {
    window, navigator, document, crypto: webcrypto,
    console: { debug: vi.fn(), warn: vi.fn() },
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    DOMException, AbortController, AbortSignal,
    setTimeout, clearTimeout, Map, Set, Date, Math,
    // `LanguageModel extends EventTarget` and `ToolCancelEvent`/
    // `ToolActivatedEvent extends Event`, evaluated when the class
    // declarations run, regardless of whether a test ever touches them.
    EventTarget, Event, DOMException,
    URL, location: { origin },
  });
  return { window, navigator, document, mc: document.modelContext };
}

const tool = (name, extra = {}) => ({
  name, description: `${name} tool`, inputSchema: { type: 'object' }, execute: vi.fn(async () => `${name} ran`), ...extra,
});

describe('modelContext exposure', () => {
  it('is on document, not navigator, and is a [SameObject]', () => {
    const { document, navigator } = page();
    expect(document.modelContext).toBeDefined();
    expect(navigator.modelContext).toBeUndefined();
    expect(document.modelContext).toBe(document.modelContext);
  });

  it('is an EventTarget', () => {
    const { mc } = page();
    expect(mc).toBeInstanceOf(EventTarget);
    expect(typeof mc.addEventListener).toBe('function');
  });

  it('exposes Tool, ToolActivatedEvent and ToolCancelEvent as global constructors', () => {
    const { window } = page();
    expect(typeof window.Tool).toBe('function');
    expect(typeof window.ToolActivatedEvent).toBe('function');
    expect(typeof window.ToolCancelEvent).toBe('function');
  });

  it('a page cannot construct its own Tool (no listed WebIDL constructor)', () => {
    const { window } = page();
    expect(() => new window.Tool()).toThrow(/Illegal constructor/);
  });

  it('ToolActivatedEvent and ToolCancelEvent take a type and { toolName }', () => {
    const { window } = page();
    const activated = new window.ToolActivatedEvent('toolactivated', { toolName: 'go_to' });
    expect(activated.toolName).toBe('go_to');
    expect(activated.type).toBe('toolactivated');
    const cancel = new window.ToolCancelEvent('toolcancel');
    expect(cancel.toolName).toBe('');
  });

  it('has no navigator.modelContext, addTool, removeTool, tools getter or handler alias', async () => {
    const { mc } = page();
    expect(mc.addTool).toBeUndefined();
    expect(mc.removeTool).toBeUndefined();
    expect(mc.tools).toBeUndefined();
    await expect(mc.registerTool({ name: 'x', description: 'x', handler: () => 1 }))
      .rejects.toMatchObject({ name: 'TypeError' });
  });
});

describe('registerTool', () => {
  it('resolves to undefined and the tool is listed by getTools()', async () => {
    const { mc } = page();
    await expect(mc.registerTool(tool('reading_position'))).resolves.toBeUndefined();
    const tools = await mc.getTools();
    expect(tools.map(t => t.name)).toEqual(['reading_position']);
  });

  it('runs execute with the input and a signal when executeTool() calls it', async () => {
    const { mc } = page();
    const t = tool('go_to');
    await mc.registerTool(t);
    const [registered] = await mc.getTools();
    const result = await mc.executeTool(registered, { anchor: 'p3' });
    expect(result).toBe(JSON.stringify('go_to ran'));
    expect(t.execute).toHaveBeenCalledTimes(1);
    const [input, options] = t.execute.mock.calls[0];
    expect(input).toEqual({ anchor: 'p3' });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ['a duplicate name', async (mc) => { await mc.registerTool(tool('dup')); return mc.registerTool(tool('dup')); }],
    ['an empty name', (mc) => mc.registerTool(tool(''))],
    ['a name with a space', (mc) => mc.registerTool(tool('two words'))],
    ['a name with a slash', (mc) => mc.registerTool(tool('a/b'))],
    ['a name longer than 128', (mc) => mc.registerTool(tool('x'.repeat(129)))],
    ['an empty description', (mc) => mc.registerTool(tool('nodesc', { description: '' }))],
  ])('rejects %s with InvalidStateError', async (_label, run) => {
    const { mc } = page();
    await expect(run(mc)).rejects.toMatchObject({ name: 'InvalidStateError' });
  });

  it('accepts the full name alphabet: letters, digits, _ - .', async () => {
    const { mc } = page();
    await expect(mc.registerTool(tool('Az09_-.'))).resolves.toBeUndefined();
  });

  it('rejects a missing execute with a TypeError', async () => {
    const { mc } = page();
    await expect(mc.registerTool({ name: 'x', description: 'x' })).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('unregisters the tool when its signal aborts', async () => {
    const { mc } = page();
    const controller = new AbortController();
    await mc.registerTool(tool('temp'), { signal: controller.signal });
    expect((await mc.getTools()).map(t => t.name)).toEqual(['temp']);
    controller.abort();
    expect(await mc.getTools()).toEqual([]);
  });

  it('aborting a stale signal leaves a re-registered tool of the same name alone', async () => {
    const { mc } = page();
    const first = new AbortController();
    await mc.registerTool(tool('again'), { signal: first.signal });
    first.abort();
    await mc.registerTool(tool('again'));
    // A second abort of the already-fired signal must not touch the new registration.
    expect((await mc.getTools()).map(t => t.name)).toEqual(['again']);
  });

  it('rejects with the abort reason when the signal is already aborted', async () => {
    const { mc } = page();
    const controller = new AbortController();
    const reason = new Error('gone');
    controller.abort(reason);
    await expect(mc.registerTool(tool('late'), { signal: controller.signal })).rejects.toBe(reason);
    expect(await mc.getTools()).toEqual([]);
  });

  it('rejects a non-empty exposedTo with NotSupportedError', async () => {
    const { mc } = page();
    await expect(mc.registerTool(tool('shared'), { exposedTo: ['https://other.example'] }))
      .rejects.toMatchObject({ name: 'NotSupportedError' });
    expect(await mc.getTools()).toEqual([]);
    await expect(mc.registerTool(tool('mine'), { exposedTo: [] })).resolves.toBeUndefined();
  });

  it('rejects a non-object inputSchema with a TypeError', async () => {
    const { mc } = page();
    await expect(mc.registerTool(tool('x', { inputSchema: 'nope' }))).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('rejects a circular inputSchema with the exception JSON.stringify threw', async () => {
    const { mc } = page();
    const circular = {};
    circular.self = circular;
    await expect(mc.registerTool(tool('x', { inputSchema: circular }))).rejects.toThrow(/circular/);
  });

  it('rejects an outputSchema that serializes to undefined with a TypeError', async () => {
    const { mc } = page();
    await expect(mc.registerTool(tool('x', { outputSchema: () => 1 }))).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('fires toolchange once per registration and once per unregistration', async () => {
    const { mc } = page();
    const seen = [];
    mc.addEventListener('toolchange', () => seen.push('change'));
    await mc.registerTool(tool('a'));
    expect(seen).toEqual(['change']);
    const controller = new AbortController();
    await mc.registerTool(tool('b'), { signal: controller.signal });
    expect(seen).toEqual(['change', 'change']);
    controller.abort();
    expect(seen).toEqual(['change', 'change', 'change']);
  });

  it('ontoolchange is an event-handler attribute: set, get, replace, clear', async () => {
    const { mc } = page();
    const first = vi.fn();
    mc.ontoolchange = first;
    expect(mc.ontoolchange).toBe(first);
    await mc.registerTool(tool('a'));
    expect(first).toHaveBeenCalledTimes(1);
    const second = vi.fn();
    mc.ontoolchange = second;
    await mc.registerTool(tool('b'));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    mc.ontoolchange = null;
    await mc.registerTool(tool('c'));
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('ontoolactivated and ontoolcancel are defined but toolactivated never fires on its own', async () => {
    const { mc, window } = page();
    const activated = vi.fn();
    mc.ontoolactivated = activated;
    expect(mc.ontoolactivated).toBe(activated);
    await mc.registerTool(tool('a'));
    expect(activated).not.toHaveBeenCalled();
    // The constructor and dispatch still work (HBR-186 will fire it from forms).
    mc.dispatchEvent(new window.ToolActivatedEvent('toolactivated', { toolName: 'a' }));
    expect(activated).toHaveBeenCalledTimes(1);
  });
});

describe('getTools', () => {
  it('sorts by name in code-unit order', async () => {
    const { mc } = page();
    await mc.registerTool(tool('b'));
    await mc.registerTool(tool('A'));
    await mc.registerTool(tool('a'));
    const names = (await mc.getTools()).map(t => t.name);
    expect(names).toEqual(['A', 'a', 'b']);
  });

  it('each Tool has name, title, description, schemas, source, origin and annotations', async () => {
    const { mc, window } = page({ origin: 'https://tale.example' });
    await mc.registerTool({
      name: 'mark', title: 'Mark a plan', description: 'Marks it',
      inputSchema: { type: 'object' }, outputSchema: { type: 'object', properties: { ok: {} } },
      annotations: { readOnlyHint: true }, execute: async () => 'ok',
    });
    const [t] = await mc.getTools();
    expect(t.name).toBe('mark');
    expect(t.title).toBe('Mark a plan');
    expect(t.description).toBe('Marks it');
    expect(t.inputSchema).toEqual({ type: 'object' });
    expect(t.outputSchema).toEqual({ type: 'object', properties: { ok: {} } });
    expect(t.source).toBe(window);
    expect(t.origin).toBe('https://tale.example');
    expect(t.annotations).toEqual({ readOnlyHint: true });
  });

  it('a tool registered with no title, outputSchema or annotations has none', async () => {
    const { mc } = page();
    await mc.registerTool(tool('plain'));
    const [t] = await mc.getTools();
    expect(t.title).toBeUndefined();
    expect(t.outputSchema).toBeNull();
    expect(t.annotations).toBeNull();
  });

  it('a non-empty fromOrigins adds nothing: the result is the same tools', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a'));
    const withOrigins = await mc.getTools({ fromOrigins: ['https://tale.example'] });
    expect(withOrigins.map(t => t.name)).toEqual(['a']);
  });

  it('rejects an invalid fromOrigins URL with SecurityError', async () => {
    const { mc } = page();
    await expect(mc.getTools({ fromOrigins: ['not a url'] })).rejects.toMatchObject({ name: 'SecurityError' });
  });

  it('rejects a fromOrigins origin that is not potentially trustworthy with SecurityError', async () => {
    const { mc } = page();
    await expect(mc.getTools({ fromOrigins: ['http://example.com'] })).rejects.toMatchObject({ name: 'SecurityError' });
  });

  it('accepts a potentially trustworthy fromOrigins origin (https, localhost)', async () => {
    const { mc } = page();
    await expect(mc.getTools({ fromOrigins: ['https://example.com', 'http://localhost:3000'] })).resolves.toEqual([]);
  });
});

describe('executeTool', () => {
  it('resolves to the JSON string of the execute callback\'s result', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a', { execute: async () => ({ ok: true }) }));
    const [t] = await mc.getTools();
    await expect(mc.executeTool(t, {})).resolves.toBe(JSON.stringify({ ok: true }));
  });

  it('an omitted input means {}', async () => {
    const { mc } = page();
    const execute = vi.fn(async () => 'done');
    await mc.registerTool(tool('a', { execute }));
    const [t] = await mc.getTools();
    await mc.executeTool(t);
    expect(execute.mock.calls[0][0]).toEqual({});
  });

  it('rejects a non-plain-object input with DataError', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a'));
    const [t] = await mc.getTools();
    await expect(mc.executeTool(t, 'nope')).rejects.toMatchObject({ name: 'DataError' });
    await expect(mc.executeTool(t, ['nope'])).rejects.toMatchObject({ name: 'DataError' });
  });

  it('rejects with NotFoundError once the tool is unregistered, even for a Tool from an earlier getTools()', async () => {
    const { mc } = page();
    const controller = new AbortController();
    await mc.registerTool(tool('a'), { signal: controller.signal });
    const [t] = await mc.getTools();
    controller.abort();
    await expect(mc.executeTool(t, {})).rejects.toMatchObject({ name: 'NotFoundError' });
  });

  it('rejects with NotFoundError for a Tool whose name was re-registered under a new tool', async () => {
    const { mc } = page();
    const controller = new AbortController();
    await mc.registerTool(tool('a'), { signal: controller.signal });
    const [stale] = await mc.getTools();
    controller.abort();
    await mc.registerTool(tool('a'));
    await expect(mc.executeTool(stale, {})).rejects.toMatchObject({ name: 'NotFoundError' });
    // The new registration is itself callable.
    const [fresh] = await mc.getTools();
    await expect(mc.executeTool(fresh, {})).resolves.toBeDefined();
  });

  it('rejects with OperationError when the execute callback rejects', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a', { execute: async () => { throw new Error('boom'); } }));
    const [t] = await mc.getTools();
    await expect(mc.executeTool(t, {})).rejects.toMatchObject({ name: 'OperationError', message: 'boom' });
  });

  it('rejects with OperationError when the result cannot be serialized', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a', { execute: async () => () => 1 }));
    const [t] = await mc.getTools();
    await expect(mc.executeTool(t, {})).rejects.toMatchObject({ name: 'OperationError' });
  });

  it('rejects with the abort reason and fires toolcancel when the caller signal aborts', async () => {
    const { mc } = page();
    let seenSignal;
    await mc.registerTool(tool('a', {
      execute: (_input, { signal }) => { seenSignal = signal; return new Promise(() => {}); },
    }));
    const [t] = await mc.getTools();
    const cancels = [];
    mc.addEventListener('toolcancel', (e) => cancels.push(e.toolName));
    const controller = new AbortController();
    const reason = new Error('cancelled by the caller');
    const call = mc.executeTool(t, {}, { signal: controller.signal });
    controller.abort(reason);
    await expect(call).rejects.toBe(reason);
    expect(seenSignal.aborted).toBe(true);
    expect(cancels).toEqual(['a']);
  });

  it('rejects immediately when the caller signal is already aborted', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a', { execute: () => new Promise(() => {}) }));
    const [t] = await mc.getTools();
    const controller = new AbortController();
    const reason = new Error('already gone');
    controller.abort(reason);
    await expect(mc.executeTool(t, {}, { signal: controller.signal })).rejects.toBe(reason);
  });

  it('rejects with a TypeError when not given a Tool', async () => {
    const { mc } = page();
    await expect(mc.executeTool({ name: 'a' }, {})).rejects.toMatchObject({ name: 'TypeError' });
  });

  it("needs no Harbor permission and never reaches the background", async () => {
    const { mc, window } = page();
    await mc.registerTool(tool('a', { execute: async () => 'local only' }));
    const [t] = await mc.getTools();
    // registerTool's own page_tools.sync (for the agent path) is the only
    // expected postMessage; executeTool itself must add none of its own —
    // it runs the page's own callback directly, never through the
    // background.
    window.postMessage.mockClear();
    await mc.executeTool(t, {});
    expect(window.postMessage).not.toHaveBeenCalled();
  });
});

describe('waitForToolsUntil', () => {
  it('returns undefined', () => {
    const { mc } = page();
    expect(mc.waitForToolsUntil(Promise.resolve())).toBeUndefined();
  });

  it('holds the page_tools.sync flush until the promise settles', async () => {
    vi.useFakeTimers();
    try {
      const { mc, window } = page();
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      mc.waitForToolsUntil(held);
      await mc.registerTool(tool('a'));
      await vi.advanceTimersByTimeAsync(0);
      expect(window.postMessage).not.toHaveBeenCalled();
      release();
      await held;
      await vi.advanceTimersByTimeAsync(0);
      expect(window.postMessage).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds the flush for at most 10 seconds even if the promise never settles', async () => {
    vi.useFakeTimers();
    try {
      const { mc, window } = page();
      mc.waitForToolsUntil(new Promise(() => {}));
      await mc.registerTool(tool('a'));
      await vi.advanceTimersByTimeAsync(0);
      expect(window.postMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(window.postMessage).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
