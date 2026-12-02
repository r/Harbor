/**
 * Runtime capability types, reported by `system.getCapabilities`: what the
 * browser's own on-device model (Firefox ML, Chrome's built-in model) and
 * the bridge offer.
 */

export interface FirefoxCapabilities {
  /** Whether Firefox ML is available at all */
  available: boolean;
  
  /** Firefox 142+ LLM support via wllama */
  hasWllama: boolean;
  
  /** Firefox 134+ embeddings via Transformers.js */
  hasTransformers: boolean;
  
  /** Whether tool calling is supported */
  supportsTools: boolean;
  
  /** Available model IDs */
  models: string[];
}

/**
 * Chrome's on-device model capabilities, as reported by the Prompt API's
 * `LanguageModel.availability()`. Only `'available'` is usable today; a
 * `'downloadable'` or `'downloading'` model can't serve a prompt yet, and
 * the Chrome path has no tool-calling support, so there's no `supportsTools`
 * field — a chat request's tools are always ignored on this path.
 */
export interface ChromeCapabilities {
  availability: 'available' | 'downloadable' | 'downloading' | 'unavailable';
}

/** Harbor bridge capabilities */
export interface HarborCapabilities {
  /** Whether Harbor is available */
  available: boolean;
  
  /** Whether the native bridge is connected */
  bridgeConnected: boolean;
  
  /** Connected bridge provider IDs */
  providers: string[];
}

/** Combined runtime capabilities */
export interface RuntimeCapabilities {
  firefox: FirefoxCapabilities | null;
  chrome: ChromeCapabilities | null;
  harbor: HarborCapabilities;
}
