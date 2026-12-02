/**
 * Handler Types for Harbor Extension
 * 
 * Common types and utilities for message handlers.
 */

import { browserAPI } from '../browser-compat';

/**
 * Standard response format for handlers.
 */
export interface HandlerResponse {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/**
 * Handler function type.
 */
export type MessageHandler = (
  message: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: HandlerResponse) => void
) => boolean | void;

/**
 * Create a handler response with error.
 */
export function errorResponse(error: unknown): HandlerResponse {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Wrap an async handler to properly handle errors.
 */
export function asyncHandler(
  handler: (
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender
  ) => Promise<HandlerResponse>
): MessageHandler {
  return (message, sender, sendResponse) => {
    handler(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse(errorResponse(error)));
    return true; // Indicates async response
  };
}

/**
 * True only for a message from one of Harbor's own extension pages (the
 * sidebar, the directory, the permission prompt, agent-question.html, ...).
 *
 * A content script's `sender.id` is also Harbor's own extension id (it's
 * the content script that *Harbor* injected), so checking `sender.id`
 * alone would accept it. What tells the two apart is `sender.url`: a
 * content script reports the site's own URL (e.g. `https://example.com/`),
 * together with a `sender.tab`, never an extension-page URL. So this
 * checks the URL itself, not `sender.tab`'s presence or absence, and never
 * trusts `sender.tab` being unset as a proxy for "this is our own page".
 */
export function isExtensionPageSender(
  sender: { id?: string; url?: string } | null | undefined,
): boolean {
  if (!sender) return false;
  if (sender.id !== browserAPI.runtime.id) return false;
  if (typeof sender.url !== 'string' || sender.url.length === 0) return false;
  return sender.url.startsWith(browserAPI.runtime.getURL(''));
}

/** What a handler answers a sender it isn't for. Not a permission the person can grant, so it says no more. */
export const NOT_AVAILABLE_TO_SENDER: HandlerResponse = { ok: false, error: 'Not available to this sender' };

function addTypedListener(type: string, handler: MessageHandler, pageOnly: boolean): void {
  browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== type) {
      return false;
    }
    if (pageOnly && !isExtensionPageSender(sender)) {
      sendResponse(NOT_AVAILABLE_TO_SENDER);
      return true;
    }
    return handler(message, sender, sendResponse);
  });
}

/**
 * Register a handler for a specific message type, for Harbor's own
 * extension pages only.
 *
 * Harbor's content script runs in every site and is treated as possibly
 * compromised (see page-api/background.ts), so a message from it, or from
 * anything else that isn't one of Harbor's own pages, gets
 * `NOT_AVAILABLE_TO_SENDER` and never reaches `handler`. A handler a site's
 * tab must reach uses `registerContentScriptHandler` instead.
 */
export function registerHandler(type: string, handler: MessageHandler): void {
  addTypedListener(type, handler, true);
}

/**
 * Register a handler that a script in a site's tab may reach, as well as
 * Harbor's own pages. Only for messages a tab sends on purpose: the handler
 * must check `sender.tab` and `sender.url` itself, because nothing else
 * stands between it and a compromised content script.
 */
export function registerContentScriptHandler(type: string, handler: MessageHandler): void {
  addTypedListener(type, handler, false);
}

/**
 * Register an async handler for a specific message type, for Harbor's own
 * extension pages only (see `registerHandler`).
 */
export function registerAsyncHandler(
  type: string,
  handler: (
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender
  ) => Promise<HandlerResponse>
): void {
  registerHandler(type, asyncHandler(handler));
}
