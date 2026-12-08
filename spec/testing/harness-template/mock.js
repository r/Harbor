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
    // Tools allowlisted for mcp:tools.call, as `requestPermissions({ tools })`
    // accumulates them. Harbor offers agent.run() no installed tool that
    // isn't in here, however mcp:tools.call itself stands.
    allowedTools: new Set(),
    textSessionResponse: 'Mocked response',
    textSessionStreamTokens: ['Mocked ', 'streamed ', 'response'],
    textSessionError: null,
    // LanguageModel.availability(): 'available', 'downloadable', 'downloading' or 'unavailable'.
    languageModelAvailability: 'available',
    runOutput: 'Mocked agent run output',
    runError: null,
    // A policy refusal every policy-checked call gets, as Harbor's policy
    // engine would give it (ERR_BLOCKED_BY_POLICY, ERR_QUARANTINED), or null.
    policyRefusal: null,
    // Mirrors injected.ts's liveFlags defaults: the first three default on,
    // the last two off, until the person changes them in Harbor's sidebar.
    featureFlags: {
      textGeneration: true,
      toolCalling: true,
      toolAccess: true,
      browserInteraction: false,
      browserControl: false,
    },
  };

  // The scopes Harbor knows (extension/src/page-api/injected.ts).
  const ALL_SCOPES = [
    'model:prompt', 'model:tools', 'mcp:tools.list', 'mcp:tools.call', 'mcp:servers.register',
    'browser:activeTab.read', 'browser:activeTab.interact', 'browser:activeTab.screenshot',
    'browser:tabs.read', 'browser:tabs.create', 'browser:navigate', 'web:fetch', 'chat:open',
  ];

  function scopesResult() {
    return Object.fromEntries(ALL_SCOPES.map(s => [s, state.granted.has(s) ? 'granted-always' : 'not-granted']));
  }

  function userAllows(scope) {
    return state.permissionPolicy === true
      || (state.permissionPolicy instanceof Set && state.permissionPolicy.has(scope));
  }

  // Like Harbor, a malformed call rejects with TypeError before asking
  // anything, and a request grants exactly the scopes it names, never more.
  async function requestPermissions(options) {
    if (!options || typeof options !== 'object') {
      throw new TypeError('requestPermissions needs an options object with a scopes list');
    }
    const { scopes, reason, tools } = options;
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new TypeError('requestPermissions needs a non-empty scopes list');
    }
    const unknown = scopes.find(s => !ALL_SCOPES.includes(s));
    if (unknown !== undefined) {
      throw new TypeError(`requestPermissions was given an unknown scope: ${String(unknown)}`);
    }
    if (reason !== undefined && typeof reason !== 'string') {
      throw new TypeError('requestPermissions reason must be a string');
    }
    if (tools !== undefined && (!Array.isArray(tools) || !tools.every(t => typeof t === 'string'))) {
      throw new TypeError('requestPermissions tools must be a list of strings');
    }
    const requested = [...new Set(scopes)];
    const denied = requested.filter(s => !state.granted.has(s) && !userAllows(s));
    if (denied.length > 0) {
      const scopes = scopesResult();
      denied.forEach(s => { scopes[s] = 'denied'; });
      return { granted: false, scopes, allowedTools: [...state.allowedTools] };
    }
    requested.forEach(s => state.granted.add(s));
    // Tools accumulate across requests, the way Harbor's allowlist does;
    // a request naming no tools leaves the existing allowlist alone.
    (options.tools || []).forEach(t => state.allowedTools.add(t));
    return { granted: true, scopes: scopesResult(), allowedTools: [...state.allowedTools] };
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
  // (extension/src/page-api/injected.ts, scopesForTypedAction). There is no
  // 'tool.call' action: a session can no longer get tool access at all
  // — a page reaches its own tools through document.modelContext,
  // and the person's installed tools only through agent.run()/agent.chat.open().
  function scopesForTypedAction(action) {
    if (action.startsWith('model.prompt')) return ['model:prompt'];
    if (action === 'browser.read.screenshot') return ['browser:activeTab.screenshot'];
    if (action.startsWith('browser.read.')) return ['browser:activeTab.read'];
    if (action.startsWith('browser.write.')) return ['browser:activeTab.interact'];
    return [];
  }

  // Like Harbor: an optional capability the site hasn't been granted is left
  // out; a required one it lacks refuses the whole session. Harbor checks
  // model:prompt for model access and the matching browser:activeTab.*
  // grant for each browser capability, then its policy engine.
  async function requestCapabilities(opts = {}) {
    const optional = (opts.optional || []).filter(r => scopesForTypedAction(r.action).every(s => state.granted.has(s)));
    const all = [...(opts.require || []), ...optional];
    const llm = all.some(r => r.action.startsWith('model.prompt'));
    if (llm && !state.granted.has('model:prompt')) {
      throw createApiError('ERR_PERMISSION_DENIED', 'Permission model:prompt required');
    }
    // An optional browser capability without its grant was already left out
    // above, so this only refuses a required one.
    for (const r of all) {
      if (!r.action.startsWith('browser.')) continue;
      for (const scope of scopesForTypedAction(r.action)) {
        if (!state.granted.has(scope)) {
          throw createApiError('ERR_PERMISSION_DENIED', `Permission ${scope} required`);
        }
      }
    }
    checkPolicy();
    const capabilities = {
      llm: { allowed: llm },
      browser: {
        readActiveTab: all.some(r => r.action.startsWith('browser.read.') && r.action !== 'browser.read.screenshot'),
        interact: all.some(r => r.action.startsWith('browser.write.')),
        screenshot: all.some(r => r.action === 'browser.read.screenshot'),
      },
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
      async terminate() {},
    });
  }

  // window.agent.capabilities() (extension/src/page-api/injected.ts): synchronous,
  // the recommended way to feature-detect. `scopes` lists every scope Harbor
  // defines, not just the ones this origin holds — call permissions.list() for that.
  function capabilities() {
    const f = state.featureFlags;
    return {
      apiVersion: '2.0.0',
      features: { ...f },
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
      scopes: [...ALL_SCOPES],
    };
  }

  const agent = {
    requestPermissions,
    requestCapabilities,
    capabilities,
    permissions: {
      list: async () => ({ origin: 'http://localhost', scopes: scopesResult(), allowedTools: [...state.allowedTools] }),
    },
    // No `tools` namespace: agent.tools.list()/call() are gone, with no
    // alias. A page reaches its own tools through
    // document.modelContext; the person's installed tools only through
    // run() below (or agent.chat.open()).
    run: async function* (options) {
      // Harbor checks the toolCalling flag, then both model:prompt and
      // model:tools, before it starts a run — and never throws; every
      // refusal is an `error` event (extension/src/page-api/background.ts).
      if (!state.featureFlags.toolCalling) {
        yield { type: 'error', error: { code: 'ERR_FEATURE_DISABLED', message: 'Agentic Tool Use is disabled' } };
        return;
      }
      for (const scope of ['model:prompt', 'model:tools']) {
        if (!state.granted.has(scope)) {
          yield { type: 'error', error: { code: 'ERR_PERMISSION_DENIED', message: `Permission ${scope} required` } };
          return;
        }
      }
      if (state.policyRefusal) {
        yield { type: 'error', error: { code: state.policyRefusal, message: 'Blocked by policy.' } };
        return;
      }
      if (state.runError) {
        yield { type: 'error', error: { code: state.runError.code || 'ERR_AGENT_FAILED', message: state.runError.message || 'Run failed' } };
        return;
      }
      // Real event types are only thinking | tool_call | tool_result | final
      // | error (extension/src/page-api/injected.ts). There is no `status`
      // or `token` event, no `error` field on `tool_result`, and `final`
      // carries no `citations` — those were part of an earlier design and
      // never shipped (spec/explainer.md).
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

  // A registered tool, as getTools() returns it: the Tool interface from
  // the WebMCP draft.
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
      denyAll() { state.permissionPolicy = null; state.granted.clear(); state.allowedTools.clear(); },
      /** These scopes are already granted (say, from an earlier visit); the user allows only these. */
      grantScopes(scopes) {
        state.permissionPolicy = new Set(scopes || []);
        state.granted = new Set(scopes || []);
      },
      /** The tools allowlisted for mcp:tools.call, as permissions.list() and requestPermissions() report them. */
      get allowedTools() { return [...state.allowedTools]; },
      set allowedTools(tools) { state.allowedTools = new Set(tools || []); },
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
      get runOutput() { return state.runOutput; },
      set runOutput(v) { state.runOutput = v; },
      get runError() { return state.runError; },
      set runError(v) { state.runError = v; },
    },
    /** Feature flags behind agent.capabilities(): textGeneration, toolCalling, toolAccess, browserInteraction, browserControl. Defaults match Harbor's own (the first three on, the last two off). */
    featureFlags: {
      get(name) { return state.featureFlags[name]; },
      set(name, value) { state.featureFlags[name] = Boolean(value); },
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
