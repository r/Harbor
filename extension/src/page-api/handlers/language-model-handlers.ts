/**
 * LanguageModel Handlers
 *
 * Background side of `globalThis.LanguageModel` (page-api/injected.ts),
 * Harbor's implementation of the Prompt API
 * (https://webmachinelearning.github.io/prompt-api/) — see the HBR-179
 * contract for the full behaviour this follows.
 *
 * Input validation that the WebIDL defines as throwing a `TypeError`,
 * `SyntaxError` or `NotSupportedError` synchronously (bad message shapes,
 * unsupported content/expected types, a non-empty `tools`) happens in
 * injected.ts, before a message is ever sent here: those aren't Harbor
 * error codes, so there's nothing for `errorResponse` to carry for them.
 * This file validates payload *shape* defensively (a page can call a
 * transport message directly, skipping injected.ts's checks), but its
 * failure codes are the ordinary `ERR_*` ones injected.ts maps to a
 * `DOMException`.
 *
 * One session per `sessionId`, held in `lmSessions`: Harbor's own record of
 * the conversation (the authoritative history), which backend it runs on,
 * and its sampling mode. `prompt()`/`promptStreaming()` are given only the
 * new turn's message(s); this module appends them (and the backend's
 * answer) to the stored history, the same shape `ai-handlers.ts`'s
 * `TextSessionState` used before this replaced `window.ai`.
 */
import { harborRequest, createLabelFlow, type LabelFlow } from '../harbor-core';
import type { RequestContext, HandlerResponse } from './types';
import { errorResponse, successResponse } from './types';
import { hasPermission, ensureConsent } from './permission-handlers';
import { policyRefusalCode } from '../policy-refusal';
import { readAgentBackendSetting } from '../agent-backend-setting';
import { isAcpTextSession } from '../acp-text-session-registry';
import { acpBackendChangeSignal } from '../acp-backend-generation';
import { AGENT_CHANGED_MESSAGE } from './ai-handlers';

// Loaded lazily, as ai-handlers.ts's own `loadAcpTextSession` is: this file
// is part of the handlers/ barrel, and acp-text-session.ts pulls in a
// runtime listener (agent-question.ts) as soon as it's imported.
async function loadAcpTextSession() {
  return import('../acp-text-session');
}

export type LanguageModelRole = 'system' | 'user' | 'assistant';

export interface LanguageModelMessage {
  role: LanguageModelRole;
  content: string;
  prefix?: boolean;
}

export type LanguageModelSamplingMode =
  | 'most-predictable' | 'predictable' | 'slightly-predictable'
  | 'balanced'
  | 'slightly-creative' | 'creative' | 'most-creative';

/** `samplingMode` maps to a temperature on the built-in model; the ACP agent ignores it (contract). */
export const SAMPLING_MODE_TEMPERATURE: Record<LanguageModelSamplingMode, number> = {
  'most-predictable': 0,
  predictable: 0.3,
  'slightly-predictable': 0.5,
  balanced: 0.7,
  'slightly-creative': 0.9,
  creative: 1.1,
  'most-creative': 1.4,
};

interface LanguageModelSessionState {
  sessionId: string;
  origin: string;
  /** Harbor's own authoritative record of the conversation, including any system message. */
  history: LanguageModelMessage[];
  samplingMode: LanguageModelSamplingMode;
  labelFlow: LabelFlow;
  /** Set only for a session on the person's own ACP agent, so clone() can open another on the same agent. */
  agentId?: string;
  createdAt: number;
}

const lmSessions = new Map<string, LanguageModelSessionState>();
let idCounter = 0;

function generateSessionId(): string {
  return `lm-${Date.now()}-${++idCounter}`;
}

function isLanguageModelMessage(value: unknown): value is LanguageModelMessage {
  if (!value || typeof value !== 'object') return false;
  const m = value as { role?: unknown; content?: unknown; prefix?: unknown };
  return (m.role === 'system' || m.role === 'user' || m.role === 'assistant')
    && typeof m.content === 'string'
    && (m.prefix === undefined || typeof m.prefix === 'boolean');
}

/** Defensive shape check: the real validation (system/prefix placement) runs client-side before a message is ever sent. */
function readMessages(value: unknown): LanguageModelMessage[] | null {
  if (typeof value === 'string') return [{ role: 'user', content: value }];
  if (!Array.isArray(value)) return null;
  return value.every(isLanguageModelMessage) ? value : null;
}

function isSamplingMode(value: unknown): value is LanguageModelSamplingMode {
  return typeof value === 'string' && value in SAMPLING_MODE_TEMPERATURE;
}

/**
 * The ACP agent takes one string per turn; join a message array into one,
 * labelled by role for anything but a lone user message. Excludes any
 * "system" message: `createAcpTextSession`'s own `systemPrompt` already
 * reaches the agent once, on its first turn (buildPromptBlocks), so
 * including it here too would send it twice.
 */
export function messagesToAcpInput(messages: LanguageModelMessage[]): string {
  const withoutSystem = messages.filter((m) => m.role !== 'system');
  if (withoutSystem.length === 1 && withoutSystem[0].role === 'user') return withoutSystem[0].content;
  messages = withoutSystem;
  return messages.map((m) => `${m.role}: ${m.content}`).join('\n\n');
}

/** Best-effort structured output (contract): the schema is added to the input; the reply's own JSON-ness is checked client-side. */
function withResponseConstraint(messages: LanguageModelMessage[], schema: unknown): LanguageModelMessage[] {
  const instruction = `Respond only with JSON matching this schema:\n${JSON.stringify(schema)}`;
  if (messages.length === 0) return [{ role: 'user', content: instruction }];
  const last = messages[messages.length - 1];
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${instruction}` }];
}

// =============================================================================
// availability()
// =============================================================================

/** Shared by the availability() handler and create()'s own step-3 check. */
async function checkAvailability(): Promise<'available' | 'unavailable'> {
  try {
    const capabilities = await harborRequest<{ bridgeReady: boolean }>('system.getCapabilities');
    // The bridge also carries agent.run/the ACP backend; without it neither
    // backend can answer, whether or not an agent is selected.
    return capabilities.bridgeReady ? 'available' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function handleLanguageModelAvailability(ctx: RequestContext): HandlerResponse {
  return successResponse(ctx.id, await checkAvailability());
}

// =============================================================================
// create()
// =============================================================================

export async function handleLanguageModelCreate(ctx: RequestContext): HandlerResponse {
  const payload = (ctx.payload || {}) as { initialPrompts?: unknown; samplingMode?: unknown };
  const history = readMessages(payload.initialPrompts) ?? [];
  const samplingMode = isSamplingMode(payload.samplingMode) ? payload.samplingMode : 'balanced';

  // Step 3 (contract): checked server-side, not as a separate
  // languageModel.availability round trip from the page — nesting that
  // call's own (shorter) timeout inside create()'s would make create()
  // give up early whenever the background is merely slow to answer, not
  // just when it's genuinely unavailable.
  if (await checkAvailability() === 'unavailable') {
    return errorResponse(ctx.id, 'ERR_NOT_SUPPORTED', 'The Prompt API is not available');
  }

  // A switch of the person's agent while this runs would otherwise leave a
  // session made for the old choice, registered after the switch's own
  // cleanup already ran (ai-handlers.ts's handleAiCreateTextSession did the
  // same for window.ai).
  const backendChanged = acpBackendChangeSignal();

  const denial = await ensureConsent(ctx, 'model:prompt', 'the page wants to use the Prompt API');
  if (denial) return errorResponse(ctx.id, denial.code, denial.message);

  const sessionId = generateSessionId();
  const labelFlow = createLabelFlow();
  const systemPrompt = history.find((m) => m.role === 'system')?.content;

  const backendSetting = await readAgentBackendSetting();
  if (backendSetting) {
    try {
      const { createAcpTextSession } = await loadAcpTextSession();
      await createAcpTextSession(sessionId, backendSetting.agentId, ctx.origin, ctx.tabId, systemPrompt, ctx.signal, labelFlow, 'languageModel');
    } catch (e) {
      if (backendChanged.aborted) return errorResponse(ctx.id, 'ERR_AGENT_FAILED', AGENT_CHANGED_MESSAGE);
      const code = (e as { code?: string }).code ?? 'ERR_AGENT_FAILED';
      return errorResponse(ctx.id, code, e instanceof Error ? e.message : 'The agent failed to start');
    }
  }

  if (backendChanged.aborted) {
    if (isAcpTextSession(sessionId)) {
      const { destroyAcpTextSession } = await loadAcpTextSession();
      await destroyAcpTextSession(sessionId);
    }
    return errorResponse(ctx.id, 'ERR_AGENT_FAILED', AGENT_CHANGED_MESSAGE);
  }

  lmSessions.set(sessionId, {
    sessionId,
    origin: ctx.origin,
    history,
    samplingMode,
    labelFlow,
    agentId: backendSetting?.agentId,
    createdAt: Date.now(),
  });

  return successResponse(ctx.id, { sessionId, samplingMode });
}

// =============================================================================
// Shared session lookup
// =============================================================================

function resolveSession(sessionId: string, origin: string): { session: LanguageModelSessionState } | { code: string; message: string } {
  const session = lmSessions.get(sessionId);
  if (!session) return { code: 'ERR_SESSION_NOT_FOUND', message: 'Session not found' };
  if (session.origin !== origin) return { code: 'ERR_PERMISSION_DENIED', message: 'Session belongs to different origin' };
  return { session };
}

// =============================================================================
// prompt() / promptStreaming() — shared setup, used by background.ts too
// =============================================================================

export interface PromptRequest {
  sessionId: string;
  input: LanguageModelMessage[];
  /** The stored history plus this turn, schema folded in — what the built-in model (stateless per call) needs. */
  generationMessages: LanguageModelMessage[];
  /** Just this turn, schema folded in — what the ACP agent needs: it already holds the rest of the conversation itself (createAcpTextSession's one long-lived session), so resending the stored history here would repeat it on every turn. */
  acpInput: LanguageModelMessage[];
  session: LanguageModelSessionState;
}

/**
 * Resolves and permission-checks a prompt/promptStreaming call, and builds
 * the messages to actually send (the stored history plus this turn, with
 * `responseConstraint` folded in when given). Every prompt needs a live
 * `model:prompt` grant, not just the one held at create() (contract).
 */
export async function preparePrompt(ctx: RequestContext): Promise<PromptRequest | { code: string; message: string }> {
  const { sessionId, input, responseConstraint, omitResponseConstraintInput } = (ctx.payload || {}) as {
    sessionId?: string; input?: unknown; responseConstraint?: unknown; omitResponseConstraintInput?: boolean;
  };
  if (typeof sessionId !== 'string') return { code: 'ERR_INVALID_REQUEST', message: 'Missing sessionId' };
  const messages = readMessages(input);
  if (!messages) return { code: 'ERR_INVALID_REQUEST', message: 'Invalid prompt input' };

  const resolved = resolveSession(sessionId, ctx.origin);
  if (!('session' in resolved)) return resolved;
  const { session } = resolved;

  if (!await hasPermission(ctx.origin, 'model:prompt', ctx.tabId)) {
    return { code: 'ERR_PERMISSION_DENIED', message: 'Permission model:prompt required' };
  }

  const withSchema = responseConstraint !== undefined && !omitResponseConstraintInput;
  const combined = session.history.concat(messages);
  const generationMessages = withSchema ? withResponseConstraint(combined, responseConstraint) : combined;
  const acpInput = withSchema ? withResponseConstraint(messages, responseConstraint) : messages;

  return { sessionId, input: messages, generationMessages, acpInput, session };
}

/** Records the turn in the session's stored history once it has an answer. */
function recordTurn(session: LanguageModelSessionState, input: LanguageModelMessage[], answer: string): void {
  session.history.push(...input, { role: 'assistant', content: answer });
}

export async function handleLanguageModelPrompt(ctx: RequestContext): HandlerResponse {
  const prepared = await preparePrompt(ctx);
  if (!('session' in prepared)) return errorResponse(ctx.id, prepared.code, prepared.message);
  const { sessionId, input, generationMessages, acpInput, session } = prepared;

  if (isAcpTextSession(sessionId)) {
    const { promptAcpTextSession } = await loadAcpTextSession();
    const result = await promptAcpTextSession(sessionId, messagesToAcpInput(acpInput), ctx.signal);
    if (!result.ok) {
      return errorResponse(ctx.id, result.error.error?.code ?? 'ERR_AGENT_FAILED', result.error.error?.message ?? 'Agent run failed');
    }
    recordTurn(session, input, result.text);
    return successResponse(ctx.id, result.text);
  }

  try {
    const result = await harborRequest<{ content: string }>('llm.chat', {
      origin: ctx.origin,
      tabId: ctx.tabId,
      messages: generationMessages,
      temperature: SAMPLING_MODE_TEMPERATURE[session.samplingMode],
    }, { signal: ctx.signal, labelFlow: session.labelFlow });
    recordTurn(session, input, result.content);
    return successResponse(ctx.id, result.content);
  } catch (e) {
    return errorResponse(ctx.id, policyRefusalCode(e) ?? 'ERR_MODEL_FAILED', e instanceof Error ? e.message : 'LLM request failed');
  }
}

// =============================================================================
// append()
// =============================================================================

export async function handleLanguageModelAppend(ctx: RequestContext): HandlerResponse {
  const { sessionId, input } = (ctx.payload || {}) as { sessionId?: string; input?: unknown };
  if (typeof sessionId !== 'string') return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', 'Missing sessionId');
  const messages = readMessages(input);
  if (!messages) return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', 'Invalid append input');

  const resolved = resolveSession(sessionId, ctx.origin);
  if (!('session' in resolved)) return errorResponse(ctx.id, resolved.code, resolved.message);
  // No generation, so no fresh model:prompt check: append() never reaches a
  // model or an agent (contract).
  resolved.session.history.push(...messages);
  return successResponse(ctx.id, null);
}

// =============================================================================
// clone()
// =============================================================================

export async function handleLanguageModelClone(ctx: RequestContext): HandlerResponse {
  const { sessionId } = (ctx.payload || {}) as { sessionId?: string };
  if (typeof sessionId !== 'string') return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', 'Missing sessionId');
  const resolved = resolveSession(sessionId, ctx.origin);
  if (!('session' in resolved)) return errorResponse(ctx.id, resolved.code, resolved.message);
  const { session } = resolved;

  if (!await hasPermission(ctx.origin, 'model:prompt', ctx.tabId)) {
    return errorResponse(ctx.id, 'ERR_PERMISSION_DENIED', 'Permission model:prompt required');
  }

  const newId = generateSessionId();
  const labelFlow = createLabelFlow();
  const history = session.history.map((m) => ({ ...m }));

  if (session.agentId) {
    // Honest best-effort: the ACP agent has no "clone this session" of its
    // own, so this opens a *new* agent session and tells it the visible
    // conversation so far as context, ahead of the real system prompt.
    // That reproduces the conversation clone() promises ("an independent
    // session with a copy of the history" — contract); it does not, and
    // can't, carry over the agent's own internal reasoning or tool-call
    // state, which Harbor never had access to in the first place.
    const systemPrompt = session.history.find((m) => m.role === 'system')?.content;
    const transcript = session.history
      .filter((m) => m.role !== 'system')
      .map((m) => `${m.role}: ${m.content}`).join('\n\n');
    const seeded = transcript
      ? `${systemPrompt ? `${systemPrompt}\n\n` : ''}Earlier in this conversation:\n${transcript}`
      : systemPrompt;
    try {
      const { createAcpTextSession } = await loadAcpTextSession();
      await createAcpTextSession(newId, session.agentId, ctx.origin, ctx.tabId, seeded, ctx.signal, labelFlow, 'languageModel');
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'ERR_AGENT_FAILED';
      return errorResponse(ctx.id, code, e instanceof Error ? e.message : 'The agent failed to start');
    }
  }

  lmSessions.set(newId, {
    sessionId: newId,
    origin: ctx.origin,
    history,
    samplingMode: session.samplingMode,
    labelFlow,
    agentId: session.agentId,
    createdAt: Date.now(),
  });
  return successResponse(ctx.id, { sessionId: newId, samplingMode: session.samplingMode });
}

// =============================================================================
// destroy()
// =============================================================================

export async function handleLanguageModelDestroy(ctx: RequestContext): HandlerResponse {
  const { sessionId } = (ctx.payload || {}) as { sessionId?: string };
  if (typeof sessionId === 'string' && lmSessions.get(sessionId)?.origin === ctx.origin) {
    lmSessions.delete(sessionId);
    if (isAcpTextSession(sessionId)) {
      const { destroyAcpTextSession } = await loadAcpTextSession();
      await destroyAcpTextSession(sessionId);
    }
  }
  return successResponse(ctx.id, null);
}

// =============================================================================
// Lifecycle utilities, for background.ts
// =============================================================================

/** Drops a session's bookkeeping without an origin check — background.ts cleanup, not a page request. */
export function forgetLanguageModelSession(sessionId: string): void {
  lmSessions.delete(sessionId);
}

/**
 * A `harbor_agent_backend` switch ends every live LanguageModel session,
 * the same way it ends every window.ai-style session before this replaced
 * it: an ACP-backed one is destroyed (process killed) by
 * `destroyAllAcpTextSessions` in background.ts, which also calls
 * `forgetLanguageModelSession`; this drops the rest (built-in-backend
 * sessions have no process to kill).
 */
export function endLanguageModelSessionsForBackendSwitch(): void {
  lmSessions.clear();
}

export function __lmSessionsForTests(): Map<string, LanguageModelSessionState> {
  return lmSessions;
}
