/**
 * A site names the tools it asks for as `serverId/toolName`, the only form
 * the allowlist matches. Anything else in `tools` can never be granted, so
 * the request drops it before the prompt shows or stores it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';

let requestPermissions: typeof import('../permissions')['requestPermissions'];

beforeEach(async () => {
  resetMockBrowser();
  vi.resetModules();
  ({ requestPermissions } = await import('../permissions'));
});

describe('requestPermissions tools', () => {
  it('asks only for tools named serverId/toolName', async () => {
    const create = vi.spyOn(chrome.windows, 'create').mockResolvedValue({ id: 7 } as never);
    const controller = new AbortController();
    const tools = ['time', 'clock/time', '/x', 'x/', 'fs/dir/list', 42] as unknown as string[];
    const result = requestPermissions('https://example.test', { scopes: ['mcp:tools.call'], tools }, undefined, controller.signal);
    await vi.waitFor(() => expect(create).toHaveBeenCalled());
    const url = new URL((create.mock.calls[0][0] as { url: string }).url);
    expect(url.searchParams.get('tools')).toBe('clock/time,fs/dir/list');
    controller.abort();
    await result;
  });
});
