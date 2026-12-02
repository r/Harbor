import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from './test-setup';

// The real sidebar.ts's click handlers for Chrome's model row and the
// "Run sites on" hint, driven through a fake DOM: Download calls Chrome's
// LanguageModel.create() itself (Chrome needs the user's click for that)
// and shows progress, and removing the default model says open tabs need a
// reload, as setting a default does.

type Listener = (...args: unknown[]) => unknown;

/** A minimal, generic stand-in for a DOM element — same shape as sidebar-feature-flags.test.ts's own, duplicated here so this file has no cross-file test dependency. */
function makeElement(): HTMLElement {
  const store = new Map<string, unknown>();
  const listeners = new Map<string, Listener[]>();
  const classes = new Set<string>();
  const base: Record<string, unknown> = {
    addEventListener(type: string, cb: Listener) {
      (listeners.get(type) ?? (listeners.set(type, []), listeners.get(type)!)).push(cb);
    },
    removeEventListener() {},
    dispatchEvent() { return true; },
    classList: {
      add: (...names: string[]) => names.forEach((n) => classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
      toggle: (name: string, force?: boolean) => {
        const next = force === undefined ? !classes.has(name) : force;
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
      contains: (name: string) => classes.has(name),
    },
    style: {},
    dataset: {},
    children: [] as unknown[],
    appendChild(child: unknown) { (base.children as unknown[]).push(child); return child; },
    append(...nodes: unknown[]) { (base.children as unknown[]).push(...nodes); },
    remove() {},
    focus() {},
    click() {},
    setAttribute(name: string, value: string) { store.set(`attr:${name}`, value); },
    getAttribute(name: string) { return store.get(`attr:${name}`) ?? null; },
    querySelector() { return null; },
    querySelectorAll() { return [] as unknown[]; },
    closest() { return null; },
  };
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      return store.get(prop as string);
    },
    set(target, prop, value) {
      store.set(prop as string, value);
      return true;
    },
  }) as unknown as HTMLElement;
}

function makeDocument() {
  const elementsById = new Map<string, HTMLElement>();
  function getElementById(id: string): HTMLElement {
    if (!elementsById.has(id)) elementsById.set(id, makeElement());
    return elementsById.get(id)!;
  }
  const doc = makeElement() as unknown as Record<string, unknown>;
  doc.getElementById = getElementById;
  doc.createElement = () => makeElement();
  doc.body = makeElement();
  doc.documentElement = makeElement();
  doc.visibilityState = 'visible';
  return { doc, elementsById };
}

function installFakeBrowserGlobals() {
  const { doc } = makeDocument();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => {} }) });
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Test)', clipboard: { writeText: async () => {} } });
  vi.stubGlobal('confirm', () => true);
  const storageMap = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => storageMap.set(k, v),
    removeItem: (k: string) => storageMap.delete(k),
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}


interface FakeButton {
  dataset: Record<string, string>;
  textContent: string;
  disabled: boolean;
  click: () => Promise<void>;
  addEventListener: (type: string, cb: () => Promise<void>) => void;
}

function fakeButton(dataset: Record<string, string>, textContent: string): FakeButton {
  let handler: (() => Promise<void>) | undefined;
  return {
    dataset,
    textContent,
    disabled: false,
    addEventListener: (_type, cb) => { handler = cb; },
    click: async () => { await handler?.(); },
  };
}

let buttons: Record<string, FakeButton[]>;
let models: Array<Record<string, unknown>>;
let backend: string;
let sent: string[];

beforeEach(() => {
  vi.resetModules();
  resetMockBrowser();
  installFakeBrowserGlobals();
  buttons = {};
  sent = [];
  // The fake element's own methods win over plain assignment, so define it.
  Object.defineProperty(document.getElementById('configured-models'), 'querySelectorAll', {
    value: (selector: string) => buttons[selector] ?? [],
  });
  Object.defineProperty(document.getElementById('agent-backend-select'), 'selectedOptions', { value: [] });
  (globalThis as unknown as { chrome: { runtime: { sendMessage: unknown } } }).chrome.runtime.sendMessage = vi.fn(async (msg: { type: string; name?: string }) => {
    sent.push(msg.type);
    switch (msg.type) {
      case 'bridge_check_health': return { connected: true, bridgeReady: true };
      case 'llm_list_configured_models': return { ok: true, models };
      case 'llm_remove_configured_model':
        models = models.filter((m) => m.name !== msg.name);
        backend = 'none';
        return { ok: true };
      case 'llm_sites_backend': return { ok: true, backend };
      case 'acp_get_agents': return { ok: true, agents: [] };
      case 'agent_backend_get': return { ok: true, setting: null };
      default: return { ok: true };
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as { LanguageModel?: unknown }).LanguageModel;
});

const hint = () => (document.getElementById('sites-backend-hint') as unknown as { textContent: string }).textContent;

describe("Chrome's model row in the real sidebar", () => {
  it('says open tabs need a reload after the default model is removed', async () => {
    (globalThis as { LanguageModel?: unknown }).LanguageModel = function LanguageModel() {};
    models = [{ name: 'ollama', model_id: 'ollama:llama3', is_default: true }];
    backend = 'harbor';
    buttons['.remove-model-btn'] = [fakeButton({ name: 'ollama' }, 'Remove')];
    await import('../sidebar');
    await flushMicrotasks();
    expect(hint()).toMatch(/Harbor answers/);
    expect(hint()).not.toMatch(/Reload open tabs/);

    await buttons['.remove-model-btn'][0].click();
    await flushMicrotasks();
    expect(sent).toContain('llm_remove_configured_model');
    expect(hint()).toMatch(/Chrome answers/);
    expect(hint()).toMatch(/Reload open tabs to apply/);
  });

  it("doesn't ask for a reload after removing a model that wasn't the default", async () => {
    (globalThis as { LanguageModel?: unknown }).LanguageModel = function LanguageModel() {};
    models = [{ name: 'spare', model_id: 'ollama:spare', is_default: false }];
    backend = 'none';
    buttons['.remove-model-btn'] = [fakeButton({ name: 'spare' }, 'Remove')];
    await import('../sidebar');
    await flushMicrotasks();
    await buttons['.remove-model-btn'][0].click();
    await flushMicrotasks();
    expect(hint()).not.toMatch(/Reload open tabs/);
  });

  it("Download calls Chrome's LanguageModel.create() from the click, shows progress, then reloads the list", async () => {
    const destroy = vi.fn();
    let progress: ((e: { loaded: number }) => void) | undefined;
    const create = vi.fn(async (options: { monitor: (m: { addEventListener: (t: string, cb: (e: { loaded: number }) => void) => void }) => void }) => {
      options.monitor({ addEventListener: (_t, cb) => { progress = cb; } });
      progress?.({ loaded: 0.5 });
      return { destroy };
    });
    (globalThis as { LanguageModel?: unknown }).LanguageModel = Object.assign(function LanguageModel() {}, { create });
    models = [{ name: 'Chrome built-in model', model_id: 'chrome-ai:built-in', is_default: false, availability: 'downloadable' }];
    backend = 'none';
    const download = fakeButton({ name: 'Chrome built-in model' }, 'Download');
    buttons['.download-model-btn'] = [download];
    await import('../sidebar');
    await flushMicrotasks();
    const loadsBefore = sent.filter((t) => t === 'llm_list_configured_models').length;

    const seen: string[] = [];
    progress = undefined;
    const clicked = download.click();
    seen.push(download.textContent);
    await clicked;
    await flushMicrotasks();
    expect(create).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(download.disabled).toBe(true);
    expect(download.textContent).toBe('Downloading… 50%');
    expect(sent.filter((t) => t === 'llm_list_configured_models').length).toBeGreaterThan(loadsBefore);
  });

  it('puts the Download button back when the download fails', async () => {
    const create = vi.fn(async () => { throw new Error('no space'); });
    (globalThis as { LanguageModel?: unknown }).LanguageModel = Object.assign(function LanguageModel() {}, { create });
    models = [{ name: 'Chrome built-in model', model_id: 'chrome-ai:built-in', is_default: false, availability: 'downloadable' }];
    backend = 'none';
    const download = fakeButton({ name: 'Chrome built-in model' }, 'Download');
    buttons['.download-model-btn'] = [download];
    await import('../sidebar');
    await flushMicrotasks();
    await download.click();
    expect(download.disabled).toBe(false);
    expect(download.textContent).toBe('Download');
  });
});
