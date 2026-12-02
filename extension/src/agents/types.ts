/**
 * Web Agent API Type Definitions
 *
 * Types matching the Web IDL specification for LanguageModel and window.agent APIs.
 * See: docs/JS_AI_PROVIDER_API.md and spec/explainer.md
 */

// =============================================================================
// Error Types
// =============================================================================

import type { ErrorCode } from '../page-api/types';

/** Harbor's error codes; the list itself is `ErrorCodes` in page-api/types.ts. */
export type ApiErrorCode = ErrorCode;

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: unknown;
}

// =============================================================================
// Permission Types
// =============================================================================

export type PermissionScope =
  // Extension 1: Core AI & MCP
  | 'model:prompt'
  | 'model:tools'
  | 'mcp:tools.list'
  | 'mcp:tools.call'
  | 'mcp:servers.register'
  // Extension 1: Browser (same-tab only)
  | 'browser:activeTab.read'
  | 'browser:activeTab.interact'  // click, fill, scroll (same-tab only)
  | 'browser:activeTab.screenshot' // capture screenshots
  // Extension 2: Navigation and Tabs
  | 'browser:navigate'             // navigate current tab to new URL
  | 'browser:tabs.read'            // read tab metadata (URL, title) for all tabs
  | 'browser:tabs.create'          // create new tabs and control them
  // Extension 2: Web Fetch
  | 'web:fetch'                    // proxy HTTP requests (with allowlist)
  // Other
  | 'chat:open';

export type PermissionGrant =
  | 'granted-once'
  | 'granted-always'
  | 'denied'
  | 'not-granted';

export interface PermissionGrantResult {
  granted: boolean;
  scopes: Record<PermissionScope, PermissionGrant>;
  allowedTools?: string[];
}

export interface PermissionStatus {
  origin: string;
  scopes: Record<PermissionScope, PermissionGrant>;
  /**
   * For `model:prompt`/`model:tools` only, when at least one backend holds
   * its own allow (policy/backend-grant.ts): every backend tag ('builtin'
   * or `acp:<agentId>') with a live allow, and the grant it holds. The flat
   * `scopes` entry for these two is `'not-granted'` once this exists (a
   * backend-scoped allow lives only here, not in the flat field) unless
   * the scope is denied, which is always universal and always flat — so a
   * reader has to check both to know the whole picture. Populated by
   * `listAllPermissions` for the sidebar's permission list, which
   * otherwise couldn't see (or revoke) a site holding only a per-backend
   * allow.
   */
  backendAllows?: Partial<Record<PermissionScope, Record<string, PermissionGrant>>>;
  allowedTools?: string[];
}

export interface RequestPermissionsOptions {
  scopes: PermissionScope[];
  reason?: string;
  /**
   * `reason` is Harbor's own text, not the site's (LanguageModel.create()'s
   * consent step). The prompt then doesn't present it as the site's words.
   */
  reasonFromHarbor?: boolean;
  tools?: string[];
}

export interface StoredPermission {
  grant: PermissionGrant;
  grantedAt: number;
  expiresAt?: number; // For 'granted-once'
  tabId?: number; // For 'granted-once'
  /** For 'granted-once' answered by several tabs: tab id (or `*`) to its expiry. */
  tabs?: Record<string, number>;
  /**
   * Round 2's single-backend field for `model:prompt`/`model:tools`: which
   * backend ('builtin' or `acp:<agentId>`) a *flat* grant was given for.
   * Still read, as that one backend's own allow, when `allows` (below) is
   * absent; no longer written — see policy/backend-grant.ts.
   */
  backend?: string;
  /**
   * For `model:prompt`/`model:tools` only: one allow per backend, since a
   * deny is universal (applies under every backend) but an allow is not —
   * granting under a second backend must not overwrite the first's own
   * allow. See policy/backend-grant.ts's `withBackendAllow`/
   * `effectiveGrantForBackend`.
   */
  allows?: Record<string, { grant: 'granted-once' | 'granted-always'; grantedAt: number; expiresAt?: number; tabId?: number }>;
}

export interface StoredOriginPermissions {
  origin: string;
  scopes: Record<PermissionScope, StoredPermission>;
  allowedTools: string[];
}

// =============================================================================
// Tool Types
// =============================================================================

export interface ToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  serverId?: string;
}

export interface ToolCallOptions {
  tool: string;
  args: Record<string, unknown>;
}

export interface ToolCallResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

// =============================================================================
// Text Session Types
// =============================================================================

export type AICapabilityAvailability = 'readily' | 'after-download' | 'no';

export interface TextSessionOptions {
  model?: string;
  provider?: string;
  temperature?: number;
  top_p?: number;
  systemPrompt?: string;
}

export interface AILanguageModelCapabilities {
  available: AICapabilityAvailability;
  defaultTopK?: number;
  maxTopK?: number;
  defaultTemperature?: number;
}

export interface AILanguageModelCreateOptions {
  systemPrompt?: string;
  initialPrompts?: ConversationMessage[];
  temperature?: number;
  topK?: number;
  signal?: AbortSignal;
}

export interface ConversationMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface StreamToken {
  type: 'token' | 'done' | 'error';
  token?: string;
  error?: ApiError;
}

export interface TextSession {
  sessionId: string;
  prompt(input: string): Promise<string>;
  promptStreaming(input: string): AsyncIterable<StreamToken>;
  destroy(): Promise<void>;
  clone(): Promise<TextSession>;
}

export interface StoredSession {
  sessionId: string;
  origin: string;
  options: TextSessionOptions;
  history: ConversationMessage[];
  createdAt: number;
}

// =============================================================================
// LLM Provider Types
// =============================================================================

export interface LLMProviderInfo {
  /** Unique instance ID (e.g., 'openai-work', 'openai-personal') */
  id: string;
  /** Provider type (e.g., 'openai', 'anthropic', 'ollama') */
  type: string;
  /** User-defined display name */
  name: string;
  /** Whether this provider instance is available */
  available: boolean;
  /** Custom base URL if configured */
  baseUrl?: string;
  /** Available model IDs */
  models?: string[];
  /** Whether this is the global default provider */
  isDefault: boolean;
  /** Whether this is the default for its provider type */
  isTypeDefault: boolean;
  /** Whether this provider supports tool calling */
  supportsTools?: boolean;
}

export interface ActiveLLMConfig {
  provider: string | null;
  model: string | null;
}

export interface AddProviderOptions {
  /** Provider type (e.g., 'openai', 'anthropic') */
  type: string;
  /** User-defined display name */
  name: string;
  /** API key (for cloud providers) */
  apiKey?: string;
  /** Custom base URL */
  baseUrl?: string;
}

// =============================================================================
// Agent Run Types
// =============================================================================

export interface AgentRunOptions {
  task: string;
  tools?: string[];
  provider?: string;
  useAllTools?: boolean;
  requireCitations?: boolean;
  maxToolCalls?: number;
  signal?: AbortSignal;
}

export interface Citation {
  source: 'tab' | 'tool';
  ref: string;
  excerpt: string;
}

export interface StatusEvent {
  type: 'status';
  message: string;
}

export interface ToolCallEvent {
  type: 'tool_call';
  tool: string;
  args: unknown;
}

export interface ToolResultEvent {
  type: 'tool_result';
  tool: string;
  result?: unknown;
  error?: ApiError;
}

export interface TokenEvent {
  type: 'token';
  token: string;
}

export interface FinalEvent {
  type: 'final';
  output: string;
  citations?: Citation[];
}

export interface ErrorEvent {
  type: 'error';
  error: ApiError;
}

export type RunEvent =
  | StatusEvent
  | ToolCallEvent
  | ToolResultEvent
  | TokenEvent
  | FinalEvent
  | ErrorEvent;

// =============================================================================
// Browser API Types
// =============================================================================

export interface ActiveTabReadability {
  url: string;
  title: string;
  text: string;
}

// =============================================================================
// Message Protocol Types (for transport layer)
// =============================================================================

export type MessageType =
  // Session methods
  | 'session.prompt'
  | 'session.promptStreaming'
  | 'session.destroy'
  // Agent methods
  | 'agent.requestPermissions'
  | 'agent.permissions.list'
  | 'agent.capabilities'
  | 'agent.browser.activeTab.readability'
  | 'agent.browser.activeTab.click'
  | 'agent.browser.activeTab.fill'
  | 'agent.browser.activeTab.select'
  | 'agent.browser.activeTab.scroll'
  | 'agent.browser.activeTab.getElement'
  | 'agent.browser.activeTab.waitForSelector'
  | 'agent.browser.activeTab.screenshot'
  // Extension 2: Navigation and Tabs
  | 'agent.browser.navigate'
  | 'agent.browser.waitForNavigation'
  | 'agent.browser.tabs.list'
  | 'agent.browser.tabs.create'
  | 'agent.browser.tabs.get'
  | 'agent.browser.tabs.close'
  // Extension 2: Spawned tab operations (operate on tabs we created)
  | 'agent.browser.tab.readability'
  | 'agent.browser.tab.click'
  | 'agent.browser.tab.fill'
  | 'agent.browser.tab.scroll'
  | 'agent.browser.tab.screenshot'
  | 'agent.browser.tab.navigate'
  // Extension 2: Web Fetch
  | 'agent.fetch'
  // BYOC methods
  | 'agent.mcp.discover'
  | 'agent.mcp.register'
  | 'agent.mcp.unregister'
  | 'agent.chat.canOpen'
  | 'agent.chat.open'
  | 'agent.chat.close';

export interface TransportRequest {
  id: string;
  type: MessageType;
  payload?: unknown;
}

export interface TransportResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: ApiError;
}

export interface TransportStreamEvent {
  id: string;
  event: RunEvent | StreamToken;
  done?: boolean;
}
