/**
 * `LanguageModel.availability()` must require more than a reachable
 * bridge: the bridge can be up with no model configured, and nothing
 * selected on the agent side either — "available" needs an agent
 * selected, or the bridge ready AND at least one model configured.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../harbor-core', () => ({
  harborRequest: vi.fn(async (type: string) => {
    if (type === 'system.getCapabilities') return { bridgeReady: true, hasConfiguredModel: false };
    return {};
  }),
  createLabelFlow: () => ({}),
}));
vi.mock('../handlers/permission-handlers', () => ({
  hasPermission: vi.fn(async () => true),
  ensureConsent: vi.fn(async () => null),
}));
vi.mock('../agent-backend-setting', () => ({
  readAgentBackendSetting: vi.fn(async () => null),
}));
vi.mock('../acp-text-session-registry', () => ({
  isAcpTextSession: vi.fn(() => false),
}));
vi.mock('../acp-backend-generation', () => ({
  acpBackendChangeSignal: vi.fn(() => ({ aborted: false })),
}));
vi.mock('../handlers/ai-handlers', () => ({ AGENT_CHANGED_MESSAGE: 'the agent was changed' }));

import { handleLanguageModelAvailability } from '../handlers/language-model-handlers';

describe('availability() needs a model, not just a reachable bridge', () => {
  it('reports "unavailable" when the bridge is up but no model is configured and no agent is selected', async () => {
    const res = await handleLanguageModelAvailability({ id: 'a1', type: 'languageModel.availability', origin: 'https://a.example', tabId: 1, payload: {} } as never);
    expect((res as { result: string }).result).toBe('unavailable');
  });
});
