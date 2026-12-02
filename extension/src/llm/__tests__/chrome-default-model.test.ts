import { afterEach, describe, expect, it } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';
import { CHROME_DEFAULT_MODEL_STORAGE_KEY, isChromeDefaultModel, setChromeDefaultModel } from '../chrome-default-model';

afterEach(() => resetMockBrowser());

describe('the Chrome default model setting', () => {
  it('is unset by default', async () => {
    expect(await isChromeDefaultModel()).toBe(false);
  });

  it('round-trips true and false', async () => {
    await setChromeDefaultModel(true);
    expect(await isChromeDefaultModel()).toBe(true);
    await setChromeDefaultModel(false);
    expect(await isChromeDefaultModel()).toBe(false);
  });

  it('stores under the documented key', async () => {
    await setChromeDefaultModel(true);
    const stored = await chrome.storage.local.get(CHROME_DEFAULT_MODEL_STORAGE_KEY);
    expect(stored[CHROME_DEFAULT_MODEL_STORAGE_KEY]).toBe(true);
  });

  it('clears the key entirely rather than storing false', async () => {
    await setChromeDefaultModel(true);
    await setChromeDefaultModel(false);
    const stored = await chrome.storage.local.get(CHROME_DEFAULT_MODEL_STORAGE_KEY);
    expect(CHROME_DEFAULT_MODEL_STORAGE_KEY in stored).toBe(false);
  });
});
