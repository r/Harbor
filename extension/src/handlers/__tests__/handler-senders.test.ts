/**
 * Which senders reach Harbor's `runtime.onMessage` handlers.
 *
 * Every handler `initializeHandlers()` registers is for Harbor's own extension
 * pages (the sidebar, the directory, the permission prompt) unless it is
 * explicitly registered as reachable from a site's tab. A content script runs
 * in every site and Harbor treats it as possibly compromised
 * (page-api/background.ts), so a message from one must not reach
 * provider configuration, MCP server control, OAuth or permission grants.
 *
 * This drives the real listeners `initializeHandlers()` and
 * `initializeRouter()` add, with the sender the browser reports for a content
 * script: Harbor's own extension id, a tab, and the site's URL.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const registered = vi.hoisted(() => [] as string[]);

vi.mock('../types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../types')>();
  const wrap = <F extends (type: string, ...rest: never[]) => unknown>(fn: F): F =>
    ((type: string, ...rest: never[]) => {
      registered.push(type);
      return fn(type, ...rest);
    }) as F;
  return {
    ...actual,
    registerHandler: wrap(actual.registerHandler),
    registerAsyncHandler: wrap(actual.registerAsyncHandler),
    registerContentScriptHandler: wrap(
      (actual as { registerContentScriptHandler?: typeof actual.registerHandler }).registerContentScriptHandler ?? actual.registerHandler,
    ),
  };
});

const grantSpy = vi.hoisted(() => vi.fn());
vi.mock('../../policy/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../policy/permissions')>()),
  handlePermissionPromptResponse: grantSpy,
}));

vi.mock('../../multi-agent/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../multi-agent/registry')>()),
  initializeAgentRegistry: vi.fn(),
}));

import { initializeHandlers } from '../index';
import { initializeRouter } from '../../agents/background-router';

type Listener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
) => boolean | void;

const listeners: Listener[] = [];

const CONTENT_SCRIPT: chrome.runtime.MessageSender = {
  id: 'harbor-test',
  url: 'https://example.com/page',
  origin: 'https://example.com',
  tab: { id: 7 } as chrome.tabs.Tab,
  frameId: 0,
};
const SIDEBAR: chrome.runtime.MessageSender = {
  id: 'harbor-test',
  url: 'chrome-extension://harbor-test/sidebar.html',
};

/** Types a site's tab sends on purpose: page-chat.ts runs in the site's tab. */
const CONTENT_SCRIPT_TYPES = ['page_chat_ping', 'page_chat_message', 'page_chat_closed'];

/** Resolves with the first response, or 'no-response' if no listener answers synchronously or soon after. */
function dispatch(message: Record<string, unknown>, sender: chrome.runtime.MessageSender): Promise<unknown> {
  return new Promise((resolve) => {
    let done = false;
    const sendResponse = (response: unknown): void => {
      if (done) return;
      done = true;
      resolve(response);
    };
    let keptOpen = false;
    for (const l of listeners) {
      try {
        if (l(message, sender, sendResponse) === true) keptOpen = true;
      } catch (e) {
        sendResponse({ threw: String(e) });
      }
    }
    if (!keptOpen) setTimeout(() => sendResponse('no-response'), 0);
    else setTimeout(() => sendResponse('pending'), 50);
  });
}

const REFUSAL = { ok: false, error: 'Not available to this sender' };

describe('runtime.onMessage handlers and their senders', () => {
  beforeEach(() => {
    listeners.length = 0;
    registered.length = 0;
    grantSpy.mockClear();
    const runtime = (globalThis as unknown as { chrome: { runtime: { onMessage: { addListener: (l: Listener) => void } } } }).chrome.runtime;
    runtime.onMessage.addListener = (l: Listener) => { listeners.push(l); };
    initializeHandlers();
    initializeRouter();
  });

  it('registers the sidebar\'s handlers (guards against recording nothing)', () => {
    expect(registered).toEqual(expect.arrayContaining(['llm_configure_provider', 'mcp_call_method', 'sidebar_install_server', 'oauth_set_credentials']));
    expect(registered.length).toBeGreaterThan(30);
  });

  it('refuses a content script on every handler meant for Harbor\'s own pages', async () => {
    const pageOnly = registered.filter((t) => !CONTENT_SCRIPT_TYPES.includes(t));
    const answers: Record<string, unknown> = {};
    for (const type of pageOnly) answers[type] = await dispatch({ type }, CONTENT_SCRIPT);
    const expected = Object.fromEntries(pageOnly.map((t) => [t, REFUSAL]));
    expect(answers).toEqual(expected);
  });

  it('still lets a site\'s tab reach the page-chat handlers', async () => {
    for (const type of CONTENT_SCRIPT_TYPES) {
      expect(registered).toContain(type);
      expect(await dispatch({ type }, CONTENT_SCRIPT)).not.toEqual(REFUSAL);
    }
  });

  it('still answers Harbor\'s own pages', async () => {
    expect(await dispatch({ type: 'list_all_permissions' }, SIDEBAR)).not.toEqual(REFUSAL);
  });

  it('ignores a permission prompt answer from a content script', async () => {
    await dispatch({ type: 'permission_prompt_response', response: { granted: true, grantType: 'granted-always' } }, CONTENT_SCRIPT);
    expect(grantSpy).not.toHaveBeenCalled();
  });

  it('accepts a permission prompt answer from the prompt page', async () => {
    await dispatch(
      { type: 'permission_prompt_response', response: { granted: true, grantType: 'granted-once' } },
      { id: 'harbor-test', url: 'chrome-extension://harbor-test/permission-prompt.html?origin=https%3A%2F%2Fexample.com' },
    );
    expect(grantSpy).toHaveBeenCalledTimes(1);
  });
});
