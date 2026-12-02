import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ harborRequest: vi.fn() }));
vi.mock('../harbor-core', async () => {
  const { LabelFlow } = await import('../../policy/label-flow');
  return ({
  createLabelFlow: () => new LabelFlow(),
  getSessionLabelFlow: vi.fn(() => new LabelFlow()),
  describedBySite: (_origin: string, d?: string) => d,
  siteToolsForAgent: vi.fn(async () => []),
  openPageToolEndpointForAcp: vi.fn(async () => null), closePageToolEndpoint: vi.fn(async () => {}),
  syncPageTools: vi.fn(), resolvePageToolResult: vi.fn(), forgetPageToolsForConnection: vi.fn(), forgetPageToolsInTab: vi.fn(),
  pageToolsForAgent: vi.fn(async () => null),
  harborRequest: mocks.harborRequest,
  });
});
vi.mock('../handlers/permission-handlers', () => ({ hasPermission: async () => true, ensureConsent: async () => null }));

import { handleLanguageModelCreate, handleLanguageModelPrompt } from '../handlers/language-model-handlers';

const ORIGIN = 'https://page.example';

beforeEach(() => vi.clearAllMocks());

describe('LanguageModel session prompt()', () => {
  it('forwards the page origin and tab on llm.chat so Harbor can gate and audit it', async () => {
    mocks.harborRequest.mockResolvedValue({ bridgeReady: true, hasConfiguredModel: true });
    const created = await handleLanguageModelCreate({
      id: 'c1', type: 'languageModel.create', origin: ORIGIN, tabId: 3, payload: {},
    } as never);
    const sessionId = (created as { result: { sessionId: string } }).result.sessionId;
    mocks.harborRequest.mockResolvedValue({ content: 'Hello' });

    const res = await handleLanguageModelPrompt({
      id: 'p1', type: 'languageModel.prompt', origin: ORIGIN, tabId: 3, payload: { sessionId, input: 'Hi' },
    } as never);

    expect(res).toMatchObject({ ok: true, result: 'Hello' });
    expect(mocks.harborRequest).toHaveBeenCalledWith('llm.chat', expect.objectContaining({ origin: ORIGIN, tabId: 3 }), expect.anything());
  });
});
