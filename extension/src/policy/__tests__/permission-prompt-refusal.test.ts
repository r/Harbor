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

describe('a merged prompt whose remembering request gives up', () => {
  function mergedPromptMocks() {
    const create = vi.spyOn(chrome.windows, 'create').mockImplementation((() => Promise.resolve({ id: 1 })) as never);
    vi.spyOn(chrome.windows, 'get').mockResolvedValue({ id: 1, tabs: [{ id: 9 }] } as never);
    const tabsUpdate = vi.spyOn(chrome.tabs, 'update').mockResolvedValue(undefined as never);
    return { create, tabsUpdate };
  }
  const lastUrl = (tabsUpdate: { mock: { calls: unknown[][] } }) =>
    new URL((tabsUpdate.mock.calls.at(-1)![1] as { url: string }).url);

  it('switches the open prompt back to "Not now"', async () => {
    const { create, tabsUpdate } = mergedPromptMocks();
    const engine = permissions.showPermissionPrompt(SITE, ['model:tools']);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    const pageGivesUp = new AbortController();
    const page = permissions.requestPermissions(SITE, { scopes: ['model:prompt'] }, 3, pageGivesUp.signal);
    await vi.waitFor(() => expect(tabsUpdate).toHaveBeenCalledTimes(1));
    expect(lastUrl(tabsUpdate).searchParams.get('deny')).toBe('remembered');

    pageGivesUp.abort();
    await page;
    await vi.waitFor(() => expect(tabsUpdate).toHaveBeenCalledTimes(2));
    expect(lastUrl(tabsUpdate).searchParams.has('deny')).toBe(false);

    permissions.handlePermissionPromptResponse({ granted: false, explicitDeny: true });
    await engine;
    expect((await permissions.getPermissionStatus(SITE, 3)).scopes['model:prompt']).toBe('not-granted');
  });

  it('keeps "Deny" while another remembering request still waits', async () => {
    const { create, tabsUpdate } = mergedPromptMocks();
    const first = permissions.requestPermissions(SITE, { scopes: ['model:prompt'] }, 3);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    const pageGivesUp = new AbortController();
    const second = permissions.requestPermissions(SITE, { scopes: ['model:tools'] }, 4, pageGivesUp.signal);
    await vi.waitFor(() => expect(tabsUpdate).toHaveBeenCalledTimes(1));

    pageGivesUp.abort();
    await second;
    await new Promise((r) => setTimeout(r, 0));
    expect(tabsUpdate).toHaveBeenCalledTimes(1);

    permissions.handlePermissionPromptResponse({ granted: false, explicitDeny: true });
    await first;
  });
});

describe('who the prompt says the reason came from', () => {
  it("attributes agent.requestPermissions()' reason to the site", async () => {
    const create = vi.spyOn(chrome.windows, 'create');
    const pending = permissions.requestPermissions(SITE, { scopes: ['model:prompt'], reason: 'Summarize this' }, 3);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    const url = promptUrl(create);
    expect(url.searchParams.get('reason')).toBe('Summarize this');
    expect(url.searchParams.get('reasonFrom')).toBe('site');

    permissions.handlePermissionPromptResponse({ granted: false });
    await pending;
  });

  it("doesn't attribute a reason Harbor wrote for the consent step to the site", async () => {
    const create = vi.spyOn(chrome.windows, 'create');
    const pending = permissions.requestPermissions(
      SITE,
      { scopes: ['model:prompt'], reason: 'the page wants to use the Prompt API', reasonFromHarbor: true },
      3,
    );
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    expect(promptUrl(create).searchParams.has('reasonFrom')).toBe(false);

    permissions.handlePermissionPromptResponse({ granted: false });
    await pending;
  });

  it("doesn't attribute an engine-raised prompt's reason to the site", async () => {
    const create = vi.spyOn(chrome.windows, 'create');
    const pending = permissions.showPermissionPrompt(SITE, ['chat:open'], 'Open the chat surface on this page');
    await vi.waitFor(() => expect(create).toHaveBeenCalled());

    const url = promptUrl(create);
    expect(url.searchParams.get('reason')).toBe('Open the chat surface on this page');
    expect(url.searchParams.has('reasonFrom')).toBe(false);

    permissions.handlePermissionPromptResponse({ granted: false });
    await pending;
  });

  it("follows the reason a merged prompt shows: the latest request's", async () => {
    const create = vi.spyOn(chrome.windows, 'create').mockImplementation((() => Promise.resolve({ id: 1 })) as never);
    vi.spyOn(chrome.windows, 'get').mockResolvedValue({ id: 1, tabs: [{ id: 9 }] } as never);
    const tabsUpdate = vi.spyOn(chrome.tabs, 'update').mockResolvedValue(undefined as never);

    const page = permissions.requestPermissions(SITE, { scopes: ['model:prompt'], reason: 'Summarize this' }, 3);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());
    const engine = permissions.showPermissionPrompt(SITE, ['chat:open'], 'Open the chat surface on this page');
    await vi.waitFor(() => expect(tabsUpdate).toHaveBeenCalled());

    const updated = new URL((tabsUpdate.mock.calls[0][1] as { url: string }).url);
    expect(updated.searchParams.get('reason')).toBe('Open the chat surface on this page');
    expect(updated.searchParams.has('reasonFrom')).toBe(false);

    permissions.handlePermissionPromptResponse({ granted: false });
    await Promise.all([page, engine]);
  });
});
