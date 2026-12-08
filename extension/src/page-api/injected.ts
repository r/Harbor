/**
 * Web Agents API - Injected Script
 *
 * This script is injected into web pages to expose:
 * - LanguageModel - the Prompt API (https://webmachinelearning.github.io/prompt-api/)
 * - window.agent - Tools, browser access, and tool calling capabilities
 *
 * APIs are gated by feature flags configured in the Web Agents API sidebar.
 */

// Make this a module to avoid global scope conflicts
export {};

// Public API version exposed via window.agent.capabilities().apiVersion.
// Bump on every shipped surface change so callers can negotiate.
const API_VERSION = '2.0.0';

// Debug flag — opt in via:
//   • <meta name="web-agents-api-debug" content="1">
//   • localStorage['web-agents-api:debug'] = '1'
//   • window.__webAgentsApiDebug = true (before the script runs)
// When false (default) the API stays silent in the page console.
const DEBUG: boolean = (() => {
  try {
    if ((window as unknown as { __webAgentsApiDebug?: boolean }).__webAgentsApiDebug) return true;
    if (document.querySelector('meta[name="web-agents-api-debug"][content="1"]')) return true;
    if (typeof localStorage !== 'undefined' && localStorage.getItem('web-agents-api:debug') === '1') return true;
  } catch {
    // ignore (e.g. cross-origin localStorage); default to silent
  }
  return false;
})();

function dlog(...args: unknown[]): void {
  if (DEBUG) console.debug('[Web Agents API]', ...args);
}

function dwarn(...args: unknown[]): void {
  if (DEBUG) console.warn('[Web Agents API]', ...args);
}

/**
 * Schedules `fn` on a later task — not a later microtask, a real task
 * boundary — without going through `setTimeout`. A real browser clamps
 * `setTimeout(fn, 0)` once a tab is backgrounded or a window is occluded
 * (around a second per hop, worse under budget-based throttling once
 * several hops queue up), so a caller waiting on this page's own promise
 * can wait far longer than it should whenever the tab isn't the one in
 * front — exactly the shape of an agent calling a tool on a tab the person
 * isn't looking at. `MessageChannel`'s `port.postMessage` queues a task the
 * same way, but isn't a timer, so it isn't subject to that clamp.
 */
// Keeps every in-flight `scheduleTask` channel's ports strongly reachable
// until the message is delivered. Nothing else holds a reference to them
// once `scheduleTask` returns — unlike a `setTimeout` id, which the event
// loop's own timer heap keeps alive regardless of any JS-level reference —
// so a real engine's GC running between `postMessage` and delivery can
// collect an otherwise-unreferenced port pair and the scheduled task never
// fires. A plain, test-observed hang, not a theoretical one: this file's
// own `registerTool()` ends up stuck exactly this way in a real browser.
const pendingScheduledTasks = new Set<MessageChannel>();

function scheduleTask(fn: () => void): void {
  const channel = new MessageChannel();
  pendingScheduledTasks.add(channel);
  channel.port2.onmessage = () => {
    pendingScheduledTasks.delete(channel);
    fn();
  };
  channel.port1.postMessage(null);
}

// =============================================================================
// Feature Flags
// =============================================================================
//
// No surface's *shape* depends on these: every member
// below always exists, calls through, and the background refuses the call
// when its flag is off (policy/feature-flag-set.ts's featureRefusal). This
// section only has to track the *current* flags for the two things that
// read them locally and never cross to the background at all: reporting
// in window.agent.capabilities() and the `agent-ready` event.
//
// This script runs at document_start, before the isolated-world content
// script (page-api/content-script.ts) necessarily has the real flags from
// chrome.storage, let alone has posted them here — so `liveFlags` starts
// at these defaults (mirroring policy/feature-flag-set.ts's DEFAULT_FLAGS,
// which this standalone script can't import) and is updated in place
// whenever a flags message arrives, including the content script's own
// first delivery.

interface FeatureFlags {
  textGeneration: boolean;
  toolCalling: boolean;
  toolAccess: boolean;
  browserInteraction: boolean;
  browserControl: boolean;
}

const liveFlags: FeatureFlags = {
  textGeneration: true,
  toolCalling: true,
  toolAccess: true,
  browserInteraction: false,
  browserControl: false,
};

function isFeatureFlags(value: unknown): value is Partial<FeatureFlags> {
  return !!value && typeof value === 'object';
}

/** Whether a native LanguageModel was found at registration time (bottom of this file) — set once, read here. */
let languageModelAlreadyDetected = false;

/** All five flags equal — what `dispatchAgentReadyIfChanged` compares against the last firing to skip a no-op repeat. */
function flagsEqual(a: FeatureFlags, b: FeatureFlags): boolean {
  return a.textGeneration === b.textGeneration
    && a.toolCalling === b.toolCalling
    && a.toolAccess === b.toolAccess
    && a.browserInteraction === b.browserInteraction
    && a.browserControl === b.browserControl;
}

/** The flags the last fired `agent-ready` carried, or null before the first one. */
let lastFiredFlags: FeatureFlags | null = null;

/**
 * Fires `agent-ready`, reporting the live flags. The first firing waits
 * for the person's real settings and for parsing to finish (see
 * `maybeFireFirstAgentReady` below); every later one is a flag change
 * (`dispatchAgentReadyIfChanged`, below, is what actually decides that).
 */
function dispatchAgentReady(): void {
  lastFiredFlags = { ...liveFlags };
  window.dispatchEvent(
    new CustomEvent('agent-ready', {
      detail: {
        version: API_VERSION,
        languageModelDetected: languageModelAlreadyDetected,
        features: {
          textGeneration: liveFlags.textGeneration,
          toolCalling: liveFlags.toolCalling,
          toolAccess: liveFlags.toolAccess,
          browserInteraction: liveFlags.browserInteraction,
          browserControl: liveFlags.browserControl,
        },
      },
    }),
  );
}

/**
 * Fires `agent-ready` only if the live flags actually differ from what
 * the last firing carried. Two flags deliveries can carry the same
 * values — the content script sends them once at startup and again in
 * reply to this script's own `pageScriptReady` announcement, and a
 * bfcache restore resends them too — and none of those is a change worth
 * telling the page about twice.
 */
function dispatchAgentReadyIfChanged(): void {
  if (lastFiredFlags && flagsEqual(liveFlags, lastFiredFlags)) return;
  dispatchAgentReady();
}

// The first `agent-ready` has to both carry the person's real settings
// (not these module-load defaults) and actually reach a listener the page
// adds in its own first script, deferred script, or module script. A
// page's first <head> script runs before the parser reaches anything
// later, so firing at registration — before that script has even had a
// chance to call addEventListener — would be missed entirely.
//
// Waiting merely for `document.readyState !== 'loading'` isn't enough
// either: readyState becomes "interactive" — and stays that way — at the
// same point deferred and `type="module"` scripts are about to run,
// strictly *before* they actually run and strictly before DOMContentLoaded
// fires. A flags delivery landing in that window would read readyState as
// already past "loading" and fire early, missing a deferred or module
// script's own listener (confirmed directly: an 800ms-deferred script's
// listener got zero events under the readyState check). Waiting for the
// DOMContentLoaded *event* to actually have fired — not just inferring it
// from the readyState value — is what's guaranteed to run after every
// deferred and module script.
//
// This script doesn't always start while the document is "loading",
// though: Firefox injects a main-world content script into tabs that are
// already open when the extension installs or is enabled, which can
// start this script at "interactive" (DOMContentLoaded may or may not
// have actually fired yet — deferred/module scripts can still be
// pending) or "complete" (DOMContentLoaded has definitely already
// fired, and this script missed it outright). So:
//   - "loading": wait for DOMContentLoaded, as above.
//   - "complete": DOMContentLoaded has already fired; treat it as done.
//   - "interactive": check whether DOMContentLoaded has *really* already
//     fired, via the navigation timing entry's own record of it
//     (`domContentLoadedEventStart`, 0 until that event's listeners have
//     run) rather than guessing from readyState alone. If it hasn't,
//     keep waiting for the event, the same as from "loading".
//
// A `window` `load` listener is a second, belt-and-braces path to the
// same place: `load` always fires strictly after DOMContentLoaded, so if
// something keeps the DOMContentLoaded listener itself from ever running
// (a timing quirk this script didn't anticipate), this still catches up
// instead of leaving `agent-ready` stuck forever.
//
// Every later firing (a flag change) needs neither condition, since both
// already held once for the first one.
let flagsKnown = false;
let firstAgentReadyFired = false;

function domContentLoadedAlreadyFired(): boolean {
  if (document.readyState === 'loading') return false;
  if (document.readyState === 'complete') return true;
  // "interactive": may or may not have fired yet. Ask the navigation
  // timing entry, which records exactly when (0 until it has).
  try {
    const nav = performance.getEntriesByType('navigation')[0] as { domContentLoadedEventStart?: number } | undefined;
    return !!nav && typeof nav.domContentLoadedEventStart === 'number' && nav.domContentLoadedEventStart > 0;
  } catch {
    return false; // Can't tell — the safe default is to keep waiting.
  }
}

let domContentLoadedFired = domContentLoadedAlreadyFired();

function documentDoneParsing(): boolean {
  return domContentLoadedFired;
}

function maybeFireFirstAgentReady(): void {
  if (firstAgentReadyFired || !flagsKnown || !documentDoneParsing()) return;
  firstAgentReadyFired = true;
  dispatchAgentReady();
}

function markDomContentLoadedFired(): void {
  if (domContentLoadedFired) return;
  domContentLoadedFired = true;
  maybeFireFirstAgentReady();
}

if (!domContentLoadedFired) {
  document.addEventListener('DOMContentLoaded', markDomContentLoadedFired, { once: true });
  window.addEventListener('load', markDomContentLoadedFired, { once: true });
}

// =============================================================================
// Types
// =============================================================================

/**
 * Every scope Harbor knows, in the order `capabilities()` reports them. The
 * background's list is `SCOPE_DESCRIPTIONS` in policy/permissions.ts; a test
 * keeps the two the same.
 */
const PERMISSION_SCOPES = [
  'model:prompt', 'model:tools',
  'mcp:tools.list', 'mcp:tools.call', 'mcp:servers.register',
  'browser:activeTab.read', 'browser:activeTab.interact', 'browser:activeTab.screenshot',
  'browser:tabs.create', 'browser:tabs.read', 'browser:navigate',
  'web:fetch', 'chat:open',
] as const;

type PermissionScope = typeof PERMISSION_SCOPES[number];

type PermissionGrant = 'granted-once' | 'granted-always' | 'denied' | 'not-granted';

interface PermissionGrantResult {
  granted: boolean;
  scopes: Record<PermissionScope, PermissionGrant>;
  allowedTools?: string[];
}

interface PermissionStatus {
  origin: string;
  scopes: Record<PermissionScope, PermissionGrant>;
  allowedTools?: string[];
}

interface StreamToken {
  type: 'token' | 'done' | 'error';
  token?: string;
  error?: { code: string; message: string };
}

/**
 * The spec's four tool-annotation hints
 * (https://webmachinelearning.github.io/webmcp/). When a `PageToolRecord`
 * has `annotations` at all, all four are present (registerTool() fills in
 * any the page didn't give with their `false` default — see
 * `toToolAnnotations`); there's no partial form. Mirrors
 * `extension/src/mcp/page-tools.ts`'s `PageToolAnnotations` /
 * `ANNOTATION_HINTS` on the background side (which, unlike this page-side
 * registry, does keep a partial set, since it validates a wire payload it
 * can't fully trust).
 */
interface PageToolAnnotations {
  readOnlyHint: boolean;
  untrustedContentHint: boolean;
  consequentialHint: boolean;
  debugging: boolean;
}

const ANNOTATION_HINT_NAMES = ['readOnlyHint', 'untrustedContentHint', 'consequentialHint', 'debugging'] as const;

/** A tool registered with `document.modelContext.registerTool()`, as this page's own registry keeps it. */
interface PageToolRecord {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: PageToolAnnotations;
  execute: (input: Record<string, unknown>, options: { signal: AbortSignal }) => unknown | Promise<unknown>;
}

/**
 * A tool as the WebMCP draft's `registerTool()` takes it
 * (https://webmachinelearning.github.io/webmcp/). `execute` is required;
 * Harbor's older `handler` name is gone.
 */
interface ModelContextTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
  execute: (input: Record<string, unknown>, options: { signal: AbortSignal }) => unknown | Promise<unknown>;
}

interface ModelContextRegisterToolOptions {
  signal?: AbortSignal;
  exposedTo?: string[];
}

interface ModelContextGetToolOptions {
  fromOrigins?: string[];
}

interface ModelContextExecuteToolOptions {
  signal?: AbortSignal;
}

/** Registry of page-provided tools, keyed by name. Shared by document.modelContext and the agent-call relay below. */
const pageTools = new Map<string, PageToolRecord>();

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

// The background hears about page tools so the person's agent can call them
// (docs/PAGE_TOOLS_FOR_AGENTS.md). Only descriptors leave the page; the
// handlers stay here and run when the background relays a call. Changes
// made together are sent as one `page_tools.sync` with the whole list. A
// page that never registers a tool sends nothing.
// `waitForToolsUntil()` can hold this flush open past its usual microtask
// debounce (`pageToolSyncHoldTokens`).
let pageToolSyncPending = false;
let pageToolsEverSynced = false;
/**
 * One token per outstanding `waitForToolsUntil()` hold, not just a count:
 * when the shared deadline below fires, it clears every token in this set,
 * and a hold's own `release()` only ever removes its own token. A hold
 * whose promise settles long after the deadline already fired — its token
 * already gone — finds nothing to remove, so it can't shrink a later,
 * unrelated hold's count to zero and cut that one's deadline short.
 */
const pageToolSyncHoldTokens = new Set<object>();
/** The single 10-second deadline for every outstanding `waitForToolsUntil()` hold; starts with the first, and later calls can't push it out. */
let pageToolSyncDeadlineTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePageToolSync(): void {
  if (pageToolSyncPending) return;
  pageToolSyncPending = true;
  void Promise.resolve().then(flushPageToolSync);
}

/**
 * Send a pending tool-list change now, ahead of a request that needs it —
 * unless a `waitForToolsUntil()` call is still holding it open, in which case
 * this no-ops and the hold's own release calls it again.
 */
function flushPageToolSync(): void {
  if (!pageToolSyncPending || pageToolSyncHoldTokens.size > 0) return;
  pageToolSyncPending = false;
  if (pageTools.size === 0 && !pageToolsEverSynced) return;
  pageToolsEverSynced = true;
  const tools = Array.from(pageTools.values()).map(t => ({
    name: t.name,
    description: t.description,
    ...(isPlainToolObject(t.inputSchema) ? { inputSchema: t.inputSchema } : {}),
    ...pageToolMetadata(t),
  }));
  sendRequest('page_tools.sync', { tools }).catch(() => {
    // The background refused or isn't there; the page's own tools still work.
  });
}

function isPlainToolObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `ToolAnnotations`'s four hints, as `getTools()` must return them:
 * `undefined` (so the record has no `annotations` at all, and `Tool.
 * annotations` reads `null`) when `annotations` was omitted at
 * registration; an object with all four present, each converted with
 * WebIDL boolean conversion (`"yes"` becomes `true`; a hint not given
 * defaults to `false`) when it was given, even as `{}`. `null` is treated
 * the same as omitted, matching WebIDL dictionary conversion.
 */
function toToolAnnotations(raw: unknown): PageToolAnnotations | undefined {
  // Omitted, null, or not a usable object: leave annotations out entirely,
  // the same as if never given — lenient, like title/outputSchema's wrong
  // type, rather than failing the whole registerTool call.
  if (!isEcmaObject(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const out = {} as PageToolAnnotations;
  for (const hint of ANNOTATION_HINT_NAMES) {
    out[hint] = Boolean(source[hint]);
  }
  return out;
}

/**
 * The optional WebMCP fields a tool carries, those of the right type only.
 * The background validates them again; a wrong type here is left out rather
 * than failing the page's registerTool. Called both on the page's raw
 * input (via `registerPageTool`) and, when flushing a sync, on an
 * already-stored `PageToolRecord` — whose `title`/`outputSchema`/
 * `annotations` are already clean, so this is a pass-through for those.
 */
function pageToolMetadata(tool: { title?: unknown; outputSchema?: unknown; annotations?: unknown }): {
  title?: string;
  outputSchema?: Record<string, unknown>;
  annotations?: PageToolAnnotations;
} {
  return {
    ...(typeof tool.title === 'string' && tool.title ? { title: tool.title } : {}),
    ...(isPlainToolObject(tool.outputSchema) ? { outputSchema: tool.outputSchema } : {}),
    ...(isPlainToolObject(tool.annotations) ? { annotations: tool.annotations as unknown as PageToolAnnotations } : {}),
  };
}

const pageToolCallControllers = new Map<string, AbortController>();

/**
 * Fires `toolcancel` on `document.modelContext`: when the person's agent's
 * call to a page tool is aborted (here), and on an `executeTool()` abort
 * (inside the `ModelContext` class below).
 */
function dispatchToolCancel(toolName: string): void {
  modelContext.dispatchEvent(new ToolCancelEvent('toolcancel', { toolName }));
}

/**
 * Fires `toolactivated` on `document.modelContext`: for every execution of
 * an imperative tool, agent calls (here) and `executeTool()` alike, right
 * after the execute callback is invoked — not once it settles. Belongs to
 * declarative forms, but the spec's "invoke the execute callback"
 * algorithm fires it for every execution, imperative tools included.
 */
function dispatchToolActivated(toolName: string): void {
  modelContext.dispatchEvent(new ToolActivatedEvent('toolactivated', { toolName }));
}

async function runPageToolCall(callId: string, name: string, input: unknown): Promise<void> {
  const reply = (body: { ok: true; result: unknown } | { ok: false; error: { message: string } }) => {
    try {
      window.postMessage({ channel: CHANNEL, pageToolResult: { callId, ...body } }, '*');
    } catch {
      window.postMessage({
        channel: CHANNEL,
        pageToolResult: { callId, ok: false, error: { message: "The page tool's result can't be sent" } },
      }, '*');
    }
  };
  const record = pageTools.get(name);
  if (!record) {
    reply({ ok: false, error: { message: `Page tool "${name}" not found` } });
    return;
  }
  const controller = new AbortController();
  pageToolCallControllers.set(callId, controller);
  controller.signal.addEventListener('abort', () => dispatchToolCancel(name), { once: true });
  const args = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  let resultPromise: unknown;
  try {
    resultPromise = record.execute(args, { signal: controller.signal });
  } catch (e) {
    resultPromise = Promise.reject(e);
  }
  dispatchToolActivated(name);
  try {
    const result = await resultPromise;
    reply({ ok: true, result });
  } catch (e) {
    const message = e && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : String(e);
    reply({ ok: false, error: { message } });
  } finally {
    pageToolCallControllers.delete(callId);
  }
}

// Session types
interface SessionCapabilities {
  llm: { allowed: boolean; provider?: string; model?: string };
  browser: { readActiveTab: boolean; interact: boolean; screenshot: boolean };
  limits?: { expiresAt?: number };
}

interface SessionUsage {
  promptCount: number;
}

interface SessionSummary {
  sessionId: string;
  type: 'explicit';
  origin: string;
  status: 'active' | 'suspended' | 'terminated';
  name?: string;
  createdAt: number;
  lastActiveAt: number;
  capabilities: {
    hasLLM: boolean;
    hasBrowserAccess: boolean;
  };
  usage: SessionUsage;
}

interface CreateSessionOptions {
  name?: string;
  reason?: string;
  capabilities: {
    llm?: { provider?: string; model?: string };
    browser?: ('read' | 'interact' | 'screenshot')[];
  };
  limits?: {
    ttlMinutes?: number;
  };
  options?: {
    systemPrompt?: string;
    temperature?: number;
  };
}

interface CreateSessionResult {
  success: boolean;
  sessionId?: string;
  capabilities?: SessionCapabilities;
  error?: { code: string; message: string };
}

// =============================================================================
// Transport Layer
// =============================================================================

const CHANNEL = 'harbor_page_api';

interface TransportResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

interface TransportStreamEvent {
  id: string;
  event: StreamToken;
  done?: boolean;
}

const pendingRequests = new Map<
  string,
  {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }
>();

const streamListeners = new Map<string, (event: StreamToken, done: boolean) => void>();

// Whether the isolated-world content script (page-api/content-script.ts)
// has attached its own message listener yet. The two content scripts run
// in different worlds at the same run_at ("document_start"), so their
// relative order isn't guaranteed. A request posted here before the
// content script is listening would otherwise be silently lost —
// window.postMessage doesn't replay a message nothing was listening for —
// so outbound traffic is queued until the content script's own readiness
// ping arrives, then sent in order.
let contentScriptReady = false;
const outboundQueue: Array<Record<string, unknown>> = [];

/** Post one message to the content script, queuing it if that script isn't listening yet (see above). */
function postToContentScript(message: Record<string, unknown>): void {
  if (contentScriptReady) {
    window.postMessage({ channel: CHANNEL, ...message }, '*');
  } else {
    outboundQueue.push(message);
  }
}

// The content script's readiness ping, and its current feature flags —
// sent once it has them and again whenever they change
// (content-script.ts's sendCurrentFlags). Never from the page itself,
// which has no reason to send either and gains nothing by forging them:
// the background re-checks the real flags for every call that needs one
// (policy/feature-flag-set.ts's featureRefusal), so a flags message is
// only ever this script's own best current knowledge, never a grant.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data as { channel?: string; contentScriptReady?: boolean; flags?: unknown };
  if (data?.channel !== CHANNEL) return;

  if (data.contentScriptReady === true) {
    if (contentScriptReady) return;
    contentScriptReady = true;
    for (const message of outboundQueue) {
      window.postMessage({ channel: CHANNEL, ...message }, '*');
    }
    outboundQueue.length = 0;
    return;
  }

  if (isFeatureFlags(data.flags)) {
    Object.assign(liveFlags, data.flags);
    flagsKnown = true;
    // The first agent-ready waits for parsing to finish too (see
    // maybeFireFirstAgentReady); every later delivery only fires if it
    // actually changed something (dispatchAgentReadyIfChanged) — two
    // deliveries with the same values (the content script's own startup
    // send plus its reply to this script's pageScriptReady, or a bfcache
    // restore resending the same flags) must not double-fire.
    if (firstAgentReadyFired) {
      dispatchAgentReadyIfChanged();
    } else {
      maybeFireFirstAgentReady();
    }
  }
});

// Initialize transport
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;

  const data = event.data as {
    channel?: string;
    response?: TransportResponse;
    streamEvent?: TransportStreamEvent;
    pageToolCall?: { callId?: unknown; name?: unknown; input?: unknown };
    pageToolCancel?: { callId?: unknown };
  };

  if (data?.channel !== CHANNEL) return;

  // The person's agent calling one of this page's tools, relayed by the
  // content script from the background.
  if (data.pageToolCall) {
    const { callId, name, input } = data.pageToolCall;
    if (typeof callId === 'string' && typeof name === 'string') void runPageToolCall(callId, name, input);
    return;
  }
  if (data.pageToolCancel) {
    const { callId } = data.pageToolCancel;
    if (typeof callId === 'string') pageToolCallControllers.get(callId)?.abort();
    return;
  }

  // Handle regular response
  if (data.response) {
    const pending = pendingRequests.get(data.response.id);
    if (pending) {
      pendingRequests.delete(data.response.id);
      if (data.response.ok) {
        pending.resolve(data.response.result);
      } else {
        const err = new Error(data.response.error?.message || 'Request failed');
        (err as Error & { code?: string }).code = data.response.error?.code;
        pending.reject(err);
      }
    }
  }

  // Handle stream event
  if (data.streamEvent) {
    const eventType = (data.streamEvent.event as { type?: string })?.type;
    const hasListener = streamListeners.has(data.streamEvent.id);

    if (!hasListener || eventType !== 'token') {
      dlog('stream event', {
        eventId: data.streamEvent.id,
        eventType,
        done: data.streamEvent.done,
        hasListener,
      });
    }

    const listener = streamListeners.get(data.streamEvent.id);
    if (listener) {
      listener(data.streamEvent.event, data.streamEvent.done || false);
      if (data.streamEvent.done) {
        dlog('stream complete', data.streamEvent.id);
        streamListeners.delete(data.streamEvent.id);
      }
    } else {
      dwarn('no listener for stream event', data.streamEvent.id);
    }
  }
});

// Tell the content script this script is listening, right away — not
// contingent on anything later in this module. The two content scripts
// run in different worlds at the same run_at, so their relative order
// isn't guaranteed: if the content script's own readiness ping went out
// before this listener existed, it's gone (window.postMessage doesn't
// replay), so this is the other half of a two-way handshake — the content
// script answers a `pageScriptReady` with its own ping and the current
// flags again, in case its first one went unheard. A page forging this
// message only gets Harbor's real ping and flags sent back to it again,
// nothing it couldn't already ask for.
window.postMessage({ channel: CHANNEL, pageScriptReady: true }, '*');

const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

/**
 * A few request types can legitimately take much longer than the default
 * 30 seconds. `languageModel.create` waits on Harbor's consent prompt (the
 * same 5-minute budget as `agent.requestPermissions`, below) and then, on
 * the ACP agent backend, on starting the agent process. `languageModel.prompt`
 * and `session.prompt` wait on one turn on an already-open session — the
 * ACP backend caps a turn at 10 minutes (see acp-connection.ts's
 * ACP_TURN_TIMEOUT_MS); this leaves a margin past that so the background's
 * own cap fires first and this is only a backstop. Every other request type
 * keeps the default — a page can't tell which backend it's on, so this
 * doesn't widen what a slow built-in request gets either.
 *
 * `agent.requestPermissions` also needs far longer than 30 seconds: it
 * waits on a person actually reading and answering the consent prompt, not
 * on any backend. 5 minutes comfortably undercuts every other limit in the
 * chain this request can wait on — the background handler's own 10-minute
 * cap (page-api/handlers/permission-handlers.ts's
 * PERMISSION_PROMPT_TIMEOUT_MS) and the popup's own wait, which has no
 * timeout of its own at all — so this is the limit that actually fires
 * first, and the one a page should expect. When it does, the page's own
 * giving-up is told to the background the same way as the two request
 * types above (the `abort` message below), which discards this call's own
 * answer rather than letting a late one still land after the page stopped
 * caring (policy/permissions.ts's `showPermissionPrompt`).
 */
const REQUEST_TIMEOUT_MS: Record<string, number> = {
  // Consent (up to the 5-minute budget below) plus room for an ACP agent to
  // start, same backstop ai.createTextSession used to get before it was
  // replaced by languageModel.create.
  'languageModel.create': 5 * 60 * 1000 + 2 * 60 * 1000,
  'languageModel.prompt': 10 * 60 * 1000 + 30 * 1000,
  'session.prompt': 10 * 60 * 1000 + 30 * 1000,
  'agent.requestPermissions': 5 * 60 * 1000,
};

/**
 * `externalSignal`, when given, lets the *caller* give up early — not just
 * this function's own timeout: used by LanguageModel's own `options.signal`
 * (create/prompt/append/clone), so a page's own abort reaches the
 * background's `{type:'abort', id}` handling immediately, and this call
 * rejects with the caller's own `signal.reason` rather than a generic
 * timeout error.
 */
function sendRequest<T>(type: string, payload?: unknown, externalSignal?: AbortSignal): Promise<T> {
  const id = crypto.randomUUID();
  const timeoutMs = REQUEST_TIMEOUT_MS[type] ?? DEFAULT_REQUEST_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onExternalAbort = () => {
      if (!pendingRequests.has(id)) return;
      pendingRequests.delete(id);
      clearTimeout(timer);
      postToContentScript({ abort: { id } });
      reject(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
        return;
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    pendingRequests.set(id, {
      resolve: (value: unknown) => {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        resolve(value as T);
      },
      reject: (err: Error) => {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        reject(err);
      },
    });

    postToContentScript({ request: { id, type, payload } });

    timer = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        // Tell the background to stop too, not just this page: left alone,
        // a hung createTextSession keeps the agent process running
        // unobserved, and a hung session.prompt would block every later
        // prompt still queued behind it on the same session.
        postToContentScript({ abort: { id } });
        const err = new Error('Request timeout');
        (err as Error & { code?: string }).code = 'ERR_TIMEOUT';
        reject(err);
      }
    }, timeoutMs);
  });
}

function createStreamIterable<T extends StreamToken>(
  type: string,
  payload?: unknown,
): AsyncIterable<T> {
  const id = crypto.randomUUID();

  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const queue: T[] = [];
      let resolveNext: ((result: IteratorResult<T>) => void) | null = null;
      let rejectNext: ((error: Error) => void) | null = null;
      let done = false;
      let error: Error | null = null;

      // Register stream listener before sending request
      dlog('register stream listener', { id, type });
      let tokenCount = 0;
      streamListeners.set(id, (event, isDone) => {
        tokenCount++;
        if (DEBUG && (tokenCount <= 3 || isDone)) {
          dlog('stream listener event', {
            id,
            n: tokenCount,
            eventType: (event as { type?: string }).type,
            isDone,
          });
        }
        if (isDone) {
          dlog('stream done', { id, total: tokenCount });
          done = true;
          streamListeners.delete(id);
        }

        // Check for error event
        if ('type' in event && event.type === 'error') {
          error = new Error(event.error?.message || 'Stream error');
          (error as Error & { code?: string }).code = event.error?.code || 'ERR_INTERNAL';
          done = true;
          // A page already waiting on next() must see the error, or its
          // `for await` never ends.
          if (rejectNext) {
            rejectNext(error);
            resolveNext = null;
            rejectNext = null;
          }
          return;
        }

        if (resolveNext) {
          resolveNext({ done: false, value: event as T });
          resolveNext = null;
          rejectNext = null;
        } else {
          queue.push(event as T);
        }
      });

      // Send the request
      postToContentScript({ request: { id, type, payload } });

      return {
        async next(): Promise<IteratorResult<T>> {
          // Hand over tokens that arrived before an error, then the error.
          if (queue.length > 0) {
            return { done: false, value: queue.shift()! };
          }

          if (error) {
            throw error;
          }

          if (done) {
            return { done: true, value: undefined };
          }

          return new Promise((resolve, reject) => {
            resolveNext = resolve;
            rejectNext = reject;
          });
        },

        async return(): Promise<IteratorResult<T>> {
          done = true;
          streamListeners.delete(id);
          if (resolveNext) {
            resolveNext({ done: true, value: undefined });
            resolveNext = null;
            rejectNext = null;
          }
          // Send abort signal
          postToContentScript({ abort: { id } });
          return { done: true, value: undefined };
        },
      };
    },
  };
}

// =============================================================================
// LanguageModel Implementation (the Prompt API — replaces window.ai)
//
// Implements https://webmachinelearning.github.io/prompt-api/. Validation
// the WebIDL defines as a synchronous TypeError/SyntaxError, or a
// NotSupportedError for an unsupported content/expected type or a
// non-empty `tools`, happens here, before anything is ever sent to the
// background: those aren't Harbor error
// codes, so the background has nothing to map for them. Everything that
// *does* cross to the background (consent, availability, generation) comes
// back as one of Harbor's `ERR_*` codes, which `toLanguageModelError` turns
// into the DOMException named below (harborErrorToDOMException).
// =============================================================================

type LanguageModelRole = 'system' | 'user' | 'assistant';
type LanguageModelSamplingModeType =
  | 'most-predictable' | 'predictable' | 'slightly-predictable'
  | 'balanced'
  | 'slightly-creative' | 'creative' | 'most-creative';

interface LanguageModelMessage {
  role: LanguageModelRole;
  content: string;
  prefix?: boolean;
}

type LanguageModelPrompt = string | ReadonlyArray<unknown>;

interface LanguageModelExpected {
  type?: unknown;
}

interface LanguageModelCreateCoreOptions {
  samplingMode?: LanguageModelSamplingModeType;
  expectedInputs?: readonly LanguageModelExpected[];
  expectedOutputs?: readonly LanguageModelExpected[];
  tools?: readonly unknown[];
}

interface LanguageModelCreateOptions extends LanguageModelCreateCoreOptions {
  signal?: AbortSignal;
  monitor?: (monitor: EventTarget) => void;
  initialPrompts?: ReadonlyArray<unknown>;
}

interface LanguageModelPromptOptions {
  responseConstraint?: unknown;
  omitResponseConstraintInput?: boolean;
  signal?: AbortSignal;
}

type Availability = 'unavailable' | 'downloadable' | 'downloading' | 'available';

/** A page's bad `content`/`expected*` shape, or a non-empty `tools`: both availability() and create() treat these the same way, just with a different outcome (return vs throw). */
function unsupportedOptionsReason(options: LanguageModelCreateCoreOptions): string | null {
  for (const key of ['expectedInputs', 'expectedOutputs'] as const) {
    const list = options[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `${key} must be an array`;
    for (const item of list) {
      if (!item || typeof item !== 'object' || (item as LanguageModelExpected).type !== 'text') {
        return `${key} must all be "text": Harbor only supports text`;
      }
    }
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    return 'tools are not supported in LanguageModel.create()';
  }
  return null;
}

/** `content`: a string, or a sequence of `{type, value}` parts — only `"text"` parts are supported. */
function normalizeContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    if (content.length === 0) throw new TypeError('A message\'s content must not be empty');
    return content.map((part) => {
      if (!part || typeof part !== 'object' || (part as { type?: unknown }).type !== 'text'
        || typeof (part as { value?: unknown }).value !== 'string') {
        throw new DOMException('Only "text" content is supported', 'NotSupportedError');
      }
      return (part as { value: string }).value;
    }).join('');
  }
  throw new TypeError('A message\'s content must be a string or a sequence of {type, value} parts');
}

function normalizeMessage(raw: unknown): LanguageModelMessage {
  if (!raw || typeof raw !== 'object') throw new TypeError('Each message must be an object with { role, content }');
  const { role, content, prefix } = raw as { role?: unknown; content?: unknown; prefix?: unknown };
  if (role !== 'system' && role !== 'user' && role !== 'assistant') {
    throw new TypeError('A message\'s role must be "system", "user" or "assistant"');
  }
  const text = normalizeContent(content);
  return prefix === true ? { role, content: text, prefix: true } : { role, content: text };
}

/** `initialPrompts`: always a `sequence<LanguageModelMessage>`, never a bare string. */
function normalizeMessages(list: unknown): LanguageModelMessage[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new TypeError('initialPrompts must be an array of messages');
  return list.map(normalizeMessage);
}

/** `LanguageModelPrompt`: a string (one user message) or an array of messages. */
function normalizeInput(input: LanguageModelPrompt): LanguageModelMessage[] {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (Array.isArray(input)) return input.map(normalizeMessage);
  throw new TypeError('input must be a string or an array of messages');
}

/**
 * A "system" message is allowed only as `initialPrompts[0]` — nowhere
 * else, and never in `prompt()`/`promptStreaming()`/`append()` input, not
 * even at that input's own index 0 (those calls are never the start of
 * the conversation). Anywhere else is a `TypeError`. `allowSystemAtStart`
 * is true only for create()'s own call.
 *
 * A `prefix: true` message that isn't the last message, or isn't
 * "assistant", is a SyntaxError. The spec validates `prefix` (like
 * "system") only within one call's own input — never against the stored
 * history: a session whose history already ends with a "prefix" message
 * (recorded verbatim on a past prefill turn) must not make the *next*
 * prompt()/append() call fail just because that old message is no longer
 * last once the new input is added.
 */
function validatePlacement(input: readonly LanguageModelMessage[], options: { allowPrefix?: boolean; allowSystemAtStart?: boolean } = {}): void {
  const { allowPrefix = true, allowSystemAtStart = false } = options;
  input.forEach((m, i) => {
    if (m.role === 'system' && !(allowSystemAtStart && i === 0)) {
      throw new TypeError('A "system" message may only be the first message of initialPrompts');
    }
    if (m.prefix) {
      // Allowed only on the last message of a prompt()/promptStreaming()
      // input — never in initialPrompts or append(), even as that
      // input's own last (or only) message.
      if (!allowPrefix) {
        throw new DOMException('A "prefix" message is only allowed in prompt()/promptStreaming()', 'SyntaxError');
      }
      if (i !== input.length - 1 || m.role !== 'assistant') {
        throw new DOMException('A "prefix" message must be the last message, with role "assistant"', 'SyntaxError');
      }
    }
  });
}

/**
 * A reply that doesn't parse as JSON, when `responseConstraint` was given
 * (and not `omitResponseConstraintInput`), rejects with a `DOMException`
 * named "SyntaxError" — not a plain JS `SyntaxError`, so it's consistent
 * with every other rejection the spec defines as a DOMException.
 */
function checkJsonOrThrow(text: string): void {
  try {
    JSON.parse(text);
  } catch (e) {
    throw new DOMException(e instanceof Error ? e.message : 'Invalid JSON', 'SyntaxError');
  }
}

/**
 * What the responseConstraint JSON check validates: the *whole* response
 * — the prefix text plus the reply — when `input`'s last message is a
 * prefill, since that's what the model actually produced as one piece
 * of JSON. The page still receives only `reply` (the continuation), per
 * the spec; this is only for the check and for what's recorded in
 * history.
 */
function fullContentFor(input: readonly LanguageModelMessage[], reply: string): string {
  const last = input[input.length - 1];
  return last?.role === 'assistant' && last.prefix ? last.content + reply : reply;
}

/**
 * Records one completed turn: `input` plus the model's `reply`. When
 * `input`'s last message is a prefill (`prefix: true`, role "assistant"),
 * the prefix text and the reply are stored as one assistant turn — the
 * same message the person would have seen if they'd typed it themselves.
 */
function pushTurn(history: LanguageModelMessage[], input: readonly LanguageModelMessage[], reply: string): void {
  const last = input[input.length - 1];
  if (last?.role === 'assistant' && last.prefix) {
    history.push(...input.slice(0, -1), { role: 'assistant', content: last.content + reply });
  } else {
    history.push(...input, { role: 'assistant', content: reply });
  }
}

/** chars/4 — the spec only asks for an estimate. */
function estimateContextUsage(history: readonly LanguageModelMessage[]): number {
  return history.reduce((total, m) => total + m.content.length, 0) / 4;
}

/** Harbor's error-code → DOMException mapping. Everything else — a model/agent failure, an unrecognised code — is OperationError. */
function harborErrorToDOMException(code: string | undefined, message: string): DOMException {
  switch (code) {
    case 'ERR_PERMISSION_DENIED':
    case 'ERR_FEATURE_DISABLED':
    case 'ERR_BLOCKED_BY_POLICY':
    case 'ERR_QUARANTINED':
    case 'ERR_LABEL_FLOW_BLOCKED':
    case 'ERR_UNKNOWN_ACTION':
      return new DOMException(message, 'NotAllowedError');
    case 'ERR_ABORTED':
      return new DOMException(message, 'AbortError');
    case 'ERR_SESSION_NOT_FOUND':
      return new DOMException(message, 'InvalidStateError');
    case 'ERR_NOT_SUPPORTED':
      return new DOMException(message, 'NotSupportedError');
    default:
      return new DOMException(message, 'OperationError');
  }
}

/** A failed `sendRequest()` call, turned into what the page should see: the caller's own abort reason when it's the one that aborted, else the mapped DOMException. */
function toLanguageModelError(e: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return signal.reason;
  const code = (e as { code?: unknown } | null | undefined)?.code;
  const message = e instanceof Error ? e.message : 'The request failed';
  return harborErrorToDOMException(typeof code === 'string' ? code : undefined, message);
}

/** Only `create()`/`clone()` may construct a session — `new LanguageModel()` itself must throw. */
const LANGUAGE_MODEL_INTERNAL = Symbol('LanguageModel internal construction');

class LanguageModelImpl extends EventTarget {
  readonly #sessionId: string;
  #history: LanguageModelMessage[];
  readonly #samplingModeValue: LanguageModelSamplingModeType;
  #destroyed = false;
  #destroyedReason: unknown;
  #oncontextoverflowHandler: ((this: LanguageModelImpl, ev: Event) => unknown) | null = null;
  /**
   * Every prompt()/promptStreaming()/append()/clone() call currently in
   * flight on this session, so destroy() can abort them with the same
   * AbortError DOMException later calls reject with — destroy() aborts
   * work in flight. A plain AbortController for the non-streaming
   * calls; promptStreaming()'s own entry also ends its ReadableStream.
   */
  readonly #inFlight = new Set<{ abort: (reason?: unknown) => void }>();

  constructor(token: symbol, sessionId: string, history: LanguageModelMessage[], samplingMode: LanguageModelSamplingModeType) {
    super();
    if (token !== LANGUAGE_MODEL_INTERNAL) throw new TypeError('Illegal constructor');
    this.#sessionId = sessionId;
    this.#history = history;
    this.#samplingModeValue = samplingMode;
  }

  static async availability(options: LanguageModelCreateCoreOptions = {}): Promise<Availability> {
    // WebIDL converts `null` (not just `undefined`) to an empty dictionary
    // for `optional dictionary = {}` — the `= {}` parameter default below
    // only catches `undefined`, so an explicit `null` needs its own
    // normalization here.
    options = options ?? {};
    if (unsupportedOptionsReason(options) !== null) return 'unavailable';
    try {
      return await sendRequest<Availability>('languageModel.availability');
    } catch {
      return 'unavailable';
    }
  }

  static async create(options: LanguageModelCreateOptions = {}): Promise<LanguageModelImpl> {
    // See availability()'s own comment: `null` needs the same normalization.
    options = options ?? {};
    if (options.signal?.aborted) throw options.signal.reason;
    const initialPrompts = normalizeMessages(options.initialPrompts);
    validatePlacement(initialPrompts, { allowPrefix: false, allowSystemAtStart: true });
    const unsupported = unsupportedOptionsReason(options);
    if (unsupported !== null) throw new DOMException(unsupported, 'NotSupportedError');

    // Availability (unavailable is NotSupportedError) is checked by the
    // background itself, as part of the one
    // languageModel.create round trip below (ERR_NOT_SUPPORTED), not as a
    // separate availability() call first: nesting that call's own timeout
    // inside this one would make create() give up early whenever the
    // background is merely slow to answer.

    if (typeof options.monitor === 'function') {
      try {
        options.monitor(new EventTarget());
      } catch (e) {
        dwarn('LanguageModel.create monitor callback threw', e);
      }
    }

    try {
      const result = await sendRequest<{ sessionId: string; samplingMode: LanguageModelSamplingModeType }>(
        'languageModel.create',
        { initialPrompts, samplingMode: options.samplingMode },
        options.signal,
      );
      const session = new LanguageModelImpl(LANGUAGE_MODEL_INTERNAL, result.sessionId, initialPrompts, result.samplingMode);
      // The signal aborting *after* creation destroys the session.
      options.signal?.addEventListener('abort', () => session.destroy(), { once: true });
      return session;
    } catch (e) {
      throw toLanguageModelError(e, options.signal);
    }
  }

  get contextWindow(): number {
    return Infinity;
  }

  get contextUsage(): number {
    return estimateContextUsage(this.#history);
  }

  get samplingMode(): LanguageModelSamplingModeType {
    return this.#samplingModeValue;
  }

  get oncontextoverflow(): ((this: LanguageModelImpl, ev: Event) => unknown) | null {
    return this.#oncontextoverflowHandler;
  }

  set oncontextoverflow(handler: ((this: LanguageModelImpl, ev: Event) => unknown) | null) {
    if (this.#oncontextoverflowHandler) {
      this.removeEventListener('contextoverflow', this.#oncontextoverflowHandler as EventListener);
    }
    this.#oncontextoverflowHandler = typeof handler === 'function' ? handler : null;
    if (this.#oncontextoverflowHandler) {
      this.addEventListener('contextoverflow', this.#oncontextoverflowHandler as EventListener);
    }
  }

  /**
   * A signal for one in-flight `sendRequest()` call: combines the caller's
   * own `options.signal` (if given) with this session's own tracking, so
   * `destroy()` can abort it too. `settle()` must run once the call
   * finishes, however it ends, so a completed call isn't aborted by a
   * later `destroy()`.
   */
  #trackedSignal(external?: AbortSignal): { signal: AbortSignal; settle: () => void } {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(external?.reason);
    if (external) {
      if (external.aborted) controller.abort(external.reason);
      else external.addEventListener('abort', onExternalAbort, { once: true });
    }
    this.#inFlight.add(controller);
    const settle = () => {
      this.#inFlight.delete(controller);
      external?.removeEventListener('abort', onExternalAbort);
    };
    return { signal: controller.signal, settle };
  }

  async measureContextUsage(input: LanguageModelPrompt, options: LanguageModelPromptOptions = {}): Promise<number> {
    // See availability()'s own comment: `null` needs the same normalization.
    options = options ?? {};
    if (this.#destroyed) throw this.#destroyedReason;
    // No round trip here (unlike prompt()/promptStreaming()/append()), so
    // there's nothing to cancel mid-call — but the Prompt API's IDL still
    // allows a signal on this call, and an already-aborted one should
    // reject with its reason rather than silently estimating anyway.
    if (options.signal?.aborted) throw options.signal.reason;
    const added = normalizeInput(input);
    return estimateContextUsage([...this.#history, ...added]);
  }

  async prompt(input: LanguageModelPrompt, options: LanguageModelPromptOptions = {}): Promise<string> {
    // See availability()'s own comment: `null` needs the same normalization.
    options = options ?? {};
    if (this.#destroyed) throw this.#destroyedReason;
    if (options.signal?.aborted) throw options.signal.reason;
    const messages = normalizeInput(input);
    validatePlacement(messages);
    if (options.omitResponseConstraintInput && options.responseConstraint === undefined) {
      throw new TypeError('omitResponseConstraintInput requires a responseConstraint');
    }

    const { signal, settle } = this.#trackedSignal(options.signal);
    let text: string;
    try {
      text = await sendRequest<string>('languageModel.prompt', {
        sessionId: this.#sessionId,
        input: messages,
        responseConstraint: options.responseConstraint,
        omitResponseConstraintInput: options.omitResponseConstraintInput,
      }, signal);
    } catch (e) {
      settle();
      throw toLanguageModelError(e, signal);
    }
    settle();
    // Outside the try/catch above on purpose: checkJsonOrThrow's
    // DOMException("SyntaxError") must reach the page as-is, not get
    // re-mapped to OperationError by toLanguageModelError. History only
    // records a turn that actually passed this check — a reply that
    // fails the responseConstraint JSON check adds nothing to history.
    // With a prefix, the check validates the *whole* response (prefix +
    // continuation) — what the model actually produced as one piece of
    // JSON — even though the page itself only ever receives `text`, the
    // continuation.
    if (options.responseConstraint !== undefined && !options.omitResponseConstraintInput) {
      checkJsonOrThrow(fullContentFor(messages, text));
    }
    pushTurn(this.#history, messages, text);
    return text;
  }

  promptStreaming(input: LanguageModelPrompt, options: LanguageModelPromptOptions = {}): ReadableStream<string> {
    // See availability()'s own comment: `null` needs the same normalization.
    options = options ?? {};
    if (this.#destroyed) {
      return new ReadableStream<string>({ start: (controller) => controller.error(this.#destroyedReason) });
    }
    let messages: LanguageModelMessage[];
    try {
      if (options.signal?.aborted) throw options.signal.reason;
      messages = normalizeInput(input);
      validatePlacement(messages);
      if (options.omitResponseConstraintInput && options.responseConstraint === undefined) {
        throw new TypeError('omitResponseConstraintInput requires a responseConstraint');
      }
    } catch (e) {
      return new ReadableStream<string>({ start: (controller) => controller.error(e) });
    }

    const session = this;
    const tokenIterable = createStreamIterable<StreamToken>('languageModel.promptStreaming', {
      sessionId: this.#sessionId,
      input: messages,
      responseConstraint: options.responseConstraint,
      omitResponseConstraintInput: options.omitResponseConstraintInput,
    });
    const iterator = tokenIterable[Symbol.asyncIterator]();
    let fullText = '';
    let settled = false;
    // Combines `options.signal` with this session's own tracking, same as
    // #trackedSignal, but ending a stream needs more than aborting a
    // signal: the ReadableStream itself must error (not just stay open
    // waiting for the next pull()), and createStreamIterable only reacts
    // to `.return()` (there's no signal it takes directly).
    let readableController: ReadableStreamDefaultController<string> | undefined;
    const entry = {
      abort(reason?: unknown) {
        if (settled) return;
        // Settled *here*, synchronously, not left for pull() to notice
        // later: a 'done' event already queued (delivered before this
        // abort, but not yet read by pull()) must find the stream
        // already settled when pull() finally processes it, or that
        // late 'done' would still record a turn and close the stream a
        // second time.
        settle();
        void iterator.return?.();
        try { readableController?.error(reason); } catch { /* already closed or errored */ }
      },
    };
    this.#inFlight.add(entry);
    const onExternalAbort = () => entry.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) entry.abort(options.signal.reason);
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    function settle() {
      if (settled) return;
      settled = true;
      session.#inFlight.delete(entry);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }

    return new ReadableStream<string>({
      start(controller) {
        readableController = controller;
      },
      async pull(controller) {
        try {
          // Loops rather than returning after one iterator result: an
          // empty-string token is real (an agent backend can forward one
          // mid-run), but enqueueing '' tells the reader nothing happened.
          // Confirmed with a standalone ReadableStream repro: a `pull()`
          // that returns without enqueueing or closing can still resolve
          // fine if 'done' arrives right behind the empty token and
          // nothing else is queued — but a later token queued behind the
          // empty one is never delivered, because that `pull()` call is
          // never invoked again on its own. So this keeps reading until
          // it finds something to enqueue, closes, or errors.
          while (true) {
            const result = await iterator.next();
            // `result.done` with no value is the *iterator's own* end —
            // from `iterator.return()` (abort()/destroy()/cancel() below,
            // or settle() already having run) — never a genuine server
            // 'done'. Treating it as one (the bug this fixes) would both
            // push a partial reply into history and call close() on a
            // controller this same abort already errored.
            if (settled || result.done) return;
            if (result.value.type === 'done') {
              settle();
              // Validate before recording — a reply that fails the
              // responseConstraint check adds nothing to history — and do
              // it outside any catch that would re-map checkJsonOrThrow's
              // own DOMException. With a prefix, validates the whole
              // response (prefix + continuation), not just the streamed
              // continuation.
              if (options.responseConstraint !== undefined && !options.omitResponseConstraintInput) {
                checkJsonOrThrow(fullContentFor(messages, fullText));
              }
              pushTurn(session.#history, messages, fullText);
              controller.close();
              return;
            }
            if (result.value.type === 'token' && result.value.token) {
              fullText += result.value.token;
              controller.enqueue(result.value.token);
              return;
            }
            if (result.value.type === 'error') {
              settle();
              controller.error(toLanguageModelError(
                Object.assign(new Error(result.value.error?.message || 'Stream error'), { code: result.value.error?.code }),
                options.signal,
              ));
              return;
            }
            // An empty/falsy token: loop and read the next event instead
            // of returning with nothing enqueued and nothing closed.
          }
        } catch (e) {
          settle();
          try {
            controller.error(e instanceof DOMException && e.name === 'SyntaxError' ? e : toLanguageModelError(e, options.signal));
          } catch { /* destroy()/abort() already errored this controller */ }
        }
      },
      async cancel() {
        settle();
        await iterator.return?.();
      },
    });
  }

  async append(input: LanguageModelPrompt, options: { signal?: AbortSignal } = {}): Promise<undefined> {
    // See availability()'s own comment: `null` needs the same normalization.
    options = options ?? {};
    if (this.#destroyed) throw this.#destroyedReason;
    if (options.signal?.aborted) throw options.signal.reason;
    const messages = normalizeInput(input);
    validatePlacement(messages, { allowPrefix: false });
    const { signal, settle } = this.#trackedSignal(options.signal);
    try {
      await sendRequest('languageModel.append', { sessionId: this.#sessionId, input: messages }, signal);
    } catch (e) {
      throw toLanguageModelError(e, signal);
    } finally {
      settle();
    }
    this.#history.push(...messages);
    return undefined;
  }

  async clone(options: { signal?: AbortSignal } = {}): Promise<LanguageModelImpl> {
    // See availability()'s own comment: `null` needs the same normalization.
    options = options ?? {};
    if (this.#destroyed) throw this.#destroyedReason;
    if (options.signal?.aborted) throw options.signal.reason;
    const { signal, settle } = this.#trackedSignal(options.signal);
    try {
      const result = await sendRequest<{ sessionId: string; samplingMode: LanguageModelSamplingModeType }>(
        'languageModel.clone', { sessionId: this.#sessionId }, signal,
      );
      return new LanguageModelImpl(LANGUAGE_MODEL_INTERNAL, result.sessionId, [...this.#history], result.samplingMode ?? this.#samplingModeValue);
    } catch (e) {
      throw toLanguageModelError(e, signal);
    } finally {
      settle();
    }
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#destroyedReason = new DOMException('The session was destroyed', 'AbortError');
    // Aborts every prompt()/promptStreaming()/append()/clone() call still
    // in flight with that same reason — not just future calls,
    // which the #destroyed check above already rejects.
    for (const entry of this.#inFlight) entry.abort(this.#destroyedReason);
    this.#inFlight.clear();
    sendRequest('languageModel.destroy', { sessionId: this.#sessionId }).catch(() => {});
  }
}

// =============================================================================
// Writing Assistance and Translation APIs: Summarizer, Writer, Rewriter,
// Proofreader, Translator, LanguageDetector
//
// Implements https://github.com/webmachinelearning/writing-assistance-apis
// (Summarizer, Writer, Rewriter), https://github.com/webmachinelearning/proofreader-api
// (Proofreader) and https://github.com/webmachinelearning/translation-api
// (Translator, LanguageDetector — the latter spec depends on and reuses
// the former's shared "supporting" infrastructure, so all six are one
// family here too). All six run on the same backend LanguageModel does,
// under the same `model:prompt` permission, and reuse LanguageModel's own
// error mapping (`harborErrorToDOMException`/`toLanguageModelError`, above)
// and stream plumbing (`createStreamIterable`). Unlike LanguageModel, an
// instance is task-shaped and stateless: there's no append()/clone(), and
// no conversation history — see handlers/writing-assistance-handlers.ts's
// header for what "stateless" means on each backend.
//
// The six classes are deliberately thin: validation, option storage and
// the actual request/response/streaming logic are shared functions below,
// keyed off a small per-instance state object (`waState`, a WeakMap — not
// private class fields, so the shared functions can operate on any of the
// six without belonging to one class's own prototype). Each class defines
// only its own IDL-declared members, each a short call into a shared
// function, so its own prototype's shape still matches what the spec
// declares for it (checked by this file's own IDL-surface tests).
// Translator's own create()/availability()/translate(Streaming) are their
// own functions rather than the shared waCreate/waAvailability/waRun, since
// its required sourceLanguage/targetLanguage and identity-arc/empty-input
// short-circuit don't fit those; LanguageDetector's do fit, and reuse them
// directly — see the comment at Translator/LanguageDetector's own section,
// below the four writing-assistance classes.
// =============================================================================

type WritingAssistanceApiName = 'summarizer' | 'writer' | 'rewriter' | 'proofreader' | 'translator' | 'languageDetector';

interface WritingAssistanceCallOptions {
  context?: string;
  signal?: AbortSignal;
}

/** `Proofreader.prototype.proofread()`'s own options — per the proofreader-api draft's `ProofreaderProofreadOptions`, just a signal, no `context`. */
interface ProofreaderProofreadOptions {
  signal?: AbortSignal;
}

interface WritingAssistanceCreateOptions {
  sharedContext?: string;
  type?: string;
  tone?: string;
  format?: string;
  length?: string;
  expectedInputLanguages?: readonly string[];
  expectedContextLanguages?: readonly string[];
  outputLanguage?: string;
  includeCorrectionTypes?: boolean;
  includeCorrectionExplanations?: boolean;
  // Proofreader only — see normalizeWAOptions. Declared on this shared
  // dictionary type the same way `type`/`tone` are: each read only by the
  // api that actually has it, exactly as a real WebIDL dictionary would
  // ignore a member it doesn't declare, on any of the four.
  correctionExplanationLanguage?: string;
  // Translator only (TranslatorCreateCoreOptions) — required there,
  // validated in translatorRequiredLanguages, not in normalizeWAOptions
  // (which the other five APIs' create() still go through unchanged).
  sourceLanguage?: string;
  targetLanguage?: string;
  signal?: AbortSignal;
  monitor?: (monitor: EventTarget) => void;
}

/**
 * Normalized (defaulted, validated) create() options, as stored per
 * instance and sent to the background.
 *
 * `expectedInputLanguages`/`expectedContextLanguages`/`outputLanguage`/
 * `correctionExplanationLanguage` are `undefined` here exactly when the
 * page didn't set the option — each class's own getter turns that into
 * `null`, per the specs: "a FrozenArray<DOMString> or null" / "a string or
 * null", null when unset.
 */
interface NormalizedWAOptions {
  sharedContext?: string;
  type?: string;
  tone?: string;
  format?: string;
  length?: string;
  expectedInputLanguages?: readonly string[];
  expectedContextLanguages?: readonly string[];
  // Summarizer/Writer/Rewriter only — Proofreader has no outputLanguage
  // (proofreader-api draft; see normalizeWAOptions, which never reads
  // options.outputLanguage for 'proofreader', so this stays undefined for
  // it regardless of what a page passed).
  outputLanguage?: string;
  includeCorrectionTypes: boolean;
  includeCorrectionExplanations: boolean;
  // Proofreader only. Has no effect on the model's output — Proofreader
  // never reports correction explanations at all (includeCorrectionTypes/
  // includeCorrectionExplanations are refused), so there is nothing for
  // this to be the language of yet. Accepted and exposed anyway, since the
  // draft declares the attribute unconditionally.
  correctionExplanationLanguage?: string;
  // Translator only — the page's *original* sourceLanguage/targetLanguage
  // inputs, not best-fit-matched or otherwise canonicalized: the spec
  // requires Translator.prototype.sourceLanguage/targetLanguage to return
  // exactly what create() was given (translation-api's own note on
  // "compute translator options availability"). The background's own
  // identity-arc check (writing-assistance-handlers.ts's
  // translatorIdentityArc) canonicalizes its own copies at check time
  // instead of mutating these.
  sourceLanguage?: string;
  targetLanguage?: string;
}

interface WAInstanceState extends NormalizedWAOptions {
  readonly id: string;
  readonly api: WritingAssistanceApiName;
  destroyed: boolean;
  destroyedReason: unknown;
  readonly inFlight: Set<{ abort: (reason?: unknown) => void }>;
}

/** Per-instance state, keyed by the page-facing instance itself — not private class fields, so the four classes below can share the functions that read and act on it. */
const waState = new WeakMap<object, WAInstanceState>();

/** Only the create()/create() factory functions below may construct an instance — `new Summarizer()` etc. must throw, exactly like `new LanguageModel()`. */
const WRITING_ASSISTANCE_INTERNAL = Symbol('WritingAssistance internal construction');

const SUMMARIZER_TYPES = ['tldr', 'teaser', 'key-points', 'headline'] as const;
const GENERATION_FORMATS = ['plain-text', 'markdown'] as const;
const GENERATION_LENGTHS = ['short', 'medium', 'long'] as const;
const WRITER_TONES = ['formal', 'neutral', 'casual'] as const;
const REWRITER_TONES = ['as-is', 'more-formal', 'more-casual'] as const;
const REWRITER_FORMATS = ['as-is', 'plain-text', 'markdown'] as const;
const REWRITER_LENGTHS = ['as-is', 'shorter', 'longer'] as const;

/**
 * Whether `tag` is a well-formed BCP 47 language tag. Any one is accepted
 * (settled decision: the backend is a general model, not a fixed set of
 * trained languages) — this only screens out a tag that isn't valid BCP 47
 * at all, using the same validation `Intl`'s own locale APIs apply.
 */
function isWellFormedLanguageTag(tag: string): boolean {
  try {
    Intl.getCanonicalLocales(tag);
    return true;
  } catch {
    return false;
  }
}

/** `undefined` exactly when the page didn't set the option — callers (each class's own getter) turn that into `null`, per the specs. */
function normalizeLanguageTags(value: unknown, member: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((t) => typeof t === 'string')) {
    throw new TypeError(`${member} must be an array of strings`);
  }
  for (const tag of value) {
    if (!isWellFormedLanguageTag(tag)) throw new RangeError(`"${tag}" is not a well-formed BCP 47 language tag`);
  }
  return value as string[];
}

/** Shared by `outputLanguage` (Summarizer/Writer/Rewriter) and `correctionExplanationLanguage` (Proofreader) — both a single BCP 47 tag, `undefined` exactly when unset. */
function normalizeLanguageTag(value: unknown, member: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new TypeError(`${member} must be a string`);
  if (!isWellFormedLanguageTag(value)) throw new RangeError(`"${value}" is not a well-formed BCP 47 language tag`);
  return value;
}

/**
 * Translator.create()/availability()'s own required `sourceLanguage`/
 * `targetLanguage` — `TranslatorCreateCoreOptions` declares both
 * `required`, so WebIDL itself throws a `TypeError` for a missing one
 * before any algorithm steps run; a present-but-malformed tag is instead
 * the shared [=validate and canonicalize language tags=] algorithm's own
 * `RangeError` (writing-assistance-apis#supporting). Used by both create()
 * (which must throw synchronously-shaped errors) and availability() (which
 * instead catches these and reports "unavailable" — see
 * translatorAvailability).
 */
function translatorRequiredLanguages(options: WritingAssistanceCreateOptions): { sourceLanguage: string; targetLanguage: string } {
  if (options.sourceLanguage === undefined) throw new TypeError('sourceLanguage is required');
  if (options.targetLanguage === undefined) throw new TypeError('targetLanguage is required');
  if (typeof options.sourceLanguage !== 'string') throw new TypeError('sourceLanguage must be a string');
  if (typeof options.targetLanguage !== 'string') throw new TypeError('targetLanguage must be a string');
  if (!isWellFormedLanguageTag(options.sourceLanguage)) throw new RangeError(`"${options.sourceLanguage}" is not a well-formed BCP 47 language tag`);
  if (!isWellFormedLanguageTag(options.targetLanguage)) throw new RangeError(`"${options.targetLanguage}" is not a well-formed BCP 47 language tag`);
  return { sourceLanguage: options.sourceLanguage, targetLanguage: options.targetLanguage };
}


function normalizeEnum(value: unknown, allowed: readonly string[], fallback: string, member: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new TypeError(`${member} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function normalizeSharedContext(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new TypeError('sharedContext must be a string');
  return value;
}

function normalizeCorrectionFlag(value: unknown, member: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new TypeError(`${member} must be a boolean`);
  return value;
}

/**
 * Throws (TypeError for a bad shape/enum, RangeError for a malformed
 * language tag) exactly as `create()` must; `availability()` below catches
 * these and reports "unavailable" instead, never throwing.
 *
 * `expectedContextLanguages`, `outputLanguage` and `correctionExplanationLanguage`
 * are each read inside only the api(s) that actually declare them in their
 * own WebIDL dictionary — Proofreader has no `outputLanguage` or
 * `expectedContextLanguages` at all (proofreader-api draft), and
 * `correctionExplanationLanguage` is Proofreader-only. A member a page sets
 * that its api doesn't declare is simply never read here, the same way a
 * real dictionary conversion ignores a member it doesn't declare, rather
 * than validating or throwing on it.
 */
function normalizeWAOptions(api: WritingAssistanceApiName, options: WritingAssistanceCreateOptions): NormalizedWAOptions {
  const normalized: NormalizedWAOptions = {
    expectedInputLanguages: normalizeLanguageTags(options.expectedInputLanguages, 'expectedInputLanguages'),
    includeCorrectionTypes: false,
    includeCorrectionExplanations: false,
  };
  switch (api) {
    case 'summarizer':
      normalized.sharedContext = normalizeSharedContext(options.sharedContext);
      normalized.type = normalizeEnum(options.type, SUMMARIZER_TYPES, 'key-points', 'type');
      normalized.format = normalizeEnum(options.format, GENERATION_FORMATS, 'markdown', 'format');
      normalized.length = normalizeEnum(options.length, GENERATION_LENGTHS, 'short', 'length');
      normalized.expectedContextLanguages = normalizeLanguageTags(options.expectedContextLanguages, 'expectedContextLanguages');
      normalized.outputLanguage = normalizeLanguageTag(options.outputLanguage, 'outputLanguage');
      break;
    case 'writer':
      normalized.sharedContext = normalizeSharedContext(options.sharedContext);
      normalized.tone = normalizeEnum(options.tone, WRITER_TONES, 'neutral', 'tone');
      normalized.format = normalizeEnum(options.format, GENERATION_FORMATS, 'markdown', 'format');
      normalized.length = normalizeEnum(options.length, GENERATION_LENGTHS, 'short', 'length');
      normalized.expectedContextLanguages = normalizeLanguageTags(options.expectedContextLanguages, 'expectedContextLanguages');
      normalized.outputLanguage = normalizeLanguageTag(options.outputLanguage, 'outputLanguage');
      break;
    case 'rewriter':
      normalized.sharedContext = normalizeSharedContext(options.sharedContext);
      normalized.tone = normalizeEnum(options.tone, REWRITER_TONES, 'as-is', 'tone');
      normalized.format = normalizeEnum(options.format, REWRITER_FORMATS, 'as-is', 'format');
      normalized.length = normalizeEnum(options.length, REWRITER_LENGTHS, 'as-is', 'length');
      normalized.expectedContextLanguages = normalizeLanguageTags(options.expectedContextLanguages, 'expectedContextLanguages');
      normalized.outputLanguage = normalizeLanguageTag(options.outputLanguage, 'outputLanguage');
      break;
    case 'proofreader':
      normalized.includeCorrectionTypes = normalizeCorrectionFlag(options.includeCorrectionTypes, 'includeCorrectionTypes');
      normalized.includeCorrectionExplanations = normalizeCorrectionFlag(options.includeCorrectionExplanations, 'includeCorrectionExplanations');
      normalized.correctionExplanationLanguage = normalizeLanguageTag(options.correctionExplanationLanguage, 'correctionExplanationLanguage');
      break;
  }
  return normalized;
}

/** A general model can't reliably report *why* each correction was made — see docs/WEB_AGENTS_API.md's Proofreader section. */
function isProofreaderUnsupported(api: WritingAssistanceApiName, normalized: NormalizedWAOptions): boolean {
  return api === 'proofreader' && (normalized.includeCorrectionTypes || normalized.includeCorrectionExplanations);
}

async function waAvailability(api: WritingAssistanceApiName, options: WritingAssistanceCreateOptions = {}): Promise<Availability> {
  // WebIDL converts `null` (not just `undefined`) to an empty dictionary
  // for `optional dictionary = {}` — the `= {}` parameter default only
  // catches `undefined`, so an explicit `null` needs its own
  // normalization here, the same as LanguageModel.availability() above.
  options = options ?? {};
  let normalized: NormalizedWAOptions;
  try {
    normalized = normalizeWAOptions(api, options);
  } catch {
    return 'unavailable';
  }
  if (isProofreaderUnsupported(api, normalized)) return 'unavailable';
  try {
    return await sendRequest<Availability>('writingAssistance.availability', { api, ...normalized });
  } catch {
    return 'unavailable';
  }
}

async function waCreate<T>(
  api: WritingAssistanceApiName,
  options: WritingAssistanceCreateOptions,
  construct: (id: string, normalized: NormalizedWAOptions) => T,
): Promise<T> {
  // See waAvailability()'s own comment: `null` needs the same normalization.
  options = options ?? {};
  if (options.signal?.aborted) throw options.signal.reason;
  const normalized = normalizeWAOptions(api, options);
  if (isProofreaderUnsupported(api, normalized)) {
    throw new DOMException('Harbor cannot reliably report correction types or explanations for Proofreader', 'NotSupportedError');
  }

  // Availability is checked server-side as part of this one round trip —
  // same reasoning as LanguageModel.create() above.

  if (typeof options.monitor === 'function') {
    try {
      options.monitor(new EventTarget());
    } catch (e) {
      dwarn(`${api} create monitor callback threw`, e);
    }
  }

  try {
    // The field is `sessionId`, matching LanguageModel.create()'s own
    // response shape — see writing-assistance-handlers.ts's own comment on
    // why its create() response uses that name.
    const result = await sendRequest<{ sessionId: string }>('writingAssistance.create', { api, ...normalized }, options.signal);
    const instance = construct(result.sessionId, normalized);
    options.signal?.addEventListener('abort', () => (instance as { destroy(): void }).destroy(), { once: true });
    return instance;
  } catch (e) {
    throw toLanguageModelError(e, options.signal);
  }
}

/** A signal for one in-flight call: combines the caller's own `options.signal` with this instance's own tracking, so `destroy()` can abort it too — the same shape as LanguageModelImpl's own `#trackedSignal`, operating on the shared `WAInstanceState` instead of private fields. */
function waTrackedSignal(state: WAInstanceState, external?: AbortSignal): { signal: AbortSignal; settle: () => void } {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  state.inFlight.add(controller);
  const settle = () => {
    state.inFlight.delete(controller);
    external?.removeEventListener('abort', onExternalAbort);
  };
  return { signal: controller.signal, settle };
}

/**
 * summarize()/write()/rewrite()/proofread(): one non-streaming call. The
 * background returns a plain string for Summarizer/Writer/Rewriter, and
 * `{correctedInput, corrections}` for Proofreader — this function just
 * returns whatever it gets back; each class's own method does the casting.
 */
async function waRun(instance: object, input: unknown, options: WritingAssistanceCallOptions = {}): Promise<unknown> {
  // See waAvailability()'s own comment: `null` needs the same normalization.
  options = options ?? {};
  const state = waState.get(instance)!;
  if (state.destroyed) throw state.destroyedReason;
  if (options.signal?.aborted) throw options.signal.reason;
  if (typeof input !== 'string') throw new TypeError('input must be a string');
  if (options.context !== undefined && typeof options.context !== 'string') throw new TypeError('context must be a string');

  const { signal, settle } = waTrackedSignal(state, options.signal);
  try {
    return await sendRequest('writingAssistance.run', { api: state.api, instanceId: state.id, input, context: options.context }, signal);
  } catch (e) {
    throw toLanguageModelError(e, signal);
  } finally {
    settle();
  }
}

/** summarizeStreaming()/writeStreaming()/rewriteStreaming(): a ReadableStream<string> of plain text deltas. Proofreader has no streaming call in the spec. */
function waRunStreaming(instance: object, input: unknown, options: WritingAssistanceCallOptions = {}): ReadableStream<string> {
  // See waAvailability()'s own comment: `null` needs the same normalization.
  options = options ?? {};
  const state = waState.get(instance)!;
  if (state.destroyed) {
    return new ReadableStream<string>({ start: (controller) => controller.error(state.destroyedReason) });
  }
  try {
    if (options.signal?.aborted) throw options.signal.reason;
    if (typeof input !== 'string') throw new TypeError('input must be a string');
    if (options.context !== undefined && typeof options.context !== 'string') throw new TypeError('context must be a string');
  } catch (e) {
    return new ReadableStream<string>({ start: (controller) => controller.error(e) });
  }

  const tokenIterable = createStreamIterable<StreamToken>('writingAssistance.runStreaming', {
    api: state.api, instanceId: state.id, input, context: options.context,
  });
  const iterator = tokenIterable[Symbol.asyncIterator]();
  let settled = false;
  let readableController: ReadableStreamDefaultController<string> | undefined;
  const entry = {
    abort(reason?: unknown) {
      if (settled) return;
      settle();
      void iterator.return?.();
      try { readableController?.error(reason); } catch { /* already closed or errored */ }
    },
  };
  state.inFlight.add(entry);
  const onExternalAbort = () => entry.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) entry.abort(options.signal.reason);
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  function settle() {
    if (settled) return;
    settled = true;
    state.inFlight.delete(entry);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }

  return new ReadableStream<string>({
    start(controller) {
      readableController = controller;
    },
    async pull(controller) {
      try {
        // Loops rather than returning after one iterator result: an
        // empty-string token is real (an agent backend can forward one
        // mid-run). Confirmed with a standalone ReadableStream repro: a
        // `pull()` that returns without enqueueing or closing can still
        // resolve fine if 'done' arrives right behind the empty token and
        // nothing else is queued — but a later token queued behind the
        // empty one is never delivered, because that `pull()` call is
        // never invoked again on its own. So this keeps reading until it
        // finds something to enqueue, closes, or errors.
        while (true) {
          const result = await iterator.next();
          if (settled || result.done) return;
          if (result.value.type === 'done') {
            settle();
            controller.close();
            return;
          }
          if (result.value.type === 'token' && result.value.token) {
            controller.enqueue(result.value.token);
            return;
          }
          if (result.value.type === 'error') {
            settle();
            controller.error(toLanguageModelError(
              Object.assign(new Error(result.value.error?.message || 'Stream error'), { code: result.value.error?.code }),
              options.signal,
            ));
            return;
          }
          // An empty/falsy token: loop and read the next event.
        }
      } catch (e) {
        settle();
        try { controller.error(toLanguageModelError(e, options.signal)); } catch { /* destroy()/abort() already errored this controller */ }
      }
    },
    async cancel() {
      settle();
      await iterator.return?.();
    },
  });
}

/** chars/4 of `input` plus this call's own `context` — the same rough estimate LanguageModelImpl's `estimateContextUsage` uses. */
async function waMeasureInputUsage(instance: object, input: unknown, options: WritingAssistanceCallOptions = {}): Promise<number> {
  // See waAvailability()'s own comment: `null` needs the same normalization.
  options = options ?? {};
  const state = waState.get(instance)!;
  if (state.destroyed) throw state.destroyedReason;
  if (typeof input !== 'string') throw new TypeError('input must be a string');
  if (options.context !== undefined && typeof options.context !== 'string') throw new TypeError('context must be a string');
  return (input.length + (options.context?.length ?? 0)) / 4;
}

function waDestroy(instance: object): void {
  const state = waState.get(instance)!;
  if (state.destroyed) return;
  state.destroyed = true;
  state.destroyedReason = new DOMException('The instance was destroyed', 'AbortError');
  for (const entry of state.inFlight) entry.abort(state.destroyedReason);
  state.inFlight.clear();
  sendRequest('writingAssistance.destroy', { instanceId: state.id }).catch(() => {});
}

function newWAState(id: string, api: WritingAssistanceApiName, normalized: NormalizedWAOptions): WAInstanceState {
  return { id, api, destroyed: false, destroyedReason: undefined, inFlight: new Set(), ...normalized };
}

/** `expectedInputLanguages`/`expectedContextLanguages` getters: null when the option was never set, a frozen copy of the tags when it was — per the specs' "a FrozenArray<DOMString> or null". */
function frozenLanguageTagsOrNull(tags: readonly string[] | undefined): readonly string[] | null {
  return tags ? Object.freeze([...tags]) : null;
}

class SummarizerImpl extends EventTarget {
  constructor(token: symbol, id: string, normalized: NormalizedWAOptions) {
    super();
    if (token !== WRITING_ASSISTANCE_INTERNAL) throw new TypeError('Illegal constructor');
    waState.set(this, newWAState(id, 'summarizer', normalized));
  }

  static async availability(options: WritingAssistanceCreateOptions = {}): Promise<Availability> {
    return waAvailability('summarizer', options);
  }

  static async create(options: WritingAssistanceCreateOptions = {}): Promise<SummarizerImpl> {
    return waCreate('summarizer', options, (id, normalized) => new SummarizerImpl(WRITING_ASSISTANCE_INTERNAL, id, normalized));
  }

  get sharedContext(): string { return waState.get(this)!.sharedContext ?? ''; }
  get type(): string { return waState.get(this)!.type!; }
  get format(): string { return waState.get(this)!.format!; }
  get length(): string { return waState.get(this)!.length!; }
  get expectedInputLanguages(): readonly string[] | null { return frozenLanguageTagsOrNull(waState.get(this)!.expectedInputLanguages); }
  get expectedContextLanguages(): readonly string[] | null { return frozenLanguageTagsOrNull(waState.get(this)!.expectedContextLanguages); }
  get outputLanguage(): string | null { return waState.get(this)!.outputLanguage ?? null; }
  get inputQuota(): number { return Infinity; }

  async summarize(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<string> {
    return waRun(this, input, options) as Promise<string>;
  }

  summarizeStreaming(input: unknown, options: WritingAssistanceCallOptions = {}): ReadableStream<string> {
    return waRunStreaming(this, input, options);
  }

  async measureInputUsage(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<number> {
    return waMeasureInputUsage(this, input, options);
  }

  destroy(): void {
    waDestroy(this);
  }
}

class WriterImpl extends EventTarget {
  constructor(token: symbol, id: string, normalized: NormalizedWAOptions) {
    super();
    if (token !== WRITING_ASSISTANCE_INTERNAL) throw new TypeError('Illegal constructor');
    waState.set(this, newWAState(id, 'writer', normalized));
  }

  static async availability(options: WritingAssistanceCreateOptions = {}): Promise<Availability> {
    return waAvailability('writer', options);
  }

  static async create(options: WritingAssistanceCreateOptions = {}): Promise<WriterImpl> {
    return waCreate('writer', options, (id, normalized) => new WriterImpl(WRITING_ASSISTANCE_INTERNAL, id, normalized));
  }

  get sharedContext(): string { return waState.get(this)!.sharedContext ?? ''; }
  get tone(): string { return waState.get(this)!.tone!; }
  get format(): string { return waState.get(this)!.format!; }
  get length(): string { return waState.get(this)!.length!; }
  get expectedInputLanguages(): readonly string[] | null { return frozenLanguageTagsOrNull(waState.get(this)!.expectedInputLanguages); }
  get expectedContextLanguages(): readonly string[] | null { return frozenLanguageTagsOrNull(waState.get(this)!.expectedContextLanguages); }
  get outputLanguage(): string | null { return waState.get(this)!.outputLanguage ?? null; }
  get inputQuota(): number { return Infinity; }

  async write(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<string> {
    return waRun(this, input, options) as Promise<string>;
  }

  writeStreaming(input: unknown, options: WritingAssistanceCallOptions = {}): ReadableStream<string> {
    return waRunStreaming(this, input, options);
  }

  async measureInputUsage(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<number> {
    return waMeasureInputUsage(this, input, options);
  }

  destroy(): void {
    waDestroy(this);
  }
}

class RewriterImpl extends EventTarget {
  constructor(token: symbol, id: string, normalized: NormalizedWAOptions) {
    super();
    if (token !== WRITING_ASSISTANCE_INTERNAL) throw new TypeError('Illegal constructor');
    waState.set(this, newWAState(id, 'rewriter', normalized));
  }

  static async availability(options: WritingAssistanceCreateOptions = {}): Promise<Availability> {
    return waAvailability('rewriter', options);
  }

  static async create(options: WritingAssistanceCreateOptions = {}): Promise<RewriterImpl> {
    return waCreate('rewriter', options, (id, normalized) => new RewriterImpl(WRITING_ASSISTANCE_INTERNAL, id, normalized));
  }

  get sharedContext(): string { return waState.get(this)!.sharedContext ?? ''; }
  get tone(): string { return waState.get(this)!.tone!; }
  get format(): string { return waState.get(this)!.format!; }
  get length(): string { return waState.get(this)!.length!; }
  get expectedInputLanguages(): readonly string[] | null { return frozenLanguageTagsOrNull(waState.get(this)!.expectedInputLanguages); }
  get expectedContextLanguages(): readonly string[] | null { return frozenLanguageTagsOrNull(waState.get(this)!.expectedContextLanguages); }
  get outputLanguage(): string | null { return waState.get(this)!.outputLanguage ?? null; }
  get inputQuota(): number { return Infinity; }

  async rewrite(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<string> {
    return waRun(this, input, options) as Promise<string>;
  }

  rewriteStreaming(input: unknown, options: WritingAssistanceCallOptions = {}): ReadableStream<string> {
    return waRunStreaming(this, input, options);
  }

  async measureInputUsage(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<number> {
    return waMeasureInputUsage(this, input, options);
  }

  destroy(): void {
    waDestroy(this);
  }
}

/** A Proofreader's `proofread()` result: the corrected text, and where/how it differs from the input (see proofreader-diff.ts, background-side). */
interface ProofreadResult {
  correctedInput: string;
  corrections: ReadonlyArray<{ startIndex: number; endIndex: number; correction: string }>;
}

class ProofreaderImpl extends EventTarget {
  constructor(token: symbol, id: string, normalized: NormalizedWAOptions) {
    super();
    if (token !== WRITING_ASSISTANCE_INTERNAL) throw new TypeError('Illegal constructor');
    waState.set(this, newWAState(id, 'proofreader', normalized));
  }

  static async availability(options: WritingAssistanceCreateOptions = {}): Promise<Availability> {
    return waAvailability('proofreader', options);
  }

  static async create(options: WritingAssistanceCreateOptions = {}): Promise<ProofreaderImpl> {
    return waCreate('proofreader', options, (id, normalized) => new ProofreaderImpl(WRITING_ASSISTANCE_INTERNAL, id, normalized));
  }

  // No outputLanguage: the proofreader-api draft declares no such
  // attribute (unlike Summarizer/Writer/Rewriter) — Proofreader is told to
  // correct the input, not translate it, and normalizeWAOptions never
  // reads options.outputLanguage for 'proofreader', so one set on this
  // instance is simply never acted on.
  get expectedInputLanguages(): readonly string[] | null { return frozenLanguageTagsOrNull(waState.get(this)!.expectedInputLanguages); }
  get includeCorrectionTypes(): boolean { return waState.get(this)!.includeCorrectionTypes; }
  get includeCorrectionExplanations(): boolean { return waState.get(this)!.includeCorrectionExplanations; }
  // Has no effect on the output: Proofreader never reports a correction's
  // explanation at all (includeCorrectionExplanations is refused — see
  // proofreaderUnsupported), so there's nothing for this to be the
  // language of. Still accepted and exposed, since the draft declares it
  // unconditionally.
  get correctionExplanationLanguage(): string | null { return waState.get(this)!.correctionExplanationLanguage ?? null; }

  // No streaming call, and no measureInputUsage()/inputQuota: the
  // proofreader-api draft doesn't define them (unlike Summarizer/Writer/
  // Rewriter) — proofreading reads the whole input as one unit, not a
  // budget to measure against. ProofreaderProofreadOptions has only
  // `signal`, no `context` (unlike the other three's call options).
  async proofread(input: unknown, options: ProofreaderProofreadOptions = {}): Promise<ProofreadResult> {
    // See waAvailability()'s own comment: `null` needs the same
    // normalization — read here, before waRun(), since this wraps
    // `options.signal` into a brand new options object rather than
    // passing `options` itself through.
    options = options ?? {};
    return waRun(this, input, { signal: options.signal }) as Promise<ProofreadResult>;
  }

  destroy(): void {
    waDestroy(this);
  }
}

// =============================================================================
// Translator / LanguageDetector
//
// https://github.com/webmachinelearning/translation-api. Both share the
// writing-assistance infrastructure above (waState, waTrackedSignal,
// waDestroy, sendRequest's `writingAssistance.*` message types, the same
// `model:prompt` consent, per-call re-check, policy, audit and Text
// Generation gate, agent-session lifecycle, null-options and
// signal/monitor handling) with `api: 'translator' | 'languageDetector'`.
// translatorAvailability/translatorCreate are their own functions (not
// waAvailability/waCreate) only because Translator's sourceLanguage/
// targetLanguage are required (translatorRequiredLanguages) where the
// other four apis have no required fields at all.
// translatorTranslate/translatorTranslateStreaming, like
// languageDetectorDetect, are now plain waRun/waRunStreaming calls — the
// identity-arc/empty-input short circuit is never decided on the page
// side: it's the background's call, after its own flag/permission
// checks, in writingAssistanceBackgroundShortCircuit. LanguageDetector
// reuses
// waAvailability/waCreate/waMeasureInputUsage/waDestroy directly too —
// its own create()/availability() have no required fields either.
// =============================================================================

interface LanguageDetectionResult {
  detectedLanguage: string;
  confidence: number;
}

/**
 * Translator.availability()'s own steps
 * (translation-api#translator-availability): validate first (a malformed
 * tag reports "unavailable" here, never throws — see
 * normalizeWAOptions/waAvailability's own comment for why Harbor's
 * availability() never throws, even though the spec's shared "compute AI
 * model availability" algorithm runs validation synchronously before
 * wrapping the rest in a promise). Otherwise this is exactly
 * waAvailability('translator', ...)'s own round trip, identity arc
 * included: the background decides "available" for an identity arc with
 * no model check of its own, but only after confirming Text Generation is
 * on (handleWritingAssistanceAvailability) — this always asks it, rather
 * than deciding "available" here before that setting is even consulted.
 * (An earlier version of this function answered an identity arc
 * locally, which bypassed that setting.)
 */
async function translatorAvailability(options: WritingAssistanceCreateOptions = {}): Promise<Availability> {
  options = options ?? {};
  let languages: { sourceLanguage: string; targetLanguage: string };
  try {
    languages = translatorRequiredLanguages(options);
  } catch {
    return 'unavailable';
  }
  try {
    return await sendRequest<Availability>('writingAssistance.availability', { api: 'translator', ...languages });
  } catch {
    return 'unavailable';
  }
}

/**
 * Translator.create() (translation-api#translator-creation): sourceLanguage/targetLanguage
 * are required (translatorRequiredLanguages throws TypeError/RangeError,
 * becoming a rejection since this function, like waCreate, is async).
 * Unlike availability(), create() always goes through consent/policy/flag
 * checks on the backend, even for an identity arc — translate() itself is
 * what skips the model call for one, not create(): an identity-arc
 * Translator is still a real instance a page had to get consent to
 * create.
 */
async function translatorCreate(options: WritingAssistanceCreateOptions = {}): Promise<TranslatorImpl> {
  options = options ?? {};
  if (options.signal?.aborted) throw options.signal.reason;
  const { sourceLanguage, targetLanguage } = translatorRequiredLanguages(options);
  const normalized: NormalizedWAOptions = {
    sourceLanguage,
    targetLanguage,
    includeCorrectionTypes: false,
    includeCorrectionExplanations: false,
  };

  if (typeof options.monitor === 'function') {
    try {
      options.monitor(new EventTarget());
    } catch (e) {
      dwarn('translator create monitor callback threw', e);
    }
  }

  try {
    // See waCreate()'s own comment: the field is `sessionId`, matching
    // LanguageModel.create()'s response shape, for the same reason.
    const result = await sendRequest<{ sessionId: string }>('writingAssistance.create', { api: 'translator', sourceLanguage, targetLanguage }, options.signal);
    const instance = new TranslatorImpl(WRITING_ASSISTANCE_INTERNAL, result.sessionId, normalized);
    options.signal?.addEventListener('abort', () => instance.destroy(), { once: true });
    return instance;
  } catch (e) {
    throw toLanguageModelError(e, options.signal);
  }
}

/**
 * Translator.prototype.translate()/translateStreaming(): both are plain
 * `waRun`/`waRunStreaming` calls, exactly like summarize()/write()/
 * rewrite() — including for an identity arc or empty/whitespace-only
 * input (translation-api's own `translate` algorithm, step "the resulting
 * translation should be input"). That case is never decided here: this
 * always asks the background, which runs the same per-call checks any
 * other call on the instance does (instance/origin, the live model:prompt
 * grant, the Text Generation flag) and only then returns the input
 * unchanged — only the model call itself is skipped, in
 * writingAssistanceBackgroundShortCircuit. (An earlier version of this
 * file decided the short circuit here, on the page side, before any of
 * those checks ran at all.)
 */
async function translatorTranslate(instance: object, input: unknown, options: WritingAssistanceCallOptions = {}): Promise<string> {
  return waRun(instance, input, options) as Promise<string>;
}

function translatorTranslateStreaming(instance: object, input: unknown, options: WritingAssistanceCallOptions = {}): ReadableStream<string> {
  return waRunStreaming(instance, input, options);
}

class TranslatorImpl extends EventTarget {
  constructor(token: symbol, id: string, normalized: NormalizedWAOptions) {
    super();
    if (token !== WRITING_ASSISTANCE_INTERNAL) throw new TypeError('Illegal constructor');
    waState.set(this, newWAState(id, 'translator', normalized));
  }

  static async availability(options: WritingAssistanceCreateOptions = {}): Promise<Availability> {
    return translatorAvailability(options);
  }

  static async create(options: WritingAssistanceCreateOptions = {}): Promise<TranslatorImpl> {
    return translatorCreate(options);
  }

  // The page's own original inputs, unmodified — see NormalizedWAOptions's
  // own comment on why these aren't best-fit-matched or canonicalized.
  get sourceLanguage(): string { return waState.get(this)!.sourceLanguage!; }
  get targetLanguage(): string { return waState.get(this)!.targetLanguage!; }
  get inputQuota(): number { return Infinity; }

  async translate(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<string> {
    return translatorTranslate(this, input, options);
  }

  translateStreaming(input: unknown, options: WritingAssistanceCallOptions = {}): ReadableStream<string> {
    return translatorTranslateStreaming(this, input, options);
  }

  async measureInputUsage(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<number> {
    return waMeasureInputUsage(this, input, options);
  }

  destroy(): void {
    waDestroy(this);
  }
}

/**
 * LanguageDetector.prototype.detect(): a plain `waRun` call, exactly like
 * Translator.prototype.translate() now is. The spec
 * (translation-api#language-detector-algorithm) doesn't require a
 * short-circuit for empty/whitespace input, but is silent on the case, so
 * Harbor reports "und" at full confidence for one — the same answer an
 * unparseable model reply gets (see language-detection.ts) — without ever
 * calling a model. That decision is never made here, though: this always
 * asks the background (writingAssistanceBackgroundShortCircuit), which
 * runs the same per-call checks any other call on the instance does
 * (instance/origin, the live model:prompt grant, the Text Generation
 * flag) first, the same reasoning as Translator's own fix, extended here
 * to match. (An earlier version of this function decided the short
 * circuit locally, before any of those checks ran at all.)
 */
async function languageDetectorDetect(instance: object, input: unknown, options: WritingAssistanceCallOptions = {}): Promise<LanguageDetectionResult[]> {
  return waRun(instance, input, options) as Promise<LanguageDetectionResult[]>;
}

class LanguageDetectorImpl extends EventTarget {
  constructor(token: symbol, id: string, normalized: NormalizedWAOptions) {
    super();
    if (token !== WRITING_ASSISTANCE_INTERNAL) throw new TypeError('Illegal constructor');
    waState.set(this, newWAState(id, 'languageDetector', normalized));
  }

  static async availability(options: WritingAssistanceCreateOptions = {}): Promise<Availability> {
    return waAvailability('languageDetector', options);
  }

  static async create(options: WritingAssistanceCreateOptions = {}): Promise<LanguageDetectorImpl> {
    return waCreate('languageDetector', options, (id, normalized) => new LanguageDetectorImpl(WRITING_ASSISTANCE_INTERNAL, id, normalized));
  }

  get expectedInputLanguages(): readonly string[] | null { return frozenLanguageTagsOrNull(waState.get(this)!.expectedInputLanguages); }
  get inputQuota(): number { return Infinity; }

  async detect(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<LanguageDetectionResult[]> {
    return languageDetectorDetect(this, input, options);
  }

  async measureInputUsage(input: unknown, options: WritingAssistanceCallOptions = {}): Promise<number> {
    return waMeasureInputUsage(this, input, options);
  }

  destroy(): void {
    waDestroy(this);
  }
}

// =============================================================================
// AgentSession Implementation
// =============================================================================

interface AgentSession {
  readonly sessionId: string;
  readonly capabilities: SessionCapabilities;
  prompt(input: string): Promise<string>;
  promptStreaming(input: string): AsyncIterable<string>;
  terminate(): Promise<void>;
}

/**
 * The grants a typed action in a `requestCapabilities()` request needs,
 * matching how that request is turned into a session's capabilities.
 * Actions that don't become a capability need none — a session has no
 * direct tool-call capability of its own (maintainer decision, 2026-12-01;
 * `tool.call` isn't translated here), so a `require`/`optional` entry for
 * it is sent along with the rest but grants nothing.
 */
function scopesForTypedAction(action: string): string[] {
  if (action.startsWith('model.prompt')) return ['model:prompt'];
  // A screenshot needs only its own grant (browser-handlers.ts checks
  // browser:activeTab.screenshot alone), so it doesn't also ask for read.
  if (action === 'browser.read.screenshot') return ['browser:activeTab.screenshot'];
  if (action.startsWith('browser.read.')) return ['browser:activeTab.read'];
  if (action.startsWith('browser.write.')) return ['browser:activeTab.interact'];
  return [];
}

function createAgentSessionObject(
  sessionId: string,
  capabilities: SessionCapabilities,
): AgentSession {
  return Object.freeze({
    sessionId,
    capabilities,

    async prompt(input: string): Promise<string> {
      if (!capabilities.llm.allowed) {
        throw new Error('Session does not have LLM access');
      }
      return sendRequest<string>('session.prompt', { sessionId, input });
    },

    promptStreaming(input: string): AsyncIterable<string> {
      if (!capabilities.llm.allowed) {
        throw new Error('Session does not have LLM access');
      }
      const tokenIterable = createStreamIterable<StreamToken>('session.promptStreaming', { sessionId, input });
      
      return {
        [Symbol.asyncIterator]() {
          const tokenIterator = tokenIterable[Symbol.asyncIterator]();
          
          return {
            async next(): Promise<IteratorResult<string>> {
              const result = await tokenIterator.next();
              if (result.done) {
                return { done: true, value: undefined };
              }
              if (result.value.type === 'token' && result.value.token) {
                return { done: false, value: result.value.token };
              }
              if (result.value.type === 'done') {
                return { done: true, value: undefined };
              }
              if (result.value.type === 'error') {
                throw new Error(result.value.error?.message || 'Stream error');
              }
              return this.next();
            },
            
            async return(): Promise<IteratorResult<string>> {
              await tokenIterator.return?.();
              return { done: true, value: undefined };
            },
          };
        },
      };
    },

    async terminate(): Promise<void> {
      await sendRequest('agent.sessions.terminate', { sessionId });
    },
  });
}

// =============================================================================
// Browser API Implementation
// =============================================================================

// Browser API types
/** What readability() resolves to: the page's URL, title and main text. */
interface ReadabilityContent {
  url: string;
  title: string;
  text: string;
}

interface BrowserElement {
  ref: string;
  role: string;
  text?: string;
  placeholder?: string;
  value?: string;
  checked?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
}

// Create browser API object. Every member always exists and calls
// through regardless of browserInteraction/browserControl — the
// background refuses the call when its flag is off
// (policy/feature-flag-set.ts's featureRefusal).
function createBrowserApi() {
  return Object.freeze({
    activeTab: Object.freeze({
      /**
       * Get the active tab's URL, title and main text.
       */
      async readability(): Promise<ReadabilityContent> {
        return sendRequest<ReadabilityContent>('agent.browser.activeTab.readability');
      },

      /**
       * Get visible interactive elements on the page.
       */
      async getElements(): Promise<BrowserElement[]> {
        return sendRequest<BrowserElement[]>('agent.browser.activeTab.getElements');
      },

      /**
       * Click an element by ref.
       */
      async click(ref: string): Promise<{ success: boolean }> {
        return sendRequest('agent.browser.activeTab.click', { ref });
      },

      /**
       * Fill a form field.
       */
      async fill(ref: string, value: string): Promise<{ success: boolean }> {
        return sendRequest('agent.browser.activeTab.fill', { ref, value });
      },

      /**
       * Scroll the page.
       */
      async scroll(direction: 'up' | 'down' | 'left' | 'right', amount?: number): Promise<{ success: boolean }> {
        return sendRequest('agent.browser.activeTab.scroll', { direction, amount });
      },

      /**
       * Select an option from a dropdown.
       */
      async select(ref: string, value: string): Promise<{ success: boolean }> {
        return sendRequest('agent.browser.activeTab.select', { ref, value });
      },

      /**
       * Take a screenshot.
       */
      async screenshot(): Promise<{ dataUrl: string }> {
        return sendRequest('agent.browser.activeTab.screenshot');
      },
    }),

    /**
     * Navigate to a URL.
     */
    async navigate(url: string): Promise<{ success: boolean }> {
      return sendRequest('agent.browser.navigate', { url });
    },

    /**
     * Fetch a URL (CORS-bypassing).
     */
    async fetch(url: string, options?: RequestInit): Promise<{ body: string; status: number; headers: Record<string, string> }> {
      return sendRequest('agent.browser.fetch', { url, options });
    },

    /**
     * Tab management (browserControl required).
     */
    tabs: Object.freeze({
      async list(): Promise<Array<{
        id: number;
        url: string;
        title: string;
        active: boolean;
        index: number;
        windowId: number;
        favIconUrl?: string;
        status?: 'loading' | 'complete';
        canControl: boolean;
      }>> {
        return sendRequest('agent.browser.tabs.list');
      },
      async create(options: {
        url: string;
        active?: boolean;
        index?: number;
        windowId?: number;
      }): Promise<{
        id: number;
        url: string;
        title: string;
        active: boolean;
        index: number;
        windowId: number;
        canControl: boolean;
      }> {
        return sendRequest('agent.browser.tabs.create', options);
      },
      async close(tabId: number): Promise<boolean> {
        return sendRequest('agent.browser.tabs.close', { tabId });
      },
    }),

    /**
     * Spawned tab operations - for tabs this origin created.
     */
    tab: Object.freeze({
      /**
       * Extract readable content from a tab this origin created.
       */
      async readability(tabId: number): Promise<ReadabilityContent> {
        return sendRequest('agent.browser.tab.readability', { tabId });
      },

      /**
       * Get HTML content from a tab this origin created.
       * @param tabId - The tab ID
       * @param selector - Optional CSS selector to scope the HTML extraction
       */
      async getHtml(tabId: number, selector?: string): Promise<{
        html: string;
        url: string;
        title: string;
      }> {
        return sendRequest('agent.browser.tab.getHtml', { tabId, selector });
      },

      /**
       * Wait for a tab to finish loading.
       * @param tabId - The tab ID
       * @param options - Optional timeout in milliseconds (default 30000)
       */
      async waitForLoad(tabId: number, options?: { timeout?: number }): Promise<void> {
        return sendRequest('agent.browser.tab.waitForLoad', { tabId, ...options });
      },
    }),
  });
}

// The MCP servers this page registered (agent.mcp.register), by server id,
// to register again after a back/forward cache restore. Harbor drops them
// when the tab moves to another site.
const pageMcpServers = new Map<string, McpRegisterOptions>();

// Back from the back/forward cache (the content script says so): Harbor
// forgot this page's tools when it left the tab, and its MCP servers if
// the tab went to another site, so they're registered again.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data as { channel?: string; pageRestored?: unknown } | null;
  if (data?.channel !== CHANNEL || data.pageRestored !== true) return;
  void restoreAfterBackForwardCache();
});

async function restoreAfterBackForwardCache(): Promise<void> {
  schedulePageToolSync();
  // A server's id comes from the site and its name, so it's the same again.
  for (const [serverId, options] of [...pageMcpServers]) {
    await sendRequest('agent.mcp.register', options).catch((e) => {
      dwarn('could not register MCP server again after a back/forward cache restore', serverId, e);
    });
  }
}

/** `window.agent.mcp.register()`'s own shape — named so the Tool Access ternary below doesn't have to repeat it. */
type McpRegisterOptions = {
  url: string;
  name: string;
  description?: string;
  tools?: string[];
  transport?: 'sse' | 'websocket' | 'streamable-http';
};
type McpRegisterResult = { success: boolean; serverId?: string; tools?: string[]; error?: { code: string; message: string } };

/**
 * Checks `RequestPermissionsOptions` (the explainer's WebIDL:
 * `required sequence<PermissionScope> scopes`, `DOMString reason`,
 * `sequence<DOMString> tools`). A malformed call rejects with `TypeError`
 * before anything reaches Harbor. Harbor is stricter than WebIDL's
 * conversions in two ways: an empty `scopes` asks for nothing and is
 * refused, and a `reason` or `tools` entry that isn't a string is refused
 * rather than turned into one. Returns only the known fields.
 */
function checkRequestPermissionsOptions(options: unknown): {
  scopes: PermissionScope[];
  reason?: string;
  tools?: string[];
} {
  if (!options || typeof options !== 'object') {
    throw new TypeError('requestPermissions needs an options object with a scopes list');
  }
  const { scopes, reason, tools } = options as Record<string, unknown>;
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new TypeError('requestPermissions needs a non-empty scopes list');
  }
  for (const scope of scopes) {
    if (!(PERMISSION_SCOPES as readonly unknown[]).includes(scope)) {
      throw new TypeError(`requestPermissions was given an unknown scope: ${String(scope)}`);
    }
  }
  if (reason !== undefined && typeof reason !== 'string') {
    throw new TypeError('requestPermissions reason must be a string');
  }
  if (tools !== undefined && (!Array.isArray(tools) || !tools.every((t) => typeof t === 'string'))) {
    throw new TypeError('requestPermissions tools must be a list of strings');
  }
  return {
    scopes: [...scopes] as PermissionScope[],
    ...(reason !== undefined ? { reason } : {}),
    ...(tools !== undefined ? { tools: [...tools] as string[] } : {}),
  };
}

// =============================================================================
// window.agent Implementation
// =============================================================================

const agentApi = Object.freeze({
  async requestPermissions(options: {
    scopes: PermissionScope[];
    reason?: string;
    tools?: string[];
  }): Promise<PermissionGrantResult> {
    return sendRequest<PermissionGrantResult>('agent.requestPermissions', checkRequestPermissionsOptions(options));
  },

  permissions: Object.freeze({
    async list(): Promise<PermissionStatus> {
      return sendRequest<PermissionStatus>('agent.permissions.list');
    },
  }),

  /**
   * Synchronously describe what this page can ask Harbor to do.
   *
   * Returns the API version, the set of feature flags currently enabled by
   * the user, and which sub-namespaces of `window.agent` are available as a
   * result. This lets callers feature-detect without try/catching every API:
   *
   * @example
   * const caps = window.agent.capabilities();
   * if (caps.features.toolCalling) {
   *   for await (const ev of window.agent.run({ task: '…' })) { … }
   * }
   */
  capabilities(): {
    apiVersion: string;
    features: {
      textGeneration: boolean;
      toolCalling: boolean;
      toolAccess: boolean;
      browserInteraction: boolean;
      browserControl: boolean;
    };
    surfaces: {
      languageModel: boolean;
      writingAssistance: boolean;
      run: boolean;
      browser: { activeTab: boolean; tabs: boolean; navigate: boolean; fetch: boolean };
      mcp: boolean;
      chat: boolean;
      sessions: boolean;
      modelContext: boolean;
    };
    scopes: PermissionScope[];
  } {
    const f = liveFlags;
    return {
      apiVersion: API_VERSION,
      features: {
        textGeneration: f.textGeneration,
        toolCalling: f.toolCalling,
        toolAccess: f.toolAccess,
        browserInteraction: f.browserInteraction,
        browserControl: f.browserControl,
      },
      surfaces: {
        languageModel: f.textGeneration,
        writingAssistance: f.textGeneration,
        run: f.toolCalling,
        browser: {
          activeTab: f.browserInteraction,
          tabs: f.browserControl,
          navigate: f.browserControl,
          fetch: f.browserControl,
        },
        mcp: true,
        chat: true,
        sessions: true,
        modelContext: true,
      },
      scopes: [...PERMISSION_SCOPES],
    };
  },

  browser: createBrowserApi(),

  /**
   * MCP (Model Context Protocol) server management.
   * Allows websites to register MCP servers that provide tools to the user's AI.
   */
  mcp: Object.freeze({
    /**
     * Discover MCP servers declared on this page via <link rel="mcp-server">
     * or <link rel="mcp">. A link with no data-transport reports
     * 'streamable-http'.
     * 
     * @example
     * const servers = await window.agent.mcp.discover();
     * console.log('Found MCP servers:', servers);
     */
    async discover(): Promise<Array<{
      url: string;
      name?: string;
      description?: string;
      tools?: string[];
      transport?: string;
    }>> {
      return sendRequest('agent.mcp.discover');
    },

    /**
     * Register an MCP server with the browser. Follows the Tool Access
     * setting — `discover`/`unregister` above and below don't.
     *
     * @example
     * const result = await window.agent.mcp.register({
     *   url: 'http://localhost:3001/mcp',
     *   name: 'My Shop Assistant',
     *   tools: ['search_products', 'add_to_cart'],
     *   // Optional: 'streamable-http' (the default), 'sse' or 'websocket'.
     *   transport: 'streamable-http',
     * });
     */
    // Always present and calling through, regardless of toolAccess — the
    // background refuses agent.mcp.register itself when it's off.
    async register(options: McpRegisterOptions): Promise<McpRegisterResult> {
      const result = await sendRequest<McpRegisterResult>('agent.mcp.register', options);
      // Kept to register it again if the page comes back from the
      // back/forward cache.
      if (result?.success && typeof result.serverId === 'string') pageMcpServers.set(result.serverId, options);
      return result;
    },

    /**
     * Unregister a previously registered MCP server.
     */
    async unregister(serverId: string): Promise<{ success: boolean }> {
      const result = await sendRequest<{ success: boolean }>('agent.mcp.unregister', { serverId });
      pageMcpServers.delete(serverId);
      return result;
    },
  }),

  /**
   * Browser chat UI management.
   * Allows websites to open the user's AI chat with custom configuration.
   */
  chat: Object.freeze({
    /**
     * Check if the browser chat can be opened.
     */
    async canOpen(): Promise<{ available: boolean; reason?: string }> {
      return sendRequest('agent.chat.canOpen');
    },

    /**
     * Open the browser's chat UI with optional configuration.
     * 
     * @example
     * const result = await window.agent.chat.open({
     *   systemPrompt: 'You are a helpful shopping assistant...',
     *   tools: ['server-id/search_products', 'server-id/add_to_cart'],
     *   style: { accentColor: '#ff9900', theme: 'light' },
     * });
     */
    async open(options?: {
      systemPrompt?: string;
      initialMessage?: string;
      tools?: string[];
      style?: {
        theme?: 'light' | 'dark' | 'auto';
        accentColor?: string;
        position?: 'right' | 'left';
      };
    }): Promise<{ success: boolean; chatId?: string; error?: { code: string; message: string } }> {
      flushPageToolSync();
      return sendRequest('agent.chat.open', options);
    },

    /**
     * Close a chat opened by this origin.
     */
    async close(chatId: string): Promise<{ success: boolean }> {
      return sendRequest('agent.chat.close', { chatId });
    },
  }),

  /**
   * Run an autonomous agent that can use tools to complete a task.
   * 
   * @example
   * for await (const event of window.agent.run({
   *   task: 'What is the current time?',
   *   maxToolCalls: 3
   * })) {
   *   if (event.type === 'tool_call') {
   *     console.log('Using tool:', event.tool);
   *   }
   *   if (event.type === 'final') {
   *     console.log('Response:', event.output);
   *   }
   * }
   */
  // Always present and calling through, regardless of toolCalling — the
  // background refuses agent.run itself when it's off.
  run(options: {
    task: string;
    maxToolCalls?: number;
    systemPrompt?: string;
  }): AsyncIterable<
    | { type: 'thinking'; content: string }
    | { type: 'tool_call'; tool: string; args: Record<string, unknown> }
    | { type: 'tool_result'; tool: string; result: unknown }
    | { type: 'final'; output: string }
    | { type: 'error'; error: { code: string; message: string } }
  > {
    type AgentEvent =
      | { type: 'thinking'; content: string }
      | { type: 'tool_call'; tool: string; args: Record<string, unknown> }
      | { type: 'tool_result'; tool: string; result: unknown }
      | { type: 'final'; output: string }
      | { type: 'error'; error: { code: string; message: string } };

    // The background needs the page's current tools before the run starts.
    flushPageToolSync();
    const tokenStream = createStreamIterable<StreamToken>('agent.run', options);

    return {
      [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
        const tokenIterator = tokenStream[Symbol.asyncIterator]();
        // After an error event the run is over: later reads report done.
        let ended = false;

        return {
          async next(): Promise<IteratorResult<AgentEvent>> {
            while (true) {
              if (ended) {
                return { done: true, value: undefined };
              }

              // Every failure reaches the page the same way: as an `error`
              // event carrying Harbor's code and message, then the end of
              // the run. That includes refusals (a missing permission, a
              // disabled feature) and failures partway through.
              let result: IteratorResult<StreamToken>;
              try {
                result = await tokenIterator.next();
              } catch (e) {
                ended = true;
                const err = e as Error & { code?: string };
                return {
                  done: false,
                  value: { type: 'error', error: { code: err.code || 'ERR_INTERNAL', message: err.message || 'Agent run failed' } },
                };
              }

              if (result.done) {
                return { done: true, value: undefined };
              }

              const token = result.value;

              if (token.type === 'done') {
                return { done: true, value: undefined };
              }

              if (token.type === 'token' && token.token) {
                try {
                  // Parse the JSON event from the token
                  const event = JSON.parse(token.token) as AgentEvent;
                  return { done: false, value: event };
                } catch {
                  // If it's not JSON, skip this token
                  continue;
                }
              }
            }
          },

          async return(): Promise<IteratorResult<AgentEvent>> {
            await tokenIterator.return?.();
            return { done: true, value: undefined };
          },
        };
      },
    };
  },

  // Session management API (explicit sessions)
  sessions: Object.freeze({
    /**
     * Create an explicit session with specified capabilities.
     * 
     * @example
     * const session = await agent.sessions.create({
     *   name: 'Recipe Assistant',
     *   capabilities: {
     *     llm: { provider: 'ollama' },
     *   },
     *   limits: { ttlMinutes: 10 },
     * });
     *
     * const response = await session.prompt('What time is it?');
     */
    async create(options: CreateSessionOptions): Promise<AgentSession> {
      const result = await sendRequest<CreateSessionResult>('agent.sessions.create', options);
      
      if (!result.success || !result.sessionId || !result.capabilities) {
        const errorMsg = result.error?.message || 'Session creation failed';
        throw new Error(errorMsg);
      }
      
      return createAgentSessionObject(result.sessionId, result.capabilities);
    },

    /**
     * Get a session by ID.
     */
    async get(sessionId: string): Promise<SessionSummary | null> {
      return sendRequest<SessionSummary | null>('agent.sessions.get', { sessionId });
    },

    /**
     * List active sessions for this origin.
     */
    async list(): Promise<SessionSummary[]> {
      return sendRequest<SessionSummary[]>('agent.sessions.list');
    },

    /**
     * Terminate a session.
     */
    async terminate(sessionId: string): Promise<boolean> {
      const result = await sendRequest<{ terminated: boolean }>('agent.sessions.terminate', { sessionId });
      return result.terminated;
    },
  }),

  /**
   * Request capabilities in the typed-action vocabulary. This is the
   * canonical session-creation API documented in `docs/PERMISSIONS.md`;
   * it translates a flat list of typed-action requests into the legacy
   * capability shape that `agent.sessions.create` understands and returns
   * the resulting `AgentSession`. It doesn't prompt: a required action
   * the origin hasn't been granted fails the request, and an optional one
   * is left out of the session.
   *
   * @example
   * const session = await agent.requestCapabilities({
   *   name: 'Article assistant',
   *   require: [
   *     { action: 'model.prompt.local' },
   *     { action: 'browser.read.activeTab' },
   *   ],
   *   reason: 'Read the page and propose edits.',
   * });
   */
  async requestCapabilities(opts: {
    name?: string;
    reason?: string;
    require: Array<{ action: string }>;
    optional?: Array<{ action: string }>;
    budget?: { ttlMinutes?: number };
  }): Promise<AgentSession> {
    // An optional capability the site hasn't been granted is left out
    // quietly (no prompt); what's required is always sent. This only
    // decides what the site asks for: session.create refuses model or
    // browser access without its grant, and each browser call checks its
    // own grant again when it's made. A session has no tool-call capability of its own
    // (maintainer decision, 2026-12-01), so a `tool.call` action here is
    // accepted but grants nothing — see `scopesForTypedAction`.
    let optional = opts.optional ?? [];
    if (optional.length > 0) {
      const held = await sendRequest<{ scopes?: Record<string, string> }>('agent.permissions.list');
      const isHeld = (scope: string) => {
        const status = held?.scopes?.[scope];
        return status === 'granted-always' || status === 'granted-once';
      };
      optional = optional.filter((r) => scopesForTypedAction(r.action).every(isHeld));
    }
    const all = [...opts.require, ...optional];

    const wantsLLM = all.some((r) => r.action.startsWith('model.prompt'));
    const browser: ('read' | 'interact' | 'screenshot')[] = [];
    if (all.some((r) => r.action.startsWith('browser.read.') && r.action !== 'browser.read.screenshot')) browser.push('read');
    if (all.some((r) => r.action.startsWith('browser.write.'))) browser.push('interact');
    if (all.some((r) => r.action === 'browser.read.screenshot')) browser.push('screenshot');

    const createOptions: CreateSessionOptions = {
      name: opts.name,
      reason: opts.reason,
      capabilities: {
        ...(wantsLLM ? { llm: {} } : {}),
        browser,
      },
      limits: opts.budget
        ? {
            ttlMinutes: opts.budget.ttlMinutes,
          }
        : undefined,
    };

    const result = await sendRequest<CreateSessionResult>('agent.sessions.create', createOptions);
    if (!result.success || !result.sessionId || !result.capabilities) {
      const err = new Error(result.error?.message || 'requestCapabilities failed');
      (err as Error & { code?: string }).code = result.error?.code || 'ERR_PERMISSION_DENIED';
      throw err;
    }
    return createAgentSessionObject(result.sessionId, result.capabilities);
  },
});

// =============================================================================
// document.modelContext Polyfill (Web MCP)
// =============================================================================

/**
 * document.modelContext — the WebMCP surface
 * (https://webmachinelearning.github.io/webmcp/), an EventTarget that is a
 * `[SameObject]`: the same instance every time the page reads the property.
 *
 * Pages call:
 *   await document.modelContext.registerTool(
 *     { name, description, inputSchema, execute(input, { signal }) },
 *     { signal },             // abort to unregister
 *   )
 *   const tools = await document.modelContext.getTools();
 *   const result = await document.modelContext.executeTool(tools[0], input);
 *   document.modelContext.waitForToolsUntil(promise);  // hold the sync open
 *   document.modelContext.ontoolchange = () => { ... };
 */

// WebIDL's `object` type accepts any ECMAScript object — including arrays
// and functions, whose `typeof` isn't "object" — but not `null` or a
// primitive (string, number, boolean, bigint, symbol).
function isEcmaObject(value: unknown): boolean {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/**
 * WebIDL's USVString conversion: a missing (`undefined`) value becomes
 * `""` — this is how `registerTool` represents an omitted `title`, which
 * has no other default to fall back on. A value that's present but not a
 * string still goes through WebIDL's own `ToString()` coercion (so `42`
 * becomes `"42"`, not `""`) before the USVString step. A string with a
 * lone (unpaired) surrogate gets that code unit replaced with U+FFFD, so
 * the result is always a valid sequence of Unicode scalar values.
 */
function toUSVString(value: unknown): string {
  const asString = typeof value === 'string' ? value : value === undefined ? '' : String(value);
  // `String.prototype.toWellFormed` (ES2024) is exactly WebIDL's USVString
  // conversion; this project's TS lib predates it, so reach it dynamically.
  const toWellFormed = (asString as unknown as { toWellFormed?: () => string }).toWellFormed;
  return typeof toWellFormed === 'function' ? toWellFormed.call(asString) : asString;
}

function checkToolSchema(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isEcmaObject(value)) {
    throw new TypeError(`registerTool: ${label} must be an object`);
  }
  // Deliberately uncaught: if JSON.stringify throws (a circular structure,
  // a BigInt), registerTool rejects with that exact exception.
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError(`registerTool: ${label} could not be serialized`);
  }
  return value as Record<string, unknown>;
}

/**
 * `executeTool()`'s `inputObject`: an omitted or explicit `undefined`
 * argument means `{}`. A non-object (a string, number, boolean, `null`, a
 * bigint) is a `TypeError` — the WebIDL `object` type's own argument
 * conversion failure, which this hand-rolled check replicates. An array is
 * an ECMAScript object, so it's kept as-is. An object that can't be
 * serialized to JSON (a circular structure, a `toJSON()` returning
 * `undefined`, a `BigInt` property) is also a `TypeError`, matching the
 * WebMCP draft's web-platform-tests (`object-arguments.https.html`,
 * `executeTool-invalid-dictionary.https.html`) rather than the spec's own
 * "invalid input" `DataError`, which is for a narrower case this
 * same-document polyfill never reaches: a value whose JSON form, once
 * re-parsed, isn't an object at all (for example a boxed `new Number(1)`,
 * which serializes to `"1"`).
 */
function toExecuteInput(inputObject: unknown): Record<string, unknown> {
  if (inputObject === undefined) return {};
  if (!isEcmaObject(inputObject)) {
    throw new TypeError('executeTool: inputObject must be an object');
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(inputObject);
  } catch (e) {
    throw new TypeError(e instanceof Error ? e.message : 'executeTool: inputObject could not be serialized');
  }
  if (serialized === undefined) {
    throw new TypeError('executeTool: inputObject could not be serialized');
  }
  const parsed: unknown = JSON.parse(serialized);
  if (parsed === null || typeof parsed !== 'object') {
    throw new DOMException('executeTool: inputObject did not serialize to a JSON object', 'DataError');
  }
  return parsed as Record<string, unknown>;
}

// The Infra standard's ASCII whitespace: tab, line feed, form feed, carriage
// return, space. Not U+000B (vertical tab) or U+00A0 (no-break space).
const ASCII_WHITESPACE_ONLY = /^[\t\n\f\r ]*$/;

function registerPageTool(tool: ModelContextTool, options: ModelContextRegisterToolOptions = {}): void {
  if (!tool || typeof tool.execute !== 'function') {
    throw new TypeError('registerTool requires { name, description, execute }');
  }
  const inputSchema = checkToolSchema(tool.inputSchema, 'inputSchema');
  const outputSchema = checkToolSchema(tool.outputSchema, 'outputSchema');
  const annotations = toToolAnnotations(tool.annotations);
  const { signal, exposedTo } = options ?? {};
  if (typeof tool.name !== 'string' || !TOOL_NAME_PATTERN.test(tool.name)) {
    throw new DOMException(
      'registerTool: name must be 1-128 ASCII letters, digits, "_", "-" or "."',
      'InvalidStateError',
    );
  }
  if (typeof tool.description !== 'string' || ASCII_WHITESPACE_ONLY.test(tool.description)) {
    throw new DOMException('registerTool: description must not be empty or all whitespace', 'InvalidStateError');
  }
  if (pageTools.has(tool.name)) {
    throw new DOMException(`registerTool: a tool named "${tool.name}" is already registered`, 'InvalidStateError');
  }
  if (signal?.aborted) {
    throw signal.reason;
  }
  // Validated the way the spec requires (an invalid URL, or an origin
  // that isn't potentially trustworthy, rejects with SecurityError), but a
  // valid entry has no effect: Harbor offers a page's tools only to agent
  // work that page starts, and there are no other frames for exposedTo to
  // reach.
  if (exposedTo !== undefined) {
    if (!Array.isArray(exposedTo)) {
      throw new TypeError('registerTool: exposedTo must be a sequence of strings');
    }
    for (const origin of exposedTo) {
      if (typeof origin !== 'string') {
        throw new TypeError('registerTool: exposedTo must be a sequence of strings');
      }
      assertPotentiallyTrustworthyOrigin(origin, 'registerTool');
    }
  }
  // `title` is a USVString: an invalid lone surrogate is replaced with
  // U+FFFD, same as any other USVString-typed field, and a present
  // non-string value (`42`) goes through WebIDL's own ToString() first
  // (`"42"`, not dropped). Missing is left out of the record; `Tool.title`
  // then defaults to `""`.
  const title = toUSVString(tool.title);
  const record: PageToolRecord = {
    name: tool.name,
    description: tool.description,
    execute: tool.execute,
    ...(title ? { title } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    ...(annotations ? { annotations } : {}),
  };
  pageTools.set(tool.name, record);
  schedulePageToolSync();
  fireToolChange();
  signal?.addEventListener('abort', () => {
    // Only this registration: a same-named tool registered later stays.
    if (pageTools.get(record.name) === record) {
      pageTools.delete(record.name);
      schedulePageToolSync();
      fireToolChange();
    }
  }, { once: true });
}

function fireToolChange(): void {
  modelContext.dispatchEvent(new Event('toolchange'));
}

/**
 * Potentially-trustworthy-origin check, approximating the Secure Contexts
 * algorithm, shared by `registerTool({ exposedTo })` and
 * `getTools({ fromOrigins })`. `method` names the caller in the error.
 */
function assertPotentiallyTrustworthyOrigin(value: string, method: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DOMException(`${method}: "${String(value)}" is not a valid URL`, 'SecurityError');
  }
  const trustworthy = url.protocol === 'https:' || url.protocol === 'wss:' || url.protocol === 'file:'
    || url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]';
  if (!trustworthy) {
    throw new DOMException(`${method}: "${value}" is not a potentially trustworthy origin`, 'SecurityError');
  }
}

/** Wraps a rejected execute() callback, or a result that can't be serialized, as executeTool()'s OperationError. */
function toOperationError(e: unknown): DOMException {
  if (e instanceof DOMException && e.name === 'OperationError') return e;
  // Duck-typed, not `instanceof Error`: the page's own execute() callback
  // can throw an Error from a different realm than this script's.
  const message = e && typeof (e as { message?: unknown }).message === 'string'
    ? (e as { message: string }).message
    : typeof e === 'string' ? e : 'executeTool: the tool failed';
  return new DOMException(message, 'OperationError');
}

/**
 * Redefines each of `names` on `proto` as enumerable, keeping its existing
 * value or getter/setter — every WebIDL interface member (attributes and
 * operations alike) is an enumerable property on an interface's prototype;
 * a class's own `get`/`set`/method syntax makes them non-enumerable by
 * default.
 */
function makeMembersEnumerable(proto: object, names: string[]): void {
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (descriptor) Object.defineProperty(proto, name, { ...descriptor, enumerable: true });
  }
}

/**
 * Only `getTools()` constructs a `Tool`, by briefly stashing the record
 * here around a zero-argument `new Tool()` — the WebIDL has no listed
 * constructor for it (so `Tool.length` is 0, and a page's own `new Tool()`
 * must throw), and this keeps `#record` a real private field, so every
 * getter's `this.#record` access is itself the brand check idlharness
 * wants: calling a getter with the wrong `this` throws a `TypeError` from
 * the engine, with no extra code.
 */
let pendingToolRecord: PageToolRecord | null = null;

/** `Tool`: a live handle on a tool registered in this document (https://webmachinelearning.github.io/webmcp/). */
class Tool {
  readonly #record: PageToolRecord;

  constructor() {
    if (pendingToolRecord === null) throw new TypeError('Illegal constructor');
    this.#record = pendingToolRecord;
  }

  static create(record: PageToolRecord): Tool {
    pendingToolRecord = record;
    try {
      // `new this()`, not `new Tool()`: a bundled build's class-name
      // hygiene renames a class that refers to its own outer binding by
      // name from inside its own body (confirmed against this project's
      // actual esbuild bundle, with `bundle: true`, not just its
      // unbundled `transformSync` — the wrapped inner name it picks,
      // `_Tool`, failed the WebMCP WPT idlharness run's `Tool.name` check).
      // `this`, bound to the class itself in a static method, sidesteps it.
      return new this();
    } finally {
      pendingToolRecord = null;
    }
  }

  /** `executeTool()`'s own way to reach a `Tool`'s record — `#record` is a real private field, unreachable from outside this class. */
  static recordOf(value: unknown): PageToolRecord | null {
    return value instanceof this ? value.#record : null;
  }

  get name(): string { return this.#record.name; }
  get title(): string { return this.#record.title ?? ''; }
  get description(): string { return this.#record.description; }
  get inputSchema(): Record<string, unknown> | null { return this.#record.inputSchema ?? null; }
  get outputSchema(): Record<string, unknown> | null { return this.#record.outputSchema ?? null; }
  get source(): Window { void this.#record; return window; }
  get origin(): string { void this.#record; return location.origin; }
  get annotations(): PageToolAnnotations | null { return this.#record.annotations ?? null; }
}
makeMembersEnumerable(Tool.prototype, ['name', 'title', 'description', 'inputSchema', 'outputSchema', 'source', 'origin', 'annotations']);

/** `ToolActivatedEvent` / `ToolCancelEvent`'s shared shape: `constructor(type, { toolName = "" })`, a `toolName` getter on the prototype. */
interface ToolEventInit extends EventInit {
  toolName?: string;
}

/** Fires on `document.modelContext` right after any tool execution starts — an agent's call or `executeTool()` alike — see `dispatchToolActivated`. */
class ToolActivatedEvent extends Event {
  readonly #toolName: string;
  constructor(type: string, eventInitDict: ToolEventInit = {}) {
    super(type, eventInitDict);
    this.#toolName = eventInitDict.toolName ?? '';
  }
  get toolName(): string { return this.#toolName; }
}
makeMembersEnumerable(ToolActivatedEvent.prototype, ['toolName']);

/** Fires on `document.modelContext` when an agent's call to a page tool, or an `executeTool()` call, is aborted. */
class ToolCancelEvent extends Event {
  readonly #toolName: string;
  constructor(type: string, eventInitDict: ToolEventInit = {}) {
    super(type, eventInitDict);
    this.#toolName = eventInitDict.toolName ?? '';
  }
  get toolName(): string { return this.#toolName; }
}
makeMembersEnumerable(ToolCancelEvent.prototype, ['toolName']);

type ToolEventHandler = ((this: ModelContext, ev: Event) => unknown) | null;

/** Only this module's own startup constructs `ModelContext` — a page's own `new ModelContext()` must throw. */
let constructingModelContext = false;
/** Captured by the constructor when `constructingModelContext` allows construction; see `createInertModelContext`. */
let pendingModelContextInert = false;

class ModelContext extends EventTarget {
  // Exists only so `#brand in this` can brand-check a method's receiver
  // (an "ergonomic brand check", ES2022) without the method referring to
  // `ModelContext` by name from inside its own body — which a bundled
  // build renames (see `Tool`'s own comment on this, a few hundred lines
  // up; confirmed the same way).
  #brand: undefined;
  /**
   * True for every `ModelContext` except the top window's own
   * `document.modelContext`: a document from `createHTMLDocument()`, or
   * otherwise not fully active, gets its own inert one (same object every
   * time for that document — see `modelContextFor`), where every method
   * rejects or throws `InvalidStateError`.
   */
  readonly #inert: boolean;
  #ontoolchange: ToolEventHandler = null;
  #ontoolactivated: ToolEventHandler = null;
  #ontoolcancel: ToolEventHandler = null;

  constructor() {
    if (!constructingModelContext) throw new TypeError('Illegal constructor');
    super();
    this.#inert = pendingModelContextInert;
  }

  async registerTool(tool: ModelContextTool, options: ModelContextRegisterToolOptions = {}): Promise<undefined> {
    if (!(#brand in this)) throw new TypeError('Illegal invocation');
    if (this.#inert) throw new DOMException('registerTool: not fully active', 'InvalidStateError');
    // registerPageTool synchronously validates, inserts the tool, fires
    // toolchange, and attaches the signal's unregister-on-abort listener —
    // all before this method returns, matching the spec's synchronous
    // steps. Only resolving the promise is deferred to a later task (the
    // spec's "queue a global task"), so a signal aborted synchronously
    // right after this call still rejects it: the abort's own reject (see
    // below) settles the promise before the deferred resolve can.
    registerPageTool(tool, options);
    const { signal } = options ?? {};
    return new Promise<undefined>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
      if (signal) signal.addEventListener('abort', () => finish(() => reject(signal.reason)), { once: true });
      scheduleTask(() => finish(() => resolve(undefined)));
    });
  }

  /**
   * While `promise` is pending, plus a single 10-second deadline from the
   * first outstanding hold, holds the `page_tools.sync` flush open rather
   * than letting the agent-facing tool list sync early. A later call can't
   * push that one deadline out — only the first outstanding hold starts it.
   */
  waitForToolsUntil(promise: Promise<unknown>): undefined {
    if (!(#brand in this)) throw new TypeError('Illegal invocation');
    if (arguments.length === 0) throw new TypeError('waitForToolsUntil requires a promise');
    if (this.#inert) throw new DOMException('waitForToolsUntil: not fully active', 'InvalidStateError');
    const token = {};
    pageToolSyncHoldTokens.add(token);
    if (pageToolSyncDeadlineTimer === null) {
      pageToolSyncDeadlineTimer = setTimeout(() => {
        pageToolSyncDeadlineTimer = null;
        pageToolSyncHoldTokens.clear();
        flushPageToolSync();
      }, 10_000);
    }
    const release = () => {
      // Already gone — released earlier, or cleared by the deadline above
      // — means this hold's own cohort already settled; don't touch
      // whatever's outstanding now, it belongs to a later cohort.
      if (!pageToolSyncHoldTokens.delete(token)) return;
      if (pageToolSyncHoldTokens.size === 0) {
        if (pageToolSyncDeadlineTimer !== null) {
          clearTimeout(pageToolSyncDeadlineTimer);
          pageToolSyncDeadlineTimer = null;
        }
        flushPageToolSync();
      }
    };
    Promise.resolve(promise).then(release, release);
    return undefined;
  }

  async getTools(options: ModelContextGetToolOptions = {}): Promise<Tool[]> {
    if (!(#brand in this)) throw new TypeError('Illegal invocation');
    if (this.#inert) throw new DOMException('getTools: not fully active', 'InvalidStateError');
    const fromOrigins = options?.fromOrigins;
    // No other frame is reachable from a top-frame-only polyfill, so this
    // adds nothing to the result; entries are still validated.
    if (fromOrigins !== undefined) {
      for (const value of fromOrigins) assertPotentiallyTrustworthyOrigin(value, 'getTools');
    }
    const names = Array.from(pageTools.keys()).sort();
    return names.map(name => Tool.create(pageTools.get(name)!));
  }

  // Deliberately not `async`: an async function always wraps its return
  // value, even a promise, adding its own extra microtask hop before the
  // *caller's* `.then()`/`.catch()` sees it settle. That hop is invisible
  // to most callers, but it let this method's own internal queueMicrotask
  // step (for the abort/toolcancel order below) run ahead of the caller's
  // rejection reaction instead of after it — confirmed by this file's own
  // "rejects first" test failing until this method stopped being `async`.
  // Returning the one Promise this method builds directly, with every
  // early check wrapped to produce the same kind of rejection, avoids it.
  executeTool(tool: Tool, inputObject: unknown = undefined, options: ModelContextExecuteToolOptions = {}): Promise<string> {
    try {
      if (!(#brand in this)) throw new TypeError('Illegal invocation');
      if (this.#inert) throw new DOMException('executeTool: not fully active', 'InvalidStateError');
      if (!(tool instanceof Tool)) {
        throw new TypeError('executeTool requires a Tool from getTools()');
      }
      const record = Tool.recordOf(tool);
      if (!record || pageTools.get(record.name) !== record) {
        // Not currently registered — including when it was unregistered after getTools().
        throw new DOMException('executeTool: this tool is no longer registered', 'NotFoundError');
      }
      const callerSignal = options?.signal;
      if (callerSignal?.aborted) {
        // Already aborted: reject promptly with the reason, with no extra
        // microtask ticks. execute() never runs, and toolcancel never
        // fires — the execution never started.
        throw callerSignal.reason;
      }
      const input = toExecuteInput(inputObject);
      return this.#runExecuteTool(record, input, callerSignal);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  #runExecuteTool(record: PageToolRecord, input: Record<string, unknown>, callerSignal: AbortSignal | undefined): Promise<string> {
    const controller = new AbortController();
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      // Set synchronously by onAbort, before anything else — including
      // before the deferred reject below — so the success/failure path a
      // few lines down can never win a race against an abort that already
      // happened in the same task: it only has to check this flag, not
      // guess at ordering. `finish` removes the caller's abort listener as
      // part of settling, in this same synchronous step, rather than in a
      // later `.finally()`: once this promise is settled, a caller that
      // aborts its controller right afterwards (a common cleanup pattern)
      // must find no listener left to fire, no matter how the two engines
      // this file runs on happen to order a `.then().finally()` chain
      // relative to the caller's own continuation.
      let abortRequested = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (callerSignal) callerSignal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        abortRequested = true;
        // The spec's order: reject first, then abort the callback's own
        // signal with an AbortError DOMException (not the caller's raw
        // reason — that's reserved for executeTool()'s own rejection), then
        // fire toolcancel. Deferred a whole task (not just a microtask):
        // the real WPT test (executeTool-abort.https.html) calls abort()
        // and only attaches its own `.catch()` to this method's returned
        // promise afterwards, in a later statement — if this ran
        // synchronously (or even one microtask later), the promise would
        // already be rejected by the time that `.catch()` attaches, so its
        // reaction would queue, and run, after this step's own abort/
        // toolcancel work, regardless of the order *inside* this function.
        // Deferring to a fresh task guarantees the caller's own synchronous
        // code — including attaching that `.catch()` — has already run
        // first, so the promise is still pending when this task starts,
        // and `reject()` here queues the caller's reaction before the
        // following `queueMicrotask` queues this step's own. `scheduleTask`,
        // not `setTimeout`: a real browser's own abort can arrive while the
        // tab isn't the one in front — an agent's own tool call is the
        // common case, not an edge case — and a throttled `setTimeout(…,0)`
        // would hold this rejection, the callback signal's own abort, and
        // `toolcancel` back for as long as that clamp runs.
        scheduleTask(() => {
          finish(() => reject(callerSignal!.reason));
          queueMicrotask(() => {
            controller.abort(new DOMException('The operation was aborted.', 'AbortError'));
            modelContext.dispatchEvent(new ToolCancelEvent('toolcancel', { toolName: record.name }));
          });
        });
      };
      callerSignal?.addEventListener('abort', onAbort, { once: true });

      let resultPromise: unknown;
      try {
        resultPromise = record.execute(input, { signal: controller.signal });
      } catch (e) {
        resultPromise = Promise.reject(e);
      }
      // toolactivated fires for every execution, agent calls and
      // executeTool() alike, right after invoking execute — not once it
      // settles (the spec's "invoke the execute callback" algorithm).
      dispatchToolActivated(record.name);

      Promise.resolve(resultPromise).then(
        (result) => {
          // An abort requested in the same task as this settlement must
          // still win: the deferred reject above will settle this promise
          // instead, a task later.
          if (abortRequested) return;
          let serialized: string | undefined;
          try {
            serialized = JSON.stringify(result);
          } catch (e) {
            finish(() => reject(toOperationError(e)));
            return;
          }
          if (serialized === undefined) {
            finish(() => reject(toOperationError(new Error('executeTool: the result could not be serialized'))));
            return;
          }
          finish(() => resolve(serialized as string));
        },
        (e) => {
          if (abortRequested) return;
          finish(() => reject(toOperationError(e)));
        },
      );
    });
  }

  get ontoolchange(): ToolEventHandler { return this.#ontoolchange; }
  set ontoolchange(handler: ToolEventHandler) {
    if (this.#ontoolchange) this.removeEventListener('toolchange', this.#ontoolchange as EventListener);
    this.#ontoolchange = typeof handler === 'function' ? handler : null;
    if (this.#ontoolchange) this.addEventListener('toolchange', this.#ontoolchange as EventListener);
  }

  get ontoolactivated(): ToolEventHandler { return this.#ontoolactivated; }
  set ontoolactivated(handler: ToolEventHandler) {
    if (this.#ontoolactivated) this.removeEventListener('toolactivated', this.#ontoolactivated as EventListener);
    this.#ontoolactivated = typeof handler === 'function' ? handler : null;
    if (this.#ontoolactivated) this.addEventListener('toolactivated', this.#ontoolactivated as EventListener);
  }

  get ontoolcancel(): ToolEventHandler { return this.#ontoolcancel; }
  set ontoolcancel(handler: ToolEventHandler) {
    if (this.#ontoolcancel) this.removeEventListener('toolcancel', this.#ontoolcancel as EventListener);
    this.#ontoolcancel = typeof handler === 'function' ? handler : null;
    if (this.#ontoolcancel) this.addEventListener('toolcancel', this.#ontoolcancel as EventListener);
  }
}
makeMembersEnumerable(ModelContext.prototype, [
  'registerTool', 'waitForToolsUntil', 'getTools', 'executeTool',
  'ontoolchange', 'ontoolactivated', 'ontoolcancel',
]);

constructingModelContext = true;
const modelContext = new ModelContext();
constructingModelContext = false;

/**
 * A document other than the top window's own (from `createHTMLDocument()`,
 * or otherwise not fully active) gets its own inert `ModelContext` — the
 * same object every time for that document, per the `WeakMap`.
 */
const inertModelContexts = new WeakMap<object, ModelContext>();

function createInertModelContext(): ModelContext {
  constructingModelContext = true;
  pendingModelContextInert = true;
  try {
    return new ModelContext();
  } finally {
    constructingModelContext = false;
    pendingModelContextInert = false;
  }
}

/** `document`'s own `ModelContext` for the top window's own document; a memoized inert one for any other `Document`. */
function modelContextFor(doc: object): ModelContext {
  if (doc === document) return modelContext;
  let inert = inertModelContexts.get(doc);
  if (!inert) {
    inert = createInertModelContext();
    inertModelContexts.set(doc, inert);
  }
  return inert;
}

// =============================================================================
// Register Global APIs
// =============================================================================

/**
 * Safely define a property on window.
 */
function safeDefineProperty(
  name: string,
  value: unknown,
): boolean {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(window, name);
    if (descriptor && !descriptor.configurable) {
      console.debug(`[Web Agents API] Skipping ${name} - already defined`);
      return false;
    }

    Object.defineProperty(window, name, {
      value,
      writable: false,
      configurable: true,
      enumerable: true,
    });
    return true;
  } catch (error) {
    console.debug(`[Web Agents API] Could not define window.${name}:`, error);
    return false;
  }
}

/**
 * Defines a WebIDL interface object on window: writable, configurable and
 * non-enumerable (unlike `safeDefineProperty`'s shape above, used for
 * LanguageModel/agent, which aren't interface objects in that sense).
 */
function defineInterfaceGlobal(name: string, value: unknown): void {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(window, name);
    if (descriptor && !descriptor.configurable) {
      console.debug(`[Web Agents API] Skipping ${name} - already defined`);
      return;
    }
    Object.defineProperty(window, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch (error) {
    console.debug(`[Web Agents API] Could not define window.${name}:`, error);
  }
}

try {
  // Chrome only: native-lm-override.ts, a MAIN-world marker script,
  // registered immediately before this one in the same
  // scripting.registerContentScripts call (chrome-injection.ts), sets
  // this property on `window` when the person's chosen backend means
  // Harbor's own globals — LanguageModel, and, the same way below,
  // Summarizer/Writer/Rewriter/Proofreader/Translator/LanguageDetector —
  // should replace Chrome's native ones on this page. Read it and delete it as the very first
  // thing this registration block does, before anything else below can
  // run: both scripts run at document_start, strictly before any page
  // script gets a turn, so this never survives long enough for a page to
  // observe it or set the same name itself ahead of time. Firefox and
  // Safari never run that marker script, so this is always false there.
  let overrideNativeLanguageModel = false;
  try {
    const marker = window as unknown as Record<string, unknown>;
    overrideNativeLanguageModel = marker.__harborChromeNativeLMOverride === true;
    delete marker.__harborChromeNativeLMOverride;
  } catch (error) {
    console.debug('[Web Agents API] Could not read the Chrome override marker:', error);
  }

  // A native LanguageModel (a browser's own Prompt API implementation)
  // already present means Harbor leaves it alone — unless the person's
  // chosen backend overrides it (the marker above), in which case
  // Harbor's own LanguageModel replaces it instead. Otherwise
  // LanguageModel is always registered — a turned-off Text Generation
  // flag no longer hides it; availability()/create() report it
  // unavailable instead (handlers/language-model-handlers.ts).
  const existingLanguageModel = (window as { LanguageModel?: unknown }).LanguageModel;
  const languageModelDetected = existingLanguageModel !== undefined && existingLanguageModel !== null;
  languageModelAlreadyDetected = languageModelDetected;

  if (!languageModelDetected) {
    safeDefineProperty('LanguageModel', LanguageModelImpl);
  } else if (overrideNativeLanguageModel) {
    // safeDefineProperty itself already handles a non-configurable
    // native property gracefully: it checks the existing descriptor and
    // skips with a debug log rather than throwing, so a browser that
    // doesn't allow this redefine just keeps its own native
    // LanguageModel instead of this one.
    if (safeDefineProperty('LanguageModel', LanguageModelImpl)) {
      console.debug("[Web Agents API] Replaced the native LanguageModel with Harbor's, per the chosen backend.");
    } else {
      console.warn('[Web Agents API] Could not replace the native LanguageModel (its property is not configurable); leaving the native one in place.');
    }
  } else {
    console.debug('[Web Agents API] A LanguageModel already exists, not overridden.');
  }

  // Summarizer/Writer/Rewriter/Proofreader/Translator/LanguageDetector
  // follow the exact same rule as LanguageModel just above, reusing the same marker (it's generic —
  // "override: yes" — not specific to LanguageModel) and the same
  // non-configurable-property fallback inside safeDefineProperty: a native
  // implementation already present is left alone, unless the person's
  // chosen backend means Harbor's own should run instead.
  for (const [globalName, ctor] of [
    ['Summarizer', SummarizerImpl],
    ['Writer', WriterImpl],
    ['Rewriter', RewriterImpl],
    ['Proofreader', ProofreaderImpl],
    ['Translator', TranslatorImpl],
    ['LanguageDetector', LanguageDetectorImpl],
  ] as const) {
    const existing = (window as unknown as Record<string, unknown>)[globalName];
    if (existing === undefined || existing === null) {
      safeDefineProperty(globalName, ctor);
    } else if (overrideNativeLanguageModel) {
      if (safeDefineProperty(globalName, ctor)) {
        console.debug(`[Web Agents API] Replaced the native ${globalName} with Harbor's, per the chosen backend.`);
      } else {
        console.warn(`[Web Agents API] Could not replace the native ${globalName} (its property is not configurable); leaving the native one in place.`);
      }
    } else {
      console.debug(`[Web Agents API] A ${globalName} already exists, not overridden.`);
    }
  }

  // Register window.agent
  const existingAgent = (window as { agent?: unknown }).agent;
  if (existingAgent === undefined) {
    safeDefineProperty('agent', agentApi);
  }

  // Register document.modelContext as a [SameObject] accessor on
  // Document.prototype — the WebIDL way an attribute reaches every
  // Document, not an own property of this one. The getter returns the one
  // real `modelContext` for the top window's own document, and a memoized
  // inert one (modelContextFor) for any other Document in this realm (for
  // example document.implementation.createHTMLDocument()) — so this is no
  // more overridable by the page than the own, non-configurable property
  // it replaces: a page still can't set `document.modelContext` by plain
  // assignment (there's no setter), and this never reaches another frame
  // or origin.
  try {
    if (!Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext')) {
      // Real `get modelContext()` accessor syntax, not a `get:` data
      // property holding a function value — only the former gives the
      // getter function itself the WebIDL-required name ("get
      // modelContext"); the latter's name would just be "get", the object
      // literal's own property key.
      const { get } = Object.getOwnPropertyDescriptor({
        get modelContext(): ModelContext {
          // The brand check every WebIDL attribute getter needs: calling
          // this with a `this` that isn't a real Document (for example
          // `Document.prototype.modelContext`, read directly) must throw.
          if (!(this instanceof Document)) throw new TypeError('Illegal invocation');
          return modelContextFor(this);
        },
      }, 'modelContext')!;
      Object.defineProperty(Document.prototype, 'modelContext', {
        get,
        enumerable: true,
        configurable: true,
      });
    }
  } catch (e) {
    console.debug('[Web Agents API] Could not define Document.prototype.modelContext:', e);
  }

  // Register the WebMCP draft's global constructors — ModelContext itself,
  // so a page can check `document.modelContext instanceof ModelContext`,
  // Tool (`tool instanceof Tool`), and ToolActivatedEvent / ToolCancelEvent
  // (for ontoolactivated / ontoolcancel listeners a page adds itself).
  // Defined writable, configurable and non-enumerable, like a real WebIDL interface object —
  // safeDefineProperty's attributes (used for LanguageModel/agent above)
  // don't match that shape.
  defineInterfaceGlobal('ModelContext', ModelContext);
  defineInterfaceGlobal('Tool', Tool);
  defineInterfaceGlobal('ToolActivatedEvent', ToolActivatedEvent);
  defineInterfaceGlobal('ToolCancelEvent', ToolCancelEvent);

  // No agent-ready dispatch here: at this point the real flags haven't
  // arrived yet (this registration block is synchronous, at
  // document_start), so firing now would carry only the module-load
  // defaults above, not the person's real settings. maybeFireFirstAgentReady
  // fires it once both that and parsing are done.

  console.debug('[Web Agents API] Registered with features:', liveFlags);
} catch (error) {
  console.warn('[Web Agents API] Failed to register API', error);
}
