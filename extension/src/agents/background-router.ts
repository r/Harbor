/**
 * Background Router
 *
 * Routes messages from content scripts to appropriate handlers.
 * Handles the Web Agent API (LanguageModel/window.agent) requests from web pages.
 */

import { browserAPI } from '../browser-compat';
import type { MessageType } from './types';
import type { RequestContext, ResponseSender } from './handlers/router-types';
import { handlePermissionPromptResponse } from '../policy/permissions';
import { isExtensionPageSender } from '../handlers/types';

// Import all handlers
import {
  log,
  // Chat handlers
  handleChatCanOpen,
  handleChatOpen,
  handleChatClose,
  // MCP website handlers
  handleMcpDiscover,
  handleMcpRegister,
  handleMcpUnregister,
} from './handlers';

// =============================================================================
// Message Router
// =============================================================================

async function routeMessage(ctx: RequestContext, sender: ResponseSender): Promise<void> {
  log('Routing message:', ctx.type, 'from', ctx.origin);

  switch (ctx.type) {
    // Chat API
    case 'agent.chat.canOpen':
      return handleChatCanOpen(ctx, sender);
    case 'agent.chat.open':
      return handleChatOpen(ctx, sender);
    case 'agent.chat.close':
      return handleChatClose(ctx, sender);

    // MCP server registration (from websites)
    case 'agent.mcp.discover':
      return handleMcpDiscover(ctx, sender);
    case 'agent.mcp.register':
      return handleMcpRegister(ctx, sender);
    case 'agent.mcp.unregister':
      return handleMcpUnregister(ctx, sender);

    default:
      sender.sendResponse({
        id: ctx.id,
        ok: false,
        error: {
          code: 'ERR_NOT_IMPLEMENTED',
          message: `Unknown method: ${ctx.type}`,
        },
      });
  }
}

// =============================================================================
// Permission Prompt Response Handler
// =============================================================================

function handlePermissionPromptMessage(
  message: {
    type?: string;
    response?: {
      granted: boolean;
      grantType?: 'granted-once' | 'granted-always';
      allowedTools?: string[];
    };
  },
  sender: { id?: string; url?: string; tab?: { id?: number } },
  sendResponse: (response?: unknown) => void,
): boolean {
  if (message?.type !== 'permission_prompt_response') {
    return false;
  }

  // The answer grants whatever the open prompt asks for, so only Harbor's
  // own prompt page may send it. A content script runs in the very site the
  // prompt is about and is treated as possibly compromised
  // (page-api/background.ts); it must not be able to answer for the person.
  if (!isExtensionPageSender(sender)) {
    log('Ignoring permission_prompt_response: not from one of Harbor\'s own pages');
    return false;
  }

  log('Permission prompt response received');

  if (message.response) {
    handlePermissionPromptResponse(message.response);
  }

  // Close the prompt window
  sendResponse({ ok: true });
  return true;
}

// =============================================================================
// Initialize Router
// =============================================================================

export function initializeRouter(): void {
  log('Initializing router...');

  // Listen for permission prompt responses
  browserAPI.runtime.onMessage.addListener(handlePermissionPromptMessage);

  // agent.chat.* and agent.mcp.* page calls reach routeAgentMessage()
  // in-process, called directly by page-api/harbor-core.ts.
  log('Router initialized');
}

/**
 * Handle an `agent.*` message. page-api/harbor-core.ts calls this
 * in-process for every page call of that shape, always passing the page's
 * own origin (and tabId, when relevant) in `payload`, which
 * page-api/background.ts sets from the connecting port's sender — never
 * from a page-supplied field. A call with no `payload.origin` is rejected
 * outright rather than attributed to anything else.
 */
export function routeAgentMessage(
  message: { type: string; payload?: unknown; requestId?: string },
  sendResponse: (response: { ok: boolean; result?: unknown; error?: string; code?: string }) => void,
  options: { signal?: AbortSignal } = {},
): void {
  log('Agent message:', message.type);

  const payload = message.payload as { origin?: string; tabId?: number } | undefined;
  const pageOrigin = payload?.origin;

  if (!pageOrigin) {
    sendResponse({ ok: false, error: 'Missing origin' });
    return;
  }

  const ctx: RequestContext = {
    id: message.requestId || `req-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    type: message.type as MessageType,
    payload: message.payload,
    origin: pageOrigin,
    tabId: payload?.tabId,
    signal: options.signal,
  };

  // Create a sender wrapper that uses sendResponse
  const responseSender: ResponseSender = {
    sendResponse: (response) => {
      sendResponse({
        ok: response.ok,
        result: response.result,
        error: response.error?.message || (response.ok ? undefined : 'Unknown error'),
        // Keep the handler's code (ERR_PERMISSION_DENIED, ...) so the page can tell why.
        code: response.ok ? undefined : response.error?.code,
      });
    },
    sendStreamEvent: () => {
      // Streaming not supported through this entry point.
      log('Streaming not supported for agent router calls');
    },
  };

  // Route the message
  routeMessage(ctx, responseSender).catch((error) => {
    log('Error routing agent message:', error);
    sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  });
}

