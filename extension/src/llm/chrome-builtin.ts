/**
 * Chrome's on-device model (the Prompt API's global `LanguageModel`), used
 * directly in the background with no native bridge involved — the model
 * runs on this device, inside Chrome itself.
 *
 * Only Chrome's MV3 service worker and extension pages expose this global;
 * Firefox has none, so every function here degrades to "unavailable" there
 * rather than throwing, and nothing on the Firefox path ever calls them.
 */

import type { ChatChoice, ChatCompletion } from './chat-response';

/** The model id a prompt names to run on this module. */
export const CHROME_BUILTIN_MODEL_ID = 'chrome-ai:built-in';

/** The configured-models row name `handlers/llm-handlers.ts` lists and matches on. */
export const CHROME_BUILTIN_MODEL_NAME = 'Chrome built-in model';

export type ChromeBuiltinAvailability = 'available' | 'downloadable' | 'downloading' | 'unavailable';

export type ChromeBuiltinStreamEvent = {
  type: 'token' | 'done' | 'error';
  token?: string;
  finish_reason?: string;
  model?: string;
  error?: { message: string };
};

/** A chat request in the same shape `bridgeChat` takes, minus what this path can't do (tools). */
export interface ChromeBuiltinChatRequest {
  messages: Array<{ role: string; content: string }>;
  system_prompt?: string;
}

interface ChromeLanguageModelSession {
  prompt(input: string, options?: { signal?: AbortSignal }): Promise<string>;
  promptStreaming(input: string, options?: { signal?: AbortSignal }): ReadableStream<string>;
  destroy(): void;
}

type ChromeInitialPromptRole = 'system' | 'user' | 'assistant';

interface ChromeLanguageModelStatic {
  availability(options?: unknown): Promise<string>;
  create(options?: {
    initialPrompts?: Array<{ role: ChromeInitialPromptRole; content: string }>;
    signal?: AbortSignal;
    monitor?: (monitor: EventTarget) => void;
  }): Promise<ChromeLanguageModelSession>;
}

function getLanguageModel(): ChromeLanguageModelStatic | undefined {
  return (globalThis as { LanguageModel?: ChromeLanguageModelStatic }).LanguageModel;
}

const KNOWN_AVAILABILITY: readonly ChromeBuiltinAvailability[] = [
  'available',
  'downloadable',
  'downloading',
  'unavailable',
];

/**
 * Chrome's own availability string, or `'unavailable'` when there's no
 * `LanguageModel` global (Firefox, or a Chrome build that hasn't shipped it)
 * or the call itself fails. Callers that need to tell "absent" apart from
 * "present but unavailable" check for the global themselves first (see
 * `provider-registry.ts`'s detection).
 */
export async function availability(): Promise<ChromeBuiltinAvailability> {
  const lm = getLanguageModel();
  if (!lm) return 'unavailable';
  try {
    const result = await lm.availability();
    return (KNOWN_AVAILABILITY as readonly string[]).includes(result)
      ? (result as ChromeBuiltinAvailability)
      : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/** A clear, page-safe message for each non-usable availability state. */
async function ensureAvailable(): Promise<void> {
  const current = await availability();
  if (current === 'available') return;
  if (current === 'downloadable' || current === 'downloading') {
    throw new Error("Chrome's on-device model isn't downloaded yet.");
  }
  throw new Error("Chrome's on-device model isn't available.");
}

interface InitialPromptsAndInput {
  initialPrompts: Array<{ role: ChromeInitialPromptRole; content: string }>;
  input: string;
}

/**
 * System messages (and the separate `system_prompt`, when a caller passes
 * one) become the `system` role in `initialPrompts`; every earlier user and
 * assistant turn becomes an entry too; the last user message becomes the
 * live prompt. A `tool` role message carries no meaning here (this path
 * never calls tools), so it's dropped silently rather than mis-mapped.
 */
function toInitialPromptsAndInput(
  messages: Array<{ role: string; content: string }>,
  systemPrompt?: string,
): InitialPromptsAndInput {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex === -1) {
    throw new Error('Missing a user message to prompt.');
  }

  // The Prompt API takes at most one system prompt, and only first, so
  // every system message is merged into one, in order.
  const system: string[] = systemPrompt ? [systemPrompt] : [];
  const turns: Array<{ role: ChromeInitialPromptRole; content: string }> = [];
  messages.forEach((message, index) => {
    if (index === lastUserIndex) return;
    if (message.role === 'system') {
      if (message.content) system.push(message.content);
    }
    else if (message.role === 'user' || message.role === 'assistant') {
      turns.push({ role: message.role, content: message.content });
    }
  });
  const initialPrompts = system.length > 0
    ? [{ role: 'system' as const, content: system.join('\n\n') }, ...turns]
    : turns;

  return { initialPrompts, input: messages[lastUserIndex].content };
}

async function createSession(
  initialPrompts: Array<{ role: ChromeInitialPromptRole; content: string }>,
  signal?: AbortSignal,
): Promise<ChromeLanguageModelSession> {
  const lm = getLanguageModel();
  if (!lm) throw new Error("Chrome's on-device model isn't available.");
  return lm.create({ initialPrompts, signal });
}

function toChatCompletion(content: string): ChatCompletion {
  const message: ChatChoice['message'] = { role: 'assistant', content };
  return {
    content,
    message,
    choices: [{ message, finish_reason: 'stop' }],
    model: CHROME_BUILTIN_MODEL_ID,
    finish_reason: 'stop',
  };
}

/**
 * One prompt-and-response turn on Chrome's on-device model, in the same
 * `ChatCompletion` shape `bridgeChat` returns. Always destroys the session
 * it creates, whether the prompt succeeds, fails, or is aborted.
 */
export async function chat(
  request: ChromeBuiltinChatRequest,
  options: { signal?: AbortSignal } = {},
): Promise<ChatCompletion> {
  await ensureAvailable();
  const { initialPrompts, input } = toInitialPromptsAndInput(request.messages ?? [], request.system_prompt);
  const session = await createSession(initialPrompts, options.signal);
  try {
    const content = await session.prompt(input, { signal: options.signal });
    return toChatCompletion(content);
  } finally {
    session.destroy();
  }
}

/**
 * The streamed form of `chat`, yielding events in the shape
 * `extension-api.ts`'s `llm.chatStream` generator yields from the bridge
 * path. The caller's `AbortSignal` both stops generation (passed to
 * `promptStreaming`) and cancels the reader directly, so a signal that
 * fires while the stream is waiting on its next chunk still ends the read
 * and destroys the session, rather than leaving both running until Chrome
 * notices on its own.
 */
export async function* chatStream(
  request: ChromeBuiltinChatRequest,
  options: { signal?: AbortSignal } = {},
): AsyncGenerator<ChromeBuiltinStreamEvent> {
  try {
    await ensureAvailable();
  } catch (e) {
    yield { type: 'error', error: { message: e instanceof Error ? e.message : String(e) } };
    return;
  }
  if (options.signal?.aborted) return;

  let initialPrompts: Array<{ role: ChromeInitialPromptRole; content: string }>;
  let input: string;
  try {
    ({ initialPrompts, input } = toInitialPromptsAndInput(request.messages ?? [], request.system_prompt));
  } catch (e) {
    yield { type: 'error', error: { message: e instanceof Error ? e.message : String(e) } };
    return;
  }

  let session: ChromeLanguageModelSession;
  try {
    session = await createSession(initialPrompts, options.signal);
  } catch (e) {
    yield { type: 'error', error: { message: e instanceof Error ? e.message : String(e) } };
    return;
  }

  let aborted = options.signal?.aborted ?? false;
  let reader: ReadableStreamDefaultReader<string> | undefined;
  const onAbort = () => {
    aborted = true;
    reader?.cancel().catch(() => {});
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const stream = session.promptStreaming(input, { signal: options.signal });
    reader = stream.getReader();
    while (!aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (typeof value === 'string' && value.length > 0) {
        yield { type: 'token', token: value, model: CHROME_BUILTIN_MODEL_ID };
      }
    }
    if (!aborted) {
      yield { type: 'done', finish_reason: 'stop', model: CHROME_BUILTIN_MODEL_ID };
    }
  } catch (e) {
    if (!aborted) {
      yield { type: 'error', error: { message: e instanceof Error ? e.message : String(e) } };
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    session.destroy();
  }
}
