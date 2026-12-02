import { afterEach, describe, expect, it, vi } from 'vitest';

// Chrome's on-device model is detected through the Prompt API's global
// `LanguageModel.availability()`, not `window.ai`. Firefox has no
// `LanguageModel` in an extension context, so detection must return
// nothing there, not a capabilities object reporting it unavailable.

vi.mock('../native-bridge', () => ({ isNativeBridgeReady: () => false }));
vi.mock('../bridge-client', () => ({ bridgeRequest: vi.fn().mockRejectedValue(new Error('no bridge')) }));

import { getRuntimeCapabilities } from '../provider-registry';

function installFakeLanguageModel(availabilityResult: string): void {
  (globalThis as { LanguageModel?: unknown }).LanguageModel = {
    availability: vi.fn(async () => availabilityResult),
  };
}

afterEach(() => {
  delete (globalThis as { LanguageModel?: unknown }).LanguageModel;
  vi.clearAllMocks();
});

describe('Chrome built-in model detection', () => {
  it('reports no Chrome capabilities at all when there is no LanguageModel global', async () => {
    expect((await getRuntimeCapabilities()).chrome).toBeNull();
  });

  it.each(['available', 'downloadable', 'downloading', 'unavailable'] as const)(
    'reports the availability Chrome gives, %s, when the global is present',
    async (value) => {
      installFakeLanguageModel(value);
      expect((await getRuntimeCapabilities()).chrome).toEqual({ availability: value });
    },
  );

  it('reports a change after a download, rather than the first answer', async () => {
    installFakeLanguageModel('downloadable');
    expect((await getRuntimeCapabilities()).chrome).toEqual({ availability: 'downloadable' });
    installFakeLanguageModel('available');
    expect((await getRuntimeCapabilities()).chrome).toEqual({ availability: 'available' });
  });

  it('reports the bridge as not connected when it is down', async () => {
    expect((await getRuntimeCapabilities()).harbor).toEqual({ available: false, bridgeConnected: false, providers: [] });
  });
});
