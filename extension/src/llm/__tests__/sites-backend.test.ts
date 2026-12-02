import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';

const agentBackend = vi.hoisted(() => ({ readAgentBackendSetting: vi.fn() }));
vi.mock('../../page-api/agent-backend-setting', async (original) => ({
  ...await original<typeof import('../../page-api/agent-backend-setting')>(),
  readAgentBackendSetting: agentBackend.readAgentBackendSetting,
}));

const bridge = vi.hoisted(() => ({ bridgeRequest: vi.fn() }));
vi.mock('../bridge-client', () => ({ bridgeRequest: bridge.bridgeRequest }));

import { getSitesBackend } from '../sites-backend';
import { setChromeDefaultModel } from '../chrome-default-model';

afterEach(() => {
  resetMockBrowser();
  vi.clearAllMocks();
  agentBackend.readAgentBackendSetting.mockReset();
  bridge.bridgeRequest.mockReset();
});

describe('getSitesBackend', () => {
  it("is 'agent' when the person selected their own ACP agent, whatever else is set", async () => {
    agentBackend.readAgentBackendSetting.mockResolvedValue({ type: 'acp', agentId: 'goose' });
    await setChromeDefaultModel(true);
    expect(await getSitesBackend()).toBe('agent');
    expect(bridge.bridgeRequest).not.toHaveBeenCalled();
  });

  it("is 'chrome' when no agent is selected and Chrome's model is the extension default", async () => {
    agentBackend.readAgentBackendSetting.mockResolvedValue(null);
    await setChromeDefaultModel(true);
    expect(await getSitesBackend()).toBe('chrome');
    expect(bridge.bridgeRequest).not.toHaveBeenCalled();
  });

  it("is 'harbor' when neither an agent nor Chrome's model is selected, and the bridge reports a default", async () => {
    agentBackend.readAgentBackendSetting.mockResolvedValue(null);
    bridge.bridgeRequest.mockImplementation(async (method: string) => {
      if (method === 'llm.list_configured_models') return { models: [{ name: 'ollama', is_default: true }] };
      throw new Error(`unexpected ${method}`);
    });
    expect(await getSitesBackend()).toBe('harbor');
  });

  it("also reads 'harbor' from llm.get_config's default_model when no configured row is marked default", async () => {
    agentBackend.readAgentBackendSetting.mockResolvedValue(null);
    bridge.bridgeRequest.mockImplementation(async (method: string) => {
      if (method === 'llm.list_configured_models') return { models: [{ name: 'ollama', is_default: false }] };
      if (method === 'llm.get_config') return { default_model: 'ollama:llama3' };
      throw new Error(`unexpected ${method}`);
    });
    expect(await getSitesBackend()).toBe('harbor');
  });

  it("is 'none' when nothing is configured", async () => {
    agentBackend.readAgentBackendSetting.mockResolvedValue(null);
    bridge.bridgeRequest.mockImplementation(async (method: string) => {
      if (method === 'llm.list_configured_models') return { models: [] };
      if (method === 'llm.get_config') return { default_model: null };
      throw new Error(`unexpected ${method}`);
    });
    expect(await getSitesBackend()).toBe('none');
  });

  it("is 'none', not 'harbor', when the bridge is unreachable", async () => {
    agentBackend.readAgentBackendSetting.mockResolvedValue(null);
    bridge.bridgeRequest.mockRejectedValue(new Error('Bridge not connected'));
    expect(await getSitesBackend()).toBe('none');
  });
});
