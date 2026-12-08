/**
 * TypeScript declarations for the Web Agent API (LanguageModel, window.agent,
 * and document.modelContext, the current WebMCP draft:
 * https://webmachinelearning.github.io/webmcp/).
 * Generated from Harbor's spec/testing harness.
 *
 * What this matches: LanguageModel, document.modelContext, and
 * window.agent's requestPermissions/requestCapabilities/permissions/
 * capabilities/run/sessions/browser/mcp/chat are typed from the real API
 * (docs/WEB_AGENTS_API.md, extension/src/page-api/injected.ts).
 *
 * What mock.js doesn't implement, even though it's typed here: agent.
 * sessions, agent.browser, agent.mcp and agent.chat are absent from the
 * mock's own `agent` object at runtime — only requestPermissions,
 * requestCapabilities, capabilities, permissions and run exist there. A
 * test that calls one of these on the mock gets `undefined is not a
 * function`, not the typed behavior. The six writing-assistance/
 * translation globals (Summarizer, Writer, Rewriter, Proofreader,
 * Translator, LanguageDetector) aren't declared or mocked at all.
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
  | 'chat:open';

type PermissionGrant = 'granted-once' | 'granted-always' | 'denied' | 'not-granted';

interface PermissionGrantResult {
  granted: boolean;
  scopes: Record<string, PermissionGrant>;
  /** Tools the site may call; absent or empty means none. */
  allowedTools?: string[];
}

interface PermissionStatus {
  origin: string;
  scopes: Record<string, PermissionGrant>;
  allowedTools?: string[];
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

/** A registered page tool, as getTools() returns it. */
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
  maxToolCalls?: number;
  systemPrompt?: string;
}

type RunEvent =
  | { type: 'thinking'; content: string }
  | { type: 'tool_call'; tool: string; args: Record<string, unknown> }
  | { type: 'tool_result'; tool: string; result: unknown }
  | { type: 'final'; output: string }
  | { type: 'error'; error: ApiError };

/**
 * One typed action in agent.requestCapabilities(). There is no 'tool.call'
 * action: a session can no longer get tool access at all. A page reaches
 * its own tools through document.modelContext, and the person's installed
 * tools only through agent.run() or agent.chat.open().
 */
interface CapabilityRequest {
  action: string;
}

interface SessionCapabilities {
  llm: { allowed: boolean; provider?: string; model?: string };
  browser: { readActiveTab: boolean; interact: boolean; screenshot: boolean };
  limits?: { expiresAt?: number };
}

interface AgentSession {
  readonly sessionId: string;
  readonly capabilities: SessionCapabilities;
  prompt(input: string): Promise<string>;
  promptStreaming(input: string): AsyncIterable<string>;
  terminate(): Promise<void>;
}

// agent.sessions.create()'s options, and the summary agent.sessions.list()/
// get() return. Not implemented in mock.js — see the file header.
interface CreateSessionOptions {
  name?: string;
  reason?: string;
  capabilities: {
    llm?: { provider?: string; model?: string; temperature?: number };
    browser?: Array<'read' | 'interact' | 'screenshot'>;
  };
  limits?: { ttlMinutes?: number };
  options?: { systemPrompt?: string; temperature?: number };
}

interface SessionSummary {
  sessionId: string;
  name?: string;
  status: string;
  type: 'explicit'; // always 'explicit' — only agent.sessions.create() sessions are listed here
  createdAt: number;
  usage: { promptCount: number };
}

// agent.browser.* shapes (extension/src/page-api/handlers/browser-handlers.ts,
// tab-handlers.ts). Not implemented in mock.js — see the file header.
interface ReadabilityContent {
  url: string;
  title: string;
  text: string; // main text, line breaks kept, at most 50,000 characters
}

interface BrowserElement {
  ref: string;
  tag: string;
  type?: string;
  text?: string;
  placeholder?: string;
  value?: string;
  role?: string;
}

interface TabInfo {
  id: number;
  url: string;
  title: string;
  active: boolean;
  index: number;
  windowId: number;
  favIconUrl?: string;
  status?: 'loading' | 'complete';
  canControl: boolean;
}

interface FetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  url: string;
}

interface AgentBrowser {
  activeTab: {
    readability(): Promise<ReadabilityContent>;
    getElements(): Promise<BrowserElement[]>;
    click(ref: string): Promise<{ success: boolean }>;
    fill(ref: string, value: string): Promise<{ success: boolean }>;
    scroll(direction: 'up' | 'down' | 'left' | 'right', amount?: number): Promise<{ success: boolean }>;
    select(ref: string, value: string): Promise<{ success: boolean }>;
    screenshot(): Promise<{ dataUrl: string }>;
  };
  navigate(url: string): Promise<{ success: boolean }>;
  fetch(url: string, options?: RequestInit): Promise<FetchResponse>;
  tabs: {
    list(): Promise<TabInfo[]>;
    create(options: { url: string; active?: boolean; index?: number; windowId?: number }): Promise<TabInfo>;
    close(tabId: number): Promise<boolean>;
  };
  tab: {
    readability(tabId: number): Promise<ReadabilityContent>;
    getHtml(tabId: number, selector?: string): Promise<{ html: string; url: string; title: string }>;
    waitForLoad(tabId: number, options?: { timeout?: number }): Promise<void>;
  };
}

// agent.mcp.* shapes (BYOC: a site's own MCP server, not the person's
// installed tools). Not implemented in mock.js — see the file header.
interface AgentMcp {
  discover(): Promise<Array<{ url: string; name?: string; description?: string; tools?: string[]; transport?: string }>>;
  register(options: {
    url: string; name: string; description?: string; tools?: string[];
    transport?: 'streamable-http' | 'sse' | 'websocket';
  }): Promise<{ success: boolean; serverId?: string; tools?: string[]; error?: ApiError }>;
  unregister(serverId: string): Promise<{ success: boolean }>;
}

// agent.chat.* shapes. Not implemented in mock.js — see the file header.
// canOpen()'s declared shape is below; Harbor currently resolves the bare
// string 'readily' instead, a known bug — check for both until it's fixed.
interface AgentChat {
  canOpen(): Promise<{ available: boolean; reason?: string } | 'readily'>;
  open(options?: {
    systemPrompt?: string; initialMessage?: string; tools?: string[];
    style?: { theme?: 'light' | 'dark' | 'auto'; accentColor?: string; position?: 'right' | 'left' };
  }): Promise<{ success: boolean; chatId?: string; error?: ApiError }>;
  close(chatId: string): Promise<{ success: boolean }>;
}

/** window.agent.capabilities()'s return shape (extension/src/page-api/injected.ts). Synchronous. */
interface AgentCapabilities {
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
  /** Every scope Harbor defines, not just the ones this origin currently holds. */
  scopes: PermissionScope[];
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
      }): Promise<PermissionGrantResult>;
      /**
       * Make a session from grants the site already holds. An optional
       * capability it hasn't been granted is left out; a required one it
       * lacks fails the request with ERR_PERMISSION_DENIED. Doesn't prompt.
       */
      requestCapabilities(options: {
        require: CapabilityRequest[];
        optional?: CapabilityRequest[];
        budget?: { ttlMinutes?: number };
        name?: string;
        reason?: string;
      }): Promise<AgentSession>;
      permissions: { list(): Promise<PermissionStatus> };
      /** Synchronous. The recommended way to feature-detect before making other calls. */
      capabilities(): AgentCapabilities;
      /**
       * Makes a session from grants the site already holds. An optional
       * capability it hasn't been granted is left out; a required one it
       * lacks fails the request with ERR_PERMISSION_DENIED. Doesn't prompt.
       */
      requestCapabilities(options: {
        require: CapabilityRequest[];
        optional?: CapabilityRequest[];
        budget?: { ttlMinutes?: number };
        name?: string;
        reason?: string;
      }): Promise<AgentSession>;
      // No `tools` namespace: agent.tools.list()/call() are gone, with no
      // alias.
      run(options: AgentRunOptions): AsyncIterable<RunEvent>;
      /** Typed from the real API; not implemented in mock.js — see the file header. */
      sessions?: {
        create(options: CreateSessionOptions): Promise<AgentSession>;
        get(sessionId: string): Promise<SessionSummary | null>;
        list(): Promise<SessionSummary[]>;
        terminate(sessionId: string): Promise<boolean>;
      };
      /** Typed from the real API; not implemented in mock.js — see the file header. */
      browser?: AgentBrowser;
      /** Typed from the real API; not implemented in mock.js — see the file header. */
      mcp?: AgentMcp;
      /** Typed from the real API; not implemented in mock.js — see the file header. */
      chat?: AgentChat;
    };
  }
}

export {};
