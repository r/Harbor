/// <reference types="node" />
/**
 * Harness for snapshotting the shape of the page-facing API that `injected.ts`
 * registers on `window.LanguageModel`, `window.agent` and
 * `document.modelContext`.
 *
 * `injected.ts` is a standalone script with no imports, written to run as a
 * plain (non-module) content-script injection. We transform it to a plain
 * IIFE with esbuild and run it in a `vm` context whose globals are minimal
 * stand-ins for `window`/`document`/`navigator`, then read back what got
 * registered. Node runs this file directly (type stripping), so the one-off
 * fixture-generation script can use it as well as the vitest test.
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

/**
 * Resolve `segments` relative to the directory of the module at `moduleUrl`
 * (pass a test file's `import.meta.url`).
 */
export function resolveFromModule(moduleUrl: string, ...segments: string[]): string {
  const dir = path.dirname(fileURLToPath(moduleUrl));
  return path.join(dir, ...segments);
}

/** Read and JSON.parse a fixture relative to a test file's `import.meta.url`. */
export function readJsonFixture(moduleUrl: string, ...segments: string[]): unknown {
  return JSON.parse(readFileSync(resolveFromModule(moduleUrl, ...segments), 'utf-8'));
}

/** A JSON-safe recursive description of a value's shape: keys and kinds, not data. */
export type Shape = string | { [key: string]: Shape };

export function shapeOf(value: unknown, seen: Set<unknown> = new Set()): Shape {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'function') {
    // A plain function (most of the API) stays 'function'. A class like
    // LanguageModel has its own static methods as own properties (just
    // non-enumerable, per spec) — capture those too, or static members a
    // change adds or removes would be invisible to this fixture.
    const own = Object.getOwnPropertyNames(value as object)
      .filter((k) => !['length', 'name', 'prototype', 'arguments', 'caller'].includes(k));
    if (own.length === 0) return 'function';
    const out: { [key: string]: Shape } = {};
    for (const key of own.sort()) out[key] = shapeOf((value as Record<string, unknown>)[key], seen);
    return out;
  }
  if (t !== 'object') return t; // string, number, boolean, undefined, symbol, bigint
  if (Array.isArray(value)) {
    return { __array: value.length > 0 ? shapeOf(value[0], seen) : 'empty' };
  }
  if (seen.has(value)) return '__circular__';
  seen.add(value);
  const out: { [key: string]: Shape } = {};
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    out[key] = shapeOf(record[key], seen);
  }
  // A class instance (document.modelContext is a `ModelContext`) declares
  // its methods and getters on its prototype, not as the instance's own
  // enumerable properties, which Object.keys above misses entirely — this
  // fixture would otherwise show an empty object no matter what the class
  // adds or removes. Capture the prototype's own property names too (not
  // further up the chain, so an inherited EventTarget method stays out).
  const proto = Object.getPrototypeOf(value);
  if (proto && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto).sort()) {
      if (key === 'constructor' || key in out) continue;
      out[key] = shapeOf(record[key], seen);
    }
  }
  return out;
}

export interface ApiShape {
  languageModel: Shape;
  agent: Shape;
  modelContext: Shape;
}

/** What `injected.ts` registered on window.LanguageModel / window.agent / document.modelContext. */
export interface InjectedApi {
  languageModel: unknown;
  agent: unknown;
  modelContext: unknown;
}

/**
 * Load `filePath` (a standalone TS content-script, no imports) in a minimal
 * sandbox, deliver `flags` the way content-script.ts does (a message on
 * the page channel), and return the live objects it registered on
 * window.LanguageModel / window.agent / document.modelContext.
 */
export function loadInjectedApi(
  filePath: string,
  flags: Record<string, boolean>,
): InjectedApi {
  const source = readFileSync(filePath, 'utf-8');
  const { code } = transformSync(source, { loader: 'ts', format: 'iife', target: 'es2022' });

  // A fresh class each call, not a plain object: document.modelContext is
  // an accessor on Document.prototype (not an own property), and
  // injected.ts only defines that accessor once per Document.prototype —
  // a shared class across calls would make the second call see the
  // first's modelContext instance.
  class Doc {
    readyState = 'complete';
    getElementById() {
      return null;
    }
    querySelector() {
      return null;
    }
    addEventListener() {
      // no-op: this harness delivers flags synchronously, with the
      // document already "complete", so injected.ts's own
      // DOMContentLoaded wait never actually needs to fire.
    }
    removeEventListener() {}
  }
  const doc: Doc & Record<string, unknown> = new Doc() as Doc & Record<string, unknown>;
  const messageListeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const win: Record<string, unknown> = {
    addEventListener(type: string, listener: (event: { source: unknown; data: unknown }) => void) {
      if (type === 'message') messageListeners.push(listener);
    },
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    postMessage() {},
  };
  const nav: Record<string, unknown> = {};
  const sandbox = {
    window: win,
    document: doc,
    Document: Doc,
    navigator: nav,
    location: { origin: 'https://harbor-test.example' },
    crypto: { randomUUID: () => 'test-uuid' },
    CustomEvent: class CustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init && init.detail;
      }
    },
    localStorage: undefined,
    console,
    // `LanguageModel extends EventTarget` and `ToolCancelEvent extends
    // Event`, evaluated when the class declaration runs, regardless of
    // whether a test ever touches it.
    EventTarget,
    Event,
    DOMException,
    ReadableStream,
    AbortController,
    URL,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    MessageChannel,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: filePath });

  // The content script's readiness ping, then the flags this call wants —
  // exactly as content-script.ts delivers them (a message on
  // 'harbor_page_api', not a DOM element injected.ts no longer reads).
  const deliver = (data: Record<string, unknown>) =>
    messageListeners.forEach((l) => l({ source: win, data: { channel: 'harbor_page_api', ...data } }));
  deliver({ contentScriptReady: true });
  deliver({ flags });

  return { languageModel: win.LanguageModel, agent: win.agent, modelContext: doc.modelContext };
}

/** The shape of what `loadInjectedApi` returns: keys and kinds, not data. */
export function loadInjectedApiShape(
  filePath: string,
  flags: Record<string, boolean>,
): ApiShape {
  const api = loadInjectedApi(filePath, flags);
  return {
    languageModel: shapeOf(api.languageModel),
    agent: shapeOf(api.agent),
    modelContext: shapeOf(api.modelContext),
  };
}

export const ALL_FLAGS_TRUE = {
  textGeneration: true,
  toolCalling: true,
  toolAccess: true,
  browserInteraction: true,
  browserControl: true,
  multiAgent: true,
};

export const ALL_FLAGS_FALSE = {
  textGeneration: false,
  toolCalling: false,
  toolAccess: false,
  browserInteraction: false,
  browserControl: false,
  multiAgent: false,
};
