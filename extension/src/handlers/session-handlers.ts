/**
 * Session Handlers
 * 
 * Handlers for session management (sidebar UI).
 */

import { registerHandler } from './types';
import { SessionRegistry } from '../sessions';

export function registerSessionHandlers(): void {
  // List sessions
  registerHandler('session.list', (message, _sender, sendResponse) => {
    // The filters sit beside the message's own `type` ('session.list'), so
    // the session-type filter is `sessionType`.
    const { origin, status, sessionType, activeOnly } = message as {
      origin?: string;
      status?: 'active' | 'suspended' | 'terminated';
      sessionType?: 'explicit';
      activeOnly?: boolean;
    };
    try {
      const sessions = SessionRegistry.listSessions({ origin, status, type: sessionType, activeOnly });
      sendResponse({ ok: true, sessions });
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  });

  // Terminate session
  registerHandler('session.terminate', (message, _sender, sendResponse) => {
    const { sessionId, origin } = message as { sessionId?: string; origin?: string };
    if (!sessionId || !origin) {
      sendResponse({ ok: false, error: 'Missing sessionId or origin' });
      return true;
    }
    try {
      const terminated = SessionRegistry.terminateSession(sessionId, origin);
      sendResponse({ ok: true, terminated });
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  });

}
