/**
 * Chrome's on-device model (`chrome-ai:built-in`), kept apart from
 * sidebar.ts so the pieces that don't need a DOM — detecting the native
 * Prompt API, starting its download, and wording the "Run sites on" hint —
 * are testable without one.
 *
 * Downloading needs a user gesture, so sidebar.ts's own Download button
 * click handler calls `downloadBuiltInModel` directly: there's no detour
 * through the background, which would lose the gesture.
 */

/** The configured-model id Harbor's bridge (or, in Chrome, the browser itself) uses for Chrome's on-device model. */
export const CHROME_BUILTIN_MODEL_ID = 'chrome-ai:built-in';

export type SitesBackend = 'agent' | 'chrome' | 'harbor' | 'none';

/**
 * Whether this page itself — not a web page Harbor polyfills — has
 * Chrome's native Prompt API. Firefox has none, so this is always false
 * there, and the "Run sites on" hint about it stays hidden.
 */
export function hasNativeLanguageModel(target: typeof globalThis = globalThis): boolean {
  return typeof (target as unknown as { LanguageModel?: unknown }).LanguageModel === 'function';
}

/** The subset of `DownloadProgressEvent` this module reads. */
export interface DownloadProgressEvent {
  loaded: number;
}

/** The subset of the monitor `EventTarget` Chrome passes to `create()`'s `monitor` callback. */
export interface MonitorTarget {
  addEventListener(type: 'downloadprogress', listener: (event: DownloadProgressEvent) => void): void;
}

/** The subset of the native `LanguageModel` global this module calls. */
export interface NativeLanguageModel {
  create(options: { monitor(m: MonitorTarget): void }): Promise<{ destroy?: () => void } | undefined>;
}

/**
 * Starts Chrome's on-device model download from a user gesture already in
 * progress (the Download button's own click), and reports fractional
 * progress (`downloadprogress`'s `loaded`, 0..1) as it arrives via
 * `onProgress`. Destroys the session once the download finishes — this
 * call only wants the model on disk, not an open session.
 */
export async function downloadBuiltInModel(
  languageModel: NativeLanguageModel | undefined,
  onProgress: (fraction: number) => void,
): Promise<void> {
  if (!languageModel || typeof languageModel.create !== 'function') {
    throw new Error("Chrome's built-in model isn't available in this browser.");
  }
  const session = await languageModel.create({
    monitor(m) {
      m.addEventListener('downloadprogress', (event) => onProgress(event.loaded));
    },
  });
  session?.destroy?.();
}

export interface SitesBackendNames {
  /** The selected agent's name, when `backend` is `'agent'`. */
  agentName?: string;
  /** The default configured model's name, when `backend` is `'harbor'`. */
  defaultModelName?: string;
}

/**
 * The "Run sites on" hint shown under the backend picker, only on a page
 * that has `hasNativeLanguageModel()`. Plain words, names Chrome, says
 * "Prompt API" and never a protocol name — see docs/POSITIONING.md. Chrome
 * has no native Summarizer, Writer, Rewriter, Proofreader, Translator or
 * LanguageDetector to speak of, so this hint still only names the Prompt
 * API by name, but the choice it describes carries to those too
 * (injected.ts's registration block decides LanguageModel and all six of
 * them together, from the same chosen backend).
 *
 * `changedSinceLoad` is true once the person has changed the backend or
 * default model this session; reloading a tab is the only way to apply
 * that, since the choice is read once when a page's `LanguageModel` is
 * created.
 */
export function sitesBackendHint(
  backend: SitesBackend,
  names: SitesBackendNames,
  changedSinceLoad: boolean,
): string {
  let text: string;
  if (backend === 'agent') {
    const who = names.agentName ?? 'your agent';
    text = `Harbor answers sites' Prompt API requests with ${who} instead of Chrome's built-in model, and asks before each site uses it.`;
  } else if (backend === 'harbor') {
    const model = names.defaultModelName ?? "Harbor's built-in model";
    text = `Harbor answers sites' Prompt API requests with ${model} instead of Chrome's built-in model, and asks before each site uses it.`;
  } else {
    // 'chrome' or 'none': Harbor stays out of the way.
    text = "Chrome answers sites' Prompt API requests with its built-in model. Harbor isn't involved.";
  }
  return changedSinceLoad ? `${text} Reload open tabs to apply.` : text;
}

/**
 * The "Harbor's built-in model" group's hint. Its base copy ("Sites use
 * these when they run on Harbor's built-in model instead of your own
 * agent") stops being true once Chrome's row is one of "these": picking it
 * sends sites straight to Chrome, bypassing Harbor, so that case gets its
 * own short clause.
 */
export function builtinModelGroupHint(hasChromeRow: boolean): string {
  const base = "Sites use these when they run on Harbor's built-in model instead of your own agent.";
  if (!hasChromeRow) return base;
  return `${base} Chrome's own model is the exception: picking it sends sites straight to Chrome, without Harbor.`;
}
