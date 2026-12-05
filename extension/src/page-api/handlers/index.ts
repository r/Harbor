/**
 * Handler Registry
 * 
 * Central registry for all message handlers. Replaces the large switch statement
 * with a clean handler lookup pattern.
 */

import type { RequestContext, HandlerResponse, MessageHandler, HandlerRegistry } from './types';
export * from './types';

// Import all handlers
import {
  handleSessionPrompt,
  handleSessionDestroy,
  resolveTextSession,
  recordExplicitPrompt,
  forgetTextSession,
  endModelSessionsForBackendSwitch,
  endExplicitTextSession,
} from './ai-handlers';

import {
  handleLanguageModelAvailability,
  handleLanguageModelCreate,
  handleLanguageModelPrompt,
  handleLanguageModelAppend,
  handleLanguageModelClone,
  handleLanguageModelDestroy,
  forgetLanguageModelSession,
  endLanguageModelSessionsForBackendSwitch,
} from './language-model-handlers';

import {
  handleWritingAssistanceAvailability,
  handleWritingAssistanceCreate,
  handleWritingAssistanceRun,
  handleWritingAssistanceDestroy,
  forgetWritingAssistanceInstance,
  endWritingAssistanceInstancesForBackendSwitch,
} from './writing-assistance-handlers';

import {
  handleRequestPermissions,
  handlePermissionsList,
  hasPermission,
  getPermissions,
} from './permission-handlers';

import {
  handleSessionsCreate,
  handleSessionsGet,
  handleSessionsList,
  handleSessionsTerminate,
} from './session-handlers';

import {
  handleMcpDiscover,
  handleMcpRegister,
  handleMcpUnregister,
} from './mcp-handlers';

import {
  handleChatCanOpen,
  handleChatOpen,
  handleChatClose,
} from './chat-handlers';

import {
  handleBrowserClick,
  handleBrowserFill,
  handleBrowserSelect,
  handleBrowserScroll,
  handleBrowserScreenshot,
  handleBrowserGetElements,
  handleBrowserReadability,
  handleBrowserNavigate,
  handleBrowserFetch,
} from './browser-handlers';

import {
  handleTabsCreate,
  handleTabsList,
  handleTabsClose,
  handleSpawnedTabReadability,
  handleSpawnedTabGetHtml,
  handleSpawnedTabWaitForLoad,
  restoreSpawnedTabs,
  trackSpawnedTab,
  untrackSpawnedTab,
  isSpawnedTab,
  getAllSpawnedTabs,
  handleTabRemoved,
} from './tab-handlers';

import { executeScriptInTab, browserAPI } from '../../browser-compat';
import { featureRefusal, getFeatureFlags } from '../policy/feature-flags';

// =============================================================================
// Handler Registry
// =============================================================================

const handlers: HandlerRegistry = new Map<string, MessageHandler>();

// Explicit sessions (agent.sessions)
handlers.set('session.prompt', handleSessionPrompt);
handlers.set('session.destroy', handleSessionDestroy);

// LanguageModel (globalThis.LanguageModel) — see language-model-handlers.ts.
// 'languageModel.promptStreaming' is streaming and handled directly in
// background.ts's port listener, like 'session.promptStreaming'.
handlers.set('languageModel.availability', handleLanguageModelAvailability);
handlers.set('languageModel.create', handleLanguageModelCreate);
handlers.set('languageModel.prompt', handleLanguageModelPrompt);
handlers.set('languageModel.append', handleLanguageModelAppend);
handlers.set('languageModel.clone', handleLanguageModelClone);
handlers.set('languageModel.destroy', handleLanguageModelDestroy);

// Summarizer/Writer/Rewriter/Proofreader (globalThis.Summarizer/Writer/
// Rewriter/Proofreader) — see writing-assistance-handlers.ts. An `api`
// field on the payload says which of the four a call is for.
// 'writingAssistance.runStreaming' is streaming (summarize/write/rewrite
// only — Proofreader has no streaming call) and handled directly in
// background.ts's port listener, like 'languageModel.promptStreaming'.
handlers.set('writingAssistance.availability', handleWritingAssistanceAvailability);
handlers.set('writingAssistance.create', handleWritingAssistanceCreate);
handlers.set('writingAssistance.run', handleWritingAssistanceRun);
handlers.set('writingAssistance.destroy', handleWritingAssistanceDestroy);

// Permission handlers
handlers.set('agent.requestPermissions', handleRequestPermissions);
handlers.set('agent.permissions.list', handlePermissionsList);

// Session handlers (explicit sessions)
handlers.set('agent.sessions.create', handleSessionsCreate);
handlers.set('agent.sessions.get', handleSessionsGet);
handlers.set('agent.sessions.list', handleSessionsList);
handlers.set('agent.sessions.terminate', handleSessionsTerminate);

// MCP handlers
handlers.set('agent.mcp.discover', handleMcpDiscover);
handlers.set('agent.mcp.register', handleMcpRegister);
handlers.set('agent.mcp.unregister', handleMcpUnregister);

// Chat handlers
handlers.set('agent.chat.canOpen', handleChatCanOpen);
handlers.set('agent.chat.open', handleChatOpen);
handlers.set('agent.chat.close', handleChatClose);

// Browser interaction handlers
handlers.set('agent.browser.activeTab.click', handleBrowserClick);
handlers.set('agent.browser.activeTab.fill', handleBrowserFill);
handlers.set('agent.browser.activeTab.select', handleBrowserSelect);
handlers.set('agent.browser.activeTab.scroll', handleBrowserScroll);
handlers.set('agent.browser.activeTab.screenshot', handleBrowserScreenshot);
handlers.set('agent.browser.activeTab.getElements', handleBrowserGetElements);
handlers.set('agent.browser.activeTab.readability', handleBrowserReadability);

// Top-level browser handlers (active tab)
handlers.set('agent.browser.navigate', handleBrowserNavigate);
handlers.set('agent.browser.fetch', handleBrowserFetch);

// Tab management handlers
handlers.set('agent.browser.tabs.create', handleTabsCreate);
handlers.set('agent.browser.tabs.list', handleTabsList);
handlers.set('agent.browser.tabs.close', handleTabsClose);

// Spawned tab handlers
handlers.set('agent.browser.tab.readability', handleSpawnedTabReadability);
handlers.set('agent.browser.tab.getHtml', handleSpawnedTabGetHtml);
handlers.set('agent.browser.tab.waitForLoad', handleSpawnedTabWaitForLoad);

// =============================================================================
// Router
// =============================================================================

/**
 * Route a message to its handler.
 * Returns undefined if no handler is found (for streaming handlers).
 */
export async function routeMessage(ctx: RequestContext): HandlerResponse {
  const handler = handlers.get(ctx.type);

  // Enforce the setting at the receiver: a page can send transport messages
  // directly, without going through the injected API's disabled wrapper.
  //
  // languageModel.availability() and writingAssistance.availability() are
  // the exceptions: they must always *resolve*, "unavailable" when Text
  // Generation is off rather than a refusal, so their own handlers check
  // the flag themselves and report that outcome through their normal
  // return value instead of going through this generic gate.
  const exemptFromGenericGate = ctx.type === 'languageModel.availability' || ctx.type === 'writingAssistance.availability';
  const refusal = handler && !exemptFromGenericGate
    ? featureRefusal(ctx.type, await getFeatureFlags())
    : null;
  if (refusal) {
    return { id: ctx.id, ok: false, error: refusal };
  }

  if (handler) {
    return handler(ctx);
  }
  
  // Unknown message type
  return {
    id: ctx.id,
    ok: false,
    error: { code: 'ERR_INTERNAL', message: `Unknown message type: ${ctx.type}` },
  };
}

/**
 * Check if a message type has a registered handler.
 */
export function hasHandler(type: string): boolean {
  return handlers.has(type);
}

/**
 * List of message types that require streaming (not handled by routeMessage).
 */
export const STREAMING_MESSAGE_TYPES = ['session.promptStreaming', 'languageModel.promptStreaming', 'writingAssistance.runStreaming', 'agent.run'] as const;

/**
 * Check if a message type is a streaming message.
 */
export function isStreamingMessage(type: string): boolean {
  return STREAMING_MESSAGE_TYPES.includes(type as typeof STREAMING_MESSAGE_TYPES[number]);
}

// =============================================================================
// Re-exports for external use
// =============================================================================

// Permission utilities
export {
  hasPermission,
  getPermissions,
};

// AI utilities
export { resolveTextSession, recordExplicitPrompt, forgetTextSession, endModelSessionsForBackendSwitch, endExplicitTextSession };

// LanguageModel utilities (language-model-handlers.ts)
export { forgetLanguageModelSession, endLanguageModelSessionsForBackendSwitch };
export { preparePrompt, recordTurn, failsJsonCheck, fullContentFor, SAMPLING_MODE_TEMPERATURE, messagesToAcpInput, type PromptRequest, type LanguageModelMessage } from './language-model-handlers';

// Writing-assistance utilities (writing-assistance-handlers.ts)
export { forgetWritingAssistanceInstance, endWritingAssistanceInstancesForBackendSwitch };
export { prepareWritingAssistanceRun, WRITING_ASSISTANCE_TEMPERATURE, type WritingAssistanceRunRequest, type WritingAssistanceApi } from './writing-assistance-handlers';

// Tab utilities
export {
  restoreSpawnedTabs,
  trackSpawnedTab,
  untrackSpawnedTab,
  isSpawnedTab,
  getAllSpawnedTabs,
  handleTabRemoved,
};

// Browser compat
export { executeScriptInTab, browserAPI };
