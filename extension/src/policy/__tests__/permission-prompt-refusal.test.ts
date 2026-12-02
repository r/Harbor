/**
 * The prompt's refusing button says what it does. A prompt whose refusal
 * Harbor stores (agent.requestPermissions()) asks with "Deny"; one whose
 * refusal only declines this request asks with "Not now". The background
 * tells the page which with the URL's `deny=remembered` param.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';

type PermissionsModule = typeof import('../permissions');
let permissions: PermissionsModule;

const SITE = 'https://site.example';

function promptUrl(create: { mock: { calls: unknown[][] } }, call = 0): URL {
  return new URL((create.mock.calls[call][0] as { url: string }).url);
}

beforeEach(async () => {
  resetMockBrowser();
  vi.resetModules();
  permissions = await import('../permissions');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('agent.requestPermissions() prompt', () => {
  it('marks its refusal as remembered, and stores it', async () => {
    const create = vi.spyOn(chrome.windows, 'create');
    const pending = permissions.requestPermissions(SITE, { scopes: ['model:prompt'] }, 3);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    expect(promptUrl(create).searchParams.get('deny')).toBe('remembered');

    permissions.handlePermissionPromptResponse({ granted: false, explicitDeny: true });
    expect((await pending).granted).toBe(false);
    expect((await permissions.getPermissionStatus(SITE, 3)).scopes['model:prompt']).toBe('denied');
  });

  it('asks again with "Not now" for extra tools, whose refusal it does not store', async () => {
    await permissions.grantPermissions(SITE, ['mcp:tools.call'], 'granted-always', 3, ['search']);

    const create = vi.spyOn(chrome.windows, 'create');
    const pending = permissions.requestPermissions(SITE, { scopes: ['mcp:tools.call'], tools: ['search', 'delete'] }, 3);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    expect(promptUrl(create).searchParams.has('deny')).toBe(false);

    permissions.handlePermissionPromptResponse({ granted: false, explicitDeny: true });
    await pending;
    expect((await permissions.getPermissionStatus(SITE, 3)).scopes['mcp:tools.call']).toBe('granted-always');
  });
});

describe('a prompt whose refusal is not stored', () => {
  it('carries no deny param by default', async () => {
    const create = vi.spyOn(chrome.windows, 'create');
    const pending = permissions.showPermissionPrompt(SITE, ['model:prompt']);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    expect(promptUrl(create).searchParams.has('deny')).toBe(false);

    permissions.handlePermissionPromptResponse({ granted: false, explicitDeny: true });
    await pending;
  });

  it('switches to "Deny" when a remembered request merges into it', async () => {
    const create = vi.spyOn(chrome.windows, 'create').mockImplementation((() => Promise.resolve({ id: 1 })) as never);
    vi.spyOn(chrome.windows, 'get').mockResolvedValue({ id: 1, tabs: [{ id: 9 }] } as never);
    const tabsUpdate = vi.spyOn(chrome.tabs, 'update').mockResolvedValue(undefined as never);

    const engine = permissions.showPermissionPrompt(SITE, ['model:tools']);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());
    expect(promptUrl(create).searchParams.has('deny')).toBe(false);

    const page = permissions.requestPermissions(SITE, { scopes: ['model:prompt'] }, 3);
    await vi.waitFor(() => expect(tabsUpdate).toHaveBeenCalled());
    const updated = new URL((tabsUpdate.mock.calls[0][1] as { url: string }).url);
    expect(updated.searchParams.get('deny')).toBe('remembered');

    permissions.handlePermissionPromptResponse({ granted: false, explicitDeny: true });
    await Promise.all([engine, page]);
  });

  it('stays "Deny" when a not-remembered request merges into a remembered one', async () => {
    const create = vi.spyOn(chrome.windows, 'create').mockImplementation((() => Promise.resolve({ id: 1 })) as never);
    vi.spyOn(chrome.windows, 'get').mockResolvedValue({ id: 1, tabs: [{ id: 9 }] } as never);
    const tabsUpdate = vi.spyOn(chrome.tabs, 'update').mockResolvedValue(undefined as never);

    const page = permissions.requestPermissions(SITE, { scopes: ['model:prompt'] }, 3);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    const engine = permissions.showPermissionPrompt(SITE, ['model:tools']);
    await vi.waitFor(() => expect(tabsUpdate).toHaveBeenCalled());
    const updated = new URL((tabsUpdate.mock.calls[0][1] as { url: string }).url);
    expect(updated.searchParams.get('deny')).toBe('remembered');

    permissions.handlePermissionPromptResponse({ granted: false, explicitDeny: true });
    await Promise.all([engine, page]);
  });
});
