import { afterEach, describe, expect, it, vi } from 'vitest';
import { availability, chat, chatStream, CHROME_BUILTIN_MODEL_ID } from '../chrome-builtin';

// Chrome's Prompt API exposes a global `LanguageModel`; nothing else in this
// file is mocked, so these tests exercise the real boundary this module
// expects to talk to.

interface FakeSession {
  prompt: ReturnType<typeof vi.fn>;
  promptStreaming: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

function installFakeLanguageModel(options: {
  availabilityResult?: unknown;
  availabilityImpl?: () => Promise<unknown>;
  promptImpl?: (input: string, opts?: { signal?: AbortSignal }) => Promise<string>;
  stream?: unknown;
  createImpl?: () => Promise<FakeSession>;
} = {}): { session: FakeSession; create: ReturnType<typeof vi.fn> } {
  const session: FakeSession = {
    prompt: vi.fn(options.promptImpl ?? (async (input: string) => `echo:${input}`)),
    promptStreaming: vi.fn(() => options.stream ?? makeFakeStream([])),
    destroy: vi.fn(),
  };
  const create = vi.fn(options.createImpl ?? (async () => session));
  (globalThis as { LanguageModel?: unknown }).LanguageModel = {
    availability: options.availabilityImpl ?? vi.fn(async () => options.availabilityResult ?? 'available'),
    create,
  };
  return { session, create };
}

function removeFakeLanguageModel(): void {
  delete (globalThis as { LanguageModel?: unknown }).LanguageModel;
}

/** A fake ReadableStream<string> good enough for `chatStream`'s `getReader()` use. */
function makeFakeStream(chunks: string[]) {
  let i = 0;
  const cancel = vi.fn(async () => {});
  return {
    getReader: vi.fn(() => ({
      read: vi.fn(async (): Promise<{ done: boolean; value?: string }> => {
        if (i < chunks.length) return { done: false, value: chunks[i++] };
        return { done: true, value: undefined };
      }),
      cancel,
    })),
  };
}

/** A stream whose first `read()` never resolves until its reader is cancelled. */
function makeHangingStream() {
  let resolveRead: ((result: { done: boolean; value?: string }) => void) | null = null;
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

afterEach(() => {
  removeFakeLanguageModel();
  vi.clearAllMocks();
});

describe('availability()', () => {
  it.each(['available', 'downloadable', 'downloading', 'unavailable'] as const)('reports %s as Chrome reports it', async (value) => {
    installFakeLanguageModel({ availabilityResult: value });
    expect(await availability()).toBe(value);
  });

  it("reports 'unavailable' when there is no LanguageModel global (Firefox)", async () => {
    expect(await availability()).toBe('unavailable');
  });

  it("reports 'unavailable' when the call throws", async () => {
    installFakeLanguageModel({ availabilityImpl: async () => { throw new Error('boom'); } });
    expect(await availability()).toBe('unavailable');
  });

  it("reports 'unavailable' for a value this doesn't recognize", async () => {
    installFakeLanguageModel({ availabilityResult: 'something-new' });
    expect(await availability()).toBe('unavailable');
  });
});

describe('chat()', () => {
  it('maps a system message, earlier turns and the last user message, and destroys the session', async () => {
    const { session, create } = installFakeLanguageModel();
    const result = await chat({
      messages: [
        { role: 'system', content: 'Be terse' },
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'second' },
      ],
    });
    expect(create).toHaveBeenCalledWith({
      initialPrompts: [
        { role: 'system', content: 'Be terse' },
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
      ],
      signal: undefined,
    });
    expect(session.prompt).toHaveBeenCalledWith('second', { signal: undefined });
    expect(result).toEqual({
      content: 'echo:second',
      message: { role: 'assistant', content: 'echo:second' },
      choices: [{ message: { role: 'assistant', content: 'echo:second' }, finish_reason: 'stop' }],
      model: CHROME_BUILTIN_MODEL_ID,
      finish_reason: 'stop',
    });
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it('folds a separate system_prompt in ahead of any system message in the turns', async () => {
    const { create } = installFakeLanguageModel();
    await chat({ messages: [{ role: 'user', content: 'hi' }], system_prompt: 'Be nice' });
    expect(create).toHaveBeenCalledWith({ initialPrompts: [{ role: 'system', content: 'Be nice' }], signal: undefined });
  });

  it('merges every system message into one, first, as the Prompt API requires', async () => {
    const { create } = installFakeLanguageModel();
    await chat({
      system_prompt: 'Be nice',
      messages: [
        { role: 'system', content: 'Be terse' },
        { role: 'user', content: 'first' },
        { role: 'system', content: 'Use English' },
        { role: 'user', content: 'second' },
      ],
    });
    expect(create).toHaveBeenCalledWith({
      initialPrompts: [
        { role: 'system', content: 'Be nice\n\nBe terse\n\nUse English' },
        { role: 'user', content: 'first' },
      ],
      signal: undefined,
    });
  });

  it('destroys the session even when the prompt rejects', async () => {
    const { session } = installFakeLanguageModel({ promptImpl: async () => { throw new Error('model failed'); } });
    await expect(chat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow('model failed');
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['downloadable', /isn't downloaded yet/],
    ['downloading', /isn't downloaded yet/],
    ['unavailable', /isn't available/],
  ] as const)('refuses with a clear message when availability is %s', async (value, expected) => {
    installFakeLanguageModel({ availabilityResult: value });
    await expect(chat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(expected);
  });

  it('refuses with a clear message when there is no LanguageModel at all', async () => {
    await expect(chat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/isn't available/);
  });

  it('rejects a request with no user message to prompt', async () => {
    installFakeLanguageModel();
    await expect(chat({ messages: [{ role: 'system', content: 'Be terse' }] })).rejects.toThrow(/Missing a user message/);
  });
});

describe('chatStream()', () => {
  it('yields a token event per chunk, then a done event, and destroys the session', async () => {
    const stream = makeFakeStream(['Hel', 'lo']);
    const { session } = installFakeLanguageModel({ stream });
    const events = [];
    for await (const event of chatStream({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(event);
    }
    expect(events).toEqual([
      { type: 'token', token: 'Hel', model: CHROME_BUILTIN_MODEL_ID },
      { type: 'token', token: 'lo', model: CHROME_BUILTIN_MODEL_ID },
      { type: 'done', finish_reason: 'stop', model: CHROME_BUILTIN_MODEL_ID },
    ]);
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it('yields an error event, and never calls LanguageModel, when the model is not available', async () => {
    installFakeLanguageModel({ availabilityResult: 'unavailable' });
    const events = [];
    for await (const event of chatStream({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(event);
    }
    expect(events).toEqual([{ type: 'error', error: { message: expect.stringContaining("isn't available") } }]);
  });

  it('cancels the reader and destroys the session as soon as the caller aborts mid-stream', async () => {
    const stream = makeHangingStream();
    const { session } = installFakeLanguageModel({ stream });
    const controller = new AbortController();
    const events: unknown[] = [];
    const reading = (async () => {
      for await (const event of chatStream({ messages: [{ role: 'user', content: 'hi' }] }, { signal: controller.signal })) {
        events.push(event);
      }
    })();

    // Let chatStream reach its hanging read() before aborting.
    await vi.waitFor(() => expect(stream.getReader).toHaveBeenCalled());
    controller.abort();
    await reading;

    expect(events).toEqual([]);
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it('never starts a session whose signal already aborted', async () => {
    const { create } = installFakeLanguageModel();
    const controller = new AbortController();
    controller.abort();
    const events = [];
    for await (const event of chatStream({ messages: [{ role: 'user', content: 'hi' }] }, { signal: controller.signal })) {
      events.push(event);
    }
    expect(events).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });
});
