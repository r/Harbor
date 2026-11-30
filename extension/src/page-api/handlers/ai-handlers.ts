/**
 * Explicit-session (agent.sessions) prompt/destroy handlers.
 *
 * `window.ai` used to share this same `textSessions` map and these same
 * `session.prompt`/`session.destroy` handlers for its own (non-explicit)
 * sessions; HBR-179 replaced it with `LanguageModel`
 * (language-model-handlers.ts), which keeps its own session state and its
 * own `languageModel.*` message types instead. Every session left in this
 * map is now explicit (made by `agent.sessions.create`,
 * session-handlers.ts), but `session.prompt`/`session.promptStreaming`
 * stay the message types for it (contract).
 */

import { harborRequest, getSessionLabelFlow, type LabelFlow } from '../harbor-core';
import type { RequestContext, HandlerResponse, TextSessionState } from './types';
import type { SessionSummary } from '../types';
import { errorResponse, successResponse } from './types';
import { hasPermission } from './permission-handlers';
import { policyRefusalCode } from '../policy-refusal';
import { FEATURE_LABELS, getFeatureFlags } from '../policy/feature-flags';
import { isAcpTextSession } from '../acp-text-session-registry';

/** What a page sees when the person switched agents while its session was being created. */
export const AGENT_CHANGED_MESSAGE = 'The agent was changed. Create the session again.';

// Loaded lazily (not a top-level import): acp-text-session.ts pulls in
// acp-connection.ts -> agent-question.ts, which registers a
// `browserAPI.runtime.onMessage` listener as soon as it's imported. This
// file is part of the handlers/ barrel that many unrelated tests reach
// through `../handlers` with only a bare-bones `chrome` stub, so importing
// it lazily keeps that barrel's own import graph light for those tests. It
// doesn't save anything at runtime: background.ts imports acp-text-session.ts
// directly, so the background script loads it for every page anyway. `isAcpTextSession` itself is cheap and side-effect-free
// (acp-text-session-registry.ts), so every prompt/destroy can check it.
async function loadAcpTextSession() {
  return import('../acp-text-session');
}

// =============================================================================
// Session State
// =============================================================================

const textSessions = new Map<string, TextSessionState>();

// =============================================================================
// Handlers
// =============================================================================

/**
 * Track an explicit session (agent.sessions.create) so session.prompt can find
 * it. Harbor's session registry stays the authority on whether the session is
 * still alive and has LLM access; this only holds its options and chat history.
 */
export function registerExplicitTextSession(
  sessionId: string,
  origin: string,
  options: Record<string, unknown>,
  hasLLM = true,
  labelFlow?: LabelFlow,
): void {
  textSessions.set(sessionId, {
    sessionId,
    origin,
    options,
    history: [],
    createdAt: Date.now(),
    explicit: true,
    hasLLM,
    labelFlow,
  });
}

/**
 * Ends an explicit session's local state once Harbor has ended it (the page
 * terminated it, it expired, or Harbor dropped it), including the agent
 * process behind it when it ran on the person's agent. A no-op for another
 * origin's session or one already gone.
 */
export async function endExplicitTextSession(sessionId: string, origin: string): Promise<void> {
  const session = textSessions.get(sessionId);
  if (!session?.explicit || session.origin !== origin) return;
  textSessions.delete(sessionId);
  if (isAcpTextSession(sessionId)) {
    const { destroyAcpTextSession } = await loadAcpTextSession();
    await destroyAcpTextSession(sessionId);
  }
}

/** Harbor's refusals from getValidatedSession: the session is gone for this origin. */
export const HARBOR_SESSION_GONE = /^Session (not found|has been terminated|has expired|belongs to different origin)$/;

/**
 * Tell Harbor an explicit session was prompted, so its registry sees the
 * activity (inactivity cleanup, usage shown in the sidebar). Best effort.
 */
export function recordExplicitPrompt(
  session: TextSessionState,
  userMessage: string,
  assistantMessage: string,
): void {
  if (!session.explicit) return;
  harborRequest('session.recordUsage', {
    sessionId: session.sessionId,
    origin: session.origin,
    type: 'prompt',
    detail: { userMessage, assistantMessage },
  }).catch(() => {});
}

/**
 * Look up a text session for a prompt from `origin`. Explicit sessions are
 * revalidated with Harbor on every prompt, so termination and expiry apply.
 * Every session here is explicit now (see the file header); the
 * non-explicit branches below are dead code left over from `window.ai`,
 * which Text Generation used to gate directly.
 *
 * Every prompt needs a live `model:prompt` grant, not just the one the origin
 * held when it created the session: revoking the site, or a one-time grant
 * expiring, stops the next prompt on a session it already has open.
 */
export async function resolveTextSession(
  sessionId: string,
  origin: string,
  tabId?: number,
): Promise<{ session: TextSessionState } | { code: string; message: string }> {
  const session = textSessions.get(sessionId);
  if (!session) {
    return { code: 'ERR_SESSION_NOT_FOUND', message: 'Session not found' };
  }
  if (session.origin !== origin) {
    return { code: 'ERR_PERMISSION_DENIED', message: 'Session belongs to different origin' };
  }
  if (!session.explicit && !(await getFeatureFlags()).textGeneration) {
    return { code: 'ERR_FEATURE_DISABLED', message: `${FEATURE_LABELS.textGeneration} is disabled` };
  }
  if (!await hasPermission(origin, 'model:prompt', tabId)) {
    return { code: 'ERR_PERMISSION_DENIED', message: 'Permission model:prompt required' };
  }
  if (session.explicit) {
    let hasLLM: boolean;
    try {
      const result = await harborRequest<{ session?: SessionSummary | null }>(
        'session.get', { sessionId, origin });
      if (!result.session) throw new Error('Session not found');
      hasLLM = result.session.capabilities.hasLLM;
      session.labelFlow = getSessionLabelFlow(sessionId, origin);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (!HARBOR_SESSION_GONE.test(message)) {
        // Harbor couldn't answer (not connected, timed out). Keep the session:
        // it may still be alive, and the prompt fails closed either way.
        const code = (e as { code?: string }).code ?? 'ERR_INTERNAL';
        return { code, message: `Could not check the session with Harbor: ${message}` };
      }
      await endExplicitTextSession(sessionId, origin);
      return { code: 'ERR_SESSION_NOT_FOUND', message: 'Session not found' };
    }
    if (!hasLLM) {
      return { code: 'ERR_PERMISSION_DENIED', message: 'Session does not have LLM access' };
    }
  }
  return { session };
}

export async function handleSessionPrompt(ctx: RequestContext): HandlerResponse {
  const { sessionId, input } = ctx.payload as { sessionId: string; input: string };

  const resolved = await resolveTextSession(sessionId, ctx.origin, ctx.tabId);
  if (!('session' in resolved)) {
    return errorResponse(ctx.id, resolved.code, resolved.message);
  }
  const { session } = resolved;

  if (isAcpTextSession(sessionId)) {
    const { promptAcpTextSession } = await loadAcpTextSession();
    // `ctx.signal` aborts on the page's own request timeout (extended for
    // this type past the default 30s, but still finite) or an explicit
    // abort — this turn, and any later one still queued behind it, must not
    // keep running once nobody's waiting for it.
    const result = await promptAcpTextSession(sessionId, input, ctx.signal);
    if (!result.ok) {
      return errorResponse(ctx.id, result.error.error?.code ?? 'ERR_AGENT_FAILED', result.error.error?.message ?? 'Agent run failed');
    }
    // Counts as the session's activity, as a prompt on the built-in model does.
    recordExplicitPrompt(session, input, result.text);
    return successResponse(ctx.id, result.text);
  }

  try {
    // Add user message to history
    session.history.push({ role: 'user', content: input });
    
    // Build messages array
    const messages: Array<{ role: string; content: string }> = [];
    if (session.options.systemPrompt) {
      messages.push({ role: 'system', content: session.options.systemPrompt as string });
    }
    messages.push(...session.history);
    
    // Call Harbor
    const result = await harborRequest<{ content: string; model?: string }>('llm.chat', {
      origin: ctx.origin,
      tabId: ctx.tabId,
      messages,
      model: session.options.model,
      temperature: session.options.temperature,
    }, { signal: ctx.signal, labelFlow: session.labelFlow });
    
    // Add assistant response to history
    session.history.push({ role: 'assistant', content: result.content });
    recordExplicitPrompt(session, input, result.content);
    
    return successResponse(ctx.id, result.content);
  } catch (e) {
    return errorResponse(
      ctx.id,
      policyRefusalCode(e) ?? 'ERR_MODEL_FAILED',
      e instanceof Error ? e.message : 'LLM request failed'
    );
  }
}

export async function handleSessionDestroy(ctx: RequestContext): HandlerResponse {
  const { sessionId } = ctx.payload as { sessionId: string };
  if (textSessions.get(sessionId)?.origin === ctx.origin) {
    textSessions.delete(sessionId);
    if (isAcpTextSession(sessionId)) {
      // Cancels any turn in progress and kills the agent process.
      const { destroyAcpTextSession } = await loadAcpTextSession();
      await destroyAcpTextSession(sessionId);
    }
  }
  return successResponse(ctx.id, null);
}

/**
 * Ends the model sessions a switch of the person's agent leaves behind
 * (background.ts), whichever backend they ran on, so none outlives the
 * switch. An agent.sessions session with model access is terminated in
 * Harbor's registry, so `agent.sessions.list()` and `get()` agree with
 * that. A tools-only agent.sessions session uses no model and is left
 * alone. Agent processes are ended by destroyAllAcpTextSessions; a
 * LanguageModel session's own bookkeeping is a different map
 * (language-model-handlers.ts's `endLanguageModelSessionsForBackendSwitch`).
 */
export function endModelSessionsForBackendSwitch(): void {
  for (const [sessionId, session] of [...textSessions]) {
    if (session.explicit) {
      if (!session.hasLLM) continue;
      textSessions.delete(sessionId);
      void harborRequest('session.terminate', { sessionId, origin: session.origin }).catch(() => {});
    } else if (!isAcpTextSession(sessionId)) {
      textSessions.delete(sessionId);
    }
  }
}

/** Drops a text session's state without an origin check — used for cleanup triggered by the extension itself (a tab closing), not a page request. */
export function forgetTextSession(sessionId: string): void {
  textSessions.delete(sessionId);
}

