/**
 * Web Agents API Types
 * 
 * Type definitions for the Web Agents API.
 */

// =============================================================================
// Permission Types
// =============================================================================

export type PermissionScope =
  | 'model:prompt'              // Text generation
  | 'model:tools'               // Autonomous agent (model picks and calls tools)
  | 'mcp:tools.list'            // List available tools
  | 'mcp:tools.call'            // Execute tools
  | 'mcp:servers.register'      // Register a website-provided MCP server (BYOC)
  | 'browser:activeTab.read'    // Read page content
  | 'browser:activeTab.interact'// Click, fill, scroll
  | 'browser:activeTab.screenshot' // Take screenshots
  | 'browser:tabs.create'       // Create and control new tabs
  | 'browser:tabs.read'         // Read tab URLs/titles
  | 'browser:navigate'          // Navigate the active tab
  | 'web:fetch'                 // CORS-bypassing fetch via the extension
  | 'chat:open';                // Open the user's chat surface

export type PermissionGrantType =
  | 'granted-once'     // Valid for 10 minutes, tab-scoped
  | 'granted-always'   // Persistent until revoked
  | 'denied'           // User denied
  | 'not-granted';     // Never requested

export interface PermissionGrant {
  scope: PermissionScope;
  type: PermissionGrantType;
  expiresAt?: number;    // For granted-once
  grantedAt: number;
}

export interface PermissionStatus {
  scope: PermissionScope;
  status: PermissionGrantType;
}

export interface RequestPermissionsOptions {
  scopes: PermissionScope[];
  reason?: string;
  toolAllowlist?: string[];  // For mcp:tools.call
}

export interface PermissionResult {
  granted: PermissionScope[];
  denied: PermissionScope[];
}

// =============================================================================
// LLM Types
// =============================================================================

export interface TextSessionOptions {
  systemPrompt?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface TextSession {
  sessionId: string;
  prompt(text: string): Promise<string>;
  promptStreaming(text: string): AsyncIterable<string>;
  destroy(): void;
}

export type Availability = 'readily' | 'after-download' | 'no';

export interface Capabilities {
  available: Availability;
  defaultTemperature?: number;
  maxTemperature?: number;
  defaultTopK?: number;
  maxTopK?: number;
}

export interface Provider {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  models?: string[];
}

// =============================================================================
// Tool Types
// =============================================================================

export interface ToolDescriptor {
  serverId: string;
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface PageToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}

export interface ToolCallOptions {
  tool: string;       // Format: "serverId/toolName" or just "toolName"
  args?: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

// =============================================================================
// Agent Session Types
// =============================================================================

/**
 * Session type. Only 'explicit' (from `agent.sessions.create`) is ever
 * produced now; `LanguageModel` sessions keep their own state in
 * page-api/handlers/language-model-handlers.ts and never go through this
 * registry.
 */
export type SessionType = 'explicit';

/**
 * Session status.
 */
export type SessionStatus = 'active' | 'suspended' | 'terminated';

/**
 * Capabilities for LLM access in a session.
 */
export interface LLMCapabilities {
  allowed: boolean;
  provider?: string;
  model?: string;
}

/**
 * Capabilities for browser API access in a session.
 */
export interface BrowserCapabilities {
  readActiveTab: boolean;
  interact: boolean;
  screenshot: boolean;
}

/**
 * Session limits and budgets.
 */
export interface SessionLimits {
  expiresAt?: number;
}

/**
 * Full capability set for a session. Sessions have no tool-call capability
 * of their own (maintainer decision, 2026-12-01) — a site reaches tools
 * through WebMCP (`document.modelContext`) or `agent.run()`, not a session.
 */
export interface SessionCapabilities {
  llm: LLMCapabilities;
  browser: BrowserCapabilities;
  limits?: SessionLimits;
}

/**
 * Session usage statistics.
 */
export interface SessionUsage {
  promptCount: number;
  tokensUsed?: number;
}

/**
 * Summary of a session for listing/display.
 */
export interface SessionSummary {
  sessionId: string;
  type: SessionType;
  origin: string;
  status: SessionStatus;
  name?: string;
  createdAt: number;
  lastActiveAt: number;
  capabilities: {
    hasLLM: boolean;
    hasBrowserAccess: boolean;
  };
  usage: SessionUsage;
}

/**
 * Options for creating an explicit session.
 */
export interface CreateSessionOptions {
  /** Human-readable name for display */
  name?: string;
  /** Reason for requesting these capabilities */
  reason?: string;
  /** Requested capabilities */
  capabilities: {
    llm?: {
      provider?: string;
      model?: string;
    };
    browser?: ('read' | 'interact' | 'screenshot')[];
  };
  /** Session limits */
  limits?: {
    ttlMinutes?: number;
  };
  /** Session options */
  options?: {
    systemPrompt?: string;
    temperature?: number;
  };
}

/**
 * Result of creating a session.
 */
export interface CreateSessionResult {
  success: boolean;
  sessionId?: string;
  capabilities?: SessionCapabilities;
  error?: {
    code: 'PERMISSION_DENIED' | 'ORIGIN_DENIED' | 'INVALID_REQUEST';
    message: string;
  };
}

/**
 * Agent session object returned to web pages.
 * This is the programmatic interface for interacting with a session.
 */
export interface AgentSessionHandle {
  readonly sessionId: string;
  readonly capabilities: SessionCapabilities;
  
  /** LLM operations (if llm.allowed) */
  prompt(input: string): Promise<string>;
  promptStreaming(input: string): AsyncIterable<string>;

  /** Session management */
  terminate(): Promise<void>;
}

// =============================================================================
// Message Types (internal)
// =============================================================================

export type MessageType =
  // Permission operations
  | 'request_permissions'
  | 'list_permissions'
  // AI operations
  | 'create_session'
  | 'session_prompt'
  | 'session_prompt_streaming'
  | 'session_destroy'
  | 'can_create_session'
  | 'get_capabilities'
  | 'list_providers'
  | 'get_active_provider'
  // Tool operations
  | 'list_tools'
  | 'call_tool'
  // Session operations
  | 'session_create_explicit'
  | 'session_get'
  | 'session_list'
  | 'session_terminate';

export interface TransportRequest {
  id: string;
  type: MessageType;
  payload: unknown;
}

export interface TransportResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: ApiError;
}

export interface TransportStreamEvent {
  id: string;
  event: StreamToken;
  done?: boolean;
}

export interface StreamToken {
  type: 'token' | 'done' | 'error';
  token?: string;
  error?: ApiError;
}

export interface ApiError {
  code: string;
  message: string;
}

/**
 * Harbor's one list of the error codes a page can see. Everything that sends
 * a page an error uses one of these; `error-codes-list.test.ts` fails if the
 * source emits an `ERR_*` code that isn't here.
 */
export const ErrorCodes = {
  PERMISSION_DENIED: 'ERR_PERMISSION_DENIED',
  FEATURE_DISABLED: 'ERR_FEATURE_DISABLED',
  TOOL_FAILED: 'ERR_TOOL_FAILED',
  MODEL_FAILED: 'ERR_MODEL_FAILED',
  SESSION_NOT_FOUND: 'ERR_SESSION_NOT_FOUND',
  HARBOR_NOT_FOUND: 'ERR_HARBOR_NOT_FOUND',
  TIMEOUT: 'ERR_TIMEOUT',
  INVALID_REQUEST: 'ERR_INVALID_REQUEST',
  ELEMENT_NOT_FOUND: 'ERR_ELEMENT_NOT_FOUND',
  AGENT_FAILED: 'ERR_AGENT_FAILED',
  ABORTED: 'ERR_ABORTED',
  INTERNAL: 'ERR_INTERNAL',
  AGENT_REFUSED: 'ERR_AGENT_REFUSED',
  AGENT_LIMIT: 'ERR_AGENT_LIMIT',
  /**
   * Too many ACP agents are already running — this site's own cap
   * (`PER_SITE_AGENT_LIMIT` in acp-agent-limits.ts) or the bridge's global
   * one (`agent_cap` on `acp.open`'s fatal error, bridge-rs/src/acp/mod.rs).
   * See docs/ACP_BACKEND_DESIGN.md sections 2 and 3.
   */
  AGENT_BUSY: 'ERR_AGENT_BUSY',
  NOT_IMPLEMENTED: 'ERR_NOT_IMPLEMENTED',
  /** LanguageModel.create()/availability(): neither backend can answer — maps to NotSupportedError. */
  NOT_SUPPORTED: 'ERR_NOT_SUPPORTED',

  // The policy engine's refusals (see POLICY_REFUSAL_CODES and
  // docs/PERMISSIONS.md).
  BLOCKED_BY_POLICY: 'ERR_BLOCKED_BY_POLICY',
  QUARANTINED: 'ERR_QUARANTINED',
  LABEL_FLOW_BLOCKED: 'ERR_LABEL_FLOW_BLOCKED',
  UNKNOWN_ACTION: 'ERR_UNKNOWN_ACTION',

  // agent.chat and agent.mcp calls that failed for a reason other than policy.
  CHAT: 'ERR_CHAT',
  CHAT_OPEN: 'ERR_CHAT_OPEN',
  CHAT_CLOSE: 'ERR_CHAT_CLOSE',
  MCP_DISCOVER: 'ERR_MCP_DISCOVER',
  MCP_REGISTER: 'ERR_MCP_REGISTER',
  MCP_UNREGISTER: 'ERR_MCP_UNREGISTER',
} as const;

/** One of Harbor's error codes. */
export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];
