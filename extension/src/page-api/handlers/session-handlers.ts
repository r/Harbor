/**
 * Session Handlers
 * 
 * Handles explicit sessions via Harbor.
 */

import { harborRequest, getSessionLabelFlow } from '../harbor-core';
import type { PermissionScope, CreateSessionOptions, SessionSummary } from '../types';
import type { RequestContext, HandlerResponse } from './types';
import { errorResponse, successResponse } from './types';
import { hasPermission } from './permission-handlers';
import { policyRefusalCode } from '../policy-refusal';
import { registerExplicitTextSession, endExplicitTextSession, AGENT_CHANGED_MESSAGE } from './ai-handlers';
import { acpBackendChangeSignal } from '../acp-backend-generation';
import { readAgentBackendSetting } from '../agent-backend-setting';

// Loaded lazily for the same reason ai-handlers.ts gives: this file is part
// of the handlers/ barrel, and acp-text-session.ts pulls in a runtime
// listener as soon as it's imported.
async function loadAcpTextSession() {
  return import('../acp-text-session');
}

// The grant each browser capability needs, as policy/permissions.ts's
// checkSessionCapability maps it for a live session's browser calls. A
// session that reports browser access needs that grant from the moment
// it's created: Harbor's own session.create check trusts that this handler
// already checked it.
const BROWSER_CAPABILITY_SCOPES: Record<'read' | 'interact' | 'screenshot', PermissionScope> = {
  read: 'browser:activeTab.read',
  interact: 'browser:activeTab.interact',
  screenshot: 'browser:activeTab.screenshot',
};

// =============================================================================
// Handlers
// =============================================================================

/**
 * Create an explicit session with specified capabilities.
 * This proxies to Harbor's session.create endpoint.
 */
export async function handleSessionsCreate(ctx: RequestContext): HandlerResponse {
  const options = ctx.payload as CreateSessionOptions;
  
  if (!options || !options.capabilities) {
    return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', 'Missing capabilities in session options');
  }

  // Check required permissions based on requested capabilities
  const requiredScopes: PermissionScope[] = [];
  if (options.capabilities.llm) {
    requiredScopes.push('model:prompt');
  }
  for (const access of options.capabilities.browser ?? []) {
    // The payload comes from the page, so a value outside the three is
    // possible; refuse it rather than look up a grant for nothing.
    const scope = Object.hasOwn(BROWSER_CAPABILITY_SCOPES, access) ? BROWSER_CAPABILITY_SCOPES[access] : undefined;
    if (!scope) {
      return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', `Unknown browser capability: ${String(access)}`);
    }
    requiredScopes.push(scope);
  }

  // A switch of the person's agent while this runs (including during
  // Harbor's own policy check of the create, which reads the setting)
  // would otherwise leave a session checked and made for the old choice.
  const backendChanged = acpBackendChangeSignal();

  // Check permissions
  for (const scope of requiredScopes) {
    if (!await hasPermission(ctx.origin, scope, ctx.tabId)) {
      return errorResponse(ctx.id, 'ERR_PERMISSION_DENIED', `Permission ${scope} required`);
    }
  }

  try {
    const result = await harborRequest<{
      sessionId: string;
      capabilities: unknown;
    }>('session.create', {
      origin: ctx.origin,
      tabId: ctx.tabId,
      options,
    }, { signal: ctx.signal });

    if (!result.sessionId) {
      return errorResponse(ctx.id, 'ERR_INTERNAL', 'Harbor did not create a session');
    }

    const labelFlow = getSessionLabelFlow(result.sessionId, ctx.origin);

    // With an agent selected, the session's prompts run on it, like every
    // other model call (docs/ACP_BACKEND_DESIGN.md section 2). Open the
    // agent session now so the first prompt has one ready. The agent's own
    // tools are its own; a session has no tool-call capability of its own
    // (maintainer decision, 2026-12-01).
    if (options.capabilities.llm && backendChanged.aborted) {
      await harborRequest('session.terminate', { sessionId: result.sessionId, origin: ctx.origin }).catch(() => {});
      return errorResponse(ctx.id, 'ERR_AGENT_FAILED', AGENT_CHANGED_MESSAGE);
    }
    const backend = options.capabilities.llm ? await readAgentBackendSetting() : null;
    if (backend) {
      const systemPrompt = options.options?.systemPrompt;
      try {
        const { createAcpTextSession } = await loadAcpTextSession();
        await createAcpTextSession(
          result.sessionId, backend.agentId, ctx.origin, ctx.tabId,
          typeof systemPrompt === 'string' ? systemPrompt : undefined, ctx.signal, labelFlow, 'agent.sessions',
        );
      } catch (e) {
        // Don't leave a Harbor session behind that the page never got.
        await harborRequest('session.terminate', { sessionId: result.sessionId, origin: ctx.origin }).catch(() => {});
        // A switch cancels an agent still starting; say why.
        if (backendChanged.aborted) return errorResponse(ctx.id, 'ERR_AGENT_FAILED', AGENT_CHANGED_MESSAGE);
        const code = (e as { code?: string }).code ?? 'ERR_AGENT_FAILED';
        return errorResponse(ctx.id, code, e instanceof Error ? e.message : 'The agent failed to start');
      }
    }

    registerExplicitTextSession(result.sessionId, ctx.origin, {
      systemPrompt: options.options?.systemPrompt,
      temperature: options.options?.temperature,
      model: options.capabilities.llm?.model,
    }, Boolean(options.capabilities.llm), labelFlow);

    if (options.capabilities.llm && backendChanged.aborted) {
      await harborRequest('session.terminate', { sessionId: result.sessionId, origin: ctx.origin }).catch(() => {});
      await endExplicitTextSession(result.sessionId, ctx.origin);
      return errorResponse(ctx.id, 'ERR_AGENT_FAILED', AGENT_CHANGED_MESSAGE);
    }

    return successResponse(ctx.id, {
      success: true,
      sessionId: result.sessionId,
      capabilities: result.capabilities,
    });
  } catch (e) {
    // Keep the policy engine's code (a deny rule, a quarantine, a declined
    // prompt), as every other page handler does.
    return errorResponse(
      ctx.id,
      policyRefusalCode(e) ?? 'ERR_INTERNAL',
      e instanceof Error ? e.message : 'Session creation failed'
    );
  }
}

/**
 * Get a session by ID.
 */
export async function handleSessionsGet(ctx: RequestContext): HandlerResponse {
  const { sessionId } = ctx.payload as { sessionId: string };

  if (!sessionId) {
    return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', 'Missing sessionId');
  }

  try {
    const result = await harborRequest<{ session: SessionSummary | null }>('session.get', {
      sessionId,
      origin: ctx.origin,
    });

    return successResponse(ctx.id, result.session);
  } catch (e) {
    return errorResponse(
      ctx.id,
      'ERR_SESSION_NOT_FOUND',
      e instanceof Error ? e.message : 'Session not found'
    );
  }
}

/**
 * List sessions for the requesting origin.
 */
export async function handleSessionsList(ctx: RequestContext): HandlerResponse {
  try {
    const result = await harborRequest<{ sessions: SessionSummary[] }>('session.list', {
      origin: ctx.origin,
      activeOnly: true,
    });

    return successResponse(ctx.id, result.sessions);
  } catch (e) {
    return errorResponse(
      ctx.id,
      'ERR_INTERNAL',
      e instanceof Error ? e.message : 'Failed to list sessions'
    );
  }
}

/**
 * Terminate a session.
 */
export async function handleSessionsTerminate(ctx: RequestContext): HandlerResponse {
  const { sessionId } = ctx.payload as { sessionId: string };

  if (!sessionId) {
    return errorResponse(ctx.id, 'ERR_INVALID_REQUEST', 'Missing sessionId');
  }

  try {
    const result = await harborRequest<{ terminated: boolean }>('session.terminate', {
      sessionId,
      origin: ctx.origin,
    });
    if (result.terminated) await endExplicitTextSession(sessionId, ctx.origin);

    return successResponse(ctx.id, { terminated: result.terminated });
  } catch (e) {
    return errorResponse(
      ctx.id,
      'ERR_SESSION_NOT_FOUND',
      e instanceof Error ? e.message : 'Session not found'
    );
  }
}
