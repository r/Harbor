/**
 * Site-registered MCP servers.
 *
 * `window.agent.mcp.register()` lets the page a person is on offer its own
 * MCP server for Harbor's agent to use — a different thing from the
 * person's own *installed* servers (`mcp/host.ts`, `storage/servers.ts`),
 * which the sidebar lists and the person manages directly. A site server:
 *
 *   - is gated by the `mcp.server.register` typed action before Harbor ever
 *     connects to it (`agents/handlers/mcp-website.ts`);
 *   - lives only in memory, keyed by the tab that registered it — never
 *     written to storage, never listed by `mcp/host.ts`'s
 *     `listMcpServers()`/`listServersWithStatus()`, so it never appears in
 *     the sidebar;
 *   - is visible and callable only to the origin and tab that registered
 *     it (`listSiteTools`/`callSiteTool` below);
 *   - is disconnected and forgotten when its tab closes or navigates to a
 *     different origin (`forgetTabServers`/`forgetTabServersIfOriginChanged`,
 *     wired from `page-api/background.ts`), or when the page calls
 *     `unregister()`. Nothing here outlives the tab.
 */

import type { LabelFlow } from '../policy/label-flow';
import { createRemoteTransport, type RemoteTransportKind } from './remote-transport';
import type { McpNotification, McpRequest, McpResponse } from './protocol';
import type { McpTransport } from './transport';
import { copySchema, isToolTitleWithinLimit } from './page-tools';

// =============================================================================
// Types
// =============================================================================

/** The transports a site may register. `stdio` is refused — see `registerSiteServer`. */
export type SiteMcpTransport = 'sse' | 'websocket' | 'streamable-http';

/** A tool as the site's server sent it in `tools/list`: only `name` is checked (`isValidTool`). */
export interface SiteMcpTool {
  name: string;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

/**
 * MCP's four boolean tool-annotation hints, as a site's MCP server sends
 * them. Page tools use the WebMCP draft's four instead (`PageToolAnnotations`);
 * each kind of tool keeps its own protocol's hints, untranslated. They're the
 * site's claims, for the agent: no Harbor gate reads them.
 */
export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

const MCP_ANNOTATION_HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

export interface RegisterSiteServerOptions {
  origin: string;
  tabId: number;
  url: string;
  name: string;
  description?: string;
  /** Whatever the page sent; validated here, not trusted from its declared type. */
  transport: unknown;
  /**
   * Aborts if the page's own request gives up while the handshake is
   * still running (its own timeout, or the page/port going away) — the
   * same signal `requireAction`'s own abandonment check already reads
   * for everything else. Checked after the handshake; a response that
   * arrives after this fires is still torn down, not stored.
   */
  signal?: AbortSignal;
}

export type RegisterSiteServerResult =
  | { ok: true; serverId: string; tools: string[] }
  | { ok: false; error: string; aborted?: boolean };

export interface SiteMcpServerDescriptor {
  serverId: string;
  name: string;
  url: string;
  transport: SiteMcpTransport;
}

interface SiteMcpServerEntry {
  serverId: string;
  origin: string;
  tabId: number;
  url: string;
  name: string;
  description?: string;
  transport: SiteMcpTransport;
  tools: SiteMcpTool[];
  client: McpTransport;
}

// Keyed by `${tabId}:${serverId}` — see `registryKey`.
const registry = new Map<string, SiteMcpServerEntry>();

// =============================================================================
// serverId
// =============================================================================

/**
 * A deterministic id for a site's server: `site:<host[:port]>:<name slug>`.
 * Deterministic so a tool-allowlist grant for `<serverId>/<tool>` survives
 * across visits, even though the connection itself doesn't. Two different
 * display names that slugify to the same thing collide the same way a
 * literal re-registration does (see `registerSiteServer`): the newer one
 * replaces the older under that id.
 */
export function siteServerId(origin: string, name: string): string {
  return `site:${hostPort(origin)}:${slugify(name)}`;
}

function hostPort(origin: string): string {
  try {
    const u = new URL(origin);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return 'unknown-host';
  }
}

function slugify(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'server';
}

function registryKey(tabId: number, serverId: string): string {
  return `${tabId}:${serverId}`;
}

/** Exported so `agents/handlers/mcp-website.ts` can validate the transport before gating or prompting — `registerSiteServer` still checks it too. */
export function isSiteMcpTransport(value: unknown): value is SiteMcpTransport {
  return value === 'sse' || value === 'websocket' || value === 'streamable-http';
}

/** A tool entry worth keeping: an object with a non-empty string `name`. A hostile or buggy server can send anything else. */
function isValidTool(value: unknown): value is SiteMcpTool {
  return !!value && typeof value === 'object' && typeof (value as { name?: unknown }).name === 'string' && (value as { name: string }).name.length > 0;
}

// =============================================================================
// Abandonment — a registration whose tab closed or navigated away, or whose
// own caller stopped waiting, while the handshake was still running
// =============================================================================

/**
 * Bumped whenever a tab's site servers are forgotten (closed, navigated
 * to a different origin, or test reset), so a `registerSiteServer()` that
 * started before that — its handshake can take real network round
 * trips — discards its result on the way out instead of registering into
 * a tab that has already moved on.
 */
const tabGenerations = new Map<number, number>();

/**
 * The origin currently believed to own `tabId`'s site servers, set as
 * soon as a registration *starts*, independent of whether it ever
 * succeeds — so a navigation mid-handshake is still detected even before
 * anything made it into `registry`.
 */
const tabOrigins = new Map<number, string>();

function generationFor(tabId: number): number {
  return tabGenerations.get(tabId) ?? 0;
}

function bumpGeneration(tabId: number): void {
  tabGenerations.set(tabId, generationFor(tabId) + 1);
}

// =============================================================================
// Connect — MCP handshake (initialize, notifications/initialized, tools/list)
// =============================================================================

async function safeDisconnect(client: McpTransport): Promise<void> {
  try {
    await client.disconnect?.();
  } catch {
    // Best-effort: the connection is being torn down either way.
  }
}

/**
 * Runs the MCP handshake over a freshly created transport and returns the
 * server's real tools. The caller's declared `tools` hint (if any) is never
 * consulted — only what the server itself reports.
 */
async function handshakeAndListTools(client: McpTransport): Promise<SiteMcpTool[]> {
  const initRequest: McpRequest = {
    jsonrpc: '2.0',
    id: crypto.randomUUID(),
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'harbor', version: '1.0.0' },
    },
  };
  const initResponse = await client.send(initRequest);
  if (initResponse.error) {
    throw new Error(initResponse.error.message || 'MCP initialize failed');
  }

  const initializedNotification: McpNotification = {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  };
  await client.notify?.(initializedNotification);

  const toolsRequest: McpRequest = {
    jsonrpc: '2.0',
    id: crypto.randomUUID(),
    method: 'tools/list',
    params: {},
  };
  const toolsResponse: McpResponse = await client.send(toolsRequest);
  if (toolsResponse.error) {
    throw new Error(toolsResponse.error.message || 'MCP tools/list failed');
  }
  const result = toolsResponse.result as { tools?: unknown[] } | undefined;
  const rawTools = Array.isArray(result?.tools) ? result!.tools! : [];
  return rawTools.filter(isValidTool);
}

/**
 * Connect to a site's declared MCP server, verify its tools, and register
 * it for `(origin, tabId)`. The caller (`agents/handlers/mcp-website.ts`)
 * has already run this past `requireAction('mcp.server.register', ...)`
 * and the same-origin-or-localhost URL check — this only does the
 * connection and bookkeeping. On any failure, nothing is stored and
 * whatever got connected is torn down again.
 */
export async function registerSiteServer(options: RegisterSiteServerOptions): Promise<RegisterSiteServerResult> {
  const { origin, tabId, url, name, description, transport, signal } = options;

  if (transport === 'stdio') {
    return { ok: false, error: 'stdio is not supported for a site-registered MCP server' };
  }
  if (!isSiteMcpTransport(transport)) {
    return { ok: false, error: `Unknown MCP transport: ${String(transport)}` };
  }

  // Captured before the handshake starts: the tab's own notion of what
  // origin owns its site servers is authoritative from this point on,
  // even though nothing is in `registry` yet — see `forgetTabServers`/
  // `forgetTabServersIfOriginChanged` and the abandonment check below.
  const startGeneration = generationFor(tabId);
  tabOrigins.set(tabId, origin);

  let client: McpTransport;
  try {
    // No auto-reconnect: a site server lives as long as its page, and the
    // SSE/WebSocket transports would otherwise reconnect after
    // `forgetTabServers` disconnects them, reaching the site after the person left.
    client = createRemoteTransport({ url, transport: transport as RemoteTransportKind, autoReconnect: false });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Failed to set up the MCP transport' };
  }

  let tools: SiteMcpTool[];
  try {
    tools = await handshakeAndListTools(client);
  } catch (e) {
    await safeDisconnect(client);
    return { ok: false, error: e instanceof Error ? e.message : 'Failed to connect to the MCP server' };
  }

  // The tab may have closed or navigated to a different origin, or the
  // page's own call may have given up, while the handshake above was
  // still running — a real network round trip, not a formality. Neither
  // case should leave a live connection behind, or register into a tab
  // that's already moved on.
  if (signal?.aborted || generationFor(tabId) !== startGeneration) {
    await safeDisconnect(client);
    return { ok: false, error: 'The page stopped waiting for this registration', aborted: true };
  }

  const serverId = siteServerId(origin, name);
  const key = registryKey(tabId, serverId);

  // Re-registering the same (slugified) name in the same tab replaces the
  // old connection rather than running two side by side. The new entry
  // goes in *immediately* — no await between the abandonment check above
  // and this `registry.set` — so a forget landing from here on finds this
  // entry through the normal `forgetTabServers`/
  // `forgetTabServersIfOriginChanged` path (which tears its client down
  // too), instead of racing a still-open old connection's teardown (a
  // streamable-HTTP DELETE can itself take a while) against nothing in
  // the registry to protect, which could otherwise leave a live
  // connection registered for a tab that's already gone.
  const existing = registry.get(key);
  registry.set(key, { serverId, origin, tabId, url, name, description, transport, tools, client });

  if (existing) {
    await safeDisconnect(existing.client);

    // The old connection's teardown just above can take a while; if the
    // tab was forgotten (or the caller's own signal aborted) while we
    // waited on it, the normal forget path has already removed and
    // disconnected the entry this call just inserted — report the
    // abandonment instead of a stale success. `stillOurs` guards against
    // tearing down a *third* registration's entry that happened to land
    // under the same key in the meantime.
    if (signal?.aborted || generationFor(tabId) !== startGeneration) {
      const stillOurs = registry.get(key);
      if (stillOurs?.client === client) {
        registry.delete(key);
        await safeDisconnect(client);
      }
      return { ok: false, error: 'The page stopped waiting for this registration', aborted: true };
    }
  }

  return { ok: true, serverId, tools: tools.map((t) => t.name) };
}

/**
 * Unregister a site's server. Origin-checked the same way the old stub
 * was: only the origin that registered a `(tabId, serverId)` may remove it.
 */
export async function unregisterSiteServer(
  origin: string,
  tabId: number,
  serverId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = registryKey(tabId, serverId);
  const entry = registry.get(key);
  if (!entry) {
    return { ok: false, error: 'MCP server not found' };
  }
  if (entry.origin !== origin) {
    return { ok: false, error: 'Cannot unregister server from different origin' };
  }
  registry.delete(key);
  await safeDisconnect(entry.client);
  return { ok: true };
}

// =============================================================================
// Reads — scoped to the registering origin and tab
// =============================================================================

export interface SiteMcpToolListing {
  serverId: string;
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

/**
 * One tool's listing, with the server's `title`, `outputSchema` and MCP
 * hints passed on under the same checks as a page tool's: a title of at most
 * 1 KB, an object-typed `outputSchema` within the size cap, only MCP's four
 * boolean hints. Its `inputSchema` gets the same object-type and size check,
 * and its `description` must be a string. Unlike a page tool, whose whole sync fails on a bad field,
 * a malformed field here is left out and the tool is still offered: the
 * server is a third party the page doesn't control field by field.
 */
function siteToolListing(serverId: string, tool: SiteMcpTool): SiteMcpToolListing {
  const out: SiteMcpToolListing = { serverId, name: tool.name };
  if (isToolTitleWithinLimit(tool.title) && tool.title !== '') out.title = tool.title;
  if (typeof tool.description === 'string') out.description = tool.description;
  // A fresh copy, object-typed as MCP's Tool requires: an MCP SDK client
  // rejects a whole tools/list with any other. Left out otherwise, so the
  // agent gets the empty object schema a tool with none gets.
  const input = tool.inputSchema === undefined ? null : copySchema(tool.inputSchema);
  if (input && input.type === 'object') out.inputSchema = input;
  if (tool.outputSchema !== undefined) {
    // MCP's Tool allows only an object-typed outputSchema, and an MCP SDK
    // client rejects a whole tools/list with any other.
    const copy = copySchema(tool.outputSchema);
    if (copy && copy.type === 'object') out.outputSchema = copy;
  }
  const raw = tool.annotations;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const picked: McpToolAnnotations = {};
    for (const hint of MCP_ANNOTATION_HINTS) {
      const value = (raw as Record<string, unknown>)[hint];
      if (typeof value === 'boolean') picked[hint] = value;
    }
    if (Object.keys(picked).length > 0) out.annotations = picked;
  }
  return out;
}

/**
 * The tools `origin`'s page registered for itself in `tabId`. Never called
 * with no origin (the sidebar never sees site tools — see
 * `extension-api.ts`'s `handleMcpListTools`).
 */
export function listSiteTools(origin: string, tabId: number): SiteMcpToolListing[] {
  const out: SiteMcpToolListing[] = [];
  for (const entry of registry.values()) {
    if (entry.tabId !== tabId || entry.origin !== origin) continue;
    for (const tool of entry.tools) {
      out.push(siteToolListing(entry.serverId, tool));
    }
  }
  return out;
}

/** Whether `serverId` names a site server at all (any tab/origin). Used to route `mcp.callTool`. */
export function isSiteServerId(serverId: string): boolean {
  return serverId.startsWith('site:');
}

/**
 * Call a tool on a site's server. Fails as "not found" both when the
 * server doesn't exist and when it exists but under a different
 * origin/tab, so a caller can't distinguish "wrong tab" from "never
 * registered".
 */
export async function callSiteTool(
  origin: string,
  tabId: number,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  labelFlow?: LabelFlow,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  const entry = registry.get(registryKey(tabId, serverId));
  if (!entry || entry.origin !== origin) {
    return { ok: false, error: 'MCP server not found' };
  }
  if (!entry.tools.some((t) => t.name === toolName)) {
    return { ok: false, error: `Tool "${toolName}" not found on server "${serverId}"` };
  }
  try {
    const response = await entry.client.send({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    });
    if (response.error) {
      return { ok: false, error: response.error.message };
    }
    return { ok: true, result: response.result };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Tool call failed' };
  } finally {
    // The verified server can return site content in either result or error text.
    labelFlow?.addPageOutput(entry.origin);
  }
}

// =============================================================================
// Lifetime — per tab, nothing persisted
// =============================================================================

/** The tab closed, or the page registering its servers went away outright. */
export function forgetTabServers(tabId: number): void {
  bumpGeneration(tabId);
  tabOrigins.delete(tabId);
  for (const [key, entry] of registry) {
    if (entry.tabId !== tabId) continue;
    registry.delete(key);
    void safeDisconnect(entry.client);
  }
}

/**
 * The tab navigated. If its new URL's origin no longer matches what this
 * tab's site servers belong to — whether that's an already-registered
 * entry, or just a registration still in flight (`tabOrigins`, set the
 * moment `registerSiteServer` starts, before anything is in `registry`)
 * — every server (and any in-flight registration) this tab has is
 * dropped. A same-document URL change (hash, `pushState`) that keeps the
 * same origin is a no-op.
 */
export function forgetTabServersIfOriginChanged(tabId: number, newUrl: string): void {
  const newOrigin = originOf(newUrl);
  const trackedOrigin = tabOrigins.get(tabId);
  if (trackedOrigin !== undefined && newOrigin !== null && newOrigin === trackedOrigin) {
    return; // same-document change (hash/pushState): nothing moved
  }
  bumpGeneration(tabId);
  tabOrigins.delete(tabId);
  for (const [key, entry] of registry) {
    if (entry.tabId !== tabId) continue;
    registry.delete(key);
    void safeDisconnect(entry.client);
  }
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Test-only: drop every registered server without the usual per-tab scoping. */
export function resetSiteMcpServersForTests(): void {
  for (const entry of registry.values()) {
    void safeDisconnect(entry.client);
  }
  registry.clear();
  tabGenerations.clear();
  tabOrigins.clear();
}
