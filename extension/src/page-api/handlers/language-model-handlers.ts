/**
 * LanguageModel Handlers
 *
 * Background side of `globalThis.LanguageModel` (page-api/injected.ts),
 * Harbor's implementation of the Prompt API
 * (https://webmachinelearning.github.io/prompt-api/).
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
import { getFeatureFlags } from '../policy/feature-flags';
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

/** `samplingMode` maps to a temperature on the built-in model; the ACP agent ignores it. */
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
  /**
   * append()ed messages not yet delivered to the ACP agent — append()
   * itself can't reach the agent (it's not a turn), so these are
   * delivered along with the next prompt()/promptStreaming() turn's own
   * input, then cleared. The built-in model doesn't need this — it's
   * stateless, so `history` alone already carries every appended
   * message into the next prompt's `generationMessages`.
   */
  pendingAcpAppend: LanguageModelMessage[];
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
 * Defence in depth: injected.ts already rejects a non-text
 * `expectedInputs`/`expectedOutputs` type or a non-empty `tools` before
 * ever sending a message, but a page can call these transport types
 * directly. Applying the same rule here makes availability() report
 * "unavailable" and create() fail with ERR_NOT_SUPPORTED for the same
 * payload.
 */
function hasUnsupportedOptions(payload: { expectedInputs?: unknown; expectedOutputs?: unknown; tools?: unknown }): boolean {
  for (const key of ['expectedInputs', 'expectedOutputs'] as const) {
    const list = payload[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return true;
    if (list.some((item) => !item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'text')) return true;
  }
  return Array.isArray(payload.tools) && payload.tools.length > 0;
}

/**
 * The ACP agent takes one string per turn; join a message array into one,
 * labelled by role for anything but a lone user message. Excludes any
 * "system" message: `createAcpTextSession`'s own `systemPrompt` already
 * reaches the agent once, on its first turn (buildPromptBlocks), so
 * including it here too would send it twice.
 *
 * A trailing prefill (`prefix: true`, role "assistant") has no ACP
 * protocol equivalent — `session/prompt` has no "continue this text"
 * primitive — so this tells the agent, in plain language, to begin its
 * reply with the prefix text and continue from there. Best effort, same
 * honesty bar as clone()'s own ACP path: the agent is a chat assistant
 * taking a text instruction, not a completion engine honoring a
 * protocol guarantee.
 */
export function messagesToAcpInput(messages: LanguageModelMessage[]): string {
  const withoutSystem = messages.filter((m) => m.role !== 'system');
  const last = withoutSystem[withoutSystem.length - 1];
  if (last?.role === 'assistant' && last.prefix) {
    const rest = withoutSystem.slice(0, -1);
    const lead = rest.length ? `${rest.map((m) => `${m.role}: ${m.content}`).join('\n\n')}\n\n` : '';
    return `${lead}Continue the assistant's reply. Begin exactly with this text, then keep going — don't repeat it:\n${last.content}`;
  }
  if (withoutSystem.length === 1 && withoutSystem[0].role === 'user') return withoutSystem[0].content;
  return withoutSystem.map((m) => `${m.role}: ${m.content}`).join('\n\n');
}

/**
 * Best-effort structured output: the schema is added to the input; the
 * reply's own JSON-ness is checked client-side. The instruction goes
 * with the user's own input, never into a trailing prefix's text — the
 * model must still see the prefix exactly as the page gave it. With a
 * prefix, that means appending to the message *before* it (or, if
 * there's nothing before it, adding a new one).
 */
function withResponseConstraint(messages: LanguageModelMessage[], schema: unknown): LanguageModelMessage[] {
  const instruction = `Respond only with JSON matching this schema:\n${JSON.stringify(schema)}`;
  if (messages.length === 0) return [{ role: 'user', content: instruction }];
  const last = messages[messages.length - 1];
  if (last.role === 'assistant' && last.prefix) {
    const rest = messages.slice(0, -1);
    const target = rest[rest.length - 1];
    // Append to a genuine user message right before the prefix — that's
    // this turn's own input. Anything else (nothing before the prefix
    // at all, or — when `messages` is history-plus-this-turn and this
    // turn's own input is *only* a prefix — whatever the last message
    // in history happens to be) isn't this turn's own input to modify;
    // add a transient user message instead. pushTurn()/recordTurn()
    // work from the original `input`, which never included this
    // message, so it's never recorded in history.
    if (target?.role === 'user') {
      return [...rest.slice(0, -1), { ...target, content: `${target.content}\n\n${instruction}` }, last];
    }
    return [...rest, { role: 'user', content: instruction }, last];
  }
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${instruction}` }];
}

// =============================================================================
// availability()
// =============================================================================

/**
 * Shared by the availability() handler and create()'s own step-3 check —
 * and, identically, by writing-assistance-handlers.ts's own
 * availability()/create() for Summarizer/Writer/Rewriter/Proofreader, which
 * run on the same backend. "available" requires one of: the person has
 * selected an ACP agent, or the bridge is ready AND at least one model is
 * configured — the bridge being merely *reachable* isn't enough, since it
 * can be up with no model set up yet.
 */
export async function checkAvailability(): Promise<'available' | 'unavailable'> {
  // Bridge+model first, agent setting only as a fallback — not just
  // because it's the common case, but because create()'s own step-3
  // check reuses this, and reading the agent backend setting here (when
  // the common bridge+model case already answers "available") would be
  // an *extra* read of that setting ahead of the one create() already
  // does right after consent (used to detect the person switching agents
  // during consent's own wait — see the comment on that capture below).
  try {
    const capabilities = await harborRequest<{ bridgeReady: boolean; hasConfiguredModel: boolean }>('system.getCapabilities');
    if (capabilities.bridgeReady && capabilities.hasConfiguredModel) return 'available';
  } catch {
    // fall through to the agent check
  }
  return (await readAgentBackendSetting()) ? 'available' : 'unavailable';
}

export async function handleLanguageModelAvailability(ctx: RequestContext): HandlerResponse {
  const payload = (ctx.payload || {}) as { expectedInputs?: unknown; expectedOutputs?: unknown; tools?: unknown };
  if (hasUnsupportedOptions(payload)) return successResponse(ctx.id, 'unavailable');
  // routeMessage (handlers/index.ts) deliberately skips the generic
  // featureRefusal gate for this one message type, so this is the only
  // place Text Generation is checked for it: "unavailable" is a
  // normal, successful answer — never a refusal — matching the Prompt
  // API's own availability() contract (it never rejects).
  if (!(await getFeatureFlags()).textGeneration) return successResponse(ctx.id, 'unavailable');
  return successResponse(ctx.id, await checkAvailability());
}

// =============================================================================
// create()
// =============================================================================

export async function handleLanguageModelCreate(ctx: RequestContext): HandlerResponse {
  const payload = (ctx.payload || {}) as {
    initialPrompts?: unknown; samplingMode?: unknown;
    expectedInputs?: unknown; expectedOutputs?: unknown; tools?: unknown;
  };
  const history = readMessages(payload.initialPrompts) ?? [];
  const samplingMode = isSamplingMode(payload.samplingMode) ? payload.samplingMode : 'balanced';

  // Defence in depth: same option checks as injected.ts's own
  // client-side validation, for a page that calls this transport type
  // directly instead of through LanguageModel.create().
  if (hasUnsupportedOptions(payload)) {
    return errorResponse(ctx.id, 'ERR_NOT_SUPPORTED', 'Harbor only supports text, and no tools');
  }

  // Availability is checked server-side here, not as a separate
  // languageModel.availability round trip from the page — nesting that
  // call's own (shorter) timeout inside create()'s would make create()
  // give up early whenever the background is merely slow to answer, not
  // just when it's genuinely unavailable.
  if (await checkAvailability() === 'unavailable') {
    return errorResponse(ctx.id, 'ERR_NOT_SUPPORTED', 'The Prompt API is not available');
  }

  const denial = await ensureConsent(ctx, 'model:prompt', 'the page wants to use the Prompt API');
  if (denial) return errorResponse(ctx.id, denial.code, denial.message);

  // Captured *after* consent, not before: ensureConsent's own prompt can
  // wait up to several minutes for a person to answer it, so a signal
  // captured earlier would already be stale by the time this reads the
  // (possibly just-switched) backend setting below — reporting "the agent
  // was changed" for a session that was actually made for the *new* agent
  // the whole time. A switch landing after this point still needs to abort
  // this create(), same as it always has (ai-handlers.ts's old
  // handleAiCreateTextSession did the same for window.ai).
  const backendChanged = acpBackendChangeSignal();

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
    pendingAcpAppend: [],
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
  /** Whether the reply must be checked as JSON before it's recorded: a reply that fails this check adds nothing to history. */
  checkJson: boolean;
  session: LanguageModelSessionState;
}

/** True when `text` doesn't parse as JSON. */
export function failsJsonCheck(text: string): boolean {
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

/**
 * What the responseConstraint JSON check validates: the *whole* response
 * — the prefix text plus the reply — when `input`'s last message is a
 * prefill, since that's what the model actually produced as one piece of
 * JSON. The page still receives only `reply` (the continuation), per the
 * spec; this is only for the check and for what's recorded in history.
 */
export function fullContentFor(input: readonly LanguageModelMessage[], reply: string): string {
  const last = input[input.length - 1];
  return last?.role === 'assistant' && last.prefix ? last.content + reply : reply;
}

/**
 * Resolves and permission-checks a prompt/promptStreaming call, and builds
 * the messages to actually send (the stored history plus this turn, with
 * `responseConstraint` folded in when given). Every prompt needs a live
 * `model:prompt` grant, not just the one held at create().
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
  // The ACP agent's own session already holds everything up to the last
  // turn it was actually sent; anything append()ed since then still
  // needs to go along with *this* turn's own input, in order. Cleared
  // here, not once the turn succeeds: these messages are being handed to
  // this turn's own request right now, so a later failure of *this* turn
  // must not resend them on the next one and duplicate them for the
  // agent.
  const acpTurnInput = [...session.pendingAcpAppend, ...messages];
  session.pendingAcpAppend = [];
  const acpInput = withSchema ? withResponseConstraint(acpTurnInput, responseConstraint) : acpTurnInput;

  return { sessionId, input: messages, generationMessages, acpInput, checkJson: withSchema, session };
}

/**
 * Records the turn in the session's stored history once it has an
 * answer, merging a trailing prefill (`prefix: true`) with the reply
 * into one assistant turn — same rule as injected.ts's own `pushTurn`.
 */
export function recordTurn(session: LanguageModelSessionState, input: LanguageModelMessage[], answer: string): void {
  const last = input[input.length - 1];
  if (last?.role === 'assistant' && last.prefix) {
    session.history.push(...input.slice(0, -1), { role: 'assistant', content: last.content + answer });
  } else {
    session.history.push(...input, { role: 'assistant', content: answer });
  }
}

export async function handleLanguageModelPrompt(ctx: RequestContext): HandlerResponse {
  const prepared = await preparePrompt(ctx);
  if (!('session' in prepared)) return errorResponse(ctx.id, prepared.code, prepared.message);
  const { sessionId, input, generationMessages, acpInput, checkJson, session } = prepared;

  if (isAcpTextSession(sessionId)) {
    const { promptAcpTextSession } = await loadAcpTextSession();
    const result = await promptAcpTextSession(sessionId, messagesToAcpInput(acpInput), ctx.signal);
    if (!result.ok) {
      return errorResponse(ctx.id, result.error.error?.code ?? 'ERR_AGENT_FAILED', result.error.error?.message ?? 'Agent run failed');
    }
    // Validate before recording — a reply that fails the
    // responseConstraint JSON check adds nothing to history — so Harbor's
    // own copy stays in sync with what the page's own #history ends up
    // holding, even though the page does its own JSON check too.
    if (!checkJson || !failsJsonCheck(fullContentFor(input, result.text))) recordTurn(session, input, result.text);
    return successResponse(ctx.id, result.text);
  }

  try {
    const result = await harborRequest<{ content: string }>('llm.chat', {
      origin: ctx.origin,
      tabId: ctx.tabId,
      messages: generationMessages,
      temperature: SAMPLING_MODE_TEMPERATURE[session.samplingMode],
    }, { signal: ctx.signal, labelFlow: session.labelFlow });
    if (!checkJson || !failsJsonCheck(fullContentFor(input, result.content))) recordTurn(session, input, result.content);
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
  // No generation, so no fresh model:prompt check: append() itself never
  // reaches a model or an agent. It still has to reach the ACP agent
  // *eventually*: these messages are queued and sent along with the next
  // prompt()/promptStreaming() turn's own input, since an ACP session
  // has no way to be told about a message outside a turn.
  resolved.session.history.push(...messages);
  resolved.session.pendingAcpAppend.push(...messages);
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
    // That reproduces what clone() promises — an independent session
    // with a copy of the history — but it does not, and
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
    pendingAcpAppend: [],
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
