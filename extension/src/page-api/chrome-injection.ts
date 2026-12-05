/**
 * Chrome: register injected.js as a MAIN-world content script at runtime,
 * instead of declaring it in manifest.chrome.json's own content_scripts.
 *
 * Harbor is a polyfill: in Chrome, a page already has Chrome's native
 * `LanguageModel`, and Harbor leaves it alone — the same treatment
 * applies if Chrome ever ships a native Summarizer, Writer, Rewriter,
 * Proofreader, Translator or LanguageDetector too — except when the
 * person has chosen a different backend in Harbor, in which case
 * Harbor's own versions should replace the native ones instead. Because that
 * choice can change after a page has already loaded (and because a
 * declarative manifest entry can't be conditional at all), injected.js
 * is registered here with `chrome.scripting.registerContentScripts`
 * (the same mechanism, and the same `world: 'MAIN'`, `runAt:
 * 'document_start'`, `allFrames: false`, that background.ts already
 * uses for Safari — see its own comment there for why Safari can't just
 * declare it in its manifest either).
 *
 * The override itself is carried by a second script,
 * native-lm-override.ts, listed ahead of injected.js only when the
 * override applies. It sets a MAIN-world marker that injected.ts reads
 * and deletes before anything else in its own registration block runs
 * (see the comment there) — one marker, read once, that governs all five
 * globals together, since they share the same chosen backend. This file
 * never talks to the page directly, and never injects anything that
 * could leak the person's actual choice of backend, only "override:
 * yes" via the marker's presence.
 *
 * Firefox and Safari are untouched: Firefox still declares injected.js
 * directly in manifest.json, and Safari's own runtime registration
 * (background.ts) is unrelated to this one.
 */
import { browserAPI } from '../browser-compat';

export const CHROME_INJECTED_SCRIPT_ID = 'harbor-injected-main-world-chrome';

const MARKER_SCRIPT_PATH = 'page-api/native-lm-override.js';
const INJECTED_SCRIPT_PATH = 'page-api/injected.js';

// Exactly the pages manifest.chrome.json's content-script.js entry
// matches. A runtime registration only injects where the extension has
// host permission (a manifest content_scripts entry grants its own
// matches; this doesn't), so manifest.chrome.json's host_permissions must
// cover every pattern here — a test checks that.
export const CHROME_INJECTED_MATCHES = ['http://*/*', 'https://*/*', 'file://*/*'];

function desiredJs(override: boolean): string[] {
  return override ? [MARKER_SCRIPT_PATH, INJECTED_SCRIPT_PATH] : [INJECTED_SCRIPT_PATH];
}

function sameJs(a: string[] | undefined, b: string[]): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/**
 * Registers or updates injected.js's runtime content-script registration
 * so its `js` array matches `override`. Idempotent: callable any number
 * of times, including repeatedly with the same `override`, without
 * re-registering or logging an error — important since this also has to
 * behave correctly after a service-worker restart, when nothing in this
 * module's own memory remembers what was last registered (Chrome
 * persists the registration itself across restarts; this function
 * re-derives the current state from `getRegisteredContentScripts` every
 * time rather than trusting any local flag).
 */
export async function syncChromeInjection(override: boolean): Promise<void> {
  const js = desiredJs(override);
  const registration = {
    id: CHROME_INJECTED_SCRIPT_ID,
    js,
    matches: CHROME_INJECTED_MATCHES,
    runAt: 'document_start' as const,
    world: 'MAIN' as const,
    allFrames: false,
    // Explicit: Chrome's updateContentScripts resets an unspecified value
    // to false, which would leave pages without the page API after a
    // browser restart until the service worker next runs.
    persistAcrossSessions: true,
  };

  let existing: Array<{ js?: string[] }> = [];
  try {
    existing = await browserAPI.scripting.getRegisteredContentScripts({ ids: [CHROME_INJECTED_SCRIPT_ID] });
  } catch (err) {
    console.error('[Harbor:Chrome] Could not read the current main-world page API registration:', err);
  }

  if (existing.length === 0) {
    // A failure here throws: pages would have no page API at all, and
    // startChromeInjectionSync retries.
    await browserAPI.scripting.registerContentScripts([registration]);
    return;
  }

  if (sameJs(existing[0].js, js)) {
    // Already correct — no-op, so a repeated call (startup plus an
    // immediate storage-change echo, for example) never spams
    // chrome.scripting or logs anything.
    return;
  }

  try {
    await browserAPI.scripting.updateContentScripts([registration]);
  } catch (err) {
    // updateContentScripts fails if the id isn't actually a fully
    // registered script — for example, a race with another caller, or
    // state Chrome itself didn't carry over. Fall back to a clean
    // unregister + register rather than leaving the page API stuck on
    // the wrong registration.
    console.warn('[Harbor:Chrome] Could not update the main-world page API registration; registering it again:', err);
    await browserAPI.scripting.unregisterContentScripts({ ids: [CHROME_INJECTED_SCRIPT_ID] }).catch(() => {});
    await browserAPI.scripting.registerContentScripts([registration]);
  }
}

export interface ChromeInjectionSyncHandle {
  /** Re-reads `getOverride()` and syncs the registration again. */
  refresh(): Promise<void>;
}

/**
 * Starts keeping injected.js's registration in sync with `getOverride()`:
 * once now, and again whenever `chrome.storage.onChanged` fires for one
 * of `watchStorageKeys`. The coordinator is expected to also call the
 * returned `refresh()` on events storage can't carry by itself — a
 * bridge connecting, for instance.
 *
 * Already-open tabs are never re-injected by this: Chrome only runs a
 * content script's new registration on a page's next load.
 */
export function startChromeInjectionSync(options: {
  getOverride: () => Promise<boolean>;
  watchStorageKeys: string[];
}): ChromeInjectionSyncHandle {
  const { getOverride, watchStorageKeys } = options;
  const watched = new Set(watchStorageKeys);

  // Serializes calls so a storage-change firing while refresh() is
  // already running (or vice versa) can't read a stale override and
  // overwrite a newer sync with it.
  let queue: Promise<void> = Promise.resolve();

  // Chrome declares no injected.js in its manifest, so a failed sync can
  // leave every page without the page API. Retry a few times, then wait
  // for the next trigger (a setting change, the bridge connecting, or the
  // service worker starting again).
  const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 60_000];
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function attempt(retryIndex: number): Promise<void> {
    queue = queue
      .catch(() => {}) // a previous failure must not wedge every later refresh
      .then(async () => {
        try {
          const override = await getOverride();
          await syncChromeInjection(override);
        } catch (err) {
          console.error('[Harbor:Chrome] Could not refresh the main-world page API registration:', err);
          if (retryIndex < RETRY_DELAYS_MS.length && retryTimer === undefined) {
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              void attempt(retryIndex + 1);
            }, RETRY_DELAYS_MS[retryIndex]);
          }
        }
      });
    return queue;
  }

  function refresh(): Promise<void> {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    return attempt(0);
  }

  void refresh();

  browserAPI.storage.onChanged.addListener((changes: Record<string, unknown>, _areaName: string) => {
    if (Object.keys(changes).some((key) => watched.has(key))) {
      void refresh();
    }
  });

  return { refresh };
}
