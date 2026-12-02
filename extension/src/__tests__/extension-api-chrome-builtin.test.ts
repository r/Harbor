import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from './test-setup';

// Chrome's on-device model is reached directly from extension-api.ts with
// no native bridge involved, once the resolved model names it
// (`chrome-ai:...`). These tests drive the real `routeExtensionApiMessage`
// and `streamLlmChat` entry points page-api/harbor-core.ts calls, against a
// fake global `LanguageModel` — not a mock of llm/chrome-builtin.ts — so a
// mismatch between this module and that boundary would show up here.

const bridge = vi.hoisted(() => ({ bridgeRequest: vi.fn(), bridgeStreamRequest: vi.fn() }));
vi.mock('../llm/bridge-client', () => ({
  bridgeRequest: bridge.bridgeRequest,
  bridgeStreamRequest: bridge.bridgeStreamRequest,
}));
vi.mock('../mcp/host', () => ({}));
vi.mock('../llm/native-bridge', () => ({}));
vi.mock('../llm/provider-registry', () => ({}));
vi.mock('../sessions', () => ({ SessionRegistry: { subscribe: vi.fn() } }));

import { routeExtensionApiMessage, streamLlmChat } from '../extension-api';
import { setChromeDefaultModel } from '../llm/chrome-default-model';

function installFakeLanguageModel(options: { promptImpl?: (input: string) => Promise<string>; stream?: unknown } = {}) {
  const destroy = vi.fn();
  const session = {
    prompt: vi.fn(options.promptImpl ?? (async (input: string) => `echo:${input}`)),
    promptStreaming: vi.fn(() => options.stream ?? makeFakeStream([])),
    destroy,
  };
  const create = vi.fn(async () => session);
  (globalThis as { LanguageModel?: unknown }).LanguageModel = {
    availability: vi.fn(async () => 'available'),
    create,
  };
  return { session, create };
}

function removeFakeLanguageModel(): void {
  delete (globalThis as { LanguageModel?: unknown }).LanguageModel;
}

function makeFakeStream(chunks: string[]) {
  let i = 0;
  return {
    getReader: vi.fn(() => ({
      read: vi.fn(async (): Promise<{ done: boolean; value?: string }> => {
        if (i < chunks.length) return { done: false, value: chunks[i++] };
        return { done: true, value: undefined };
      }),
      cancel: vi.fn(async () => {}),
    })),
  };
}

function makeHangingStream() {
  let resolveRead: ((r: { done: boolean; value?: string }) => void) | null = null;
  const cancel = vi.fn(async () => {
    if (resolveRead) {
      resolveRead({ done: true, value: undefined });
      resolveRead = null;
    }
  });
  return {
    getReader: vi.fn(() => ({
      read: vi.fn((): Promise<{ done: boolean; value?: string }> => new Promise((resolve) => { resolveRead = resolve; })),
      cancel,
    })),
  };
}

const messages = [{ role: 'user', content: 'Hi' }];
const payloadBase = { origin: 'https://page.example', messages };

afterEach(() => {
  removeFakeLanguageModel();
  resetMockBrowser();
  vi.clearAllMocks();
});

describe('llm.chat routes to Chrome built-in model', () => {
  it('answers from the fake LanguageModel and never touches the bridge', async () => {
    const { session } = installFakeLanguageModel();
    const response = await routeExtensionApiMessage(
      { type: 'llm.chat', payload: { ...payloadBase, model: 'chrome-ai:built-in' } },
      {},
    );
    expect(response).toEqual({ ok: true, result: { content: 'echo:Hi', model: 'chrome-ai:built-in', choices: expect.any(Array) } });
    expect(session.destroy).toHaveBeenCalledTimes(1);
    expect(bridge.bridgeRequest).not.toHaveBeenCalled();
  });

  it('routes a prompt naming no model when Chrome is the chosen extension default', async () => {
    installFakeLanguageModel();
    await setChromeDefaultModel(true);
    const response = await routeExtensionApiMessage({ type: 'llm.chat', payload: { ...payloadBase } }, {});
    expect(response).toMatchObject({ ok: true, result: { model: 'chrome-ai:built-in' } });
    expect(bridge.bridgeRequest).not.toHaveBeenCalled();
  });

  it('still routes unnamed models to the bridge when no extension default is set', async () => {
    installFakeLanguageModel();
    bridge.bridgeRequest.mockResolvedValue({ choices: [{ message: { role: 'assistant', content: 'hi' } }], model: 'ollama:llama3' });
    const response = await routeExtensionApiMessage({ type: 'llm.chat', payload: { ...payloadBase } }, {});
    expect(response).toMatchObject({ ok: true, result: { model: 'ollama:llama3' } });
  });
});

describe('llm.chatStream routes to Chrome built-in model', () => {
  it('yields token and done events from the fake LanguageModel and never touches the bridge', async () => {
    const stream = makeFakeStream(['Hel', 'lo']);
    const { session } = installFakeLanguageModel({ stream });
    const events = [];
    for await (const event of streamLlmChat({ ...payloadBase, model: 'chrome-ai:built-in' }, 'r1')) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: 'token', token: 'Hel', model: 'chrome-ai:built-in' },
      { type: 'token', token: 'lo', model: 'chrome-ai:built-in' },
      { type: 'done', finish_reason: 'stop', model: 'chrome-ai:built-in' },
    ]);
    expect(session.destroy).toHaveBeenCalledTimes(1);
    expect(bridge.bridgeStreamRequest).not.toHaveBeenCalled();
  });

  it('destroys the session and stops the stream as soon as the page aborts mid-stream', async () => {
    const stream = makeHangingStream();
    const { session } = installFakeLanguageModel({ stream });
    const controller = new AbortController();
    const events: unknown[] = [];
    const reading = (async () => {
      for await (const event of streamLlmChat({ ...payloadBase, model: 'chrome-ai:built-in' }, 'r1', controller.signal)) {
        events.push(event);
      }
    })();

    await vi.waitFor(() => expect(stream.getReader).toHaveBeenCalled());
    controller.abort();
    await reading;

    expect(events).toEqual([]);
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });
});
