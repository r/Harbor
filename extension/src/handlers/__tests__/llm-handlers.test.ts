import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bridgeRequest } from '../../llm/bridge-client';
import { registerLlmHandlers } from '../llm-handlers';
import type { MessageHandler, HandlerResponse } from '../types';

vi.mock('../../llm/bridge-client', () => ({ bridgeRequest: vi.fn() }));

const chromeBuiltin = vi.hoisted(() => ({ chat: vi.fn(), availability: vi.fn() }));
vi.mock('../../llm/chrome-builtin', () => ({
  chat: chromeBuiltin.chat,
  availability: chromeBuiltin.availability,
  CHROME_BUILTIN_MODEL_ID: 'chrome-ai:built-in',
  CHROME_BUILTIN_MODEL_NAME: 'Chrome built-in model',
}));

const chromeDefault = vi.hoisted(() => ({ isChromeDefaultModel: vi.fn(), setChromeDefaultModel: vi.fn() }));
vi.mock('../../llm/chrome-default-model', () => chromeDefault);

const sitesBackend = vi.hoisted(() => ({ getSitesBackend: vi.fn(), notifySitesBackendMayHaveChanged: vi.fn() }));
vi.mock('../../llm/sites-backend', () => sitesBackend);

const handlers = new Map<string, MessageHandler>();
vi.mock('../types', async (original) => ({
  ...await original<typeof import('../types')>(),
  registerHandler: (type: string, handler: MessageHandler) => handlers.set(type, handler),
}));
beforeAll(() => registerLlmHandlers());
beforeEach(() => {
  vi.clearAllMocks();
  chromeDefault.isChromeDefaultModel.mockResolvedValue(false);
  chromeBuiltin.availability.mockResolvedValue('unavailable');
});
function dispatch(type: string, fields: Record<string, unknown> = {}): Promise<HandlerResponse> {
  return new Promise(resolve => handlers.get(type)!({ type, ...fields }, {}, resolve));
}
describe('sidebar model calls', () => {
  it('Test model displays the completion text', async () => {
    vi.mocked(bridgeRequest).mockResolvedValue({ choices: [{ message: { role: 'assistant', content: 'hello' } }] });
    expect(await dispatch('llm_test_model', { model: 'ollama:test' })).toEqual({ ok: true, response: 'hello' });
  });
  it('Test model reports bridge failures', async () => {
    vi.mocked(bridgeRequest).mockRejectedValue(new Error('Model unavailable'));
    expect(await dispatch('llm_test_model', { model: 'ollama:test' })).toEqual({ ok: false, error: 'Model unavailable' });
  });
  it('Test model routes a chrome-ai model to the Chrome built-in module, not the bridge', async () => {
    chromeBuiltin.chat.mockResolvedValue({ content: 'hi there' });
    expect(await dispatch('llm_test_model', { model: 'chrome-ai:built-in' })).toEqual({ ok: true, response: 'hi there' });
    expect(bridgeRequest).not.toHaveBeenCalled();
  });
});

describe('llm_list_configured_models', () => {
  it('includes a Chrome row when availability is not unavailable, as not the default', async () => {
    vi.mocked(bridgeRequest).mockResolvedValue({ models: [{ name: 'ollama', is_default: true }] });
    chromeBuiltin.availability.mockResolvedValue('available');
    expect(await dispatch('llm_list_configured_models')).toEqual({
      ok: true,
      models: [
        { name: 'ollama', is_default: true },
        { name: 'Chrome built-in model', model_id: 'chrome-ai:built-in', is_default: false, availability: 'available' },
      ],
    });
  });

  it('omits the Chrome row entirely when availability is unavailable', async () => {
    vi.mocked(bridgeRequest).mockResolvedValue({ models: [{ name: 'ollama', is_default: true }] });
    chromeBuiltin.availability.mockResolvedValue('unavailable');
    expect(await dispatch('llm_list_configured_models')).toEqual({ ok: true, models: [{ name: 'ollama', is_default: true }] });
  });

  it("marks every bridge row as not the default when Chrome's model is the chosen default", async () => {
    vi.mocked(bridgeRequest).mockResolvedValue({ models: [{ name: 'ollama', is_default: true }] });
    chromeBuiltin.availability.mockResolvedValue('available');
    chromeDefault.isChromeDefaultModel.mockResolvedValue(true);
    expect(await dispatch('llm_list_configured_models')).toEqual({
      ok: true,
      models: [
        { name: 'ollama', is_default: false },
        { name: 'Chrome built-in model', model_id: 'chrome-ai:built-in', is_default: true, availability: 'available' },
      ],
    });
  });

  it('still answers with the Chrome row, plus the bridge error, when the bridge is down', async () => {
    vi.mocked(bridgeRequest).mockRejectedValue(new Error('Bridge not connected'));
    chromeBuiltin.availability.mockResolvedValue('downloadable');
    expect(await dispatch('llm_list_configured_models')).toEqual({
      ok: true,
      models: [{ name: 'Chrome built-in model', model_id: 'chrome-ai:built-in', is_default: false, availability: 'downloadable' }],
      bridgeError: 'Bridge not connected',
    });
  });

  it('reports the bridge failure exactly as before (Firefox) when there is no Chrome row to fall back to', async () => {
    vi.mocked(bridgeRequest).mockRejectedValue(new Error('Bridge not connected'));
    chromeBuiltin.availability.mockResolvedValue('unavailable');
    expect(await dispatch('llm_list_configured_models')).toEqual({ ok: false, error: 'Bridge not connected' });
  });
});

describe('llm_set_configured_model_default', () => {
  it("sets the extension default and never calls the bridge for the Chrome row's name", async () => {
    expect(await dispatch('llm_set_configured_model_default', { name: 'Chrome built-in model' }))
      .toEqual({ ok: true, default: 'Chrome built-in model' });
    expect(chromeDefault.setChromeDefaultModel).toHaveBeenCalledWith(true);
    expect(bridgeRequest).not.toHaveBeenCalled();
  });

  it('clears the extension default, then sets the bridge default, for any other name', async () => {
    vi.mocked(bridgeRequest).mockResolvedValue({ ok: true, default: 'ollama' });
    expect(await dispatch('llm_set_configured_model_default', { name: 'ollama' })).toEqual({ ok: true, default: 'ollama' });
    expect(chromeDefault.setChromeDefaultModel).toHaveBeenCalledWith(false);
    expect(bridgeRequest).toHaveBeenCalledWith('llm.set_configured_model_default', { name: 'ollama' });
    // The bridge's default lives outside storage, so Chrome's page API
    // registration hears about it through this notification.
    expect(sitesBackend.notifySitesBackendMayHaveChanged).toHaveBeenCalled();
  });

  it("keeps Chrome's model as the default when the bridge refuses the change", async () => {
    vi.mocked(bridgeRequest).mockRejectedValue(new Error('Bridge not connected'));
    chromeDefault.setChromeDefaultModel.mockClear();
    expect(await dispatch('llm_set_configured_model_default', { name: 'ollama' })).toMatchObject({ ok: false });
    expect(chromeDefault.setChromeDefaultModel).not.toHaveBeenCalled();
  });

  it("keeps Chrome's model as the default when the bridge answers ok: false", async () => {
    vi.mocked(bridgeRequest).mockResolvedValue({ ok: false, default: '' });
    chromeDefault.setChromeDefaultModel.mockClear();
    expect(await dispatch('llm_set_configured_model_default', { name: 'ollama' })).toMatchObject({ ok: false });
    expect(chromeDefault.setChromeDefaultModel).not.toHaveBeenCalled();
  });

  it("doesn't notify when the bridge refuses the change", async () => {
    vi.mocked(bridgeRequest).mockRejectedValue(new Error('Bridge not connected'));
    sitesBackend.notifySitesBackendMayHaveChanged.mockClear();
    expect(await dispatch('llm_set_configured_model_default', { name: 'ollama' })).toMatchObject({ ok: false });
    expect(sitesBackend.notifySitesBackendMayHaveChanged).not.toHaveBeenCalled();
  });
});

describe('llm_builtin_model_status', () => {
  it("reports Chrome's own availability", async () => {
    chromeBuiltin.availability.mockResolvedValue('downloading');
    expect(await dispatch('llm_builtin_model_status')).toEqual({ ok: true, availability: 'downloading' });
  });
});

describe('llm_sites_backend', () => {
  it('reports what getSitesBackend resolves', async () => {
    sitesBackend.getSitesBackend.mockResolvedValue('chrome');
    expect(await dispatch('llm_sites_backend')).toEqual({ ok: true, backend: 'chrome' });
  });

  it('reports a failure as an error response', async () => {
    sitesBackend.getSitesBackend.mockRejectedValue(new Error('boom'));
    expect(await dispatch('llm_sites_backend')).toEqual({ ok: false, error: 'boom' });
  });
});
