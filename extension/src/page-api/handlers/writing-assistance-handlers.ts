/**
 * Writing Assistance Handlers
 *
 * Background side of `globalThis.Summarizer`, `Writer`, `Rewriter` and
 * `Proofreader` (page-api/injected.ts) — Harbor's implementation of the
 * writing-assistance APIs
 * (https://github.com/webmachinelearning/writing-assistance-apis) and the
 * proofreader-api draft
 * (https://github.com/webmachinelearning/proofreader-api).
 *
 * All four run on the same backend `LanguageModel` does (the built-in
 * model via the bridge, or the person's chosen ACP agent), under the same
 * `model:prompt` permission, gated by the same Text Generation feature
 * flag. This file reuses language-model-handlers.ts's availability check
 * (`checkAvailability`), permission-handlers.ts's consent flow
 * (`ensureConsent`/`hasPermission`), agent-backend-setting.ts's backend
 * read, acp-backend-generation.ts's mid-consent agent-switch detection, and
 * acp-text-session.ts's one-ACP-session-per-instance machinery — all
 * exactly as language-model-handlers.ts uses them, so none of this changes
 * `LanguageModel`'s own behaviour.
 *
 * Unlike `LanguageModel`, an instance here is task-shaped and stateless:
 * there is no `append()`/`clone()`, and no conversation history. Every call
 * on the built-in model sends exactly one system message (built once at
 * create() from the instance's options) and one user message (this call's
 * own `context` plus `input`) — never anything from an earlier call. On the
 * person's own agent, one ACP text session is opened per instance (the same
 * machinery `LanguageModel` uses, sharing its id space — see
 * acp-text-session-registry.ts), and each call is sent as that session's
 * next turn; the agent's own context may still accumulate turn to turn
 * (Harbor has no way to tell an agent to forget), but each call is phrased
 * as a self-contained task, not a continuation.
 *
 * Input validation the WebIDL defines as throwing a `TypeError` or
 * `RangeError` synchronously (bad option shapes, an unknown enum value, a
 * malformed BCP 47 language tag) happens in injected.ts, before a message
 * is ever sent here. This file validates payload shape and semantics
 * defensively (a page can call a transport message directly, skipping
 * injected.ts's checks), but its failure codes are the ordinary `ERR_*`
 * ones injected.ts maps to a DOMException — never a bare TypeError/
 * RangeError over the wire, which only injected.ts's own synchronous checks
 * produce.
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
import { checkAvailability } from './language-model-handlers';
import { computeCorrections, type ProofreadCorrection } from '../proofreader-diff';

// Loaded lazily, as language-model-handlers.ts's own `loadAcpTextSession` is.
async function loadAcpTextSession() {
  return import('../acp-text-session');
}

export type WritingAssistanceApi = 'summarizer' | 'writer' | 'rewriter' | 'proofreader';

const API_LABEL: Record<WritingAssistanceApi, string> = {
  summarizer: 'Summarizer',
  writer: 'Writer',
  rewriter: 'Rewriter',
  proofreader: 'Proofreader',
};

function asApi(value: unknown): WritingAssistanceApi | null {
  return value === 'summarizer' || value === 'writer' || value === 'rewriter' || value === 'proofreader'
    ? value
    : null;
}

// A fixed, low temperature: none of these APIs expose a sampling control of
// their own, and a predictable output suits summarizing, writing to a
// brief, rewriting and proofreading alike better than a creative one.
// Exported so background.ts's own streaming call (handleWritingAssistanceRunStreaming) uses the same value.
export const WRITING_ASSISTANCE_TEMPERATURE = 0.3;

// =============================================================================
// Option shapes and validation (defence in depth — see the file header)
// =============================================================================

const SUMMARIZER_TYPES = ['tldr', 'teaser', 'key-points', 'headline'] as const;
const GENERATION_FORMATS = ['plain-text', 'markdown'] as const;
const GENERATION_LENGTHS = ['short', 'medium', 'long'] as const;
const WRITER_TONES = ['formal', 'neutral', 'casual'] as const;
const REWRITER_TONES = ['as-is', 'more-formal', 'more-casual'] as const;
const REWRITER_FORMATS = ['as-is', 'plain-text', 'markdown'] as const;
const REWRITER_LENGTHS = ['as-is', 'shorter', 'longer'] as const;

export interface WritingAssistanceCreatePayload {
  api?: unknown;
  sharedContext?: unknown;
  type?: unknown;
  tone?: unknown;
  format?: unknown;
  length?: unknown;
  expectedInputLanguages?: unknown;
  expectedContextLanguages?: unknown;
  outputLanguage?: unknown;
  includeCorrectionTypes?: unknown;
  includeCorrectionExplanations?: unknown;
  correctionExplanationLanguage?: unknown;
}

interface NormalizedOptions {
  sharedContext?: string;
  type?: typeof SUMMARIZER_TYPES[number];
  tone?: string;
  format?: string;
  length?: string;
  expectedInputLanguages?: string[];
  expectedContextLanguages?: string[];
  // Summarizer/Writer/Rewriter only — Proofreader has no outputLanguage
  // (proofreader-api draft). Never set when api === 'proofreader': the
  // block below only reads payload.outputLanguage when api !== 'proofreader',
  // so a proofreader prompt never gets a language instruction, whatever
  // the payload actually carried.
  outputLanguage?: string;
  includeCorrectionTypes: boolean;
  includeCorrectionExplanations: boolean;
  // Proofreader only. Has no effect on the model's output — Proofreader
  // never reports correction explanations (see proofreaderUnsupported) —
  // but is still validated and stored, since the draft declares the
  // attribute unconditionally.
  correctionExplanationLanguage?: string;
}

/** Whether `tag` is a well-formed BCP 47 language tag — any one is accepted; the backend is a general model, not a fixed set of trained languages. */
function isWellFormedLanguageTag(tag: string): boolean {
  try {
    Intl.getCanonicalLocales(tag);
    return true;
  } catch {
    return false;
  }
}

type LanguageTagsResult = { ok: true; tags: string[] } | { ok: false };

function readLanguageTags(value: unknown): LanguageTagsResult {
  if (value === undefined) return { ok: true, tags: [] };
  if (!Array.isArray(value) || !value.every((t) => typeof t === 'string')) return { ok: false };
  return value.every(isWellFormedLanguageTag) ? { ok: true, tags: value } : { ok: false };
}

/**
 * Validates and normalizes `payload` for `api`. Returns the refusal code to
 * send back on any problem — `ERR_INVALID_REQUEST` covers every validation
 * failure here (bad shape, an unknown enum value, or a malformed language
 * tag): injected.ts's own synchronous checks are what produce the
 * WebIDL-specified TypeError/RangeError for a page using the real API;
 * nothing reaches this defensive path except a page calling the transport
 * message directly.
 */
function validateOptions(api: WritingAssistanceApi, payload: WritingAssistanceCreatePayload): NormalizedOptions | null {
  const options: NormalizedOptions = { includeCorrectionTypes: false, includeCorrectionExplanations: false };

  if (payload.sharedContext !== undefined) {
    if (typeof payload.sharedContext !== 'string' || api === 'proofreader') return null;
    options.sharedContext = payload.sharedContext;
  }
  if (payload.type !== undefined) {
    if (api !== 'summarizer' || !SUMMARIZER_TYPES.includes(payload.type as typeof SUMMARIZER_TYPES[number])) return null;
    options.type = payload.type as typeof SUMMARIZER_TYPES[number];
  }
  if (payload.tone !== undefined) {
    if (api === 'writer' && WRITER_TONES.includes(payload.tone as typeof WRITER_TONES[number])) {
      options.tone = payload.tone as string;
    } else if (api === 'rewriter' && REWRITER_TONES.includes(payload.tone as typeof REWRITER_TONES[number])) {
      options.tone = payload.tone as string;
    } else {
      return null;
    }
  }
  if (payload.format !== undefined) {
    if ((api === 'summarizer' || api === 'writer') && GENERATION_FORMATS.includes(payload.format as typeof GENERATION_FORMATS[number])) {
      options.format = payload.format as string;
    } else if (api === 'rewriter' && REWRITER_FORMATS.includes(payload.format as typeof REWRITER_FORMATS[number])) {
      options.format = payload.format as string;
    } else {
      return null;
    }
  }
  if (payload.length !== undefined) {
    if ((api === 'summarizer' || api === 'writer') && GENERATION_LENGTHS.includes(payload.length as typeof GENERATION_LENGTHS[number])) {
      options.length = payload.length as string;
    } else if (api === 'rewriter' && REWRITER_LENGTHS.includes(payload.length as typeof REWRITER_LENGTHS[number])) {
      options.length = payload.length as string;
    } else {
      return null;
    }
  }

  const inputLanguages = readLanguageTags(payload.expectedInputLanguages);
  if (!inputLanguages.ok) return null;
  if (inputLanguages.tags.length > 0) options.expectedInputLanguages = inputLanguages.tags;

  if (api !== 'proofreader') {
    const contextLanguages = readLanguageTags(payload.expectedContextLanguages);
    if (!contextLanguages.ok) return null;
    if (contextLanguages.tags.length > 0) options.expectedContextLanguages = contextLanguages.tags;
  }

  // Proofreader has no outputLanguage (proofreader-api draft) — a value
  // given for it is simply never read, the same way injected.ts's own
  // normalizeWAOptions never reads it for 'proofreader' either, so a
  // proofreader prompt can never carry a language instruction from this
  // field, whatever the payload actually contains.
  if (payload.outputLanguage !== undefined && api !== 'proofreader') {
    if (typeof payload.outputLanguage !== 'string' || !isWellFormedLanguageTag(payload.outputLanguage)) return null;
    options.outputLanguage = payload.outputLanguage;
  }

  if (api === 'proofreader') {
    if (payload.includeCorrectionTypes !== undefined) {
      if (typeof payload.includeCorrectionTypes !== 'boolean') return null;
      options.includeCorrectionTypes = payload.includeCorrectionTypes;
    }
    if (payload.includeCorrectionExplanations !== undefined) {
      if (typeof payload.includeCorrectionExplanations !== 'boolean') return null;
      options.includeCorrectionExplanations = payload.includeCorrectionExplanations;
    }
  }

  if (payload.correctionExplanationLanguage !== undefined) {
    if (api !== 'proofreader' || typeof payload.correctionExplanationLanguage !== 'string' || !isWellFormedLanguageTag(payload.correctionExplanationLanguage)) {
      return null;
    }
    options.correctionExplanationLanguage = payload.correctionExplanationLanguage;
  }

  return options;
}

/**
 * A general model can't reliably name *why* a correction was made, only
 * what changed — so when the page asks for correction types or
 * explanations, Proofreader reports unavailable instead of answering a
 * request it can't honestly fulfil. See proofreader-diff.ts's header and
 * docs/WEB_AGENTS_API.md's Proofreader section.
 */
function proofreaderUnsupported(api: WritingAssistanceApi, options: NormalizedOptions): boolean {
  return api === 'proofreader' && (options.includeCorrectionTypes || options.includeCorrectionExplanations);
}

// =============================================================================
// System-prompt / user-message construction
// =============================================================================

function describeSummarizerType(type: string | undefined): string {
  switch (type) {
    case 'tldr': return 'a TL;DR: the gist, in one or two sentences.';
    case 'teaser': return "a teaser: an intriguing preview that invites the reader to read the full text, without giving everything away.";
    case 'headline': return 'a single headline-style sentence capturing the main point.';
    default: return 'a key-points summary: a bulleted list of the most important points.'; // key-points (default)
  }
}

function describeLength(length: string | undefined, fallback: 'short' | 'as-is'): string {
  const value = length ?? fallback;
  switch (value) {
    case 'as-is': return 'Keep the output about the same length as the input.';
    case 'shorter': return 'Make the output noticeably shorter than the input.';
    case 'longer': return 'Make the output noticeably longer than the input, with more detail.';
    case 'medium': return 'Keep the output a moderate length — a short paragraph, or a handful of bullet points.';
    case 'long': return 'Write a long, thorough piece, covering the subject in detail.';
    default: return 'Keep the output short — a sentence or two, or a few short bullet points.'; // 'short'
  }
}

function describeFormat(format: string | undefined, fallback: 'markdown' | 'as-is'): string {
  const value = format ?? fallback;
  switch (value) {
    case 'as-is': return "Keep the input's own formatting style (plain text or markdown).";
    case 'plain-text': return 'Write the output as plain text, with no markdown formatting.';
    default: return 'Format the output as markdown.'; // 'markdown'
  }
}

function describeWriterTone(tone: string | undefined): string {
  switch (tone) {
    case 'formal': return 'Write in a formal, professional tone.';
    case 'casual': return 'Write in a casual, conversational tone.';
    default: return 'Write in a neutral tone.'; // 'neutral'
  }
}

function describeRewriterTone(tone: string | undefined): string {
  switch (tone) {
    case 'more-formal': return 'Make the tone more formal than the input.';
    case 'more-casual': return 'Make the tone more casual than the input.';
    default: return "Keep the input's own tone."; // 'as-is'
  }
}

/** `outputLanguage`, turned into an instruction (settled decision: any well-formed tag is accepted and passed to the model as an instruction). */
function languageInstruction(outputLanguage: string | undefined): string {
  if (!outputLanguage) return '';
  let name = outputLanguage;
  try {
    name = new Intl.DisplayNames(['en'], { type: 'language' }).of(outputLanguage) ?? outputLanguage;
  } catch {
    // Not every tag has a display name (or the runtime lacks Intl.DisplayNames); the raw tag is still a valid instruction.
  }
  return `Respond in ${name} (language tag "${outputLanguage}"), regardless of what language the input is in.`;
}

/** Built once at create() from the instance's own options; sent, unchanged, as the system message on every call (no history accumulates). */
function buildSystemPrompt(api: WritingAssistanceApi, options: NormalizedOptions): string {
  const parts: string[] = [];
  switch (api) {
    case 'summarizer':
      parts.push(`You write summaries of text the user gives you. Produce ${describeSummarizerType(options.type)}`);
      parts.push(describeLength(options.length, 'short'));
      parts.push(describeFormat(options.format, 'markdown'));
      break;
    case 'writer':
      parts.push('You write original text for the user, following the writing task they describe.');
      parts.push(describeWriterTone(options.tone));
      parts.push(describeLength(options.length, 'short'));
      parts.push(describeFormat(options.format, 'markdown'));
      break;
    case 'rewriter':
      parts.push("You rewrite text the user gives you, preserving its meaning.");
      parts.push(describeRewriterTone(options.tone));
      parts.push(describeLength(options.length, 'as-is'));
      parts.push(describeFormat(options.format, 'as-is'));
      break;
    case 'proofreader':
      parts.push(
        "You proofread text the user gives you. Find and correct spelling, grammar and punctuation errors only — "
        + "don't rewrite, rephrase or improve style, and leave the original wording, structure and formatting alone "
        + 'wherever it isn\'t actually wrong. Reply with the corrected text only: no preamble, no explanation, '
        + 'no commentary, and no quotation marks around it.',
      );
      break;
  }
  if (api !== 'proofreader' && options.sharedContext) {
    parts.push(`Background for every request in this session: ${options.sharedContext}`);
  }
  // Defence in depth, matching validateOptions never storing
  // outputLanguage for 'proofreader': even if options.outputLanguage were
  // somehow set here, Proofreader must never be told to answer in another
  // language — that's a translation instruction, not a proofreading one,
  // and would make its diff-derived corrections nonsense.
  if (api !== 'proofreader') {
    const language = languageInstruction(options.outputLanguage);
    if (language) parts.push(language);
  }
  return parts.filter(Boolean).join(' ');
}

const CALL_CONTEXT_LABEL: Record<WritingAssistanceApi, string> = {
  summarizer: 'Context for this summary',
  writer: 'Context for this writing task',
  rewriter: 'Context for this rewrite',
  proofreader: '', // proofread() takes no per-call context
};

/** This call's own `context` (not create()'s `sharedContext`) folded in with `input` — never anything from an earlier call. */
function buildUserMessage(api: WritingAssistanceApi, input: string, context: string | undefined): string {
  if (!context || api === 'proofreader') return input;
  return `${CALL_CONTEXT_LABEL[api]}: ${context}\n\n${input}`;
}

export interface ProofreadResult {
  correctedInput: string;
  corrections: ProofreadCorrection[];
}

/** The model's raw reply, turned into what the page should get back. */
function finalizeOutput(api: WritingAssistanceApi, input: string, reply: string): string | ProofreadResult {
  if (api !== 'proofreader') return reply;
  const correctedInput = reply.trim();
  return { correctedInput, corrections: computeCorrections(input, correctedInput) };
}

// =============================================================================
// Instance state
// =============================================================================

interface WritingAssistanceInstanceState {
  id: string;
  origin: string;
  api: WritingAssistanceApi;
  systemPrompt: string;
  labelFlow: LabelFlow;
  createdAt: number;
}

const instances = new Map<string, WritingAssistanceInstanceState>();
let idCounter = 0;

/** A distinct prefix from LanguageModel's `lm-` ids, but the same shared id space (acp-text-session-registry.ts) when backed by the person's own agent. */
function generateInstanceId(): string {
  return `wa-${Date.now()}-${++idCounter}`;
}

// =============================================================================
// availability()
// =============================================================================

export async function handleWritingAssistanceAvailability(ctx: RequestContext): HandlerResponse {
  const payload = (ctx.payload || {}) as WritingAssistanceCreatePayload & { api?: unknown };
  const api = asApi(payload.api);
  if (!api) return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', 'Missing or invalid api');

  const options = validateOptions(api, payload);
  if (options === null || proofreaderUnsupported(api, options)) {
    return successResponse(ctx.id, 'unavailable');
  }
  // routeMessage (handlers/index.ts) exempts writingAssistance.availability
  // from the generic featureRefusal gate, the same way it exempts
  // languageModel.availability — this is the only place Text Generation is
  // checked for it, and "unavailable" is a normal, successful answer, never
  // a refusal.
  if (!(await getFeatureFlags()).textGeneration) return successResponse(ctx.id, 'unavailable');
  return successResponse(ctx.id, await checkAvailability());
}

// =============================================================================
// create()
// =============================================================================

export async function handleWritingAssistanceCreate(ctx: RequestContext): HandlerResponse {
  const payload = (ctx.payload || {}) as WritingAssistanceCreatePayload;
  const api = asApi(payload.api);
  if (!api) return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', 'Missing or invalid api');

  const options = validateOptions(api, payload);
  if (options === null) {
    return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', `Invalid options for ${API_LABEL[api]}.create()`);
  }
  if (proofreaderUnsupported(api, options)) {
    return errorResponse(ctx.id, 'ERR_NOT_SUPPORTED', 'Harbor cannot reliably report correction types or explanations');
  }

  // Availability is checked server-side here, as part of this one round
  // trip — same reasoning as LanguageModel.create() (see
  // language-model-handlers.ts): a separate availability() call first would
  // make create() give up early whenever the background is merely slow to
  // answer.
  if (await checkAvailability() === 'unavailable') {
    return errorResponse(ctx.id, 'ERR_NOT_SUPPORTED', `The ${API_LABEL[api]} API is not available`);
  }

  const denial = await ensureConsent(ctx, 'model:prompt', `the page wants to use the ${API_LABEL[api]} API`);
  if (denial) return errorResponse(ctx.id, denial.code, denial.message);

  // Captured after consent — see language-model-handlers.ts's own create()
  // for why: ensureConsent's prompt can wait minutes for an answer, and a
  // backend switch landing after that point still has to abort this create().
  const backendChanged = acpBackendChangeSignal();

  const instanceId = generateInstanceId();
  const labelFlow = createLabelFlow();
  const systemPrompt = buildSystemPrompt(api, options);

  const backendSetting = await readAgentBackendSetting();
  if (backendSetting) {
    try {
      const { createAcpTextSession } = await loadAcpTextSession();
      await createAcpTextSession(instanceId, backendSetting.agentId, ctx.origin, ctx.tabId, systemPrompt, ctx.signal, labelFlow, 'writingAssistance');
    } catch (e) {
      if (backendChanged.aborted) return errorResponse(ctx.id, 'ERR_AGENT_FAILED', AGENT_CHANGED_MESSAGE);
      const code = (e as { code?: string }).code ?? 'ERR_AGENT_FAILED';
      return errorResponse(ctx.id, code, e instanceof Error ? e.message : 'The agent failed to start');
    }
  }

  if (backendChanged.aborted) {
    if (isAcpTextSession(instanceId)) {
      const { destroyAcpTextSession } = await loadAcpTextSession();
      await destroyAcpTextSession(instanceId);
    }
    return errorResponse(ctx.id, 'ERR_AGENT_FAILED', AGENT_CHANGED_MESSAGE);
  }

  instances.set(instanceId, { id: instanceId, origin: ctx.origin, api, systemPrompt, labelFlow, createdAt: Date.now() });
  // The field is named `sessionId`, not `instanceId`, so background.ts's
  // existing LanguageModel/agent.sessions plumbing (the agent-slot busy
  // retry, back/forward-cache session tracking) handles this create type
  // unchanged — see background.ts's OPENS_AGENT_SESSION.
  return successResponse(ctx.id, { sessionId: instanceId });
}

// =============================================================================
// Shared instance lookup
// =============================================================================

function resolveInstance(
  api: WritingAssistanceApi,
  instanceId: string,
  origin: string,
): { instance: WritingAssistanceInstanceState } | { code: string; message: string } {
  const instance = instances.get(instanceId);
  if (!instance || instance.api !== api) return { code: 'ERR_SESSION_NOT_FOUND', message: 'Instance not found' };
  if (instance.origin !== origin) return { code: 'ERR_PERMISSION_DENIED', message: 'Instance belongs to different origin' };
  return { instance };
}

// =============================================================================
// summarize()/write()/rewrite()/proofread() — shared setup, used by
// background.ts too for the streaming calls
// =============================================================================

export interface WritingAssistanceRunRequest {
  api: WritingAssistanceApi;
  instance: WritingAssistanceInstanceState;
  /** The page's own `input`, unmodified — what Proofreader's diff runs against. */
  input: string;
  /** `input`, with this call's own `context` folded in — what's actually sent as the user message. No history: never anything from an earlier call. */
  userMessage: string;
}

/** Resolves and permission-checks a run/runStreaming call. Every call needs a live `model:prompt` grant, not just the one held at create(). */
export async function prepareWritingAssistanceRun(ctx: RequestContext): Promise<WritingAssistanceRunRequest | { code: string; message: string }> {
  const { api: apiRaw, instanceId, input, context } = (ctx.payload || {}) as {
    api?: unknown; instanceId?: unknown; input?: unknown; context?: unknown;
  };
  const api = asApi(apiRaw);
  if (!api) return { code: 'ERR_INVALID_REQUEST', message: 'Missing or invalid api' };
  if (typeof instanceId !== 'string') return { code: 'ERR_INVALID_REQUEST', message: 'Missing instanceId' };
  if (typeof input !== 'string') return { code: 'ERR_INVALID_REQUEST', message: 'Invalid input' };
  if (context !== undefined && typeof context !== 'string') return { code: 'ERR_INVALID_REQUEST', message: 'Invalid context' };

  const resolved = resolveInstance(api, instanceId, ctx.origin);
  if (!('instance' in resolved)) return resolved;
  const { instance } = resolved;

  if (!await hasPermission(ctx.origin, 'model:prompt', ctx.tabId)) {
    return { code: 'ERR_PERMISSION_DENIED', message: 'Permission model:prompt required' };
  }

  return { api, instance, input, userMessage: buildUserMessage(api, input, context) };
}

export async function handleWritingAssistanceRun(ctx: RequestContext): HandlerResponse {
  const prepared = await prepareWritingAssistanceRun(ctx);
  if (!('instance' in prepared)) return errorResponse(ctx.id, prepared.code, prepared.message);
  const { api, instance, input, userMessage } = prepared;

  if (isAcpTextSession(instance.id)) {
    const { promptAcpTextSession } = await loadAcpTextSession();
    const result = await promptAcpTextSession(instance.id, userMessage, ctx.signal);
    if (!result.ok) {
      return errorResponse(ctx.id, result.error.error?.code ?? 'ERR_AGENT_FAILED', result.error.error?.message ?? 'Agent run failed');
    }
    return successResponse(ctx.id, finalizeOutput(api, input, result.text));
  }

  try {
    const result = await harborRequest<{ content: string }>('llm.chat', {
      origin: ctx.origin,
      tabId: ctx.tabId,
      messages: [
        { role: 'system', content: instance.systemPrompt },
        { role: 'user', content: userMessage },
      ],
      temperature: WRITING_ASSISTANCE_TEMPERATURE,
    }, { signal: ctx.signal, labelFlow: instance.labelFlow });
    return successResponse(ctx.id, finalizeOutput(api, input, result.content));
  } catch (e) {
    return errorResponse(ctx.id, policyRefusalCode(e) ?? 'ERR_MODEL_FAILED', e instanceof Error ? e.message : 'LLM request failed');
  }
}

// =============================================================================
// destroy()
// =============================================================================

export async function handleWritingAssistanceDestroy(ctx: RequestContext): HandlerResponse {
  const { instanceId } = (ctx.payload || {}) as { instanceId?: unknown };
  if (typeof instanceId === 'string' && instances.get(instanceId)?.origin === ctx.origin) {
    instances.delete(instanceId);
    if (isAcpTextSession(instanceId)) {
      const { destroyAcpTextSession } = await loadAcpTextSession();
      await destroyAcpTextSession(instanceId);
    }
  }
  return successResponse(ctx.id, null);
}

// =============================================================================
// Lifecycle utilities, for background.ts
// =============================================================================

/** Drops an instance's bookkeeping without an origin check — background.ts cleanup, not a page request. */
export function forgetWritingAssistanceInstance(instanceId: string): void {
  instances.delete(instanceId);
}

/** A `harbor_agent_backend` switch ends every live instance, the same way it ends every LanguageModel session (endLanguageModelSessionsForBackendSwitch) — an ACP-backed one is destroyed by destroyAllAcpTextSessions in background.ts, which also calls forgetWritingAssistanceInstance; this drops the rest. */
export function endWritingAssistanceInstancesForBackendSwitch(): void {
  instances.clear();
}

export function __writingAssistanceInstancesForTests(): Map<string, WritingAssistanceInstanceState> {
  return instances;
}
