/// <reference types="node" />
/**
 * A stream that fails must end the page's read loop, whether the error
 * arrives before or while the page is waiting for the next chunk.
 *
 * Runs the real injected.ts in a `vm` sandbox (as support/api-shape.ts does)
 * and plays the content script's side of the window.postMessage transport.
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { resolveFromModule, ALL_FLAGS_TRUE } from './support/api-shape';

const CHANNEL = 'harbor_page_api';

type Message = { channel: string; request?: { id: string; type: string; payload?: unknown } };
type PageApi = {
  LanguageModel: {
    create(): Promise<{ promptStreaming(input: string): ReadableStream<string> }>;
  };
};

function loadPage() {
  const source = readFileSync(resolveFromModule(import.meta.url, '../injected.ts'), 'utf-8');
  const { code } = transformSync(source, { loader: 'ts', format: 'iife', target: 'es2022' });

  const listeners: Array<(e: { source: unknown; data: unknown }) => void> = [];
  const requests: NonNullable<Message['request']>[] = [];
  let n = 0;
  const win: Record<string, unknown> = {
    addEventListener(type: string, fn: (e: { source: unknown; data: unknown }) => void) {
      if (type === 'message') listeners.push(fn);
    },
    removeEventListener() {},
    dispatchEvent: () => true,
    postMessage(data: Message) {
      if (data?.channel === CHANNEL && data.request) requests.push(data.request);
    },
  };
  const deliver = (data: unknown) => listeners.forEach((fn) => fn({ source: win, data }));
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
    crypto: { randomUUID: () => `id-${++n}` },
    CustomEvent: class { constructor(public type: string, public init?: unknown) {} },
    localStorage: undefined,
    console: { ...console, log() {}, debug() {} },
    setTimeout,
    clearTimeout,
    // `LanguageModel extends EventTarget` and `ToolCancelEvent extends
    // Event`, evaluated the moment the class declaration runs — not just
    // when a page actually registers or uses it — so a vm sandbox needs
    // these even for a test that never touches them at all. ReadableStream
    // is `promptStreaming()`'s own return type (the Prompt API's WebIDL).
    EventTarget,
    Event,
    DOMException,
    ReadableStream,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  // The content script's readiness ping, so injected.ts flushes any
  // request it queued while waiting for it, then every flag on
  // — this file's own concern is stream errors, not flags.
  deliver({ channel: CHANNEL, contentScriptReady: true });
  deliver({ channel: CHANNEL, flags: ALL_FLAGS_TRUE });

  const respond = (type: string, result: unknown) => {
    const req = requests.find((r) => r.type === type)!;
    deliver({ channel: CHANNEL, response: { id: req.id, ok: true, result } });
  };
  const streamEvent = (type: string, event: unknown, done = false) => {
    const req = requests.find((r) => r.type === type)!;
    deliver({ channel: CHANNEL, streamEvent: { id: req.id, event, done } });
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { api: win as unknown as PageApi, requests, respond, streamEvent, tick };
}

async function streamingSession() {
  const page = loadPage();
  const pending = page.api.LanguageModel.create();
  await page.tick();
  page.respond('languageModel.create', { sessionId: 'session-1', samplingMode: 'balanced' });
  const session = await pending;
  const reader = session.promptStreaming('hi').getReader();
  return { ...page, reader };
}

const modelError = { type: 'error', error: { code: 'ERR_MODEL_FAILED', message: 'Provider unavailable' } };

describe('page stream errors', () => {
  it('rejects a read() that is already waiting when the error arrives', async () => {
    const { reader, streamEvent, tick } = await streamingSession();
    const next = reader.read();
    await tick();
    streamEvent('languageModel.promptStreaming', modelError, true);

    const outcome = await Promise.race([
      next.then(() => 'resolved', (e: DOMException) => `${e.name}: ${e.message}`),
      new Promise((r) => setTimeout(() => r('still waiting'), 50)),
    ]);
    expect(outcome).toBe('OperationError: Provider unavailable');
  });

  it('rejects the next read() when the error arrived first', async () => {
    const { reader, streamEvent } = await streamingSession();
    streamEvent('languageModel.promptStreaming', modelError, true);
    await expect(reader.read()).rejects.toThrow('Provider unavailable');
  });

  it('hands over tokens that arrived before the error, then the error', async () => {
    const { reader, streamEvent } = await streamingSession();
    streamEvent('languageModel.promptStreaming', { type: 'token', token: 'a' });
    streamEvent('languageModel.promptStreaming', { type: 'token', token: 'b' });
    streamEvent('languageModel.promptStreaming', modelError, true);

    expect((await reader.read()).value).toBe('a');
    expect((await reader.read()).value).toBe('b');
    await expect(reader.read()).rejects.toThrow('Provider unavailable');
  });

  it('ends a waiting read() when the page cancels the stream', async () => {
    const { reader, tick } = await streamingSession();
    const next = reader.read();
    await tick();
    await reader.cancel();

    const outcome = await Promise.race([
      next.then((r) => (r.done ? 'done' : 'value')),
      new Promise((r) => setTimeout(() => r('still waiting'), 50)),
    ]);
    expect(outcome).toBe('done');
  });
});
