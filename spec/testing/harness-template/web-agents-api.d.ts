/**
 * TypeScript declarations for the Web Agent API (LanguageModel, window.agent,
 * and document.modelContext, the current WebMCP draft:
 * https://webmachinelearning.github.io/webmcp/).
 * Generated from Harbor's spec/testing harness; matches the real API surface.
 */

type PermissionScope =
  | 'model:prompt'
  | 'model:tools'
  | 'mcp:tools.list'
  | 'mcp:tools.call'
  | 'mcp:servers.register'
  | 'browser:activeTab.read'
  | 'browser:activeTab.interact'
  | 'browser:activeTab.screenshot'
  | 'browser:tabs.create'
  | 'browser:tabs.read'
  | 'browser:navigate'
  | 'web:fetch'
  | 'chat:open'
  | 'agents:register'
  | 'agents:discover'
  | 'agents:invoke'
  | 'agents:message'
  | 'agents:crossOrigin';

type PermissionGrant = 'granted-once' | 'granted-always' | 'denied' | 'not-granted';

interface PermissionGrantResult {
  granted: boolean;
  scopes: Record<string, PermissionGrant>;
}

interface PermissionStatus {
  origin: string;
  scopes: Record<string, PermissionGrant>;
}

interface ToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
  serverId?: string;
}

// The Prompt API's LanguageModel (https://webmachinelearning.github.io/prompt-api/),
// which replaced window.ai. See the class declaration near the bottom of this file.

type LanguageModelAvailability = 'unavailable' | 'downloadable' | 'downloading' | 'available';

type LanguageModelRole = 'system' | 'user' | 'assistant';

interface LanguageModelMessageContentPart {
  type: string;
  value: unknown;
}

interface LanguageModelMessage {
  role: LanguageModelRole;
  content: string | LanguageModelMessageContentPart[];
  prefix?: boolean;
}

type LanguageModelPrompt = string | LanguageModelMessage[];

interface LanguageModelExpected {
  type: string;
  languages?: string[];
}

type LanguageModelSamplingMode =
  | 'most-predictable' | 'predictable' | 'slightly-predictable'
  | 'balanced'
  | 'slightly-creative' | 'creative' | 'most-creative';

interface LanguageModelCreateCoreOptions {
  samplingMode?: LanguageModelSamplingMode;
  expectedInputs?: LanguageModelExpected[];
  expectedOutputs?: LanguageModelExpected[];
  tools?: unknown[];
}

interface LanguageModelCreateOptions extends LanguageModelCreateCoreOptions {
  signal?: AbortSignal;
  monitor?: (monitor: EventTarget) => void;
  initialPrompts?: LanguageModelMessage[];
}

interface LanguageModelPromptOptions {
  responseConstraint?: object;
  omitResponseConstraintInput?: boolean;
  signal?: AbortSignal;
}

interface ApiError {
  code: string;
  message: string;
  details?: unknown;
}

// document.modelContext — the current WebMCP draft's page-tools registry
// (https://webmachinelearning.github.io/webmcp/). Harbor's polyfill injects
// into the top frame only, so exposedTo and fromOrigins reach no other
// frame, and the declarative form API isn't implemented.

interface ToolAnnotations {
  readOnlyHint?: boolean;
  untrustedContentHint?: boolean;
  consequentialHint?: boolean;
  debugging?: boolean;
}

interface ToolExecuteCallbackOptions {
  signal: AbortSignal;
}

type ToolExecuteCallback = (inputObject: Record<string, unknown>, options: ToolExecuteCallbackOptions) => Promise<unknown>;

interface ModelContextTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: object;
  outputSchema?: object;
  execute: ToolExecuteCallback;
  annotations?: ToolAnnotations;
}

interface ModelContextRegisterToolOptions {
  /** Each entry is validated (SecurityError for an invalid URL or a non-trustworthy origin), but has no effect: Harbor has no other frame to reach. */
  exposedTo?: string[];
  signal?: AbortSignal;
}

interface ModelContextGetToolOptions {
  /** Adds nothing in Harbor: no other frame is reachable, so the result is the same tools either way. */
  fromOrigins?: string[];
}

interface ModelContextExecuteToolOptions {
  signal?: AbortSignal;
}

/** A registered page tool, as getTools() returns it. Distinct from ToolDescriptor, which is agent.tools.list()'s shape. */
interface Tool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: object | null;
  readonly outputSchema: object | null;
  readonly source: unknown;
  readonly origin: string;
  readonly annotations: ToolAnnotations | null;
}

interface ToolActivatedEventInit extends EventInit {
  toolName?: string;
}

interface ToolCancelEventInit extends EventInit {
  toolName?: string;
}

interface AgentRunOptions {
  task: string;
  tools?: string[];
  useAllTools?: boolean;
  maxToolCalls?: number;
  signal?: AbortSignal;
  provider?: string;
  systemPrompt?: string;
}

type RunEvent =
  | { type: 'status'; message: string }
  | { type: 'tool_call'; tool: string; args: unknown }
  | { type: 'tool_result'; tool: string; result: unknown; error?: ApiError }
  | { type: 'token'; token: string }
  | { type: 'final'; output: string; citations?: unknown[] }
  | { type: 'error'; error: ApiError };

// Multi-agent types, as in extension/src/page-api/injected.ts.

interface AgentRegisterOptions {
  name: string;
  description?: string;
  capabilities?: string[];
  tags?: string[];
  acceptsInvocations?: boolean;
  acceptsMessages?: boolean;
}

interface RegisteredAgent {
  id: string;
  name: string;
  description?: string;
  capabilities: string[];
  tags: string[];
  status: 'active' | 'suspended' | 'terminated';
  origin: string;
  acceptsInvocations: boolean;
  acceptsMessages: boolean;
  registeredAt: number;
  lastActiveAt: number;
}

interface AgentSummary {
  id: string;
  name: string;
  description?: string;
  capabilities: string[];
  tags: string[];
  status: 'active' | 'suspended' | 'terminated';
  sameOrigin: boolean;
  isRemote: boolean;
}

/** Basic identity and lifecycle state of an agent on the calling origin. */
type AgentListEntry = Pick<AgentSummary, 'id' | 'name' | 'status'>;

interface AgentDiscoveryQuery {
  name?: string;
  capabilities?: string[];
  tags?: string[];
  includeSameOrigin?: boolean;
  includeCrossOrigin?: boolean;
}

interface AgentInvocationRequest {
  task: string;
  input?: unknown;
  /** Milliseconds to wait for the answer. Default 30000; Harbor caps it at 300000. */
  timeout?: number;
}

/** Which site's agent produced an answer. Harbor sets it, never the agent. */
interface AgentProvenance {
  source: 'agent';
  origin: string;
  agentId: string;
}

interface AgentInvocationResponse {
  success: boolean;
  result?: unknown;
  error?: { code: string; message: string };
  executionTime?: number;
  /** Absent when Harbor answered instead of the agent (not found, refused, timed out). */
  provenance?: AgentProvenance;
}

interface AgentMessage {
  id: string;
  from: string;
  to: string;
  type: 'request' | 'response' | 'event' | 'error';
  payload: unknown;
  correlationId?: string;
  timestamp: number;
  provenance?: AgentProvenance;
}

interface PipelineStep {
  agentId: string;
  task: string;
  inputTransform?: string;
  outputTransform?: string;
}

interface ParallelTask {
  agentId: string;
  task: string;
  input?: unknown;
}

interface AgentEvent {
  type: string;
  data: unknown;
  source: string;
  provenance?: AgentProvenance;
}

/** `window.agent.agents`. Needs Harbor's multiAgent feature; otherwise every call fails with ERR_FEATURE_DISABLED. */
interface AgentsApi {
  register(options: AgentRegisterOptions): Promise<RegisteredAgent>;
  /** Rejects with ERR_AGENT_NOT_FOUND for an id that isn't registered or is another site's. */
  unregister(agentId?: string): Promise<void>;
  getInfo(agentId: string): Promise<RegisteredAgent | null>;
  discover(query?: AgentDiscoveryQuery): Promise<{ agents: AgentSummary[]; total: number }>;
  list(): Promise<AgentListEntry[]>;
  invoke(agentId: string, request: AgentInvocationRequest): Promise<AgentInvocationResponse>;
  send(agentId: string, payload: unknown): Promise<{ delivered: boolean }>;
  onMessage(handler: (message: AgentMessage) => void): () => void;
  /** `request.signal` aborts when the caller stops waiting (timeout, or its page went); a later answer is dropped. */
  onInvoke(handler: (request: AgentInvocationRequest & { from: string; signal: AbortSignal }) => Promise<unknown>): () => void;
  subscribe(eventType: string, handler: (event: AgentEvent) => void): Promise<void>;
  unsubscribe(eventType: string, handler?: (event: AgentEvent) => void): Promise<void>;
  /** Reaches subscribed agents on this site, and on sites with an agents:crossOrigin grant; `delivered` counts them. */
  broadcast(eventType: string, data: unknown): Promise<{ delivered: number }>;
  orchestrate: {
    pipeline(
      config: { steps: PipelineStep[] },
      initialInput: unknown,
    ): Promise<{ success: boolean; result: unknown; stepResults: unknown[] }>;
    parallel(
      config: { tasks: ParallelTask[]; combineStrategy?: 'array' | 'merge' | 'first' },
    ): Promise<{ success: boolean; results: unknown[]; combined: unknown }>;
    route(
      config: { routes: Array<{ condition: string; agentId: string }>; defaultAgentId?: string },
      input: unknown,
      task: string,
    ): Promise<AgentInvocationResponse>;
  };
}

/** One typed action in agent.requestCapabilities(). */
interface CapabilityRequest {
  action: string;
  server?: string;
  toolNames?: string[];
}

interface SessionCapabilities {
  llm: { allowed: boolean; provider?: string; model?: string };
  tools: { allowed: boolean; allowedTools: string[] };
  browser: { readActiveTab: boolean; interact: boolean; screenshot: boolean };
  limits?: { maxToolCalls?: number; expiresAt?: number };
}

interface AgentSession {
  readonly sessionId: string;
  readonly capabilities: SessionCapabilities;
  prompt(input: string): Promise<string>;
  promptStreaming(input: string): AsyncIterable<string>;
  callTool(tool: string, args?: Record<string, unknown>): Promise<unknown>;
  listAllowedTools(): string[];
  terminate(): Promise<void>;
}

declare global {
  // globalThis.LanguageModel. `new LanguageModel()` throws TypeError; use
  // the static create().
  class LanguageModel extends EventTarget {
    private constructor();
    static availability(options?: LanguageModelCreateCoreOptions): Promise<LanguageModelAvailability>;
    static create(options?: LanguageModelCreateOptions): Promise<LanguageModel>;
    prompt(input: LanguageModelPrompt, options?: LanguageModelPromptOptions): Promise<string>;
    /** A ReadableStream of string deltas. Cancelling it aborts the model call. */
    promptStreaming(input: LanguageModelPrompt, options?: LanguageModelPromptOptions): ReadableStream<string>;
    append(input: LanguageModelPrompt, options?: { signal?: AbortSignal }): Promise<undefined>;
    measureContextUsage(input: LanguageModelPrompt, options?: LanguageModelPromptOptions): Promise<number>;
    readonly contextUsage: number;
    /** Infinity when the backend's context window is unknown. */
    readonly contextWindow: number;
    readonly samplingMode: LanguageModelSamplingMode | null;
    oncontextoverflow: ((this: LanguageModel, ev: Event) => unknown) | null;
    clone(options?: { signal?: AbortSignal }): Promise<LanguageModel>;
    destroy(): undefined;
  }

  class ToolActivatedEvent extends Event {
    constructor(type: string, eventInitDict?: ToolActivatedEventInit);
    readonly toolName: string;
  }

  class ToolCancelEvent extends Event {
    constructor(type: string, eventInitDict?: ToolCancelEventInit);
    readonly toolName: string;
  }

  // document.modelContext. [SameObject]: the same ModelContext every time.
  interface ModelContext extends EventTarget {
    registerTool(tool: ModelContextTool, options?: ModelContextRegisterToolOptions): Promise<undefined>;
    /** While `promise` is pending, plus a single 10-second deadline from your first outstanding call (a later call can't push it out), the agent-facing tool list waits rather than syncing early. Omitting `promise` throws TypeError. Returns undefined. */
    waitForToolsUntil(promise: Promise<unknown>): undefined;
    getTools(options?: ModelContextGetToolOptions): Promise<Tool[]>;
    /** Needs no Harbor permission: this is the page calling its own code. Accepts any object, arrays included. */
    executeTool(tool: Tool, inputObject?: object, options?: ModelContextExecuteToolOptions): Promise<string>;
    ontoolchange: ((this: ModelContext, ev: Event) => unknown) | null;
    /** Fires for every tool execution — an agent's call and your own executeTool() alike — right as it starts. */
    ontoolactivated: ((this: ModelContext, ev: ToolActivatedEvent) => unknown) | null;
    ontoolcancel: ((this: ModelContext, ev: ToolCancelEvent) => unknown) | null;
  }

  interface Document {
    readonly modelContext: ModelContext;
  }

  interface Window {
    agent: {
      requestPermissions(options: {
        scopes: PermissionScope[];
        reason?: string;
        tools?: string[];
        /** Required with agents:crossOrigin: the sites whose agents to reach. */
        agentOrigins?: string[];
      }): Promise<PermissionGrantResult>;
      /**
       * Make a session from grants the site already holds. An optional
       * capability it hasn't been granted is left out; a required one it
       * lacks fails the request with ERR_PERMISSION_DENIED. Doesn't prompt.
       */
      requestCapabilities(options: {
        require: CapabilityRequest[];
        optional?: CapabilityRequest[];
        budget?: { maxToolCalls?: number; ttlMinutes?: number };
        name?: string;
        reason?: string;
      }): Promise<AgentSession>;
      permissions: { list(): Promise<PermissionStatus> };
      tools: {
        list(): Promise<ToolDescriptor[]>;
        call(options: { tool: string; args: Record<string, unknown> }): Promise<unknown>;
      };
      run(options: AgentRunOptions): AsyncIterable<RunEvent>;
      browser?: unknown;
      sessions?: unknown;
      agents: AgentsApi;
      mcp?: unknown;
      chat?: unknown;
    };
  }
}

export {};
