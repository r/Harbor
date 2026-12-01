/**
 * Mock implementation of the Web Agent API (the Prompt API's LanguageModel,
 * window.agent, and document.modelContext, the current WebMCP draft's
 * page-tools registry: https://webmachinelearning.github.io/webmcp/) for
 * unit/integration tests. Install on globalThis or window so your app code
 * sees the same API without a real browser or extensions.
 *
 * Usage:
 *   const mock = installWebAgentsMock(globalThis);
 *   mock.permissions.grantAll();   // the user allows what the page requests
 *   mock.languageModel.textSessionResponse = 'Mocked reply';
 *   // run your tests...
 *   mock.uninstall();
 */

function createApiError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Install the Web Agent API mock on the given global object (globalThis or window).
 * Returns a control object to configure behavior; call .uninstall() when done.
 */
export function installWebAgentsMock(global) {
  const state = {
    // What the user answers when the page asks: null = deny everything,
    // true = allow every requested scope, or a Set of the scopes they'd allow.
    permissionPolicy: null,
    // Scopes this origin holds right now, as Harbor records them.
    granted: new Set(),
    textSessionResponse: 'Mocked response',
    textSessionStreamTokens: ['Mocked ', 'streamed ', 'response'],
    textSessionError: null,
    // LanguageModel.availability(): 'available', 'downloadable', 'downloading' or 'unavailable'.
    languageModelAvailability: 'available',
    toolsList: [
      { name: 'mock-server/echo', description: 'Echo tool for tests', inputSchema: {}, serverId: 'mock-server' },
    ],
    toolCallResult: { result: 'mock result' },
    toolCallError: null,
    runOutput: 'Mocked agent run output',
    runError: null,
    // A policy refusal every policy-checked call gets, as Harbor's policy
    // engine would give it (ERR_BLOCKED_BY_POLICY, ERR_QUARANTINED), or null.
    policyRefusal: null,
  };

  // The scopes Harbor knows (extension/src/page-api/injected.ts).
  const ALL_SCOPES = [
    'model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call', 'mcp:servers.register',
    'browser:activeTab.read', 'browser:activeTab.interact', 'browser:activeTab.screenshot',
    'browser:tabs.read', 'browser:tabs.create', 'browser:navigate', 'web:fetch', 'chat:open',
    'agents:register', 'agents:discover', 'agents:invoke', 'agents:message',
  ];

  function scopesResult() {
    return Object.fromEntries(ALL_SCOPES.map(s => [s, state.granted.has(s) ? 'granted-always' : 'not-granted']));
  }

  function userAllows(scope) {
    return state.permissionPolicy === true
      || (state.permissionPolicy instanceof Set && state.permissionPolicy.has(scope));
  }

  // Like Harbor, a request grants exactly the scopes it names, never more.
  async function requestPermissions(options = {}) {
    const requested = [...new Set(options.scopes || [])];
    const denied = requested.filter(s => !state.granted.has(s) && !userAllows(s));
    if (denied.length > 0) {
      const scopes = scopesResult();
      denied.forEach(s => { scopes[s] = 'denied'; });
      return { granted: false, scopes };
    }
    requested.forEach(s => state.granted.add(s));
    return { granted: true, scopes: scopesResult() };
  }

  // Harbor runs model, tool, session and agent calls past its policy
  // engine, which can refuse them without a prompt.
  function checkPolicy() {
    if (state.policyRefusal) {
      const code = state.policyRefusal;
      throw createApiError(code, code === 'ERR_QUARANTINED'
        ? 'This site is quarantined.'
        : 'Blocked by policy.');
    }
  }

  // The grants a typed action in requestCapabilities() needs
  // (extension/src/page-api/injected.ts, scopesForTypedAction).
  function scopesForTypedAction(action) {
    if (action.startsWith('model.prompt')) return ['model:prompt'];
    if (action === 'tool.call') return ['mcp:tools.call'];
    if (action === 'browser.read.screenshot') return ['browser:activeTab.read', 'browser:activeTab.screenshot'];
    if (action.startsWith('browser.read.')) return ['browser:activeTab.read'];
    if (action.startsWith('browser.write.')) return ['browser:activeTab.interact'];
    return [];
  }

  // Like Harbor: an optional capability the site hasn't been granted is left
  // out; a required one it lacks refuses the whole session. Harbor checks
  // model:prompt for model access and mcp:tools.call for tools, then its
  // policy engine. Unlike Harbor, the mock doesn't narrow tools to the site's
  // tool allowlist or fail on a browser grant the site denied.
  async function requestCapabilities(opts = {}) {
    const optional = (opts.optional || []).filter(r => scopesForTypedAction(r.action).every(s => state.granted.has(s)));
    const all = [...(opts.require || []), ...optional];
    const llm = all.some(r => r.action.startsWith('model.prompt'));
    const tools = [];
    for (const r of all) {
      if (r.action === 'tool.call' && r.server && r.toolNames?.length) r.toolNames.forEach(t => tools.push(`${r.server}/${t}`));
      else if (r.action === 'tool.call' && r.server) tools.push(`${r.server}/*`);
    }
    for (const [needed, scope] of [[llm, 'model:prompt'], [tools.length > 0, 'mcp:tools.call']]) {
      if (needed && !state.granted.has(scope)) {
        throw createApiError('ERR_PERMISSION_DENIED', `Permission ${scope} required`);
      }
    }
    checkPolicy();
    const capabilities = {
      llm: { allowed: llm },
      tools: { allowed: tools.length > 0, allowedTools: tools },
      browser: {
        readActiveTab: all.some(r => r.action.startsWith('browser.read.')),
        interact: all.some(r => r.action.startsWith('browser.write.')),
        screenshot: all.some(r => r.action === 'browser.read.screenshot'),
      },
      ...(opts.budget ? { limits: { maxToolCalls: opts.budget.maxToolCalls } } : {}),
    };
    const sessionId = 'mock-session-' + Math.random().toString(36).slice(2);
    const text = createTextSession();
    return Object.freeze({
      sessionId,
      capabilities,
      async prompt(input) {
        if (!llm) throw new Error('Session does not have LLM access');
        return text.prompt(input);
      },
      promptStreaming(input) {
        if (!llm) throw new Error('Session does not have LLM access');
        return text.promptStreaming(input);
      },
      async callTool(tool, args) {
        if (!capabilities.tools.allowed) throw new Error('Session does not have tool access');
        if (!tools.includes(tool)) throw new Error(`Tool ${tool} not allowed in this session`);
        return agent.tools.call({ tool, args });
      },
      listAllowedTools() { return tools; },
      async terminate() {},
    });
  }

  // Harbor asks the user when a page calls the agent API without the scope.
  // The mock can't show that prompt, so it fails as Harbor does when the
  // person declines: a test then shows whether the page requested the scope
  // before using it.
  function requireScope(scope) {
    if (!state.granted.has(scope)) {
      throw createApiError('ERR_PERMISSION_DENIED', `Permission "${scope}" is required. Request it with agent.requestPermissions().`);
    }
  }

  const agentsState = {
    featureEnabled: false, // Harbor's multiAgent feature is off by default
    nextId: 1,
    pageAgentId: null,
    pageAgent: null,
    others: new Map(), // id -> { info, onInvoke, onMessage }
    messageHandlers: [],
    invokeHandlers: [],
    waiting: new Map(), // agentId -> Set of settle functions for invocations still waiting on it
  };

  // Harbor's invocation timeout (extension/src/multi-agent/messaging.ts):
  // 30 seconds unless the caller asks, capped at 5 minutes.
  function invocationTimeoutMs(requested) {
    if (typeof requested !== 'number' || Number.isNaN(requested) || requested <= 0) return 30_000;
    return Math.min(requested, 5 * 60_000);
  }

  /**
   * Run one invocation the way Harbor does: the handler gets a signal that
   * aborts when the invocation is over for the caller, Harbor answers
   * ERR_TIMEOUT when the timeout runs out and ERR_AGENT_NOT_FOUND when the
   * agent's page goes, and only an answer the agent gave carries provenance.
   */
  function runInvocation(agentId, info, handler, request) {
    const controller = new AbortController();
    const started = Date.now();
    return new Promise((resolve) => {
      let done = false;
      const settle = (response) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        agentsState.waiting.get(agentId)?.delete(gone);
        if (!response.success && !response.provenance) controller.abort();
        resolve({ executionTime: Date.now() - started, ...response });
      };
      const gone = () => settle({ success: false, error: { code: 'ERR_AGENT_NOT_FOUND', message: "The agent's page is gone" } });
      if (!agentsState.waiting.has(agentId)) agentsState.waiting.set(agentId, new Set());
      agentsState.waiting.get(agentId).add(gone);
      const timer = setTimeout(
        () => settle({ success: false, error: { code: 'ERR_TIMEOUT', message: 'Invocation timed out' } }),
        invocationTimeoutMs(request.timeout),
      );
      Promise.resolve()
        .then(() => handler({ ...request, signal: controller.signal }))
        .then(
          (result) => settle({ success: true, result, provenance: provenanceOf(info) }),
          // In Harbor a page agent's handler that throws still answers, as ERR_HANDLER_FAILED.
          (e) => settle({
            success: false,
            error: { code: 'ERR_HANDLER_FAILED', message: e instanceof Error ? e.message : String(e) },
            provenance: provenanceOf(info),
          }),
        );
    });
  }

  function checkFeature() {
    if (!agentsState.featureEnabled) {
      throw createApiError('ERR_FEATURE_DISABLED', 'Feature "multiAgent" is not enabled. Enable it in Web Agents API settings.');
    }
  }

  // Which site's agent sent an answer, as Harbor stamps it (extension/src/multi-agent/messaging.ts).
  function provenanceOf(info) {
    return info ? { source: 'agent', origin: info.origin, agentId: info.id } : undefined;
  }

  function makeAgentInfo(options) {
    const now = Date.now();
    return {
      id: `agent-mock-${agentsState.nextId++}`,
      name: options.name,
      description: options.description,
      capabilities: options.capabilities || [],
      tags: options.tags || [],
      status: 'active',
      origin: 'http://localhost',
      acceptsInvocations: options.acceptsInvocations ?? true,
      acceptsMessages: options.acceptsMessages ?? true,
      registeredAt: now,
      lastActiveAt: now,
    };
  }

  function summarize(info) {
    return {
      id: info.id,
      name: info.name,
      description: info.description,
      capabilities: info.capabilities,
      tags: info.tags,
      status: info.status,
      sameOrigin: true,
      isRemote: false,
    };
  }

  // Every agent on the site, this page's own included (Harbor's discover and list both return it).
  function allAgents() {
    const others = [...agentsState.others.values()].map(o => o.info);
    return agentsState.pageAgent ? [agentsState.pageAgent, ...others] : others;
  }

  function requirePageAgent(message) {
    if (!agentsState.pageAgentId) throw createApiError('ERR_NOT_REGISTERED', message);
    return agentsState.pageAgentId;
  }

  function removeOther(agentId) {
    agentsState.others.delete(agentId);
    for (const gone of [...(agentsState.waiting.get(agentId) ?? [])]) gone();
    agentsState.waiting.delete(agentId);
  }

  // agent.agents: the methods and shapes from extension/src/page-api/injected.ts.
  // Not mocked: subscribe/unsubscribe, broadcast, orchestrate.*, remote and
  // cross-origin agents.
  const agents = {
    async register(options) {
      checkFeature();
      if (!options?.name) throw createApiError('ERR_INVALID_REQUEST', 'Missing name');
      requireScope('agents:register');
      const info = makeAgentInfo(options);
      agentsState.pageAgentId = info.id;
      agentsState.pageAgent = info;
      return { ...info };
    },
    async unregister(agentId) {
      checkFeature();
      const id = agentId || agentsState.pageAgentId;
      if (!id) throw new Error('Agent not registered');
      requireScope('agents:register');
      if (id === agentsState.pageAgentId) {
        agentsState.pageAgentId = null;
        agentsState.pageAgent = null;
      } else if (agentsState.others.has(id)) {
        // Another tab's agent on this site, which Harbor lets the site unregister.
        removeOther(id);
      } else {
        // Harbor answers this for another site's agent too, so it doesn't reveal one.
        throw createApiError('ERR_AGENT_NOT_FOUND', 'Agent not found');
      }
    },
    async getInfo(agentId) {
      checkFeature();
      if (agentId === agentsState.pageAgentId) return { ...agentsState.pageAgent };
      const other = agentsState.others.get(agentId);
      return other ? { ...other.info } : null;
    },
    async discover(query = {}) {
      checkFeature();
      requireScope('agents:discover');
      if (query.includeSameOrigin === false) return { agents: [], total: 0 };
      const found = allAgents().filter(info =>
        info.status === 'active'
        && (!query.name || info.name.toLowerCase().includes(query.name.toLowerCase()))
        && (!query.capabilities?.length || query.capabilities.some(c => info.capabilities.includes(c)))
        && (!query.tags?.length || query.tags.some(t => info.tags.includes(t))));
      return { agents: found.map(summarize), total: found.length };
    },
    async list() {
      checkFeature();
      return allAgents().map(({ id, name, status }) => ({ id, name, status }));
    },
    async invoke(agentId, request) {
      checkFeature();
      if (!agentId || !request) throw createApiError('ERR_INVALID_REQUEST', 'Missing agentId or request');
      requireScope('agents:invoke');
      checkPolicy();
      const from = requirePageAgent('Must register as an agent before invoking others');
      const target = agentsState.others.get(agentId);
      // Error codes and messages from extension/src/multi-agent/messaging.ts.
      if (!target) return { success: false, error: { code: 'ERR_AGENT_NOT_FOUND', message: 'Target agent not found' } };
      if (!target.info.acceptsInvocations) {
        return { success: false, error: { code: 'ERR_AGENT_NOT_ACCEPTING', message: 'Target agent does not accept invocations' } };
      }
      if (!target.onInvoke) {
        return { success: false, error: { code: 'ERR_AGENT_NOT_ACCEPTING', message: 'Target agent has no invocation handler' } };
      }
      return runInvocation(agentId, target.info, target.onInvoke, { ...request, from });
    },
    async send(agentId, payload) {
      checkFeature();
      if (!agentId) throw createApiError('ERR_INVALID_REQUEST', 'Missing agentId');
      requireScope('agents:message');
      checkPolicy();
      const from = requirePageAgent('Must register as an agent before sending messages');
      const target = agentsState.others.get(agentId);
      if (!target?.onMessage) return { delivered: false };
      target.onMessage({
        id: `msg-mock-${agentsState.nextId++}`, from, to: agentId, type: 'request', payload, timestamp: Date.now(),
        provenance: provenanceOf(agentsState.pageAgent),
      });
      return { delivered: true };
    },
    onMessage(handler) {
      checkFeature();
      agentsState.messageHandlers.push(handler);
      return () => { agentsState.messageHandlers = agentsState.messageHandlers.filter(h => h !== handler); };
    },
    onInvoke(handler) {
      checkFeature();
      agentsState.invokeHandlers.push(handler);
      return () => { agentsState.invokeHandlers = agentsState.invokeHandlers.filter(h => h !== handler); };
    },
  };

  const agent = {
    requestPermissions,
    requestCapabilities,
    permissions: {
      list: async () => ({ origin: 'http://localhost', scopes: scopesResult() }),
    },
    agents,
    tools: {
      list: async () => state.toolsList,
      call: async ({ tool, args }) => {
        checkPolicy();
        if (state.toolCallError) {
          const e = createApiError(state.toolCallError.code || 'ERR_TOOL_FAILED', state.toolCallError.message || 'Tool failed');
          throw e;
        }
        return state.toolCallResult;
      },
    },
    run: async function* (options) {
      if (state.policyRefusal) {
        yield { type: 'error', error: { code: state.policyRefusal, message: 'Blocked by policy.' } };
        return;
      }
      if (state.runError) {
        yield { type: 'error', error: { code: state.runError.code || 'ERR_AGENT_FAILED', message: state.runError.message || 'Run failed' } };
        return;
      }
      yield { type: 'status', message: 'Starting...' };
      yield { type: 'token', token: state.runOutput };
      yield { type: 'final', output: state.runOutput };
    },
  };

  function checkTextSessionError() {
    checkPolicy();
    if (state.textSessionError) {
      throw createApiError(state.textSessionError.code || 'ERR_MODEL_FAILED', state.textSessionError.message || 'Model failed');
    }
  }

  function createTextSession(sessionOptions = {}) {
    const sessionId = 'mock-session-' + Math.random().toString(36).slice(2);
    return {
      sessionId,
      async prompt(input) {
        checkTextSessionError();
        return state.textSessionResponse;
      },
      async *promptStreaming(input) {
        checkTextSessionError();
        for (const token of (state.textSessionStreamTokens || [state.textSessionResponse])) {
          if (token) yield token;
        }
      },
      async destroy() {},
    };
  }

  // LanguageModel: the Prompt API global that replaced window.ai.
  // Only the pieces spec/testing's harness contract calls for: static
  // availability()/create(), prompt(), promptStreaming() (a ReadableStream of
  // deltas), append(), clone(), measureContextUsage(), contextUsage,
  // contextWindow and destroy(). Not mocked: samplingMode, oncontextoverflow,
  // responseConstraint and tools.

  function domException(name, message) {
    return new DOMException(message, name);
  }

  // A non-"text" expected input/output type, or a non-empty tools list,
  // makes the model unavailable for those options (the real API never
  // supports them).
  function hasUnsupportedCoreOptions(options = {}) {
    const nonText = (list) => (list || []).some((entry) => entry?.type && entry.type !== 'text');
    return nonText(options.expectedInputs) || nonText(options.expectedOutputs) || (options.tools || []).length > 0;
  }

  function normalizeMessages(input) {
    return typeof input === 'string' ? [{ role: 'user', content: input }] : [...(input || [])];
  }

  function validateMessages(messages) {
    messages.forEach((message, index) => {
      if (message.role === 'system' && index !== 0) {
        throw new TypeError('A "system" message must be the first message.');
      }
      if (message.prefix) {
        if (message.role !== 'assistant') throw domException('SyntaxError', 'A "prefix" message must have role "assistant".');
        if (index !== messages.length - 1) throw domException('SyntaxError', 'A "prefix" message must be the last message.');
      }
    });
  }

  function checkLanguageModelPolicy() {
    if (state.policyRefusal) {
      throw domException('NotAllowedError', state.policyRefusal === 'ERR_QUARANTINED'
        ? 'This site is quarantined.'
        : 'Blocked by policy.');
    }
  }

  function languageModelErrorToThrow() {
    if (!state.textSessionError) return null;
    return domException('OperationError', state.textSessionError.message || 'Model failed');
  }

  // Internal marker so `new LanguageModel()` can reject direct construction
  // (per the spec) while create()/clone() still build instances.
  const internalConstruct = Symbol('languageModel.internalConstruct');

  class LanguageModel extends EventTarget {
    #history = [];
    #chars = 0;
    #destroyedReason = null;

    constructor(marker) {
      super();
      if (marker !== internalConstruct) {
        throw new TypeError('Illegal constructor');
      }
    }

    static async availability(options = {}) {
      if (hasUnsupportedCoreOptions(options)) return 'unavailable';
      return state.languageModelAvailability;
    }

    static async create(options = {}) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? domException('AbortError', 'The operation was aborted.');
      }
      const initialPrompts = options.initialPrompts || [];
      validateMessages(initialPrompts);
      if (hasUnsupportedCoreOptions(options)) {
        throw domException('NotSupportedError', 'Only "text" input/output and no tools are supported.');
      }
      if (await LanguageModel.availability(options) === 'unavailable') {
        throw domException('NotSupportedError', 'The model is not available.');
      }
      // A policy refusal (quarantine, a blocking rule) is checked on
      // generation calls, like Harbor's own text-session backend; it
      // doesn't block creating the session itself.
      // Like Harbor: create() shows its own permission prompt for
      // model:prompt instead of requiring requestPermissions() first.
      if (!state.granted.has('model:prompt')) {
        if (userAllows('model:prompt')) {
          state.granted.add('model:prompt');
        } else {
          throw domException('NotAllowedError', 'Permission "model:prompt" was denied.');
        }
      }
      if (typeof options.monitor === 'function') {
        options.monitor(new EventTarget());
      }
      const session = new LanguageModel(internalConstruct);
      session.#history = initialPrompts.map((m) => ({ ...m }));
      session.#chars = initialPrompts.reduce((sum, m) => sum + String(m.content ?? '').length, 0);
      if (options.signal) {
        options.signal.addEventListener('abort', () => session.destroy(), { once: true });
      }
      return session;
    }

    #checkUsable() {
      checkLanguageModelPolicy();
      if (this.#destroyedReason) throw this.#destroyedReason;
    }

    #append(messages) {
      validateMessages(messages);
      this.#history.push(...messages.map((m) => ({ ...m })));
      this.#chars += messages.reduce((sum, m) => sum + String(m.content ?? '').length, 0);
    }

    async prompt(input, options = {}) {
      this.#checkUsable();
      if (options.signal?.aborted) throw options.signal.reason ?? domException('AbortError', 'The operation was aborted.');
      const error = languageModelErrorToThrow();
      this.#append(normalizeMessages(input));
      if (error) throw error;
      this.#append([{ role: 'assistant', content: state.textSessionResponse }]);
      return state.textSessionResponse;
    }

    promptStreaming(input, options = {}) {
      this.#checkUsable();
      this.#append(normalizeMessages(input));
      const error = languageModelErrorToThrow();
      const tokens = state.textSessionStreamTokens || [state.textSessionResponse];
      const append = (text) => this.#append([{ role: 'assistant', content: text }]);
      return new ReadableStream({
        start(controller) {
          if (error) {
            controller.error(error);
            return;
          }
          let full = '';
          for (const token of tokens) {
            if (!token) continue;
            controller.enqueue(token);
            full += token;
          }
          append(full);
          controller.close();
        },
      });
    }

    async append(input, options = {}) {
      this.#checkUsable();
      if (options.signal?.aborted) throw options.signal.reason ?? domException('AbortError', 'The operation was aborted.');
      this.#append(normalizeMessages(input));
    }

    async measureContextUsage(input, options = {}) {
      this.#checkUsable();
      const extra = normalizeMessages(input).reduce((sum, m) => sum + String(m.content ?? '').length, 0);
      return (this.#chars + extra) / 4;
    }

    get contextUsage() {
      return this.#chars / 4;
    }

    get contextWindow() {
      // Infinity: like Harbor, the mock's backend doesn't have a known window.
      return Infinity;
    }

    async clone(options = {}) {
      this.#checkUsable();
      if (options.signal?.aborted) throw options.signal.reason ?? domException('AbortError', 'The operation was aborted.');
      const copy = new LanguageModel(internalConstruct);
      copy.#history = this.#history.map((m) => ({ ...m }));
      copy.#chars = this.#chars;
      return copy;
    }

    destroy() {
      if (this.#destroyedReason) return;
      this.#destroyedReason = domException('AbortError', 'The session was destroyed.');
    }
  }

  // document.modelContext: the current WebMCP draft's page-tools registry
  // (https://webmachinelearning.github.io/webmcp/). Mocked here, not in
  // extension/src/page-api/: a page registers its own tools and calls them
  // directly, with no permission prompt and no trip through Harbor.
  //
  // Not mocked: actually reaching another frame with exposedTo/fromOrigins
  // (both are validated, but have no effect — Harbor's polyfill injects
  // into the top frame only, same as the real extension) and the
  // declarative form API, which Harbor doesn't implement either.

  const SPEC_HINTS = ['readOnlyHint', 'untrustedContentHint', 'consequentialHint', 'debugging'];

  function toolAnnotations(annotations) {
    const out = {};
    for (const hint of SPEC_HINTS) out[hint] = Boolean(annotations?.[hint]);
    return out;
  }

  function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  /**
   * WebIDL's USVString conversion, matching the real injected.ts: a missing
   * (`undefined`) value becomes `""`; a present non-string value (`42`)
   * still goes through WebIDL's own ToString() first (`"42"`, not dropped);
   * a string with a lone (unpaired) surrogate gets that code unit replaced
   * with U+FFFD.
   */
  function toUSVString(value) {
    const asString = typeof value === 'string' ? value : value === undefined ? '' : String(value);
    return typeof asString.toWellFormed === 'function' ? asString.toWellFormed() : asString;
  }

  // JSON.stringify(undefined) returns undefined rather than throwing; the
  // spec treats both as reasons to reject.
  function checkSerializable(value, label) {
    if (value === undefined) return;
    if (!isPlainObject(value)) throw new TypeError(`${label} must be an object`);
    let serialized;
    try {
      serialized = JSON.stringify(value);
    } catch (e) {
      throw e;
    }
    if (serialized === undefined) throw new TypeError(`${label} could not be serialized`);
  }

  class ToolActivatedEvent extends Event {
    constructor(type, eventInitDict = {}) {
      super(type, eventInitDict);
      this.toolName = eventInitDict.toolName ?? '';
    }
  }

  class ToolCancelEvent extends Event {
    constructor(type, eventInitDict = {}) {
      super(type, eventInitDict);
      this.toolName = eventInitDict.toolName ?? '';
    }
  }

  // A registered tool, as getTools() returns it: the Tool interface from the
  // draft, distinct from the ToolDescriptor agent.tools.list() reports.
  function makeTool(registered) {
    return Object.freeze({
      name: registered.name,
      title: registered.title,
      description: registered.description,
      inputSchema: registered.inputSchema ?? null,
      outputSchema: registered.outputSchema ?? null,
      source: global.window ?? global,
      origin: modelContextState.origin,
      annotations: registered.annotations ?? null,
    });
  }

  function isPotentiallyTrustworthyOrigin(originString) {
    let url;
    try {
      url = new URL(originString);
    } catch {
      return false;
    }
    if (url.protocol === 'https:' || url.protocol === 'wss:' || url.protocol === 'file:') return true;
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  }

  const modelContextState = {
    // Registered tools, by name.
    tools: new Map(),
    // This document's origin, as getTools()'s Tool.origin reports it.
    origin: 'http://localhost',
  };

  const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
  const ASCII_WHITESPACE_ONLY = /^[\t\n\f\r ]*$/;

  // ECMAScript object, arrays included — not a string, number, boolean,
  // null, bigint or symbol. Used for executeTool()'s inputObject, which
  // the spec types as `object` (any ECMAScript object), unlike
  // isPlainObject above (used for inputSchema/outputSchema, and for
  // annotations).
  function isEcmaObject(value) {
    return value !== null && (typeof value === 'object' || typeof value === 'function');
  }

  /**
   * Runs a registered tool's execute callback the way executeTool() does:
   * toolactivated fires right after invoking it, not once it settles; on
   * abort, the returned promise rejects with the caller's reason first,
   * then the callback's own signal aborts with an AbortError DOMException,
   * then toolcancel fires — all deferred a whole task past the rejection,
   * so the caller's own .then()/.catch() sees the rejection first, and an
   * abort requested in the same task as a settlement can never lose that
   * race (see `abortRequested` below).
   */
  function runExecuteTool(dispatch, registered, input, callerSignal) {
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      let settled = false;
      // Set synchronously by onAbort, before anything else, so the
      // success/failure path below can never settle this promise after an
      // abort that already happened in the same task — it only checks this
      // flag, not microtask/macrotask ordering, which differs between
      // engines (see injected.ts's own version of this fix). `finish`
      // removes the caller's abort listener as part of settling, in this
      // same synchronous step, not in a later .finally(): once settled, a
      // caller that aborts its controller right afterwards (a common
      // cleanup pattern) must find no listener left to fire.
      let abortRequested = false;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        if (callerSignal) callerSignal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        abortRequested = true;
        // Deferred a whole task, not just a microtask: a caller that calls
        // abort() and only attaches its own .catch() afterwards (in a
        // later statement) must still see that reaction queued before
        // this step's own abort/toolcancel work — which needs the
        // rejection itself to wait until the caller's synchronous code,
        // including that later .catch(), has already run.
        setTimeout(() => {
          finish(() => reject(callerSignal.reason));
          queueMicrotask(() => {
            controller.abort(new DOMException('The operation was aborted.', 'AbortError'));
            dispatch(new ToolCancelEvent('toolcancel', { toolName: registered.name }));
          });
        }, 0);
      };
      callerSignal?.addEventListener('abort', onAbort, { once: true });

      let resultPromise;
      try {
        resultPromise = registered.execute(input, { signal: controller.signal });
      } catch (e) {
        resultPromise = Promise.reject(e);
      }
      dispatch(new ToolActivatedEvent('toolactivated', { toolName: registered.name }));

      Promise.resolve(resultPromise).then(
        (result) => {
          if (abortRequested) return;
          let serialized;
          try {
            serialized = JSON.stringify(result);
          } catch (e) {
            finish(() => reject(new DOMException(e instanceof Error ? e.message : String(e), 'OperationError')));
            return;
          }
          if (serialized === undefined) {
            finish(() => reject(new DOMException('The tool result could not be serialized', 'OperationError')));
            return;
          }
          finish(() => resolve(serialized));
        },
        (e) => {
          if (abortRequested) return;
          finish(() => reject(new DOMException(e instanceof Error ? e.message : String(e), 'OperationError')));
        },
      );
    });
  }

  class ModelContext extends EventTarget {
    registerTool(tool, options = {}) {
      if (!tool || typeof tool.execute !== 'function') {
        return Promise.reject(new TypeError('registerTool requires an execute callback; there is no "handler" alias'));
      }
      try {
        checkSerializable(tool.inputSchema, 'inputSchema');
        checkSerializable(tool.outputSchema, 'outputSchema');
        if (typeof tool.name !== 'string' || !TOOL_NAME_PATTERN.test(tool.name)) {
          throw new DOMException('registerTool: name must be 1-128 ASCII letters, digits, "_", "-" or "."', 'InvalidStateError');
        }
        if (typeof tool.description !== 'string' || ASCII_WHITESPACE_ONLY.test(tool.description)) {
          throw new DOMException('registerTool: description must not be empty or all whitespace', 'InvalidStateError');
        }
        if (modelContextState.tools.has(tool.name)) {
          throw new DOMException(`registerTool: a tool named "${tool.name}" is already registered`, 'InvalidStateError');
        }
        if (options.signal?.aborted) throw options.signal.reason;
        // Each exposedTo entry is validated the way the spec requires, but
        // has no effect: Harbor's polyfill runs in the top frame only, so
        // there's no other frame to expose a tool to.
        for (const origin of options.exposedTo ?? []) {
          if (!isPotentiallyTrustworthyOrigin(origin)) {
            throw new DOMException(`"${origin}" is not a potentially trustworthy origin`, 'SecurityError');
          }
        }
      } catch (e) {
        return Promise.reject(e);
      }
      const { signal } = options;
      const registered = {
        name: tool.name,
        title: toUSVString(tool.title),
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        execute: tool.execute,
        annotations: tool.annotations ? toolAnnotations(tool.annotations) : null,
      };
      modelContextState.tools.set(tool.name, registered);
      this.dispatchEvent(new Event('toolchange'));
      if (signal) {
        signal.addEventListener('abort', () => {
          if (modelContextState.tools.get(tool.name) === registered) {
            modelContextState.tools.delete(tool.name);
            this.dispatchEvent(new Event('toolchange'));
          }
        }, { once: true });
      }
      // Everything above is synchronous, matching the real injected.ts's
      // own synchronous steps; only resolving the promise is deferred to a
      // later task, so a signal aborted synchronously right after this
      // call still rejects it — the abort listener's own reject (below)
      // settles the promise before this deferred resolve can.
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn) => { if (!settled) { settled = true; fn(); } };
        if (signal) signal.addEventListener('abort', () => finish(() => reject(signal.reason)), { once: true });
        setTimeout(() => finish(() => resolve(undefined)), 0);
      });
    }

    waitForToolsUntil(promise) {
      if (arguments.length === 0) throw new TypeError('waitForToolsUntil requires a promise');
      // The mock has no page_tools.sync flush to delay; it only tracks the
      // promise so a test can observe that it was passed one. (Harbor's own
      // single 10-second deadline, counted from the first outstanding call,
      // isn't simulated here — there's no flush timing to hold.)
      modelContextState.lastWaitFor = promise;
      return undefined;
    }

    async getTools(options = {}) {
      for (const origin of options.fromOrigins ?? []) {
        if (!isPotentiallyTrustworthyOrigin(origin)) {
          throw new DOMException(`"${origin}" is not a potentially trustworthy origin`, 'SecurityError');
        }
      }
      // fromOrigins adds nothing: no other frame is reachable, so the
      // result is always this document's own tools.
      return [...modelContextState.tools.values()]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(makeTool);
    }

    executeTool(tool, inputObject, options = {}) {
      try {
        const registered = modelContextState.tools.get(tool?.name);
        if (!registered) {
          throw new DOMException(`Tool "${tool?.name}" is not registered`, 'NotFoundError');
        }
        if (options.signal?.aborted) {
          // Already aborted: reject promptly with the reason; execute()
          // never runs, and toolcancel never fires — the execution never
          // started.
          throw options.signal.reason;
        }
        let input;
        if (inputObject === undefined) {
          input = {};
        } else if (isEcmaObject(inputObject)) {
          input = inputObject; // arrays included
        } else {
          throw new TypeError('executeTool: inputObject must be an object');
        }
        return runExecuteTool((event) => this.dispatchEvent(event), registered, input, options.signal);
      } catch (e) {
        return Promise.reject(e);
      }
    }
  }

  // EventHandler IDL attributes (ontoolchange, etc.): assigning them adds/
  // replaces a single listener, like the real event-handler-content-attribute behavior.
  for (const name of ['toolchange', 'toolactivated', 'toolcancel']) {
    const handlers = new WeakMap();
    Object.defineProperty(ModelContext.prototype, `on${name}`, {
      get() { return handlers.get(this) ?? null; },
      set(fn) {
        const previous = handlers.get(this);
        if (previous) this.removeEventListener(name, previous);
        if (typeof fn === 'function') {
          this.addEventListener(name, fn);
          handlers.set(this, fn);
        } else {
          handlers.delete(this);
        }
      },
    });
  }

  const modelContext = new ModelContext();

  const original = {
    LanguageModel: global.LanguageModel,
    agent: global.agent,
    document: global.document,
    ToolActivatedEvent: global.ToolActivatedEvent,
    ToolCancelEvent: global.ToolCancelEvent,
  };
  global.LanguageModel = LanguageModel;
  global.agent = agent;
  global.ToolActivatedEvent = ToolActivatedEvent;
  global.ToolCancelEvent = ToolCancelEvent;
  // document.modelContext is a [SameObject]: keep any existing `document`
  // (e.g. under jsdom) and add modelContext to it, rather than replacing it.
  const createdDocument = !global.document;
  if (createdDocument) global.document = {};
  global.document.modelContext = modelContext;

  const control = {
    uninstall() {
      global.LanguageModel = original.LanguageModel;
      global.agent = original.agent;
      global.ToolActivatedEvent = original.ToolActivatedEvent;
      global.ToolCancelEvent = original.ToolCancelEvent;
      if (createdDocument) delete global.document;
      else delete global.document.modelContext;
    },
    permissions: {
      /** The user allows every scope the page requests. Nothing is granted until it asks. */
      grantAll() { state.permissionPolicy = true; },
      /** The user denies every request, and any earlier grant is revoked. */
      denyAll() { state.permissionPolicy = null; state.granted.clear(); },
      /** These scopes are already granted (say, from an earlier visit); the user allows only these. */
      grantScopes(scopes) {
        state.permissionPolicy = new Set(scopes || []);
        state.granted = new Set(scopes || []);
      },
    },
    policy: {
      /**
       * Harbor's policy engine refuses every model, tool, session and agent
       * call with this code until reset(): 'ERR_BLOCKED_BY_POLICY' (a user or
       * organization rule) or 'ERR_QUARANTINED' (the watchdog quarantined the site).
       */
      refuse(code = 'ERR_BLOCKED_BY_POLICY') { state.policyRefusal = code; },
      /** Calls go through again. */
      reset() { state.policyRefusal = null; },
    },
    agents: {
      /** Off by default, like Harbor's multiAgent feature: agent.agents calls fail with ERR_FEATURE_DISABLED. Set to true to turn it on. */
      get featureEnabled() { return agentsState.featureEnabled; },
      set featureEnabled(v) { agentsState.featureEnabled = v; },
      /** The agent this page registered, or null. */
      get pageAgent() { return agentsState.pageAgent ? { ...agentsState.pageAgent } : null; },
      /**
       * Add an agent as if another tab on this site had registered it.
       * `onInvoke(request)` answers agent.agents.invoke(); `onMessage(message)` receives agent.agents.send().
       */
      addAgent(options, { onInvoke, onMessage } = {}) {
        const info = makeAgentInfo(options);
        agentsState.others.set(info.id, { info, onInvoke, onMessage });
        return { ...info };
      },
      /** The agent's page goes: invocations waiting on it fail at once with ERR_AGENT_NOT_FOUND. */
      removeAgent(agentId) { removeOther(agentId); },
      /**
       * Have another agent invoke this page; runs the page's onInvoke handler,
       * whose request.signal aborts if the invocation times out.
       */
      async invokePage(fromAgentId, request) {
        const handler = agentsState.invokeHandlers[0];
        if (!agentsState.pageAgentId || !handler) {
          return { success: false, error: { code: 'ERR_AGENT_NOT_ACCEPTING', message: 'Target agent has no invocation handler' } };
        }
        return runInvocation(agentsState.pageAgentId, agentsState.pageAgent, handler, { ...request, from: fromAgentId });
      },
      /** Deliver a message from another agent to the page's onMessage handlers. */
      sendToPage(fromAgentId, payload) {
        const message = {
          id: `msg-mock-${agentsState.nextId++}`, from: fromAgentId, to: agentsState.pageAgentId, type: 'request', payload, timestamp: Date.now(),
          provenance: provenanceOf(agentsState.others.get(fromAgentId)?.info),
        };
        agentsState.messageHandlers.forEach(h => h(message));
        return message;
      },
    },
    languageModel: {
      // Also drives agent.requestCapabilities()'s session, which shares the
      // same backend in Harbor.
      get textSessionResponse() { return state.textSessionResponse; },
      set textSessionResponse(v) { state.textSessionResponse = v; },
      get textSessionStreamTokens() { return state.textSessionStreamTokens; },
      set textSessionStreamTokens(v) { state.textSessionStreamTokens = v; },
      get nextError() { return state.textSessionError; },
      set nextError(v) { state.textSessionError = v; },
      get availability() { return state.languageModelAvailability; },
      set availability(v) { state.languageModelAvailability = v; },
    },
    agent: {
      get toolsList() { return state.toolsList; },
      set toolsList(v) { state.toolsList = v; },
      get toolCallResult() { return state.toolCallResult; },
      set toolCallResult(v) { state.toolCallResult = v; },
      get toolCallError() { return state.toolCallError; },
      set toolCallError(v) { state.toolCallError = v; },
      get runOutput() { return state.runOutput; },
      set runOutput(v) { state.runOutput = v; },
      get runError() { return state.runError; },
      set runError(v) { state.runError = v; },
    },
    modelContext: {
      /** The document's own tools, as document.modelContext.getTools() would return them. */
      get tools() { return [...modelContextState.tools.values()].map(makeTool); },
      /** The origin document.modelContext.getTools() reports on each Tool; 'http://localhost' by default. */
      get origin() { return modelContextState.origin; },
      set origin(v) { modelContextState.origin = v; },
      /** The promise passed to the last waitForToolsUntil() call, or undefined. */
      get lastWaitFor() { return modelContextState.lastWaitFor; },
    },
  };

  return control;
}
