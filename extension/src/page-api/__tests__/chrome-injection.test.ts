/**
 * Chrome only: `injected.js` isn't declared in manifest.chrome.json's
 * `content_scripts` — it's registered at runtime with
 * `chrome.scripting.registerContentScripts`, so the person's chosen
 * backend can decide whether the marker script (native-lm-override.js)
 * runs ahead of it. `syncChromeInjection` has to be idempotent (a
 * service-worker restart, or two callers racing, must not spam
 * `chrome.scripting` with errors or flicker the registration), and
 * `startChromeInjectionSync` has to run it once at startup, again on a
 * matching `chrome.storage.onChanged`, and again on its own `refresh()`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scripting = {
  getRegisteredContentScripts: vi.fn(),
  registerContentScripts: vi.fn(),
  updateContentScripts: vi.fn(),
  unregisterContentScripts: vi.fn(),
};

const onChangedListeners: Array<(changes: Record<string, unknown>, areaName: string) => void> = [];
const storage = {
  onChanged: {
    addListener: vi.fn((l: (changes: Record<string, unknown>, areaName: string) => void) => {
      onChangedListeners.push(l);
    }),
    removeListener: vi.fn(),
  },
};

vi.mock('../../browser-compat', () => ({
  browserAPI: { scripting, storage },
}));

const { syncChromeInjection, startChromeInjectionSync, CHROME_INJECTED_SCRIPT_ID } = await import('../chrome-injection');

function fireStorageChange(changes: Record<string, unknown>, areaName = 'local'): void {
  for (const l of onChangedListeners) l(changes, areaName);
}

beforeEach(() => {
  scripting.getRegisteredContentScripts.mockReset();
  scripting.registerContentScripts.mockReset().mockResolvedValue(undefined);
  scripting.updateContentScripts.mockReset().mockResolvedValue(undefined);
  scripting.unregisterContentScripts.mockReset().mockResolvedValue(undefined);
  storage.onChanged.addListener.mockClear();
  onChangedListeners.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('syncChromeInjection', () => {
  it('registers injected.js alone when nothing is registered yet and override is off', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([]);
    await syncChromeInjection(false);
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    const [[{ id, js, world, runAt, allFrames }]] = scripting.registerContentScripts.mock.calls;
    expect(id).toBe(CHROME_INJECTED_SCRIPT_ID);
    expect(js).toEqual(['page-api/injected.js']);
    expect(world).toBe('MAIN');
    expect(runAt).toBe('document_start');
    expect(allFrames).toBe(false);
  });

  it('registers the marker ahead of injected.js when override is on', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([]);
    await syncChromeInjection(true);
    const [[{ js }]] = scripting.registerContentScripts.mock.calls;
    expect(js).toEqual(['page-api/native-lm-override.js', 'page-api/injected.js']);
  });

  it('updates an existing registration instead of registering twice when the desired js array changes', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([
      { id: CHROME_INJECTED_SCRIPT_ID, js: ['page-api/injected.js'] },
    ]);
    await syncChromeInjection(true);
    expect(scripting.registerContentScripts).not.toHaveBeenCalled();
    expect(scripting.updateContentScripts).toHaveBeenCalledTimes(1);
    const [[{ js }]] = scripting.updateContentScripts.mock.calls;
    expect(js).toEqual(['page-api/native-lm-override.js', 'page-api/injected.js']);
  });

  it('is a no-op when the existing registration already matches — idempotent, no error spam', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([
      { id: CHROME_INJECTED_SCRIPT_ID, js: ['page-api/injected.js'] },
    ]);
    await syncChromeInjection(false);
    expect(scripting.registerContentScripts).not.toHaveBeenCalled();
    expect(scripting.updateContentScripts).not.toHaveBeenCalled();
    expect(scripting.unregisterContentScripts).not.toHaveBeenCalled();
  });

  it('falls back to unregister+register when update fails (e.g. a service-worker restart lost the registration)', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([
      { id: CHROME_INJECTED_SCRIPT_ID, js: ['page-api/injected.js'] },
    ]);
    scripting.updateContentScripts.mockRejectedValueOnce(new Error('No script with id'));
    await syncChromeInjection(true);
    expect(scripting.unregisterContentScripts).toHaveBeenCalledTimes(1);
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);
  });

  it('calling it twice in a row with the same override does not re-register the second time', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValueOnce([]);
    await syncChromeInjection(false);
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);

    scripting.getRegisteredContentScripts.mockResolvedValueOnce([
      { id: CHROME_INJECTED_SCRIPT_ID, js: ['page-api/injected.js'] },
    ]);
    await syncChromeInjection(false);
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    expect(scripting.updateContentScripts).not.toHaveBeenCalled();
  });
});

describe('startChromeInjectionSync', () => {
  it('syncs once at startup using getOverride()', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([]);
    const getOverride = vi.fn().mockResolvedValue(false);
    startChromeInjectionSync({ getOverride, watchStorageKeys: ['harbor-sites-backend'] });
    await vi.waitFor(() => expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1));
    expect(getOverride).toHaveBeenCalledTimes(1);
  });

  it('re-syncs when a watched storage key changes', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([]);
    const getOverride = vi.fn().mockResolvedValue(false);
    startChromeInjectionSync({ getOverride, watchStorageKeys: ['harbor-sites-backend'] });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(1));

    getOverride.mockResolvedValue(true);
    fireStorageChange({ 'harbor-sites-backend': { newValue: 'harbor' } });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(scripting.updateContentScripts).toHaveBeenCalledTimes(1));
  });

  it('ignores a storage change for a key it was not asked to watch', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([]);
    const getOverride = vi.fn().mockResolvedValue(false);
    startChromeInjectionSync({ getOverride, watchStorageKeys: ['harbor-sites-backend'] });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(1));

    fireStorageChange({ 'some-unrelated-key': { newValue: 1 } });
    await new Promise((r) => setTimeout(r, 10));
    expect(getOverride).toHaveBeenCalledTimes(1);
  });

  it('refresh() re-syncs on demand', async () => {
    scripting.getRegisteredContentScripts.mockResolvedValue([]);
    const getOverride = vi.fn().mockResolvedValue(false);
    const handle = startChromeInjectionSync({ getOverride, watchStorageKeys: [] });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(1));

    await handle.refresh();
    expect(getOverride).toHaveBeenCalledTimes(2);
  });
});
