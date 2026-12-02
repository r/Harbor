/**
 * LLM Configuration Handlers
 * 
 * Handlers for LLM provider and model management.
 */

import { bridgeChat } from '../llm/chat';
import { registerHandler, errorResponse } from './types';
import { bridgeRequest } from '../llm/bridge-client';
import {
  chat as chromeBuiltinChat,
  availability as chromeBuiltinAvailability,
  CHROME_BUILTIN_MODEL_ID,
  CHROME_BUILTIN_MODEL_NAME,
} from '../llm/chrome-builtin';
import { isChromeDefaultModel, setChromeDefaultModel } from '../llm/chrome-default-model';
import { getSitesBackend, notifySitesBackendMayHaveChanged } from '../llm/sites-backend';

function isChromeBuiltinModelId(model: unknown): boolean {
  return typeof model === 'string' && model.toLowerCase().startsWith('chrome-ai:');
}

export function registerLlmHandlers(): void {
  // List providers
  registerHandler('llm_list_providers', (_message, _sender, sendResponse) => {
    bridgeRequest<{ providers: unknown[]; default_provider?: string }>('llm.list_providers')
      .then((result) => sendResponse({ ok: true, providers: result.providers, default_provider: result.default_provider }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // List provider types
  registerHandler('llm_list_provider_types', (_message, _sender, sendResponse) => {
    bridgeRequest<{ provider_types: unknown[] }>('llm.list_provider_types')
      .then((result) => sendResponse({ ok: true, provider_types: result.provider_types }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // Get config
  registerHandler('llm_get_config', (_message, _sender, sendResponse) => {
    bridgeRequest<{ default_model?: string; providers: Record<string, unknown> }>('llm.get_config')
      .then((result) => sendResponse({ ok: true, config: result }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // Configure provider
  registerHandler('llm_configure_provider', (message, _sender, sendResponse) => {
    const { id, provider, name, api_key, base_url, enabled } = message as {
      id?: string;
      provider?: string;
      name?: string;
      api_key?: string;
      base_url?: string;
      enabled?: boolean;
    };
    if (!provider && !id) {
      sendResponse({ ok: false, error: 'Missing provider or id' });
      return true;
    }
    bridgeRequest<{ ok: boolean; id: string }>('llm.configure_provider', {
      id, provider, name, api_key, base_url, enabled,
    })
      .then((result) => sendResponse({ ok: result.ok, id: result.id }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // Set default provider
  registerHandler('llm_set_default_provider', (message, _sender, sendResponse) => {
    const { id } = message as { id?: string };
    if (!id) {
      sendResponse({ ok: false, error: 'Missing id' });
      return true;
    }
    bridgeRequest<{ ok: boolean; default_provider: string }>('llm.set_default_provider', { id })
      .then((result) => sendResponse({ ok: result.ok, default_provider: result.default_provider }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // Remove provider
  registerHandler('llm_remove_provider', (message, _sender, sendResponse) => {
    const { id } = message as { id?: string };
    if (!id) {
      sendResponse({ ok: false, error: 'Missing id' });
      return true;
    }
    bridgeRequest<{ ok: boolean }>('llm.remove_provider', { id })
      .then((result) => sendResponse({ ok: result.ok }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // Check provider
  registerHandler('llm_check_provider', (message, _sender, sendResponse) => {
    const { provider } = message as { provider?: string };
    if (!provider) {
      sendResponse({ ok: false, error: 'Missing provider' });
      return true;
    }
    bridgeRequest<{ provider: string; available: boolean; error?: string }>('llm.check_provider', { provider })
      .then((result) => sendResponse({ ok: true, status: result }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // List models
  registerHandler('llm_list_models', (_message, _sender, sendResponse) => {
    bridgeRequest<{ models: unknown[] }>('llm.list_models')
      .then((result) => sendResponse({ ok: true, models: result.models }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // Set default model
  registerHandler('llm_set_default_model', (message, _sender, sendResponse) => {
    const { model } = message as { model?: string };
    if (!model) {
      sendResponse({ ok: false, error: 'Missing model' });
      return true;
    }
    bridgeRequest<{ ok: boolean; default_model: string }>('llm.set_default_model', { model })
      .then((result) => {
        notifySitesBackendMayHaveChanged();
        sendResponse({ ok: result.ok, default_model: result.default_model });
      })
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // List configured models. Includes a Chrome row whenever its on-device
  // model isn't 'unavailable'. When the Chrome row is the chosen default,
  // every bridge row is reported as not the default, since only one row
  // is. A bridge failure with no Chrome row to show either (Firefox, or
  // Chrome with no on-device model) reports the failure exactly as
  // before — the sidebar still shows "Bridge not connected" there, not an
  // empty list. A bridge failure with a Chrome row to show still answers
  // with that row, since Chrome's model has to work with no bridge
  // installed, carrying the bridge's error alongside it so the sidebar can
  // say both are true.
  registerHandler('llm_list_configured_models', (_message, _sender, sendResponse) => {
    console.log('[Background] llm_list_configured_models request');
    (async () => {
      let models: Array<Record<string, unknown>> = [];
      let bridgeError: unknown;
      try {
        const result = await bridgeRequest<{ models: Array<Record<string, unknown>> }>('llm.list_configured_models');
        models = result.models;
      } catch (error) {
        console.error('[Background] llm_list_configured_models error:', error);
        bridgeError = error;
      }

      const chromeIsDefault = await isChromeDefaultModel();
      if (chromeIsDefault) {
        models = models.map((m) => ({ ...m, is_default: false }));
      }

      const availability = await chromeBuiltinAvailability();
      if (availability !== 'unavailable') {
        models.push({
          name: CHROME_BUILTIN_MODEL_NAME,
          model_id: CHROME_BUILTIN_MODEL_ID,
          is_default: chromeIsDefault,
          availability,
        });
      } else if (bridgeError !== undefined) {
        // No Chrome row to fall back to, so a bridge failure is reported
        // exactly as it was before Chrome's model existed.
        sendResponse(errorResponse(bridgeError));
        return;
      }

      console.log('[Background] llm_list_configured_models result:', JSON.stringify(models));
      sendResponse(bridgeError === undefined
        ? { ok: true, models }
        : { ok: true, models, bridgeError: bridgeError instanceof Error ? bridgeError.message : String(bridgeError) });
    })();
    return true;
  });

  // Add configured model
  registerHandler('llm_add_configured_model', (message, _sender, sendResponse) => {
    const { model_id, name } = message as { model_id?: string; name?: string };
    if (!model_id) {
      sendResponse({ ok: false, error: 'Missing model_id' });
      return true;
    }
    bridgeRequest<{ ok: boolean; name: string; model_id: string }>('llm.add_configured_model', { model_id, name })
      .then((result) => {
        notifySitesBackendMayHaveChanged();
        sendResponse({ ok: result.ok, name: result.name, model_id: result.model_id });
      })
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // Remove configured model
  registerHandler('llm_remove_configured_model', (message, _sender, sendResponse) => {
    const { name } = message as { name?: string };
    if (!name) {
      sendResponse({ ok: false, error: 'Missing name' });
      return true;
    }
    bridgeRequest<{ ok: boolean }>('llm.remove_configured_model', { name })
      .then((result) => {
        notifySitesBackendMayHaveChanged();
        sendResponse({ ok: result.ok });
      })
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // Set configured model default. The Chrome row's name sets the extension
  // default (no bridge call — Chrome's model works with no bridge
  // installed). Any other name sets the bridge's own default as before, and
  // only once the bridge accepts it clears the extension default, so a
  // failed switch leaves Chrome's model chosen.
  registerHandler('llm_set_configured_model_default', (message, _sender, sendResponse) => {
    const { name } = message as { name?: string };
    if (!name) {
      sendResponse({ ok: false, error: 'Missing name' });
      return true;
    }
    (async () => {
      if (name === CHROME_BUILTIN_MODEL_NAME) {
        await setChromeDefaultModel(true);
        sendResponse({ ok: true, default: name });
        return;
      }
      try {
        const result = await bridgeRequest<{ ok: boolean; default: string }>('llm.set_configured_model_default', { name });
        // Only give up Chrome's model once the bridge has taken the new
        // default, so a failed switch leaves the person's choice as it was.
        if (result.ok) {
          await setChromeDefaultModel(false);
          notifySitesBackendMayHaveChanged();
        }
        sendResponse({ ok: result.ok, default: result.default });
      } catch (error) {
        sendResponse(errorResponse(error));
      }
    })();
    return true;
  });

  // Test model
  registerHandler('llm_test_model', (message, _sender, sendResponse) => {
    const { model } = message as { model?: string };
    if (!model) {
      sendResponse({ ok: false, error: 'Missing model' });
      return true;
    }
    console.log('[Harbor] Testing model:', model);
    const testMessages = [{ role: 'user', content: 'Say "hello" in exactly one word.' }];
    const result = isChromeBuiltinModelId(model)
      ? chromeBuiltinChat({ messages: testMessages })
      : bridgeChat({ model, messages: testMessages, max_tokens: 10 });
    result
      .then((completion) => {
        const response = completion.content;
        console.log('[Harbor] Test result:', response);
        sendResponse({ ok: true, response });
      })
      .catch((error) => {
        console.error('[Harbor] Test failed:', error);
        sendResponse(errorResponse(error));
      });
    return true;
  });

  // Chrome's on-device model's own availability, for the sidebar.
  registerHandler('llm_builtin_model_status', (_message, _sender, sendResponse) => {
    chromeBuiltinAvailability()
      .then((availability) => sendResponse({ ok: true, availability }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });

  // What answers a page's prompt today: the person's own agent, Chrome's
  // on-device model, the bridge's configured default, or nothing.
  registerHandler('llm_sites_backend', (_message, _sender, sendResponse) => {
    getSitesBackend()
      .then((backend) => sendResponse({ ok: true, backend }))
      .catch((error) => sendResponse(errorResponse(error)));
    return true;
  });
}
