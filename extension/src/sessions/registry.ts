/**
 * Session Registry
 *
 * Central registry for agent sessions (from agent.sessions.create).
 *
 * Sessions are ephemeral - stored in memory and cleared on extension restart.
 * This is intentional: agents should re-request capabilities on restart.
 */

import type {
  AgentSession,
  SessionCapabilities,
  SessionSummary,
  SessionEvent,
  SessionEventListener,
  CreateSessionOptions,
  CreateSessionResult,
  ListSessionsOptions,
} from './types';
import { buildCapabilitiesFromRequest } from './types';
import { LabelFlow } from '../policy/label-flow';

// =============================================================================
// Session Registry
// =============================================================================

class SessionRegistryImpl {
  private sessions = new Map<string, AgentSession>();
  /** Internal flow state never enters session summaries or page responses. */
  private labelFlows = new WeakMap<AgentSession, LabelFlow>();
  private listeners = new Set<SessionEventListener>();

  // Cleanup interval (10 minutes)
  private cleanupIntervalId: ReturnType<typeof setInterval> | null = null;
  private readonly SESSION_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour default

  constructor() {
    this.startCleanupInterval();
  }

  // ===========================================================================
  // Session Creation
  // ===========================================================================

  /**
   * Create an explicit session (from agent.sessions.create).
   * Capabilities are specified by the caller and bounded by origin permissions.
   */
  createExplicitSession(
    origin: string,
    request: CreateSessionOptions,
    tabId?: number,
  ): CreateSessionResult {
    const sessionId = crypto.randomUUID();
    const now = Date.now();

    // Build capabilities from request
    const capabilities = buildCapabilitiesFromRequest(request.capabilities);

    // Apply limits
    if (request.limits) {
      capabilities.limits = {
        expiresAt: request.limits.ttlMinutes
          ? now + request.limits.ttlMinutes * 60 * 1000
          : undefined,
      };
    }

    const session: AgentSession = {
      sessionId,
      type: 'explicit',
      origin,
      tabId,
      status: 'active',
      createdAt: now,
      lastActiveAt: now,
      capabilities,
      name: request.name,
      reason: request.reason,
      history: [],
      options: request.options || {},
      usage: {
        promptCount: 0,
      },
    };

    this.sessions.set(sessionId, session);
    this.emit({ type: 'session_created', session: this.toSummary(session) });

    console.log('[SessionRegistry] Created explicit session:', sessionId, 'for', origin, {
      name: request.name,
      capabilities,
    });

    return {
      success: true,
      sessionId,
      capabilities,
    };
  }

  // ===========================================================================
  // Session Retrieval
  // ===========================================================================

  /**
   * Get a session by ID.
   */
  getSession(sessionId: string): AgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Get a session by ID, validating it belongs to the origin.
   * Throws if session not found or origin mismatch.
   */
  getValidatedSession(sessionId: string, origin: string): AgentSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw Object.assign(new Error('Session not found'), { code: 'ERR_SESSION_NOT_FOUND' });
    }
    if (session.origin !== origin) {
      throw Object.assign(new Error('Session belongs to different origin'), {
        code: 'ERR_PERMISSION_DENIED',
      });
    }
    if (session.status === 'terminated') {
      throw Object.assign(new Error('Session has been terminated'), {
        code: 'ERR_SESSION_NOT_FOUND',
      });
    }

    // Check if session has expired
    if (session.capabilities.limits?.expiresAt && Date.now() > session.capabilities.limits.expiresAt) {
      this.terminateSession(sessionId, origin);
      throw Object.assign(new Error('Session has expired'), { code: 'ERR_SESSION_NOT_FOUND' });
    }

    return session;
  }

  /** Retrieve flow state only after checking the session's origin and lifetime. */
  getLabelFlow(sessionId: string, origin: string): LabelFlow {
    const session = this.getValidatedSession(sessionId, origin);
    let flow = this.labelFlows.get(session);
    if (!flow) {
      flow = new LabelFlow();
      this.labelFlows.set(session, flow);
    }
    return flow;
  }

  /**
   * List sessions with optional filters.
   */
  listSessions(options: ListSessionsOptions = {}): SessionSummary[] {
    const results: SessionSummary[] = [];

    for (const session of this.sessions.values()) {
      // Apply filters
      if (options.origin && session.origin !== options.origin) continue;
      if (options.status && session.status !== options.status) continue;
      if (options.type && session.type !== options.type) continue;
      if (options.activeOnly && session.status !== 'active') continue;

      results.push(this.toSummary(session));
    }

    // Sort by lastActiveAt descending
    results.sort((a, b) => b.lastActiveAt - a.lastActiveAt);

    return results;
  }

  // ===========================================================================
  // Session Operations
  // ===========================================================================

  /**
   * Update session's last active time.
   */
  touchSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastActiveAt = Date.now();
    }
  }

  /**
   * Record a prompt in the session.
   */
  recordPrompt(sessionId: string, userMessage: string, assistantMessage: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    session.history.push({ role: 'user', content: userMessage });
    session.history.push({ role: 'assistant', content: assistantMessage });
    session.usage.promptCount++;
    session.lastActiveAt = Date.now();

    this.emit({
      type: 'session_capability_used',
      sessionId,
      capability: 'llm',
    });
  }

  // ===========================================================================
  // Session Lifecycle
  // ===========================================================================

  /**
   * Terminate a session.
   */
  terminateSession(sessionId: string, origin: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.origin !== origin) {
      return false;
    }

    session.status = 'terminated';
    this.emit({ type: 'session_terminated', sessionId, origin });

    console.log('[SessionRegistry] Terminated session:', sessionId);
    return true;
  }

  // ===========================================================================
  // Capability Checking
  // ===========================================================================

  // ===========================================================================
  // Event System
  // ===========================================================================

  /**
   * Subscribe to session events.
   */
  subscribe(listener: SessionEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: SessionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error('[SessionRegistry] Event listener error:', err);
      }
    }
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  private startCleanupInterval(): void {
    if (this.cleanupIntervalId) return;

    this.cleanupIntervalId = setInterval(() => {
      this.cleanupOldSessions();
    }, 10 * 60 * 1000); // Every 10 minutes
  }

  private cleanupOldSessions(): void {
    const now = Date.now();
    const sessionsToRemove: string[] = [];

    for (const [sessionId, session] of this.sessions) {
      // Remove terminated sessions after 5 minutes
      if (session.status === 'terminated' && now - session.lastActiveAt > 5 * 60 * 1000) {
        sessionsToRemove.push(sessionId);
        continue;
      }

      // Remove expired sessions
      if (session.capabilities.limits?.expiresAt && now > session.capabilities.limits.expiresAt) {
        session.status = 'terminated';
        this.emit({ type: 'session_terminated', sessionId, origin: session.origin });
        continue;
      }

      // Remove old inactive sessions
      if (now - session.lastActiveAt > this.SESSION_MAX_AGE_MS) {
        sessionsToRemove.push(sessionId);
        if (session.status !== 'terminated') {
          this.emit({ type: 'session_terminated', sessionId, origin: session.origin });
        }
      }
    }

    for (const sessionId of sessionsToRemove) {
      this.sessions.delete(sessionId);
    }

    if (sessionsToRemove.length > 0) {
      console.log('[SessionRegistry] Cleaned up', sessionsToRemove.length, 'old sessions');
    }
  }

  // ===========================================================================
  // Utilities
  // ===========================================================================

  private toSummary(session: AgentSession): SessionSummary {
    return {
      sessionId: session.sessionId,
      type: session.type,
      origin: session.origin,
      status: session.status,
      name: session.name,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
      capabilities: {
        hasLLM: session.capabilities.llm.allowed,
        hasBrowserAccess:
          session.capabilities.browser.readActiveTab ||
          session.capabilities.browser.interact ||
          session.capabilities.browser.screenshot,
      },
      usage: session.usage,
    };
  }

}

// =============================================================================
// Singleton Export
// =============================================================================

export const SessionRegistry = new SessionRegistryImpl();

// Export types for convenience
export type { AgentSession, SessionCapabilities, SessionSummary, CreateSessionOptions, CreateSessionResult };
