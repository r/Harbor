/**
 * handleLanguageModelCreate must capture the agent-switch signal AFTER
 * ensureConsent resolves, not before — ensureConsent's own prompt can
 * wait minutes, so a signal captured earlier would already be stale by
 * the time the (possibly just-switched) backend setting is read: a
 * switch landing during that long wait would wrongly look like one
 * landing *after* consent, rejecting a session that's actually
 * consistent with the agent selected by the time consent was granted.
 */
import { describe, expect, it, vi } from 'vitest';

const order: string[] = [];

vi.mock('../harbor-core', () => ({
  harborRequest: vi.fn(async (type: string) => {
    if (type === 'system.getCapabilities') return { bridgeReady: true, hasConfiguredModel: true };
    return {};
  }),
  createLabelFlow: () => ({}),
}));
vi.mock('../handlers/permission-handlers', () => ({
  hasPermission: vi.fn(async () => true),
  ensureConsent: vi.fn(async () => {
    order.push('ensureConsent');
    return null;
  }),
}));
vi.mock('../agent-backend-setting', () => ({
  readAgentBackendSetting: vi.fn(async () => null),
}));
vi.mock('../acp-text-session-registry', () => ({
  isAcpTextSession: vi.fn(() => false),
}));
vi.mock('../acp-backend-generation', () => ({
  acpBackendChangeSignal: vi.fn(() => {
    order.push('acpBackendChangeSignal');
    return { aborted: false };
  }),
}));
vi.mock('../handlers/ai-handlers', () => ({ AGENT_CHANGED_MESSAGE: 'the agent was changed' }));

import { handleLanguageModelCreate } from '../handlers/language-model-handlers';

describe('create() signal capture order', () => {
  it('captures the agent-switch signal after ensureConsent, not before', async () => {
    order.length = 0;
    await handleLanguageModelCreate({ id: 'c1', type: 'languageModel.create', origin: 'https://a.example', tabId: 1, payload: {} } as never);
    expect(order).toEqual(['ensureConsent', 'acpBackendChangeSignal']);
  });
});
