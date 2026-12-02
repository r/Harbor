import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';

const bridge = vi.hoisted(() => ({ bridgeRequest: vi.fn() }));
vi.mock('../bridge-client', () => ({ bridgeRequest: bridge.bridgeRequest }));

import { modelForPrompt } from '../prompt-model';
import { setChromeDefaultModel } from '../chrome-default-model';
import { CHROME_BUILTIN_MODEL_ID } from '../chrome-builtin';

afterEach(() => {
  resetMockBrowser();
  vi.clearAllMocks();
});

describe('modelForPrompt prefers the extension default over the bridge default', () => {
  it("resolves to Chrome's built-in model when it's the chosen extension default, without asking the bridge", async () => {
    await setChromeDefaultModel(true);
    expect(await modelForPrompt(undefined)).toBe(CHROME_BUILTIN_MODEL_ID);
    expect(await modelForPrompt('default')).toBe(CHROME_BUILTIN_MODEL_ID);
    expect(bridge.bridgeRequest).not.toHaveBeenCalled();
  });

  it('falls back to the bridge default when no extension default is set', async () => {
    bridge.bridgeRequest.mockResolvedValue({ default_model: 'ollama:llama3' });
    expect(await modelForPrompt(undefined)).toBe('ollama:llama3');
  });

  it('an explicit model name always wins, even with an extension default set', async () => {
    await setChromeDefaultModel(true);
    expect(await modelForPrompt('ollama:llama3')).toBe('ollama:llama3');
    expect(bridge.bridgeRequest).not.toHaveBeenCalled();
  });
});
