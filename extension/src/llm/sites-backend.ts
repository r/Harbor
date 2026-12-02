/**
 * What answers a page's prompt, for the sidebar to show at a glance.
 *
 * This mirrors the same precedence `promptCheck`/`modelForPrompt` apply to
 * an actual prompt (extension-api.ts, prompt-model.ts): the person's own
 * ACP agent, when selected, answers every prompt; otherwise Chrome's
 * on-device model, when it's the chosen extension default; otherwise the
 * bridge's own configured default model; otherwise nothing is configured.
 */

import { bridgeRequest } from './bridge-client';
import { readAgentBackendSetting, AGENT_BACKEND_STORAGE_KEY } from '../page-api/agent-backend-setting';
import { isChromeDefaultModel, CHROME_DEFAULT_MODEL_STORAGE_KEY } from './chrome-default-model';

export { AGENT_BACKEND_STORAGE_KEY, CHROME_DEFAULT_MODEL_STORAGE_KEY };

export type SitesBackend = 'agent' | 'chrome' | 'harbor' | 'none';

/**
 * Whether the native bridge reports a default configured model. A bridge
 * that's unreachable, or answers with neither signal, counts as no
 * default — never as a reason to ask it again or to guess.
 */
async function bridgeHasDefaultModel(): Promise<boolean> {
  try {
    const result = await bridgeRequest<{ models?: Array<{ is_default?: boolean }> }>('llm.list_configured_models');
    if (result.models?.some((m) => m?.is_default === true)) return true;
  } catch {
    return false;
  }
  try {
    const config = await bridgeRequest<{ default_model?: string | null }>('llm.get_config');
    return Boolean(config.default_model);
  } catch {
    return false;
  }
}

/**
 * `'agent'` when the person has selected their own ACP agent; else
 * `'chrome'` when Chrome's on-device model is the chosen extension
 * default; else `'harbor'` when the bridge reports a default configured
 * model; else `'none'`.
 */
export async function getSitesBackend(): Promise<SitesBackend> {
  if (await readAgentBackendSetting()) return 'agent';
  if (await isChromeDefaultModel()) return 'chrome';
  if (await bridgeHasDefaultModel()) return 'harbor';
  return 'none';
}

// =============================================================================
// Change notification
// =============================================================================

type SitesBackendChangeListener = () => void;
const changeListeners: SitesBackendChangeListener[] = [];

/**
 * Subscribe to changes that storage can't announce on its own: the bridge's
 * default model lives in the bridge, so the handlers that change it call
 * `notifySitesBackendMayHaveChanged()` instead. Returns an unsubscribe.
 */
export function onSitesBackendMayHaveChanged(listener: SitesBackendChangeListener): () => void {
  changeListeners.push(listener);
  return () => {
    const idx = changeListeners.indexOf(listener);
    if (idx >= 0) changeListeners.splice(idx, 1);
  };
}

export function notifySitesBackendMayHaveChanged(): void {
  for (const listener of [...changeListeners]) {
    try {
      listener();
    } catch (err) {
      console.error('[Harbor] Sites-backend change listener failed:', err);
    }
  }
}
