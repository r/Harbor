/**
 * Harbor Page API - Content Script
 *
 * Bridges messages between:
 * - Injected script (web page context)
 * - Background script (extension context)
 *
 * Runs in-process with the background now (both are Harbor), but the
 * transport is unchanged: everything still goes through postMessage to the
 * page and a runtime.Port to the background, so the page-facing contract
 * doesn't move.
 */

import type {
  TransportRequest,
  TransportResponse,
  TransportStreamEvent,
} from './types';
import { DEFAULT_FLAGS, STORAGE_KEY, type FeatureFlags } from './policy/feature-flag-set';

const CHANNEL = 'harbor_page_api';

/** Tells injected.ts (a separate, main-world content script) this script's own message listener is attached. */
function sendContentScriptReady(): void {
  window.postMessage({ channel: CHANNEL, contentScriptReady: true }, '*');
}

type PageToolPortMessage =
  | { type: 'page_tools.call'; callId: string; name: string; input: unknown }
  | { type: 'page_tools.cancel'; callId: string };

type RuntimePort = chrome.runtime.Port;

let backgroundPort: RuntimePort | null = null;

// Track pending requests and active streams
const pendingRequests = new Map<string, {
  sendResponse: (response: TransportResponse) => void;
}>();

const activeStreams = new Map<string, {
  sendEvent: (event: TransportStreamEvent) => void;
}>();

/**
 * Get or create connection to background script.
 */
function getBackgroundPort(): RuntimePort {
  if (!backgroundPort || !backgroundPort.name) {
    backgroundPort = chrome.runtime.connect({ name: 'harbor-page-api' });

    // Handle messages from background
    backgroundPort.onMessage.addListener((message: TransportResponse | TransportStreamEvent | PageToolPortMessage) => {
      // The person's agent calling one of the page's own tools
      // (document.modelContext), or giving up on a call.
      if ('type' in message && message.type === 'page_tools.call') {
        window.postMessage({
          channel: CHANNEL,
          pageToolCall: { callId: message.callId, name: message.name, input: message.input },
        }, '*');
        return;
      }
      if ('type' in message && message.type === 'page_tools.cancel') {
        window.postMessage({ channel: CHANNEL, pageToolCancel: { callId: message.callId } }, '*');
        return;
      }
      if ('ok' in message) {
        // Regular response
        if (!message.ok && message.error) {
          console.warn('[Web Agents API:ContentScript] Response failed:', message.id, message.error);
        } else {
          console.log('[Web Agents API:ContentScript] Regular response:', message.id, 'ok:', message.ok);
        }
        const pending = pendingRequests.get(message.id);
        if (pending) {
          pendingRequests.delete(message.id);
          pending.sendResponse(message);
        }
      } else if ('event' in message) {
        // Stream event
        const eventType = (message.event as { type?: string })?.type;
        if (eventType !== 'token') {
          console.log('[Web Agents API:ContentScript] Stream event:', message.id, 'type:', eventType, 'done:', message.done);
        }
        const stream = activeStreams.get(message.id);
        if (stream) {
          stream.sendEvent(message);
          if (message.done) {
            console.log('[Web Agents API:ContentScript] Stream complete, removing:', message.id);
            activeStreams.delete(message.id);
          }
        } else {
          console.log('[Web Agents API:ContentScript] No active stream found for:', message.id, 'activeStreams:', Array.from(activeStreams.keys()));
        }
      }
    });

    backgroundPort.onDisconnect.addListener(() => {
      backgroundPort = null;
      failInFlight('Background connection lost');
    });
  }

  return backgroundPort;
}

/** Fail every request and stream still waiting on the port, which has closed. */
function failInFlight(message: string): void {
  for (const [id, pending] of pendingRequests) {
    pending.sendResponse({ id, ok: false, error: { code: 'ERR_INTERNAL', message } });
  }
  pendingRequests.clear();
  for (const [id, stream] of activeStreams) {
    stream.sendEvent({ id, event: { type: 'error', error: { code: 'ERR_INTERNAL', message } }, done: true });
  }
  activeStreams.clear();
}

// A page going into the back/forward cache has left the tab, as far as
// Harbor is concerned, even though Firefox may keep its port open. Closing
// the port here tells Harbor now: it forgets the page's tools, fails
// in-flight calls waiting on it, and counts the next page as the tab's own.
// It also lets Firefox keep the page in the cache at all: with the port
// open, Back reloaded the page. (A port closed from this side gets no
// onDisconnect, so in-flight calls are failed here.)
// Harbor is told why first, so it keeps the page's sessions on the
// person's own agent for when the page comes back.
let portClosedForCache = false;
// Names this document to Harbor across the cache, so the page that comes
// back gets its own sessions and no other page's. Kept in this isolated
// world, out of the page's reach.
const documentToken = crypto.randomUUID();
window.addEventListener('pagehide', (event: PageTransitionEvent) => {
  if (!event.persisted || !backgroundPort) return;
  try { backgroundPort.postMessage({ type: 'page_hidden', token: documentToken }); } catch { /* already closed */ }
  backgroundPort.disconnect();
  backgroundPort = null;
  portClosedForCache = true;
  failInFlight('The page was hidden');
});

// Back from the cache: a new port at once, so Harbor counts this page as
// the tab's own again and keeps its sessions, and the page script registers
// its page tools and MCP servers again.
window.addEventListener('pageshow', (event: PageTransitionEvent) => {
  if (!event.persisted) return;
  if (portClosedForCache) {
    portClosedForCache = false;
    getBackgroundPort().postMessage({ type: 'page_shown', token: documentToken });
  }
  window.postMessage({ channel: CHANNEL, pageRestored: true }, '*');
  // Flags may have changed while this page was cached; injected.ts's own
  // state (including its live flags copy) survives the cache, so this is
  // a refresh, not a first delivery.
  void sendCurrentFlags();
});

/**
 * Fetch feature flags from background script.
 */
async function getFeatureFlags(): Promise<FeatureFlags> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'getFeatureFlags' }, (response) => {
      if (chrome.runtime.lastError || !response) {
        // Use the default capabilities if we can't get flags
        resolve(DEFAULT_FLAGS);
      } else {
        resolve(response as FeatureFlags);
      }
    });
  });
}

/**
 * injected.js (page-api/injected.ts) runs as its own main-world content
 * script, declared directly in the manifest (Firefox, Chrome) or
 * registered at runtime (Safari — see background.ts), so
 * LanguageModel/agent/modelContext are visible to a page's own parse-time
 * scripts. This script's remaining job for the page API is just the
 * feature flags: fetch them once and post them to the page, then post
 * again whenever they change — the one thing injected.ts can't read for
 * itself, since it has no access to chrome.storage.
 */
function postFlagsToPage(flags: FeatureFlags): void {
  window.postMessage({ channel: CHANNEL, flags }, '*');
}

async function sendCurrentFlags(): Promise<void> {
  postFlagsToPage(await getFeatureFlags());
}

// When the person toggles a flag in the sidebar, tell the page so
// injected.ts's live copy follows it without a reload.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes[STORAGE_KEY]) {
    void sendCurrentFlags();
  }
});

/**
 * Listen for messages from the page.
 */
window.addEventListener('message', async (event: MessageEvent) => {
  if (event.source !== window) return;

  const data = event.data as {
    channel?: string;
    request?: TransportRequest;
    abort?: { id: string };
  };

  if (data?.channel !== CHANNEL) return;

  // Handle abort signal
  if (data.abort) {
    const port = getBackgroundPort();
    port.postMessage({ type: 'abort', id: data.abort.id });
    activeStreams.delete(data.abort.id);
    return;
  }

  if (!data.request) return;

  const request = data.request;
  // Only this script says a page is going into or back from the cache.
  const requestType: string = request.type;
  if (requestType === 'page_hidden' || requestType === 'page_shown') {
    window.postMessage({
      channel: CHANNEL,
      response: { id: request.id, ok: false, error: { code: 'ERR_INVALID_REQUEST', message: 'Unknown request type' } },
    }, '*');
    return;
  }
  const isStreamingRequest = requestType === 'session.promptStreaming'
    || requestType === 'languageModel.promptStreaming'
    || requestType === 'writingAssistance.runStreaming'
    || requestType === 'agent.run';

  const port = getBackgroundPort();

  if (isStreamingRequest) {
    // Set up stream forwarding
    console.log('[Web Agents API:ContentScript] Setting up stream forwarding for:', request.id, 'type:', request.type);
    activeStreams.set(request.id, {
      sendEvent: (streamEvent) => {
        window.postMessage({ channel: CHANNEL, streamEvent }, '*');
      },
    });
  } else {
    // Set up response forwarding
    pendingRequests.set(request.id, {
      sendResponse: (response) => {
        window.postMessage({ channel: CHANNEL, response }, '*');
      },
    });
  }

  // Forward to background with origin
  port.postMessage({
    ...request,
    origin: window.location.origin,
  });
});

// Tell injected.ts this script's own message listener (just above) is
// attached, right away — not contingent on anything later in this
// module, so a throw further down doesn't leave every page call queued
// behind a ping that never arrives. The two content scripts run in
// different worlds at the same run_at, so their relative order isn't
// guaranteed: this is one half of a two-way handshake. If injected.ts
// was already listening, it hears this now; if it starts later, it
// announces itself with pageScriptReady (handled below), and gets this
// ping — and the current flags — again then, in case this one went
// unheard. A page forging pageScriptReady only gets Harbor's real ping
// and flags sent back to it again, nothing it couldn't already ask for.
sendContentScriptReady();

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data as { channel?: string; pageScriptReady?: boolean };
  if (data?.channel !== CHANNEL || data.pageScriptReady !== true) return;
  sendContentScriptReady();
  void sendCurrentFlags();
});

// The page's answer to a page-tool call goes back on the page port, which
// is the only connection the background accepts it from. Only the answer's
// own fields are forwarded.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data as {
    channel?: string;
    pageToolResult?: { callId?: unknown; ok?: unknown; result?: unknown; error?: { message?: unknown } };
  };
  if (data?.channel !== CHANNEL || !data.pageToolResult) return;
  const { callId, ok, result, error } = data.pageToolResult;
  if (typeof callId !== 'string') return;
  getBackgroundPort().postMessage(ok === true
    ? { type: 'page_tools.result', callId, ok: true, result }
    : { type: 'page_tools.result', callId, ok: false, error: { message: typeof error?.message === 'string' ? error.message : 'Page tool failed' } });
});

// The page's starting flags, as soon as this script has them.
void sendCurrentFlags();