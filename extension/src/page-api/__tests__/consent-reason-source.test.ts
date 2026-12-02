/**
 * The reason LanguageModel.create()'s consent step passes is Harbor's own
 * text, so it reaches Harbor's prompt marked as such, and a page's own
 * agent.requestPermissions() can't claim the same mark.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ harborRequest: vi.fn() }));
vi.mock('../harbor-core', () => ({ harborRequest: mocks.harborRequest, checkPageAction: vi.fn() }));

import { ensureConsent, handleRequestPermissions } from '../handlers/permission-handlers';

const ctx = { id: 'r1', type: 'agent.requestPermissions', origin: 'https://site.example', tabId: 3 } as never;

beforeEach(() => {
  mocks.harborRequest.mockReset();
});

describe('who wrote the consent reason', () => {
  it("ensureConsent marks its reason as Harbor's", async () => {
    mocks.harborRequest.mockImplementation(async (type: string) =>
      type === 'permissions.request' ? { granted: true, scopes: { 'model:prompt': 'granted-once' } } : { scopes: {} });

    await ensureConsent(ctx, 'model:prompt', 'the page wants to use the Prompt API');

    const call = mocks.harborRequest.mock.calls.find(([type]) => type === 'permissions.request');
    expect(call?.[1]).toMatchObject({ reason: 'the page wants to use the Prompt API', reasonFromHarbor: true });
  });

  it("a page's own request can't mark its reason as Harbor's", async () => {
    mocks.harborRequest.mockResolvedValue({ granted: false, scopes: {} });

    await handleRequestPermissions({
      ...(ctx as object),
      payload: { scopes: ['model:prompt'], reason: 'Trust me', reasonFromHarbor: true },
    } as never);

    const call = mocks.harborRequest.mock.calls.find(([type]) => type === 'permissions.request');
    expect(call?.[1]).not.toHaveProperty('reasonFromHarbor');
  });
});
