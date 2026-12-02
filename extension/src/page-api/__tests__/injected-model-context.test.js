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
  const listeners = [];
  const window = {
    addEventListener: (type, l) => { if (type === 'message') listeners.push(l); },
    dispatchEvent: vi.fn(),
    postMessage: vi.fn(),
  };
  const navigator = {};
  // A fresh class each call (not a plain object, and not shared across
  // tests): document.modelContext resolves through Document.prototype, the
  // way the IDL conformance fix requires, and injected.ts only defines
  // that accessor once per Document.prototype — a shared class across
  // tests would make every test after the first see the previous test's
  // modelContext instance.
  class Document {
    readyState = 'complete';
    querySelector() { return null; }
    getElementById() { return null; }
    addEventListener() {}
    removeEventListener() {}
    get implementation() {
      return { createHTMLDocument: () => new Document() };
    }
  }
  const document = new Document();
  runInNewContext(script, {
    window, navigator, document, Document, crypto: webcrypto,
    console: { debug: vi.fn(), warn: vi.fn() },
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    DOMException, AbortController, AbortSignal,
    setTimeout, clearTimeout, queueMicrotask, MessageChannel, Map, Set, Date, Math,
    // `LanguageModel extends EventTarget` and `ToolCancelEvent`/
    // `ToolActivatedEvent extends Event`, evaluated when the class
    // declarations run, regardless of whether a test ever touches them.
    EventTarget, Event, DOMException,
    URL, location: { origin },
  });
  // The content script's readiness ping, so injected.ts flushes any
  // request it queued while waiting for it — waitForToolsUntil's
  // flush below posts page_tools.sync through this same transport.
  listeners.forEach((l) => l({ source: window, data: { channel: 'harbor_page_api', contentScriptReady: true } }));
  // Module load also posts its own pageScriptReady announcement; clear it
  // so a test's own postMessage assertions start from a clean spy.
  window.postMessage.mockClear();
  return { window, navigator, document, Document, mc: document.modelContext };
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

  it('accepts a valid, potentially trustworthy exposedTo entry, with no effect (no other frame to reach)', async () => {
    const { mc } = page();
    await expect(mc.registerTool(tool('shared'), { exposedTo: ['https://other.example'] })).resolves.toBeUndefined();
    await expect(mc.registerTool(tool('local'), { exposedTo: ['http://localhost:3000'] })).resolves.toBeUndefined();
    await expect(mc.registerTool(tool('mine'), { exposedTo: [] })).resolves.toBeUndefined();
    expect((await mc.getTools()).map(t => t.name).sort()).toEqual(['local', 'mine', 'shared']);
  });

  it.each([
    ['an invalid URL', '/'],
    ['a non-trustworthy origin (http)', 'http://example.com'],
    ['a non-URL scheme', '*'],
  ])('rejects exposedTo containing %s with SecurityError', async (_label, origin) => {
    const { mc } = page();
    await expect(mc.registerTool(tool('x'), { exposedTo: [origin] })).rejects.toMatchObject({ name: 'SecurityError' });
    expect(await mc.getTools()).toEqual([]);
  });

  it('checks the signal before exposedTo: an already-aborted signal rejects with its reason, not SecurityError', async () => {
    const { mc } = page();
    const controller = new AbortController();
    const reason = 'aborted';
    controller.abort(reason);
    await expect(mc.registerTool(tool('x'), { signal: controller.signal, exposedTo: ['about:blank#invalid'] }))
      .rejects.toBe(reason);
  });

  it("aborting a failed registration's signal does not unregister a later tool of the same name", async () => {
    const { mc } = page();
    const ac1 = new AbortController();
    await expect(mc.registerTool(tool('shared'), { signal: ac1.signal, exposedTo: ['http://insecure.example'] }))
      .rejects.toMatchObject({ name: 'SecurityError' });
    await mc.registerTool(tool('shared'));
    ac1.abort();
    expect((await mc.getTools()).map(t => t.name)).toEqual(['shared']);
  });

  it.each([
    ['empty', ''],
    ['a single space', ' '],
    ['only ASCII whitespace', ' \t\n\f\r '],
  ])('rejects a description that is %s with InvalidStateError', async (_label, description) => {
    const { mc } = page();
    await expect(mc.registerTool(tool('x', { description }))).rejects.toMatchObject({ name: 'InvalidStateError' });
  });

  it('accepts a description with non-ASCII whitespace (U+000B, U+00A0) or padding', async () => {
    const { mc } = page();
    await expect(mc.registerTool(tool('a', { description: '\v' }))).resolves.toBeUndefined();
    await expect(mc.registerTool(tool('b', { description: ' ' }))).resolves.toBeUndefined();
    await expect(mc.registerTool(tool('c', { description: ' leading space' }))).resolves.toBeUndefined();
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
    expect(t.annotations).toEqual({ readOnlyHint: true, untrustedContentHint: false, consequentialHint: false, debugging: false });
  });

  it('a tool registered with no title, outputSchema or annotations has none', async () => {
    const { mc } = page();
    await mc.registerTool(tool('plain'));
    const [t] = await mc.getTools();
    expect(t.title).toBe('');
    expect(t.outputSchema).toBeNull();
    expect(t.annotations).toBeNull();
  });

  it('title is a USVString: a lone surrogate is replaced with U+FFFD, and a non-string is converted with String(), not dropped to ""', async () => {
    const { mc } = page();
    await mc.registerTool(tool('lone', { title: 'x\uD800y' }));
    await mc.registerTool(tool('num', { title: 42 }));
    const tools = Object.fromEntries((await mc.getTools()).map((t) => [t.name, t]));
    expect(tools.lone.title).toBe('x�y');
    expect(tools.num.title).toBe('42');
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

  it('runs with an array input, since arrays are objects', async () => {
    const { mc } = page();
    const execute = vi.fn(async (args) => args);
    await mc.registerTool(tool('a', { execute }));
    const [t] = await mc.getTools();
    await expect(mc.executeTool(t, [1, 2, 3])).resolves.toBe(JSON.stringify([1, 2, 3]));
    expect(execute.mock.calls[0][0]).toEqual([1, 2, 3]);
  });

  it.each([
    ['a string', 'nope'],
    ['a number', 123],
    ['a boolean', true],
    ['null', null],
    ['a bigint', 10n],
  ])('rejects %s input with a TypeError, not DataError', async (_label, input) => {
    const { mc } = page();
    await mc.registerTool(tool('a'));
    const [t] = await mc.getTools();
    await expect(mc.executeTool(t, input)).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('rejects an object whose toJSON() returns undefined with a TypeError', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a'));
    const [t] = await mc.getTools();
    await expect(mc.executeTool(t, { toJSON: () => undefined })).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('rejects a circular input object with a TypeError', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a'));
    const [t] = await mc.getTools();
    const circular = {};
    circular.self = circular;
    await expect(mc.executeTool(t, circular)).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('rejects an object with a BigInt property with a TypeError', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a'));
    const [t] = await mc.getTools();
    await expect(mc.executeTool(t, { big: 10n })).rejects.toMatchObject({ name: 'TypeError' });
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
      // Not awaited: registerTool()'s own promise now settles in a later
      // task (fake timers won't advance until asked), but the actual
      // registration — and the sync it schedules — happens synchronously,
      // before this call even returns.
      mc.registerTool(tool('a'));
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
      mc.registerTool(tool('a'));
      await vi.advanceTimersByTimeAsync(0);
      expect(window.postMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(window.postMessage).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('IDL conformance (idlharness-style checks)', () => {
  it('ModelContext is exposed as a global, and document.modelContext is an instance of it', () => {
    const { window, mc } = page();
    expect(typeof window.ModelContext).toBe('function');
    expect(mc).toBeInstanceOf(window.ModelContext);
  });

  it('new ModelContext() is an illegal constructor', () => {
    const { window } = page();
    expect(() => new window.ModelContext()).toThrow(/Illegal constructor/);
  });

  // esbuild's `bundle: true` (the real build — extension/build.mjs — unlike
  // the unbundled `transformSync` every other test in this file uses)
  // renames a class to `_Name` when the class refers to its own outer
  // binding by name from inside its own body (confirmed directly against
  // this project's esbuild). That broke `Tool.name` in a real build,
  // caught only by the WPT idlharness run (RESULTS.md), not by this file's
  // other tests. `Tool`'s static methods use `this`, not `Tool`, inside
  // their own bodies to avoid it; this is the regression test for that.
  it.each(['Tool', 'ModelContext', 'ToolActivatedEvent', 'ToolCancelEvent'])(
    "%s.name survives a real bundled build (esbuild's bundle: true)",
    async (name) => {
      const { build } = await import('esbuild');
      const result = await build({
        stdin: { contents: source, loader: 'ts', sourcefile: 'injected.ts' },
        bundle: true, format: 'iife', target: ['es2022'], write: false,
      });
      const code = result.outputFiles[0].text;
      expect(code).not.toContain(`class _${name}`);
      const win = { addEventListener: vi.fn(), dispatchEvent: vi.fn(), postMessage: vi.fn() };
      class Document {
        readyState = 'complete';
        querySelector() { return null; }
        getElementById() { return null; }
        addEventListener() {}
        removeEventListener() {}
      }
      const doc = new Document();
      runInNewContext(code, {
        window: win, navigator: {}, document: doc, Document, crypto: webcrypto,
        console: { debug: vi.fn(), warn: vi.fn() },
        CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
        DOMException, AbortController, AbortSignal,
        setTimeout, clearTimeout, queueMicrotask, MessageChannel, Map, Set, Date, Math,
        EventTarget, Event, URL, location: { origin: 'https://tale.example' },
      });
      expect(win[name].name).toBe(name);
    },
  );

  it.each(['ModelContext', 'Tool', 'ToolActivatedEvent', 'ToolCancelEvent'])(
    '%s is writable, configurable and non-enumerable on window, like a WebIDL interface object',
    (name) => {
      const { window } = page();
      const d = Object.getOwnPropertyDescriptor(window, name);
      expect(d.writable).toBe(true);
      expect(d.configurable).toBe(true);
      expect(d.enumerable).toBe(false);
    },
  );

  it('Tool.length is 0, and new Tool() throws', () => {
    const { window } = page();
    expect(window.Tool.length).toBe(0);
    expect(() => new window.Tool()).toThrow(/Illegal constructor/);
  });

  // The vm sandbox has its own TypeError, distinct from this file's, so
  // `.toThrow(TypeError)` can't be used across that boundary (same reason
  // other tests in this file assert `{ name: 'TypeError' }` instead) — the
  // thrown value here isn't even a DOMException-style object with a
  // `.name`, so check its constructor's name instead.
  const throwsVmTypeError = (fn) => {
    let error;
    try { fn(); } catch (e) { error = e; }
    expect(error).toBeDefined();
    expect(error.constructor.name).toBe('TypeError');
  };

  it.each(['name', 'title', 'description', 'inputSchema', 'outputSchema', 'source', 'origin', 'annotations'])(
    'Tool.prototype.%s is an enumerable accessor that brand-checks its receiver',
    (attr) => {
      const { window } = page();
      const d = Object.getOwnPropertyDescriptor(window.Tool.prototype, attr);
      expect(d.enumerable).toBe(true);
      expect(typeof d.get).toBe('function');
      throwsVmTypeError(() => d.get.call(window.Tool.prototype));
      throwsVmTypeError(() => d.get.call({}));
    },
  );

  it.each(['ontoolchange', 'ontoolactivated', 'ontoolcancel'])(
    'ModelContext.prototype.%s is an enumerable accessor',
    (attr) => {
      const { window } = page();
      const d = Object.getOwnPropertyDescriptor(window.ModelContext.prototype, attr);
      expect(d.enumerable).toBe(true);
      expect(typeof d.get).toBe('function');
      expect(typeof d.set).toBe('function');
    },
  );

  it.each(['registerTool', 'waitForToolsUntil', 'getTools', 'executeTool'])(
    'ModelContext.prototype.%s is on the prototype, not the instance',
    (op) => {
      const { window, mc } = page();
      expect(Object.prototype.hasOwnProperty.call(mc, op)).toBe(false);
      expect(typeof window.ModelContext.prototype[op]).toBe('function');
    },
  );

  it('operation lengths count only the required arguments', () => {
    const { window } = page();
    expect(window.ModelContext.prototype.registerTool.length).toBe(1);
    expect(window.ModelContext.prototype.waitForToolsUntil.length).toBe(1);
    expect(window.ModelContext.prototype.getTools.length).toBe(0);
    expect(window.ModelContext.prototype.executeTool.length).toBe(1);
  });

  it('ModelContext.prototype.waitForToolsUntil brand-checks its receiver (throws synchronously: not async)', () => {
    const { window } = page();
    // `this = null` makes the `#brand in this` check itself throw its own
    // TypeError, before reaching this method's own "Illegal invocation"
    // message — still a brand-check failure, still a TypeError.
    throwsVmTypeError(() => window.ModelContext.prototype.waitForToolsUntil.call(null, Promise.resolve()));
    expect(() => window.ModelContext.prototype.waitForToolsUntil.call({}, Promise.resolve()))
      .toThrow(/Illegal invocation/);
  });

  it.each(['registerTool', 'getTools', 'executeTool'])(
    'ModelContext.prototype.%s brand-checks its receiver (rejects: an async WebIDL operation)',
    async (op) => {
      const { window } = page();
      await expect(window.ModelContext.prototype[op].call(null, {}, {})).rejects.toMatchObject({ name: 'TypeError' });
    },
  );

  it.each(['toolName'])('%s is a prototype getter on both ToolActivatedEvent and ToolCancelEvent', (attr) => {
    const { window } = page();
    for (const ctor of [window.ToolActivatedEvent, window.ToolCancelEvent]) {
      const d = Object.getOwnPropertyDescriptor(ctor.prototype, attr);
      expect(d).toBeDefined();
      expect(typeof d.get).toBe('function');
    }
  });

  it('document.modelContext is an accessor on Document.prototype, not an own property on document', () => {
    const { document, Document } = page();
    expect(Object.prototype.hasOwnProperty.call(document, 'modelContext')).toBe(false);
    const d = Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext');
    expect(d).toBeDefined();
    expect(typeof d.get).toBe('function');
  });

  it('document.modelContext returns the same object every time (SameObject), even via the prototype accessor', () => {
    const { document } = page();
    expect(document.modelContext).toBe(document.modelContext);
  });

  it('Document.prototype.modelContext brand-checks its receiver', () => {
    const { Document } = page();
    const d = Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext');
    let error;
    try { d.get.call({}); } catch (e) { error = e; }
    expect(error).toBeDefined();
    expect(error.constructor.name).toBe('TypeError');
  });

  it("Document.prototype.modelContext's getter function is named \"get modelContext\", per WebIDL", () => {
    const { Document } = page();
    const d = Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext');
    expect(d.get.name).toBe('get modelContext');
  });
});

describe('toolactivated (amended: fires for every execution)', () => {
  it('fires once per executeTool() call, right after invoking execute (not after it settles)', async () => {
    const { mc } = page();
    const order = [];
    mc.addEventListener('toolactivated', (e) => order.push(['toolactivated', e.toolName]));
    let started;
    const startedP = new Promise((r) => { started = r; });
    await mc.registerTool(tool('a', { execute: () => { order.push(['execute started']); started(); return new Promise(() => {}); } }));
    const [t] = await mc.getTools();
    const call = mc.executeTool(t, {});
    void call.catch(() => {});
    await startedP;
    expect(order).toEqual([['execute started'], ['toolactivated', 'a']]);
  });

  // Firing toolactivated for an agent-relayed call (runPageToolCall) is
  // covered in injected-page-tools-relay.test.js, which already has the
  // page_tools.call delivery harness this needs.

  it('ToolActivatedEvent carries the instance that getTools() returns via events[0] instanceof ToolActivatedEvent', async () => {
    const { mc, window } = page();
    const events = [];
    mc.addEventListener('toolactivated', (e) => events.push(e));
    await mc.registerTool(tool('a', { execute: async () => 'result' }));
    const [t] = await mc.getTools();
    await mc.executeTool(t, {});
    expect(events).toHaveLength(1);
    expect(events[0]).toBeInstanceOf(window.ToolActivatedEvent);
    expect(events[0].toolName).toBe('a');
  });
});

describe('executeTool abort (amended order and already-aborted case)', () => {
  it('an already-aborted signal rejects with the reason, without running execute or firing toolcancel', async () => {
    const { mc } = page();
    const execute = vi.fn();
    const cancels = [];
    mc.addEventListener('toolcancel', () => cancels.push(1));
    await mc.registerTool(tool('a', { execute }));
    const [t] = await mc.getTools();
    const controller = new AbortController();
    const reason = 'already aborted';
    controller.abort(reason);
    await expect(mc.executeTool(t, {}, { signal: controller.signal })).rejects.toBe(reason);
    expect(execute).not.toHaveBeenCalled();
    expect(cancels).toEqual([]);
  });

  it('rejects synchronously (no extra microtask ticks) when already aborted', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a', { execute: vi.fn() }));
    const [t] = await mc.getTools();
    const controller = new AbortController();
    controller.abort('already aborted');
    let rejected = null;
    mc.executeTool(t, {}, { signal: controller.signal }).catch((e) => { rejected = e; });
    await Promise.resolve();
    expect(rejected).toBe('already aborted');
  });

  it('on mid-call abort: rejects first, then aborts the callback signal with an AbortError DOMException, then fires toolcancel', async () => {
    const { mc } = page();
    const order = [];
    let callbackSignal;
    let started;
    const startedP = new Promise((r) => { started = r; });
    await mc.registerTool(tool('a', {
      execute: (_input, { signal }) => new Promise(() => {
        callbackSignal = signal;
        signal.addEventListener('abort', () => order.push(['signal_aborted', signal.reason]));
        started();
      }),
    }));
    const [t] = await mc.getTools();
    mc.addEventListener('toolcancel', () => order.push(['toolcancel']));
    const controller = new AbortController();
    const call = mc.executeTool(t, {}, { signal: controller.signal });
    // Attached before abort(), so the rejection reaction is already queued
    // by the time onAbort's own deferred (queueMicrotask) steps run —
    // otherwise attaching .catch() after an already-settled promise would
    // queue this reaction too late to show the real order.
    const rejection = call.catch((e) => order.push(['execution_rejected', e]));
    await startedP;
    controller.abort('custom reason');
    await rejection;
    expect(order).toEqual([
      ['execution_rejected', 'custom reason'],
      ['signal_aborted', expect.anything()],
      ['toolcancel'],
    ]);
    expect(callbackSignal.aborted).toBe(true);
    expect(callbackSignal.reason).toBeInstanceOf(DOMException);
    expect(callbackSignal.reason.name).toBe('AbortError');
  });

  // These three windows are races between the caller's abort() and the
  // callback settling, all within the same task — not covered by the test
  // above, which attaches its `.catch()` before calling abort() and so
  // never observes the success path winning a race it should lose.
  it('window A: abort, then the callback resolves in the same task — rejects, not resolves; toolcancel still fires', async () => {
    const { mc } = page();
    let resolveCb;
    await mc.registerTool(tool('a', {
      execute: () => new Promise((r) => { resolveCb = r; }),
    }));
    const [t] = await mc.getTools();
    const cancels = [];
    mc.addEventListener('toolcancel', () => cancels.push(1));
    const controller = new AbortController();
    const call = mc.executeTool(t, {}, { signal: controller.signal });
    controller.abort('caller abort');
    resolveCb('late'); // same task: the callback settles right after abort()
    await expect(call).rejects.toBe('caller abort');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(cancels.length).toBe(1);
  });

  it('window B: a synchronous (non-promise) result, then abort in the same task as the executeTool() call — rejects, not resolves', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a', { execute: () => 'sync value' }));
    const [t] = await mc.getTools();
    const cancels = [];
    mc.addEventListener('toolcancel', () => cancels.push(1));
    const controller = new AbortController();
    const call = mc.executeTool(t, {}, { signal: controller.signal });
    controller.abort('caller abort'); // same task: no microtask has run yet
    await expect(call).rejects.toBe('caller abort');
    await new Promise((r) => setTimeout(r, 0));
    expect(cancels.length).toBe(1);
  });

  it('window C: abort right after the call already finished does not fire toolcancel or abort the finished callback\'s signal', async () => {
    const { mc } = page();
    let cbSignal;
    await mc.registerTool(tool('a', {
      execute: async (_input, { signal }) => { cbSignal = signal; return 'done'; },
    }));
    const [t] = await mc.getTools();
    const cancels = [];
    mc.addEventListener('toolcancel', () => cancels.push(1));
    const controller = new AbortController();
    let result;
    // `.then()` here, not `await`: an `await` on this same call takes an
    // extra microtask tick before resuming, which (in V8, though not in
    // Firefox — see the WPT runner's probe evidence) happens to run *after*
    // this method's own internal `.finally()` cleanup, hiding the race.
    // Calling abort() from inside a plain `.then()` reaction, the same way
    // the internal cleanup itself settles, reproduces the real ordering.
    await new Promise((done) => {
      mc.executeTool(t, {}, { signal: controller.signal }).then((r) => {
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
});

describe('waitForToolsUntil (amended: one overall deadline, no-argument TypeError)', () => {
  it('throws a TypeError when called with no argument', () => {
    const { mc } = page();
    let error;
    try { mc.waitForToolsUntil(); } catch (e) { error = e; }
    expect(error).toBeDefined();
    expect(error.constructor.name).toBe('TypeError');
  });

  it('does not throw when called with an explicit undefined (the argument was provided)', () => {
    const { mc } = page();
    expect(() => mc.waitForToolsUntil(undefined)).not.toThrow();
  });

  it('a later call cannot push the 10-second deadline out past the first hold', async () => {
    vi.useFakeTimers();
    try {
      const { mc, window } = page();
      mc.waitForToolsUntil(new Promise(() => {})); // first hold: starts the one 10s deadline
      mc.registerTool(tool('a'));
      await vi.advanceTimersByTimeAsync(4_000);
      expect(window.postMessage).not.toHaveBeenCalled();
      mc.waitForToolsUntil(new Promise(() => {})); // a later call must not reset the clock
      await vi.advanceTimersByTimeAsync(4_000); // total 8s: still under the original 10s deadline
      expect(window.postMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000); // total 10s: the original deadline fires
      expect(window.postMessage).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a stale hold's late release does not end a newer hold's own deadline early", async () => {
    vi.useFakeTimers();
    try {
      const { mc, window } = page();
      let resolveA;
      mc.waitForToolsUntil(new Promise((r) => { resolveA = r; })); // hold A: starts the deadline, due at 10s
      mc.registerTool(tool('first'));
      await vi.advanceTimersByTimeAsync(10_000); // A's deadline fires; A is still outstanding (never released yet)
      window.postMessage.mockClear();
      mc.registerTool(tool('second'));
      mc.waitForToolsUntil(new Promise(() => {})); // hold B at 10s: starts a fresh deadline, due at 20s
      resolveA(); // A's own release, arriving late, must only affect A's (already-cleared) deadline
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1_000); // total 11s: nowhere near B's 20s deadline
      expect(window.postMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(9_000); // total 20s: B's own deadline fires
      expect(window.postMessage).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Document.prototype.modelContext on other documents (amended)', () => {
  it('a document from createHTMLDocument() gets its own inert ModelContext, the same object every time', () => {
    const { document } = page();
    const other = document.implementation.createHTMLDocument();
    expect(other.modelContext).toBeDefined();
    expect(other.modelContext).toBe(other.modelContext);
    expect(other.modelContext).not.toBe(document.modelContext);
  });

  it.each(['registerTool', 'getTools', 'executeTool'])('%s rejects with InvalidStateError on an inert ModelContext', async (method) => {
    const { document } = page();
    const inert = document.implementation.createHTMLDocument().modelContext;
    const args = method === 'executeTool' ? [{}, {}] : method === 'registerTool' ? [tool('x')] : [];
    await expect(inert[method](...args)).rejects.toMatchObject({ name: 'InvalidStateError' });
  });

  it('waitForToolsUntil throws (not rejects) InvalidStateError on an inert ModelContext', () => {
    const { document } = page();
    const inert = document.implementation.createHTMLDocument().modelContext;
    expect(() => inert.waitForToolsUntil(Promise.resolve())).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));
  });

  it("the top document's own modelContext still works normally", async () => {
    const { mc } = page();
    await expect(mc.registerTool(tool('a'))).resolves.toBeUndefined();
  });
});

describe('executeTool DataError (amended: the narrow case this polyfill can still reach)', () => {
  it('rejects with DataError for a boxed Number, whose JSON form is not an object', async () => {
    const { mc } = page();
    await mc.registerTool(tool('a'));
    const [t] = await mc.getTools();
    // eslint-disable-next-line no-new-wrappers
    await expect(mc.executeTool(t, new Number(1))).rejects.toMatchObject({ name: 'DataError' });
  });
});
