/**
 * Runtime capabilities, for `system.getCapabilities`: what Firefox's and
 * Chrome's own on-device models report, and whether the bridge is connected
 * and which providers it offers.
 *
 * Chat routing doesn't read this. A prompt goes to the model the person
 * chose (see `prompt-model.ts`), through the bridge or, for Chrome's model,
 * `chrome-builtin.ts`.
 */

import type {
  RuntimeCapabilities,
  FirefoxCapabilities,
  ChromeCapabilities,
  HarborCapabilities,
} from './types';
import { detectFirefoxML } from './firefox-ml-provider';
import { isNativeBridgeReady } from './native-bridge';
import { bridgeRequest } from './bridge-client';
import { availability as chromeBuiltinAvailability } from './chrome-builtin';

/**
 * Detect Chrome's on-device model (the Prompt API's global `LanguageModel`).
 * Returns `null` when the global itself is absent, as in Firefox, and the
 * availability Chrome reports otherwise, even when that's `'unavailable'`.
 * Checked on every call, since a download changes it.
 */
async function detectChromeBuiltin(): Promise<ChromeCapabilities | null> {
  if (!(globalThis as { LanguageModel?: unknown }).LanguageModel) return null;
  return { availability: await chromeBuiltinAvailability() };
}

async function detectHarbor(): Promise<HarborCapabilities> {
  if (!isNativeBridgeReady()) {
    return { available: false, bridgeConnected: false, providers: [] };
  }
  let providers: string[] = [];
  try {
    const result = await bridgeRequest<{ providers: Array<{ id: string }> }>('llm.list_providers');
    providers = result.providers.map((p) => p.id);
  } catch (e) {
    console.debug('[Harbor] Could not list bridge providers:', e);
  }
  return { available: true, bridgeConnected: true, providers };
}

export async function getRuntimeCapabilities(): Promise<RuntimeCapabilities> {
  const firefox: FirefoxCapabilities | null = await detectFirefoxML();
  return {
    firefox,
    chrome: await detectChromeBuiltin(),
    harbor: await detectHarbor(),
  };
}
