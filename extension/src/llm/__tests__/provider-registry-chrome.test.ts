import { afterEach, describe, expect, it, vi } from 'vitest';

// Chrome's on-device model is detected through the Prompt API's global
// `LanguageModel.availability()`, not `window.ai`. Firefox has no
// `LanguageModel` in an extension context, so detection must return
// nothing there, not a capabilities object reporting it unavailable.

vi.mock('./native-bridge', () => ({ isNativeBridgeReady: () => false }));
vi.mock('./bridge-client', () => ({ bridgeRequest: vi.fn().mockRejectedValue(new Error('no bridge')) }));

import { ProviderRegistry } from '../provider-registry';

function installFakeLanguageModel(availabilityResult: string): void {
  (globalThis as { LanguageModel?: unknown }).LanguageModel = {
    availability: vi.fn(async () => availabilityResult),
  };
}

function removeFakeLanguageModel(): void {
  delete (globalThis as { LanguageModel?: unknown }).LanguageModel;
}

afterEach(() => {
  removeFakeLanguageModel();
  vi.clearAllMocks();
});

describe('Chrome built-in model detection', () => {
  it('reports no Chrome capabilities at all when there is no LanguageModel global', async () => {
    const registry = new ProviderRegistry();
    await registry.initialize();
    const caps = await registry.getCapabilities();
    expect(caps.chrome).toBeNull();
  });

  it.each(['available', 'downloadable', 'downloading', 'unavailable'] as const)(
    'reports the availability Chrome gives, %s, when the global is present',
    async (value) => {
      installFakeLanguageModel(value);
      const registry = new ProviderRegistry();
      await registry.initialize();
      const caps = await registry.getCapabilities();
      expect(caps.chrome).toEqual({ availability: value });
    },
  );
});

describe('listProviders()', () => {
  it('lists a chrome row only when availability is available', async () => {
    installFakeLanguageModel('downloadable');
    const registry = new ProviderRegistry();
    await registry.initialize();
    expect((await registry.listProviders()).some((p) => p.id === 'chrome')).toBe(false);
  });

  it('lists the chrome row, with no tool support, when available', async () => {
    installFakeLanguageModel('available');
    const registry = new ProviderRegistry();
    await registry.initialize();
    const chromeRow = (await registry.listProviders()).find((p) => p.id === 'chrome');
    expect(chromeRow).toMatchObject({ available: true, supportsTools: false, runtime: 'chrome' });
  });
});

describe('getBestProvider()', () => {
  it("falls back to chrome when it's available and tools aren't required", async () => {
    installFakeLanguageModel('available');
    const registry = new ProviderRegistry();
    await registry.initialize();
    expect(await registry.getBestProvider({ type: 'chat' })).toBe('chrome');
  });

  it('never falls back to chrome when tools are required', async () => {
    installFakeLanguageModel('available');
    const registry = new ProviderRegistry();
    await registry.initialize();
    expect(await registry.getBestProvider({ type: 'agent', requiresTools: true })).toBeNull();
  });

  it("doesn't fall back to chrome when it's only downloadable", async () => {
    installFakeLanguageModel('downloadable');
    const registry = new ProviderRegistry();
    await registry.initialize();
    expect(await registry.getBestProvider({ type: 'chat' })).toBeNull();
  });
});

describe('getBestRuntime()', () => {
  it("is 'chrome' when it's available", async () => {
    installFakeLanguageModel('available');
    const registry = new ProviderRegistry();
    await registry.initialize();
    expect(await registry.getBestRuntime()).toBe('chrome');
  });

  it("is not 'chrome' when it's only downloading", async () => {
    installFakeLanguageModel('downloading');
    const registry = new ProviderRegistry();
    await registry.initialize();
    expect(await registry.getBestRuntime()).toBeNull();
  });
});
