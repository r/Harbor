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
 *
 * `chrome.scripting` is faked with a tiny in-memory store that behaves
 * the way Chrome's real one does (`updateContentScripts` rejects a
 * script id it doesn't already have registered; `registerContentScripts`
 * adds one) rather than a per-test sequence of canned responses, so a
 * test that calls `syncChromeInjection` more than once exercises the
 * same read-then-decide path a real repeated call or a restart would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeRegisteredScript {
  id: string;
  js: string[];
  matches?: string[];
  runAt?: string;
  world?: string;
  allFrames?: boolean;
}

function createScriptingFake() {
  let registered: FakeRegisteredScript[] = [];
  return {
    getRegisteredContentScripts: vi.fn(async (filter?: { ids?: string[] }) => {
      if (!filter?.ids) return [...registered];
      return registered.filter((s) => filter.ids!.includes(s.id));
    }),
    registerContentScripts: vi.fn(async (scripts: FakeRegisteredScript[]) => {
      for (const s of scripts) {
        if (registered.some((r) => r.id === s.id)) {
          throw new Error(`Content script with id "${s.id}" is already registered`);
        }
        registered.push({ ...s });
      }
    }),
    updateContentScripts: vi.fn(async (scripts: FakeRegisteredScript[]) => {
      for (const s of scripts) {
        const index = registered.findIndex((r) => r.id === s.id);
        if (index === -1) throw new Error(`No script with id "${s.id}" is registered`);
        registered[index] = { ...registered[index], ...s };
      }
    }),
    unregisterContentScripts: vi.fn(async (filter?: { ids?: string[] }) => {
      registered = filter?.ids ? registered.filter((r) => !filter.ids!.includes(r.id)) : [];
    }),
    __reset(initial: FakeRegisteredScript[] = []) {
      registered = initial.map((s) => ({ ...s }));
    },
    __current(): FakeRegisteredScript[] {
      return registered;
    },
  };
}

const scripting = createScriptingFake();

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
  for (const l of [...onChangedListeners]) l(changes, areaName);
}

beforeEach(() => {
  scripting.__reset();
  scripting.getRegisteredContentScripts.mockClear();
  scripting.registerContentScripts.mockClear();
  scripting.updateContentScripts.mockClear();
  scripting.unregisterContentScripts.mockClear();
  storage.onChanged.addListener.mockClear();
  onChangedListeners.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('syncChromeInjection', () => {
  it('registers injected.js alone when nothing is registered yet and override is off', async () => {
    await syncChromeInjection(false);
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    const [registration] = scripting.__current();
    expect(registration).toMatchObject({
      id: CHROME_INJECTED_SCRIPT_ID,
      js: ['page-api/injected.js'],
      world: 'MAIN',
      runAt: 'document_start',
      allFrames: false,
    });
  });

  it('registers the marker ahead of injected.js when override is on', async () => {
    await syncChromeInjection(true);
    const [registration] = scripting.__current();
    expect(registration.js).toEqual(['page-api/native-lm-override.js', 'page-api/injected.js']);
  });

  it('updates an existing registration instead of registering twice when the desired js array changes', async () => {
    scripting.__reset([{ id: CHROME_INJECTED_SCRIPT_ID, js: ['page-api/injected.js'] }]);
    await syncChromeInjection(true);
    expect(scripting.registerContentScripts).not.toHaveBeenCalled();
    expect(scripting.updateContentScripts).toHaveBeenCalledTimes(1);
    const [registration] = scripting.__current();
    expect(registration.js).toEqual(['page-api/native-lm-override.js', 'page-api/injected.js']);
  });

  it('asks Chrome to keep the registration across browser restarts, on register and on update', async () => {
    // Chrome's updateContentScripts resets an unspecified
    // persistAcrossSessions to false (seen in Chrome 158), so after a
    // restart pages would get no page API until the service worker woke.
    await syncChromeInjection(false);
    expect(scripting.registerContentScripts.mock.calls[0][0][0]).toMatchObject({ persistAcrossSessions: true });
    await syncChromeInjection(true);
    expect(scripting.updateContentScripts.mock.calls[0][0][0]).toMatchObject({ persistAcrossSessions: true });
  });

  it('is a no-op when the existing registration already matches — idempotent, no error spam', async () => {
    scripting.__reset([{ id: CHROME_INJECTED_SCRIPT_ID, js: ['page-api/injected.js'] }]);
    await syncChromeInjection(false);
    expect(scripting.registerContentScripts).not.toHaveBeenCalled();
    expect(scripting.updateContentScripts).not.toHaveBeenCalled();
    expect(scripting.unregisterContentScripts).not.toHaveBeenCalled();
  });

  it('falls back to unregister+register when update fails (e.g. a service-worker restart lost the registration)', async () => {
    scripting.__reset([{ id: CHROME_INJECTED_SCRIPT_ID, js: ['page-api/injected.js'] }]);
    scripting.updateContentScripts.mockRejectedValueOnce(new Error('No script with id'));
    await syncChromeInjection(true);
    expect(scripting.unregisterContentScripts).toHaveBeenCalledTimes(1);
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    const [registration] = scripting.__current();
    expect(registration.js).toEqual(['page-api/native-lm-override.js', 'page-api/injected.js']);
  });

  it('calling it twice in a row with the same override does not re-register or update the second time', async () => {
    await syncChromeInjection(false);
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);

    await syncChromeInjection(false);
    expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    expect(scripting.updateContentScripts).not.toHaveBeenCalled();
  });

  it('survives a simulated service-worker restart: a fresh call still ends up correct, reading current state rather than trusting memory', async () => {
    await syncChromeInjection(true); // "before restart": override on
    expect(scripting.__current()[0].js).toEqual(['page-api/native-lm-override.js', 'page-api/injected.js']);

    // "after restart": this module's own in-memory state (if it had any)
    // is gone, but Chrome's registration — the fake's store — persists.
    await syncChromeInjection(false);
    expect(scripting.updateContentScripts).toHaveBeenCalledTimes(1);
    expect(scripting.__current()[0].js).toEqual(['page-api/injected.js']);
  });
});

describe('startChromeInjectionSync', () => {
  it('syncs once at startup using getOverride()', async () => {
    const getOverride = vi.fn().mockResolvedValue(false);
    startChromeInjectionSync({ getOverride, watchStorageKeys: ['harbor-sites-backend'] });
    await vi.waitFor(() => expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1));
    expect(getOverride).toHaveBeenCalledTimes(1);
  });

  it('retries a failed startup registration, since Chrome then has no page API at all', async () => {
    vi.useFakeTimers();
    try {
      scripting.registerContentScripts.mockRejectedValueOnce(new Error('transient'));
      const getOverride = vi.fn().mockResolvedValue(false);
      startChromeInjectionSync({ getOverride, watchStorageKeys: [] });
      await vi.waitFor(() => expect(scripting.registerContentScripts).toHaveBeenCalledTimes(1));
      expect(scripting.__current()).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scripting.__current().map((s) => s.id)).toEqual([CHROME_INJECTED_SCRIPT_ID]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops retrying after a few failures, rather than looping forever', async () => {
    vi.useFakeTimers();
    const register = scripting.registerContentScripts.getMockImplementation()!;
    try {
      scripting.registerContentScripts.mockRejectedValue(new Error('always'));
      startChromeInjectionSync({ getOverride: vi.fn().mockResolvedValue(false), watchStorageKeys: [] });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const calls = scripting.registerContentScripts.mock.calls.length;
      expect(calls).toBeGreaterThan(1);
      expect(calls).toBeLessThanOrEqual(8);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(scripting.registerContentScripts.mock.calls.length).toBe(calls);
    } finally {
      scripting.registerContentScripts.mockImplementation(register);
      vi.useRealTimers();
    }
  });

  it('re-syncs when a watched storage key changes', async () => {
    const getOverride = vi.fn().mockResolvedValue(false);
    startChromeInjectionSync({ getOverride, watchStorageKeys: ['harbor-sites-backend'] });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(1));

    getOverride.mockResolvedValue(true);
    fireStorageChange({ 'harbor-sites-backend': { newValue: 'harbor' } });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(scripting.updateContentScripts).toHaveBeenCalledTimes(1));
    expect(scripting.__current()[0].js).toEqual(['page-api/native-lm-override.js', 'page-api/injected.js']);
  });

  it('ignores a storage change for a key it was not asked to watch', async () => {
    const getOverride = vi.fn().mockResolvedValue(false);
    startChromeInjectionSync({ getOverride, watchStorageKeys: ['harbor-sites-backend'] });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(1));

    fireStorageChange({ 'some-unrelated-key': { newValue: 1 } });
    await new Promise((r) => setTimeout(r, 10));
    expect(getOverride).toHaveBeenCalledTimes(1);
  });

  it('refresh() re-syncs on demand', async () => {
    const getOverride = vi.fn().mockResolvedValue(false);
    const handle = startChromeInjectionSync({ getOverride, watchStorageKeys: [] });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(1));

    await handle.refresh();
    expect(getOverride).toHaveBeenCalledTimes(2);
  });

  it('serializes an overlapping refresh() with a concurrent storage-triggered sync, rather than racing', async () => {
    const getOverride = vi.fn().mockResolvedValue(false);
    const handle = startChromeInjectionSync({ getOverride, watchStorageKeys: ['harbor-sites-backend'] });
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(1));

    getOverride.mockResolvedValue(true);
    const a = handle.refresh();
    fireStorageChange({ 'harbor-sites-backend': { newValue: 'harbor' } });
    await a;
    await vi.waitFor(() => expect(getOverride).toHaveBeenCalledTimes(3));
    // Both calls resolved to override=true, applied one after the other —
    // the final state is still consistent, not a half-applied collision.
    expect(scripting.__current()[0].js).toEqual(['page-api/native-lm-override.js', 'page-api/injected.js']);
  });
});
