/**
 * Whether Chrome's on-device model is the person's chosen default for a
 * prompt that names no model (or names "default").
 *
 * Stored in extension storage, not the bridge: choosing Chrome's model as
 * default is a Harbor-side choice that has to work with no bridge
 * installed. Setting a bridge-configured model as default
 * (`llm_set_configured_model_default`, in `handlers/llm-handlers.ts`)
 * clears this.
 */

export const CHROME_DEFAULT_MODEL_STORAGE_KEY = 'harbor_builtin_default_model';

/** Whether Chrome's on-device model is currently set as the default. */
export async function isChromeDefaultModel(): Promise<boolean> {
  try {
    const stored = await chrome.storage.local.get(CHROME_DEFAULT_MODEL_STORAGE_KEY);
    return stored[CHROME_DEFAULT_MODEL_STORAGE_KEY] === true;
  } catch {
    return false;
  }
}

/** Sets or clears Chrome's on-device model as the default. */
export async function setChromeDefaultModel(value: boolean): Promise<void> {
  if (value) {
    await chrome.storage.local.set({ [CHROME_DEFAULT_MODEL_STORAGE_KEY]: true });
  } else {
    await chrome.storage.local.remove(CHROME_DEFAULT_MODEL_STORAGE_KEY);
  }
}
