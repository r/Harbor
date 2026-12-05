/**
 * Harbor Page API - Background wiring
 *
 * Serves LanguageModel / window.agent / document.modelContext requests from the
 * page-api content script, in-process: llm.*, mcp.*, session.*,
 * permissions.* and system.* calls go through harbor-core.ts to Harbor's own
 * extension-api router, so gatePageCall/requireAction run exactly as they do
 * for a call forwarded from the (now retired) Web Agents API extension.
 *
 * The page's origin always comes from the connecting port's `sender` (its
 * URL in Firefox, its `origin` in Chrome) — never from the message, which a
 * page or a compromised content script could otherwise forge.
 */
import {
  harborRequest,
  harborStreamRequest,
  onHarborSessionEnded,
  forgetSiteServersInTab,
  forgetSiteServersOnNavigation,
  syncPageTools,
  resolvePageToolResult,
  forgetPageToolsForConnection,
  forgetPageToolsInTab,
  pageToolsForAgent,
  siteToolsForAgent,
  describedBySite,
} from './harbor-core';
import { policyRefusalCode } from './policy-refusal';
import { featureRefusal, getFeatureFlags } from './policy/feature-flags';
import { type AgentBackend } from './agent-backend';
import { selectAgentBackend } from './agent-backend-selection';
import { AcpAgentBackend, combineAbortSignals } from './acp-backend';
import { acpBackendChangeSignal, invalidateAcpBackendGeneration } from './acp-backend-generation';
import { AGENT_BACKEND_STORAGE_KEY } from './agent-backend-setting';
import {
  isAcpTextSession,
  promptStreamingAcpTextSession,
  cleanupAcpTextSessionsForTab,
  destroyAcpTextSession,
  destroyAllAcpTextSessions,
} from './acp-text-session';
import type { TransportStreamEvent } from './types';

import {
  routeMessage,
  type RequestContext,
  // Permission utilities
  hasPermission,
  getPermissions,
  // AI utilities
  resolveTextSession,
  recordExplicitPrompt,
  forgetTextSession,
  endModelSessionsForBackendSwitch,
  endExplicitTextSession,
  // LanguageModel utilities
  preparePrompt,
  recordTurn,
  failsJsonCheck,
  fullContentFor,
  forgetLanguageModelSession,
  endLanguageModelSessionsForBackendSwitch,
  SAMPLING_MODE_TEMPERATURE,
  messagesToAcpInput,
  // Writing-assistance utilities
  prepareWritingAssistanceRun,
  forgetWritingAssistanceInstance,
  endWritingAssistanceInstancesForBackendSwitch,
  WRITING_ASSISTANCE_TEMPERATURE,
  // Tab utilities
  restoreSpawnedTabs,
  handleTabRemoved,
  getAllSpawnedTabs,
} from './handlers';
import { browserAPI } from '../browser-compat';
import { withMcpToolHints, withToolHints } from './tool-hints';
import { toolId } from './tool-id';

const PORT_NAME = 'harbor-page-api';

function log(...args: unknown[]): void {
  console.log('[Harbor PageAPI]', ...args);
}

/**
 * The page's origin, derived from the connecting port's sender — never from
 * the message a page sent, which could claim to be any origin.
 */
function originFromSender(sender: chrome.runtime.Port['sender']): string {
  const raw = sender?.url ?? (sender as unknown as { origin?: string } | undefined)?.origin;
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

// =============================================================================
// Streaming Handlers (kept here for port access)
// =============================================================================

async function handleSessionPromptStreaming(
  ctx: RequestContext,
  sendEvent: (event: TransportStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const { sessionId, input } = ctx.payload as { sessionId: string; input: string };

  const resolved = await resolveTextSession(sessionId, ctx.origin, ctx.tabId);
  if (!('session' in resolved)) {
    sendEvent({ id: ctx.id, event: { type: 'error', error: { code: resolved.code, message: resolved.message } }, done: true });
    return;
  }
  const { session } = resolved;

  if (isAcpTextSession(sessionId)) {
    try {
      // `signal` aborts when the page breaks its for-await loop
      // (injected.ts's createStreamIterable.return(), relayed as
      // {type:'abort', id} on the port) or the port disconnects — either
      // way this turn gets `session/cancel`, not left running.
      const result = await promptStreamingAcpTextSession(sessionId, input, (chunk) => {
        sendEvent({ id: ctx.id, event: { type: 'token', token: chunk } });
      }, signal);
      if (result.ok) {
        // Counts as the session's activity, as a prompt on the built-in model does.
        recordExplicitPrompt(session, input, result.text);
        sendEvent({ id: ctx.id, event: { type: 'done' }, done: true });
      } else {
        sendEvent({ id: ctx.id, event: result.error, done: true });
      }
    } catch (e) {
      sendEvent({
        id: ctx.id,
        event: { type: 'error', error: { code: 'ERR_AGENT_FAILED', message: e instanceof Error ? e.message : 'Agent run failed' } },
        done: true,
      });
    }
    return;
  }

  try {
    session.history.push({ role: 'user', content: input });

    const messages: Array<{ role: string; content: string }> = [];
    if (session.options.systemPrompt) {
      messages.push({ role: 'system', content: session.options.systemPrompt as string });
    }
    messages.push(...session.history);

    const { stream } = harborStreamRequest('llm.chatStream', {
      origin: ctx.origin,
      tabId: ctx.tabId,
      messages,
      model: session.options.model,
      temperature: session.options.temperature,
    }, ctx.id, signal, session.labelFlow);

    let fullContent = '';

    for await (const event of stream) {
      if (event.type === 'token' && event.token) {
        fullContent += event.token;
        sendEvent({ id: ctx.id, event: { type: 'token', token: event.token } });
      } else if (event.type === 'done') {
        session.history.push({ role: 'assistant', content: fullContent });
        recordExplicitPrompt(session, input, fullContent);
        sendEvent({ id: ctx.id, event: { type: 'done' }, done: true });
        break;
      } else if (event.type === 'error') {
        sendEvent({
          id: ctx.id,
          event: {
            type: 'error',
            error: { code: policyRefusalCode(event.error) ?? 'ERR_MODEL_FAILED', message: event.error?.message || 'Stream error' },
          },
          done: true,
        });
        break;
      }
    }
  } catch (e) {
    sendEvent({
      id: ctx.id,
      event: { type: 'error', error: { code: policyRefusalCode(e) ?? 'ERR_MODEL_FAILED', message: e instanceof Error ? e.message : 'Streaming failed' } },
      done: true,
    });
  }
}

/**
 * `LanguageModel`'s `promptStreaming()` — kept here, not
 * language-model-handlers.ts, for the same reason `handleSessionPromptStreaming`
 * is: it needs the page's port to deliver tokens. `preparePrompt` does the
 * shared lookup, permission re-check and `responseConstraint` folding that
 * `handleLanguageModelPrompt` also uses.
 */
async function handleLanguageModelPromptStreaming(
  ctx: RequestContext,
  sendEvent: (event: TransportStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  // Bypasses routeMessage (it's streaming), so — unlike languageModel.create/
  // prompt/append/clone/destroy, which routeMessage gates generically by
  // prefix (policy/feature-flag-set.ts) — this checks Text Generation itself,
  // the same way handleAgentRun checks toolCalling for agent.run.
  const refusal = featureRefusal(ctx.type, await getFeatureFlags());
  if (refusal) {
    sendEvent({ id: ctx.id, event: { type: 'error', error: refusal }, done: true });
    return;
  }

  const prepared = await preparePrompt(ctx);
  if (!('session' in prepared)) {
    sendEvent({ id: ctx.id, event: { type: 'error', error: { code: prepared.code, message: prepared.message } }, done: true });
    return;
  }
  const { sessionId, input, generationMessages, acpInput, checkJson, session } = prepared;

  if (isAcpTextSession(sessionId)) {
    try {
      const result = await promptStreamingAcpTextSession(sessionId, messagesToAcpInput(acpInput), (chunk) => {
        sendEvent({ id: ctx.id, event: { type: 'token', token: chunk } });
      }, signal);
      if (result.ok) {
        if (!checkJson || !failsJsonCheck(fullContentFor(input, result.text))) recordTurn(session, input, result.text);
        sendEvent({ id: ctx.id, event: { type: 'done' }, done: true });
      } else {
        sendEvent({ id: ctx.id, event: result.error, done: true });
      }
    } catch (e) {
      sendEvent({
        id: ctx.id,
        event: { type: 'error', error: { code: 'ERR_AGENT_FAILED', message: e instanceof Error ? e.message : 'Agent run failed' } },
        done: true,
      });
    }
    return;
  }

  try {
    const { stream } = harborStreamRequest('llm.chatStream', {
      origin: ctx.origin,
      tabId: ctx.tabId,
      messages: generationMessages,
      temperature: SAMPLING_MODE_TEMPERATURE[session.samplingMode],
    }, ctx.id, signal, session.labelFlow);

    let fullContent = '';
    for await (const event of stream) {
      if (event.type === 'token' && event.token) {
        fullContent += event.token;
        sendEvent({ id: ctx.id, event: { type: 'token', token: event.token } });
      } else if (event.type === 'done') {
        if (!checkJson || !failsJsonCheck(fullContentFor(input, fullContent))) recordTurn(session, input, fullContent);
        sendEvent({ id: ctx.id, event: { type: 'done' }, done: true });
        break;
      } else if (event.type === 'error') {
        sendEvent({
          id: ctx.id,
          event: { type: 'error', error: { code: policyRefusalCode(event.error) ?? 'ERR_MODEL_FAILED', message: event.error?.message || 'Stream error' } },
          done: true,
        });
        break;
      }
    }
  } catch (e) {
    sendEvent({
      id: ctx.id,
      event: { type: 'error', error: { code: policyRefusalCode(e) ?? 'ERR_MODEL_FAILED', message: e instanceof Error ? e.message : 'Streaming failed' } },
      done: true,
    });
  }
}

/**
 * `Summarizer`/`Writer`/`Rewriter`'s `summarizeStreaming()`/
 * `writeStreaming()`/`rewriteStreaming()` — kept here, not
 * writing-assistance-handlers.ts, for the same reason
 * `handleLanguageModelPromptStreaming` is: it needs the page's port to
 * deliver tokens. `prepareWritingAssistanceRun` does the shared lookup,
 * permission re-check and user-message building both this and
 * `handleWritingAssistanceRun` use. Proofreader has no streaming call in
 * the spec; a page calling this transport type directly for it (bypassing
 * injected.ts, which never exposes one) is refused.
 */
async function handleWritingAssistanceRunStreaming(
  ctx: RequestContext,
  sendEvent: (event: TransportStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  // Bypasses routeMessage (it's streaming), so this checks Text Generation
  // itself, the same way handleLanguageModelPromptStreaming does.
  const refusal = featureRefusal(ctx.type, await getFeatureFlags());
  if (refusal) {
    sendEvent({ id: ctx.id, event: { type: 'error', error: refusal }, done: true });
    return;
  }

  const prepared = await prepareWritingAssistanceRun(ctx);
  if ('shortCircuitOutput' in prepared) {
    // Translator's translate() short-circuits (an identity arc or
    // empty/whitespace input) to a string. LanguageDetector's own
    // short circuit (empty input) produces an array instead — but
    // LanguageDetector has no streaming call at all (injected.ts never
    // exposes one), so a direct call like that is refused the same way
    // the api === 'languageDetector' check below refuses every other
    // LanguageDetector streaming attempt, rather than ever treating an
    // array as a streamable token.
    if (typeof prepared.shortCircuitOutput !== 'string') {
      sendEvent({ id: ctx.id, event: { type: 'error', error: { code: 'ERR_NOT_SUPPORTED', message: 'LanguageDetector has no streaming call' } }, done: true });
      return;
    }
    // An empty-input translate() short-circuits to '' — skip the token
    // event for it, not just send one with an empty string: injected.ts's
    // own stream relay (waRunStreaming's pull()) treats a falsy token the
    // same as no token at all, neither enqueueing nor closing. Confirmed
    // with a standalone ReadableStream repro (coordinator review,
    // 2026-12-04 — F3): a pull() that returns without enqueueing or
    // closing is never called again on its own — one outstanding
    // reader.read() and no further read() calls, "pull call 1" only, even
    // 200ms later. Zero chunks concatenate to the same '' a single empty
    // chunk would, without relying on pull() ever running a second time.
    if (prepared.shortCircuitOutput !== '') {
      sendEvent({ id: ctx.id, event: { type: 'token', token: prepared.shortCircuitOutput } });
    }
    sendEvent({ id: ctx.id, event: { type: 'done' }, done: true });
    return;
  }
  if (!('instance' in prepared)) {
    sendEvent({ id: ctx.id, event: { type: 'error', error: { code: prepared.code, message: prepared.message } }, done: true });
    return;
  }
  const { api, instance, userMessage } = prepared;
  if (api === 'proofreader') {
    sendEvent({ id: ctx.id, event: { type: 'error', error: { code: 'ERR_NOT_SUPPORTED', message: 'Proofreader has no streaming call' } }, done: true });
    return;
  }
  if (api === 'languageDetector') {
    sendEvent({ id: ctx.id, event: { type: 'error', error: { code: 'ERR_NOT_SUPPORTED', message: 'LanguageDetector has no streaming call' } }, done: true });
    return;
  }

  if (isAcpTextSession(instance.id)) {
    try {
      const result = await promptStreamingAcpTextSession(instance.id, userMessage, (chunk) => {
        sendEvent({ id: ctx.id, event: { type: 'token', token: chunk } });
      }, signal);
      if (result.ok) {
        sendEvent({ id: ctx.id, event: { type: 'done' }, done: true });
      } else {
        sendEvent({ id: ctx.id, event: result.error, done: true });
      }
    } catch (e) {
      sendEvent({
        id: ctx.id,
        event: { type: 'error', error: { code: 'ERR_AGENT_FAILED', message: e instanceof Error ? e.message : 'Agent run failed' } },
        done: true,
      });
    }
    return;
  }

  try {
    const { stream } = harborStreamRequest('llm.chatStream', {
      origin: ctx.origin,
      tabId: ctx.tabId,
      messages: [
        { role: 'system', content: instance.systemPrompt },
        { role: 'user', content: userMessage },
      ],
      temperature: WRITING_ASSISTANCE_TEMPERATURE,
    }, ctx.id, signal, instance.labelFlow);

    for await (const event of stream) {
      if (event.type === 'token' && event.token) {
        sendEvent({ id: ctx.id, event: { type: 'token', token: event.token } });
      } else if (event.type === 'done') {
        sendEvent({ id: ctx.id, event: { type: 'done' }, done: true });
        break;
      } else if (event.type === 'error') {
        sendEvent({
          id: ctx.id,
          event: { type: 'error', error: { code: policyRefusalCode(event.error) ?? 'ERR_MODEL_FAILED', message: event.error?.message || 'Stream error' } },
          done: true,
        });
        break;
      }
    }
  } catch (e) {
    sendEvent({
      id: ctx.id,
      event: { type: 'error', error: { code: policyRefusalCode(e) ?? 'ERR_MODEL_FAILED', message: e instanceof Error ? e.message : 'Streaming failed' } },
      done: true,
    });
  }
}

async function handleAgentRun(
  ctx: RequestContext,
  sendEvent: (event: TransportStreamEvent) => void,
  signal: AbortSignal,
  backendOverride?: AgentBackend,
): Promise<void> {
  const { task, maxToolCalls = 5, systemPrompt } = ctx.payload as {
    task: string;
    maxToolCalls?: number;
    systemPrompt?: string;
  };

  log('agent.run starting:', { taskLength: task?.length ?? 0, maxToolCalls, origin: ctx.origin });

  // Enforce the setting at the receiver: a page can send transport messages
  // directly, without going through the injected API's disabled wrapper.
  // This, the grant checks below and delivering events to the page
  // apply to every backend, so they stay here rather
  // than in the backend itself.
  const refusal = featureRefusal(ctx.type, await getFeatureFlags());
  if (refusal) {
    sendEvent({ id: ctx.id, event: { type: 'error', error: refusal }, done: true });
    return;
  }

  for (const scope of ['model:prompt', 'model:tools'] as const) {
    if (!await hasPermission(ctx.origin, scope, ctx.tabId)) {
      sendEvent({
        id: ctx.id,
        event: { type: 'error', error: { code: 'ERR_PERMISSION_DENIED', message: `Permission ${scope} required` } },
        done: true,
      });
      return;
    }
  }

  try {
    // Captured *before* reading the backend selection, not after — a
    // switch landing in the gap while `selectAgentBackend()`'s own storage
    // read is still in flight invalidates the generation this signal
    // belongs to, same as one landing any time later. Capturing it after
    // the read instead would miss exactly that race: `backend` could
    // still resolve to the (now stale) agent that switch just replaced,
    // paired with a *new*, not-yet-aborted generation's signal, so the run
    // would never be told the agent it just picked is already gone.
    const backendChangeSignal = acpBackendChangeSignal();
    const backend = backendOverride ?? await selectAgentBackend();
    // Only the built-in loop uses Harbor’s installed tools. ACP uses its own.
    let tools: Array<{ serverId: string; name: string; description?: string; inputSchema?: unknown; generation?: number }> = [];

    if (!(backend instanceof AcpAgentBackend) && await hasPermission(ctx.origin, 'mcp:tools.list', ctx.tabId)) {
      const toolsResult = await harborRequest<{ tools: typeof tools }>('mcp.listTools', {
        origin: ctx.origin,
        tabId: ctx.tabId,
      }, { signal });
      // The site's own servers are offered separately below, under the
      // same gate as its page tools, so they're left out here.
      tools = (toolsResult.tools || []).filter(t => !t.serverId.startsWith('site:'));

      // Offer only the tools the site was granted, each named `serverId/name`.
      // No allowlist means no tools.
      const allowed = new Set((await getPermissions(ctx.origin, ctx.tabId)).allowedTools);
      tools = tools.filter(t => allowed.has(toolId(t.serverId, t.name)));
    }

    // The calling page's own tools (document.modelContext). They need no
    // grant of their own: the grant that started this run covers them, and
    // pageToolsForAgent policy-checks and audits the listing. The person's
    // own ACP agent gets them through the bridge instead.
    if (!(backend instanceof AcpAgentBackend)) {
      // The site's own registered MCP server tools, under the same gate as
      // its page tools: no grant or allowlist, a policy check per server.
      // The model's tool format has no field for the server's MCP hints, so
      // they're stated in the description, as the site's claims.
      for (const t of await siteToolsForAgent(ctx.origin, ctx.tabId)) {
        tools.push({ serverId: t.serverId, name: t.name, description: withMcpToolHints(describedBySite(ctx.origin, t.description), t.annotations), inputSchema: t.inputSchema });
      }
      const pageTools = await pageToolsForAgent(ctx.origin, ctx.tabId);
      if (pageTools) {
        for (const t of pageTools.tools) {
          // The model's tool format has no field for the page's annotation
          // hints, so they're stated in the description, as the site's claims.
          tools.push({ serverId: pageTools.serverId, name: t.name, description: withToolHints(describedBySite(ctx.origin, t.description), t.annotations), inputSchema: t.inputSchema, generation: pageTools.generation });
        }
      }
    }

    // Tool discovery can wait on policy consent. If the person switched
    // backends meanwhile, don't start the previously selected backend.
    if (backendChangeSignal.aborted) throw new Error('The agent was changed.');

    // An ACP-backed run also ends if the person switches
    // `harbor_agent_backend` while it's still going on the old agent — not
    // just on the page's own abort/tab-close — by combining in the shared
    // generation signal (acp-backend-generation.ts), which a storage
    // change below aborts. The built-in backend doesn't need this: there's
    // no "old agent" for it to keep running on.
    const runSignal = backend instanceof AcpAgentBackend
      ? combineAbortSignals([signal, backendChangeSignal])
      : signal;
    await backend.run(
      { origin: ctx.origin, tabId: ctx.tabId, task, systemPrompt, maxToolCalls, tools },
      (event) => sendEvent({ id: ctx.id, event, done: event.type === 'done' || event.type === 'error' }),
      runSignal,
    );
  } catch (e) {
    sendEvent({
      id: ctx.id,
      event: { type: 'error', error: { code: policyRefusalCode(e) ?? 'ERR_AGENT_FAILED', message: e instanceof Error ? e.message : 'Agent run failed' } },
      done: true,
    });
  }
}

// =============================================================================
// Initialization
// =============================================================================

let initialized = false;

/**
 * Wire up the page API's background listeners. Called once from Harbor's
 * main background.ts entry point, alongside initializeExtensionApi() and
 * initializeRouter().
 */
export function initializePageApi(): void {
  if (initialized) return;
  initialized = true;

  log('Initializing...');

  // Restore tracked spawned tabs from storage.
  restoreSpawnedTabs();

  // Switching `harbor_agent_backend` ends work still running on the old
  // agent, not just changes what the *next* call uses: every live
  // LanguageModel session and agent.sessions session is ended, whether it
  // ran on an agent or on Harbor's built-in model (a later prompt on one
  // gets the same "session not found" a destroy always produces), and
  // every in-flight ACP agent.run is cancelled with ERR_AGENT_FAILED /
  // "The agent was changed." (acp-backend-generation.ts, combined into
  // each such run's signal above). `storage.onChanged` fires for *any*
  // write to the key, including one that re-selects the same agent, or
  // clears back to the built-in model — all treated the same way, since
  // there's no cheap way to tell "really changed" from "written again"
  // apart, and erring toward ending old work is the safe side.
  // Guarded like policy/store.ts's own storage.onChanged listener: some
  // test harnesses (and, in principle, a browser target) stub a `chrome`
  // with no `storage.onChanged` at all.
  if (browserAPI.storage?.onChanged) {
    browserAPI.storage.onChanged.addListener((changes: Record<string, unknown>, area: string) => {
      if (area !== 'local' || !(AGENT_BACKEND_STORAGE_KEY in changes)) return;
      invalidateAcpBackendGeneration();
      endModelSessionsForBackendSwitch();
      endLanguageModelSessionsForBackendSwitch();
      endWritingAssistanceInstancesForBackendSwitch();
      void destroyAllAcpTextSessions(forgetEveryTextSessionKind);
    });
  }

  // An agent.sessions session Harbor ends on its own (expired, or dropped
  // for inactivity) ends the agent process behind it too, so it stops
  // holding one of the site's agent slots.
  onHarborSessionEnded((sessionId, origin) => {
    void endExplicitTextSession(sessionId, origin);
  });

  // A page that went into the back/forward cache keeps its sessions on the
  // person's own agent, so they work again if it comes back. Each cached
  // page is held on its own, under a token only its content script knows:
  // its sessions end 30 minutes after it left (Firefox keeps a cached page
  // that long at most), when its tab closes, or sooner if its site needs
  // the agent slot for a new session. Back, the page takes them up again.
  const CACHED_PAGE_SESSION_MS = 30 * 60_000;
  // The page calls that can open a session on the person's own agent.
  const OPENS_AGENT_SESSION = new Set(['languageModel.create', 'agent.sessions.create', 'writingAssistance.create']);
  const cachedPages = new Map<string, {
    tabId: number;
    origin: string;
    sessions: Set<string>;
    timer: ReturnType<typeof setTimeout>;
  }>();
  // ACP-backed sessions share one id space across agent.sessions
  // (ai-handlers.ts), LanguageModel (language-model-handlers.ts) and the
  // writing-assistance instances (writing-assistance-handlers.ts); a
  // cleanup path that only knows the id must forget it from all three
  // maps, not just the one that happens to own it.
  const forgetEveryTextSessionKind = (sessionId: string) => {
    forgetTextSession(sessionId);
    forgetLanguageModelSession(sessionId);
    forgetWritingAssistanceInstance(sessionId);
  };
  const endSessions = async (sessionIds: Iterable<string>) => {
    await Promise.all([...sessionIds].map(async (sessionId) => {
      forgetEveryTextSessionKind(sessionId);
      await destroyAcpTextSession(sessionId).catch(() => { /* best-effort */ });
    }));
  };
  const endCachedPage = async (token: string) => {
    const page = cachedPages.get(token);
    if (!page) return;
    cachedPages.delete(token);
    clearTimeout(page.timer);
    await endSessions(page.sessions);
  };
  /** The site's oldest cached page, whose sessions go first when the site needs a slot. */
  const oldestCachedPageOf = (origin: string) => [...cachedPages.entries()].find(([, page]) => page.origin === origin)?.[0];

  // Clean up spawned tabs when they are closed.
  browserAPI.tabs.onRemoved.addListener(async (tabId: number) => {
    // The page's own tools (document.modelContext) go with the tab.
    forgetPageToolsInTab(tabId);
    const wasTracked = Object.values(getAllSpawnedTabs()).some(tabs => tabs.includes(tabId));

    if (wasTracked) {
      try {
        await browserAPI.tabs.get(tabId);
        // Tab still exists - spurious event
        return;
      } catch {
        // Tab is truly gone
      }
    }

    handleTabRemoved(tabId);
    // Its cached pages go with it (their sessions end with the tab's, below).
    for (const [token, page] of [...cachedPages]) {
      if (page.tabId !== tabId) continue;
      clearTimeout(page.timer);
      cachedPages.delete(token);
    }
    // Cancels any turn in progress and kills the agent process for every
    // ACP-backed LanguageModel (or agent.sessions) session this tab opened
    // — a no-op when it opened none.
    await cleanupAcpTextSessionsForTab(tabId, forgetEveryTextSessionKind);
    // Disconnects and forgets every MCP server this tab's page registered
    // (window.agent.mcp.register) — a no-op when it registered none.
    forgetSiteServersInTab(tabId);
  });

  // A tab's registered MCP servers belong to the page that registered
  // them; once that tab's URL no longer shares that page's origin (a real
  // navigation, not a same-document hash/pushState change), they're
  // dropped too — tabs.onRemoved above is the backstop for the tab closing
  // outright.
  browserAPI.tabs.onUpdated?.addListener((tabId: number, changeInfo: { url?: string }) => {
    if (!changeInfo.url) return;
    forgetSiteServersOnNavigation(tabId, changeInfo.url);
  });

  // Port connection handler: the page-facing transport.
  // Each page connection is numbered, since a reloaded page's old
  // connection can close after the new one opens; page tools key off it.
  let pageConnections = 0;

  browserAPI.runtime.onConnect.addListener((port: chrome.runtime.Port) => {
    if (port.name !== PORT_NAME) return;

    const origin = originFromSender(port.sender);
    const tabId = port.sender?.tab?.id;
    // Which page connection this is, in its tab (see the disconnect below).
    const connection = ++pageConnections;
    const cookieStoreId = (port.sender?.tab as (chrome.tabs.Tab & { cookieStoreId?: string }) | undefined)?.cookieStoreId;

    // One AbortController per in-flight request on this port, keyed by
    // request id — not just agent.run/session.promptStreaming: a page's own
    // client-side request timeout (injected.ts) now also posts
    // {type:'abort', id} for languageModel.create/languageModel.prompt and
    // session.prompt, on the ACP backend, so the agent starting or a turn running doesn't
    // outlive a page that's already given up waiting. The content script
    // also posts {type:'abort', id} when the page breaks a streaming
    // for-await loop (injected.ts's createStreamIterable.return()); the
    // port disconnecting (tab closed or navigated) aborts every request
    // still in flight on it.
    const runControllers = new Map<string, AbortController>();
    // The content script says the page is going into the back/forward cache
    // just before it closes this port, with the token that names the page.
    let cacheToken: string | undefined;
    // The sessions on the person's own agent this page has open: they end
    // when it leaves, or wait for it while it's cached.
    const ownSessions = new Set<string>();

    port.onMessage.addListener(async (message: { id: string; type: string; payload: unknown }) => {
      // The page's own tools (document.modelContext): its descriptor list,
      // and its answers to calls. Handled here, not routed, because both are
      // tied to this port: it lives exactly as long as the page's document.
      // Only the top frame runs the page API (manifest.json's all_frames:
      // false); a subframe's sync is ignored all the same.
      if (message?.type === 'page_tools.result') {
        if (tabId !== undefined) resolvePageToolResult(tabId, connection, message);
        return;
      }
      if (message?.type === 'page_tools.sync') {
        const isTopFrame = (port.sender?.frameId ?? 0) === 0;
        const accepted = tabId !== undefined && isTopFrame
          && syncPageTools({ tabId, origin, connection, port }, message.payload);
        try {
          port.postMessage(accepted || !isTopFrame
            ? { id: message.id, ok: true, result: { accepted } }
            : { id: message.id, ok: false, error: { code: 'ERR_INVALID_REQUEST', message: 'Invalid page tool list' } });
        } catch { /* Port disconnected */ }
        return;
      }

      if (message?.type === 'page_hidden') {
        const token = (message as { token?: unknown }).token;
        if (typeof token === 'string' && token) cacheToken = token;
        return;
      }
      if (message?.type === 'page_shown') {
        // Back from the cache: this page takes up its own sessions again.
        const token = (message as { token?: unknown }).token;
        const page = typeof token === 'string' ? cachedPages.get(token) : undefined;
        if (page && page.tabId === tabId && page.origin === origin) {
          cachedPages.delete(token as string);
          clearTimeout(page.timer);
          for (const sessionId of page.sessions) ownSessions.add(sessionId);
        }
        return;
      }

      if (message?.type === 'abort') {
        // The id crosses the page/extension boundary, so it's validated
        // here rather than trusted as the declared type.
        if (typeof message.id !== 'string') return;
        runControllers.get(message.id)?.abort();
        return;
      }

      const controller = new AbortController();
      runControllers.set(message.id, controller);

      const ctx: RequestContext = {
        id: message.id,
        type: message.type,
        payload: message.payload,
        // The origin always comes from the port's sender, established once
        // when the port connected — never from a per-message field, which a
        // page (or a compromised content script) could otherwise forge.
        origin,
        tabId,
        cookieStoreId,
        signal: controller.signal,
      };

      try {
        if (ctx.type === 'session.promptStreaming') {
          const sendEvent = (event: TransportStreamEvent) => {
            try { port.postMessage(event); } catch { /* Port disconnected */ }
          };
          await handleSessionPromptStreaming(ctx, sendEvent, controller.signal);
          return;
        }

        if (ctx.type === 'languageModel.promptStreaming') {
          const sendEvent = (event: TransportStreamEvent) => {
            try { port.postMessage(event); } catch { /* Port disconnected */ }
          };
          await handleLanguageModelPromptStreaming(ctx, sendEvent, controller.signal);
          return;
        }

        if (ctx.type === 'writingAssistance.runStreaming') {
          const sendEvent = (event: TransportStreamEvent) => {
            try { port.postMessage(event); } catch { /* Port disconnected */ }
          };
          await handleWritingAssistanceRunStreaming(ctx, sendEvent, controller.signal);
          return;
        }

        if (ctx.type === 'agent.run') {
          const sendEvent = (event: TransportStreamEvent) => {
            try { port.postMessage(event); } catch { /* Port disconnected */ }
          };
          await handleAgentRun(ctx, sendEvent, controller.signal);
          return;
        }

        let response = await routeMessage(ctx);
        if (OPENS_AGENT_SESSION.has(ctx.type)) {
          // A cached page of this site gives up its agent slot first.
          const busy = (r: typeof response) => !r.ok && (r as { error?: { code?: string } }).error?.code === 'ERR_AGENT_BUSY';
          for (let token = oldestCachedPageOf(origin); busy(response) && token; token = oldestCachedPageOf(origin)) {
            await endCachedPage(token);
            response = await routeMessage(ctx);
          }
          // languageModel.create and agent.sessions.create both answer with
          // { sessionId }; writingAssistance.create does too (named
          // `sessionId`, not `instanceId`, on the wire, precisely so this
          // generic extraction — and the agent-slot busy retry above —
          // covers it without this file knowing about a fourth create type).
          const result = response.ok ? (response as { result?: unknown }).result : undefined;
          const sessionId = typeof result === 'string' ? result : (result as { sessionId?: unknown } | undefined)?.sessionId;
          if (typeof sessionId === 'string' && isAcpTextSession(sessionId)) ownSessions.add(sessionId);
        }
        try {
          port.postMessage(response);
        } catch {
          /* Port disconnected */
        }
      } finally {
        // A page may reuse an id; only remove the controller this call added.
        if (runControllers.get(message.id) === controller) runControllers.delete(message.id);
      }
    });

    port.onDisconnect?.addListener(() => {
      for (const controller of runControllers.values()) controller.abort();
      runControllers.clear();
      // The page's document is gone, and its tools' handlers with it.
      if (tabId !== undefined) forgetPageToolsForConnection(tabId, connection);
      // The page navigated or reloaded (a new port connects for the new
      // page) or the tab closed outright — either way, every ACP-backed
      // text session this port's page opened must end, not just the ones
      // tabs.onRemoved also catches: a same-tab navigation disconnects this
      // port without ever firing tabs.onRemoved. A page that went into the
      // back/forward cache keeps them for a while instead, in case it's
      // restored.
      // Only this page's own sessions: another page's in the tab, cached or
      // newer, aren't this disconnect's to end. One still opening is
      // cancelled by its request's own signal, aborted above.
      const live = [...ownSessions].filter((sessionId) => isAcpTextSession(sessionId));
      if (tabId !== undefined && cacheToken && live.length > 0) {
        const token = cacheToken;
        void endCachedPage(token);
        cachedPages.set(token, {
          tabId,
          origin,
          sessions: new Set(live),
          timer: setTimeout(() => { void endCachedPage(token); }, CACHED_PAGE_SESSION_MS),
        });
      } else {
        void endSessions(live);
      }
    });
  });

  // The content script asks for feature flags before injecting the page API.
  browserAPI.runtime.onMessage.addListener((message: { type?: string }, _sender, sendResponse) => {
    if (message?.type === 'getFeatureFlags') {
      getFeatureFlags().then(flags => sendResponse(flags));
      return true;
    }
    return false;
  });

  log('Initialized.');
}
