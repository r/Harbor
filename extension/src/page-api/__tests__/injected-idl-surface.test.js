/**
 * `globalThis.LanguageModel`'s surface against the Prompt API's own Web
 * IDL (https://webmachinelearning.github.io/prompt-api/): the static and
 * instance members it declares, which are getter-only vs. settable, that
 * `new LanguageModel()` itself throws, create()'s validation errors, the
 * `omitResponseConstraintInput` check, and the full error-code mapping.
 *
 * Runs the real injected.ts in a VM, the way injected-stream-errors.test.js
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
    window, navigator: {}, crypto: webcrypto, console: { debug: vi.fn(), warn: vi.fn(), log: vi.fn() },
    document: { readyState: 'complete', querySelector: () => null, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    CustomEvent: class { constructor(type, options) { this.type = type; this.options = options; } },
    setTimeout, clearTimeout, MessageChannel, Map, Set, Date, Math,
    EventTarget, Event, DOMException, ReadableStream, AbortController,
  });
  const deliver = (data) => listeners.forEach((l) => l({ source: window, data: { channel: CHANNEL, ...data } }));
  // The content script's readiness ping, so injected.ts flushes any
  // request it queued while waiting for it.
  deliver({ contentScriptReady: true });
  const lastRequest = (type) => window.postMessage.mock.calls.map(([m]) => m.request).filter((r) => r?.type === type).at(-1);
  return { window, deliver, lastRequest };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function mkSession(page) {
  const { deliver, lastRequest } = page;
  const creating = page.window.LanguageModel.create();
  await tick();
  deliver({ response: { id: lastRequest('languageModel.create').id, ok: true, result: { sessionId: 'session-1', samplingMode: 'balanced' } } });
  return creating;
}

describe('LanguageModel IDL surface', () => {
  it('is a function extending EventTarget', () => {
    const { window } = page();
    expect(typeof window.LanguageModel).toBe('function');
    expect(window.LanguageModel.prototype instanceof EventTarget).toBe(true);
  });

  it('throws on direct construction — only create()/clone() may make a session', () => {
    // Thrown inside the VM's own realm, so its TypeError isn't `instanceof`
    // this file's TypeError — check by name/constructor instead.
    const { window } = page();
    let error;
    try { new window.LanguageModel(); } catch (e) { error = e; }
    expect(error?.constructor?.name).toBe('TypeError');
  });

  it('has exactly availability and create as static members', () => {
    const { window } = page();
    const statics = Object.getOwnPropertyNames(window.LanguageModel).filter((k) => !['length', 'name', 'prototype'].includes(k));
    expect(statics.sort()).toEqual(['availability', 'create']);
  });

  it('has exactly the IDL-declared instance members, no more, no fewer', () => {
    const { window } = page();
    const proto = Object.getOwnPropertyNames(window.LanguageModel.prototype).filter((k) => k !== 'constructor');
    const idl = [
      'prompt', 'promptStreaming', 'append', 'measureContextUsage',
      'contextUsage', 'contextWindow', 'oncontextoverflow', 'samplingMode',
      'clone', 'destroy',
    ];
    expect(proto.sort()).toEqual([...idl].sort());
  });

  it('contextUsage, contextWindow and samplingMode are getter-only', () => {
    const { window } = page();
    for (const key of ['contextUsage', 'contextWindow', 'samplingMode']) {
      const d = Object.getOwnPropertyDescriptor(window.LanguageModel.prototype, key);
      expect(typeof d.get).toBe('function');
      expect(d.set).toBeUndefined();
    }
  });

  it('oncontextoverflow has both a getter and a setter', () => {
    const { window } = page();
    const d = Object.getOwnPropertyDescriptor(window.LanguageModel.prototype, 'oncontextoverflow');
    expect(typeof d.get).toBe('function');
    expect(typeof d.set).toBe('function');
  });

  it('availability() reports "unavailable" for a non-text expectedInputs type', async () => {
    const { window } = page();
    const result = await window.LanguageModel.availability({ expectedInputs: [{ type: 'image' }] });
    expect(result).toBe('unavailable');
  });

  it('availability() reports "unavailable" when tools are requested', async () => {
    const { window } = page();
    const result = await window.LanguageModel.availability({ tools: [{}] });
    expect(result).toBe('unavailable');
  });

  it('create() rejects a "system" message anywhere but index 0 with a TypeError', async () => {
    const { window } = page();
    await expect(window.LanguageModel.create({
      initialPrompts: [{ role: 'user', content: 'a' }, { role: 'system', content: 'b' }],
    })).rejects.toMatchObject({ name: 'TypeError' });
  });

  // A system message is only ever legal as initialPrompts[0] — a call
  // that's never the start of the conversation must reject one at
  // *any* index, including index 0 of its own input, and must never
  // send anything: a background round trip nothing will ever answer
  // (since Harbor's own channel has no request type for it) would
  // otherwise hang the page forever.
  it('prompt() rejects a "system" message at index 0 of its own input with a TypeError, and sends nothing', async () => {
    const p = page();
    const session = await mkSession(p);
    const callsBefore = p.window.postMessage.mock.calls.length;
    await expect(session.prompt([{ role: 'system', content: 'sys' }, { role: 'user', content: 'u' }]))
      .rejects.toMatchObject({ name: 'TypeError' });
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('promptStreaming() rejects a "system" message at index 0 of its own input with a TypeError, and sends nothing', async () => {
    const p = page();
    const session = await mkSession(p);
    const callsBefore = p.window.postMessage.mock.calls.length;
    const reader = session.promptStreaming([{ role: 'system', content: 'sys' }, { role: 'user', content: 'u' }]).getReader();
    await expect(reader.read()).rejects.toMatchObject({ name: 'TypeError' });
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('append() rejects a "system" message at index 0 of its own input with a TypeError, and sends nothing', async () => {
    const p = page();
    const session = await mkSession(p);
    const callsBefore = p.window.postMessage.mock.calls.length;
    await expect(session.append([{ role: 'system', content: 'sys' }]))
      .rejects.toMatchObject({ name: 'TypeError' });
    expect(p.window.postMessage.mock.calls.length).toBe(callsBefore);
  });

  it('create() rejects a "prefix" message in initialPrompts with a SyntaxError — prefix is only allowed in prompt()/promptStreaming()', async () => {
    const { window } = page();
    const rejection = window.LanguageModel.create({
      initialPrompts: [{ role: 'assistant', content: 'a', prefix: true }],
    });
    await expect(rejection).rejects.toThrow(DOMException);
    await rejection.catch((e) => expect(e.name).toBe('SyntaxError'));
  });

  it('create() rejects non-text content with a NotSupportedError', async () => {
    const { window } = page();
    const rejection = window.LanguageModel.create({
      initialPrompts: [{ role: 'user', content: [{ type: 'image', value: 'x' }] }],
    });
    await rejection.catch((e) => expect(e.name).toBe('NotSupportedError'));
  });

  it('create() rejects tools with a NotSupportedError', async () => {
    const { window } = page();
    const rejection = window.LanguageModel.create({ tools: [{}] });
    await rejection.catch((e) => expect(e.name).toBe('NotSupportedError'));
  });

  it('create() rejects with the signal\'s own abort reason when already aborted', async () => {
    const { window } = page();
    const ac = new AbortController();
    const reason = new Error('already gone');
    ac.abort(reason);
    await expect(window.LanguageModel.create({ signal: ac.signal })).rejects.toBe(reason);
  });

  it.each([
    ['ERR_PERMISSION_DENIED', 'NotAllowedError'],
    ['ERR_FEATURE_DISABLED', 'NotAllowedError'],
    ['ERR_BLOCKED_BY_POLICY', 'NotAllowedError'],
    ['ERR_QUARANTINED', 'NotAllowedError'],
    ['ERR_LABEL_FLOW_BLOCKED', 'NotAllowedError'],
    ['ERR_UNKNOWN_ACTION', 'NotAllowedError'],
    ['ERR_ABORTED', 'AbortError'],
    ['ERR_SESSION_NOT_FOUND', 'InvalidStateError'],
    ['ERR_NOT_SUPPORTED', 'NotSupportedError'],
    ['ERR_MODEL_FAILED', 'OperationError'],
    ['ERR_SOMETHING_UNRECOGNIZED', 'OperationError'],
  ])('maps background code %s to DOMException %s', async (code, name) => {
    const p = page();
    const creating = p.window.LanguageModel.create();
    await tick();
    p.deliver({ response: { id: p.lastRequest('languageModel.create').id, ok: false, error: { code, message: `harbor says ${code}` } } });
    await creating.catch((e) => {
      expect(e.name).toBe(name);
      expect(e.message).toBe(`harbor says ${code}`);
    });
    await expect(creating).rejects.toThrow();
  });

  it('prompt() with a responseConstraint rejects a non-JSON reply with a DOMException named SyntaxError, not a plain JS SyntaxError or OperationError', async () => {
    const p = page();
    const session = await mkSession(p);
    const prompting = session.prompt('x', { responseConstraint: { type: 'object' } });
    await tick();
    p.deliver({ response: { id: p.lastRequest('languageModel.prompt').id, ok: true, result: 'not json' } });
    let error;
    try { await prompting; } catch (e) { error = e; }
    expect(error?.constructor?.name).toBe('DOMException');
    expect(error?.name).toBe('SyntaxError');
  });

  it('promptStreaming() with a responseConstraint errors the stream with a DOMException named SyntaxError on a non-JSON reply', async () => {
    const p = page();
    const session = await mkSession(p);
    const iterator = session.promptStreaming('x', { responseConstraint: { type: 'object' } })[Symbol.asyncIterator]();
    const first = iterator.next();
    await tick();
    const id = p.lastRequest('languageModel.promptStreaming').id;
    p.deliver({ streamEvent: { id, event: { type: 'token', token: 'not json' } } });
    await first;
    const second = iterator.next();
    p.deliver({ streamEvent: { id, event: { type: 'done' }, done: true } });
    let error;
    try { await second; } catch (e) { error = e; }
    expect(error?.constructor?.name).toBe('DOMException');
    expect(error?.name).toBe('SyntaxError');
  });

  it('omitResponseConstraintInput without a responseConstraint is a TypeError', async () => {
    const p = page();
    const session = await mkSession(p);
    await expect(session.prompt('x', { omitResponseConstraintInput: true })).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('destroy() rejects an in-flight prompt(), and any later call, with AbortError', async () => {
    const p = page();
    const session = await mkSession(p);
    const prompting = session.prompt('y');
    await tick();
    session.destroy();
    await prompting.catch((e) => expect(e.name).toBe('AbortError'));
    await expect(prompting).rejects.toThrow();
    await expect(session.prompt('z')).rejects.toThrow(/AbortError|destroyed/);
  });

  // WebIDL converts `null` (not just an omitted argument) to an empty
  // dictionary for `optional dictionary = {}` — a page that explicitly
  // passes `null` (common when a caller forwards "no options given" as
  // `null` rather than `undefined`) must get the same behaviour as
  // passing nothing at all, not a TypeError from a parameter default that
  // only fires on `undefined`.
  describe('a null options argument is treated as {}, not a TypeError', () => {
    it('availability(null) behaves exactly like availability() / availability(undefined): it reaches the real round trip rather than being forced unavailable', async () => {
      const p = page();
      const checking = p.window.LanguageModel.availability(null);
      await tick();
      const req = p.lastRequest('languageModel.availability');
      expect(req).toBeTruthy();
      p.deliver({ response: { id: req.id, ok: true, result: 'available' } });
      await expect(checking).resolves.toBe('available');
    });

    it('create(null) behaves exactly like create() / create(undefined)', async () => {
      const p = page();
      const creating = p.window.LanguageModel.create(null);
      await tick();
      const req = p.lastRequest('languageModel.create');
      expect(req).toBeTruthy();
      p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'session-1', samplingMode: 'balanced' } } });
      await expect(creating).resolves.toBeTruthy();
    });

    it('prompt(input, null) sends the request rather than throwing', async () => {
      const p = page();
      const session = await mkSession(p);
      const prompting = session.prompt('x', null);
      await tick();
      const req = p.lastRequest('languageModel.prompt');
      expect(req).toBeTruthy();
      p.deliver({ response: { id: req.id, ok: true, result: 'ok' } });
      await expect(prompting).resolves.toBe('ok');
    });

    it('promptStreaming(input, null) streams rather than throwing', async () => {
      const p = page();
      const session = await mkSession(p);
      const reader = session.promptStreaming('x', null).getReader();
      const first = reader.read();
      await tick();
      const id = p.lastRequest('languageModel.promptStreaming').id;
      p.deliver({ streamEvent: { id, event: { type: 'token', token: 'hi' } } });
      expect(await first).toEqual({ done: false, value: 'hi' });
    });

    it('append(input, null) sends the request rather than throwing', async () => {
      const p = page();
      const session = await mkSession(p);
      const appending = session.append('x', null);
      await tick();
      const req = p.lastRequest('languageModel.append');
      expect(req).toBeTruthy();
      p.deliver({ response: { id: req.id, ok: true, result: undefined } });
      await expect(appending).resolves.toBeUndefined();
    });

    it('clone(null) sends the request rather than throwing', async () => {
      const p = page();
      const session = await mkSession(p);
      const cloning = session.clone(null);
      await tick();
      const req = p.lastRequest('languageModel.clone');
      expect(req).toBeTruthy();
      p.deliver({ response: { id: req.id, ok: true, result: { sessionId: 'session-2', samplingMode: 'balanced' } } });
      await expect(cloning).resolves.toBeTruthy();
    });

    it('measureContextUsage(input, null) estimates usage rather than throwing', async () => {
      const p = page();
      const session = await mkSession(p);
      await expect(session.measureContextUsage('x', null)).resolves.toBeGreaterThanOrEqual(0);
    });
  });

  describe("measureContextUsage()'s signal", () => {
    it('rejects with the signal\'s own abort reason when already aborted, without estimating', async () => {
      const p = page();
      const session = await mkSession(p);
      const ac = new AbortController();
      const reason = new Error('gave up before measuring');
      ac.abort(reason);
      await expect(session.measureContextUsage('x', { signal: ac.signal })).rejects.toBe(reason);
    });

    it('with no signal at all, still estimates normally (signal is optional)', async () => {
      const p = page();
      const session = await mkSession(p);
      await expect(session.measureContextUsage('x')).resolves.toBeGreaterThanOrEqual(0);
    });
  });
});
