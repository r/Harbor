import { afterEach, describe, expect, it, vi } from 'vitest';

const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const FIREFOX_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0';
const SAFARI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

async function detect(ua: string, globals: { browser?: unknown; chrome?: unknown }) {
  vi.resetModules();
  vi.stubGlobal('navigator', { userAgent: ua });
  vi.stubGlobal('browser', globals.browser);
  vi.stubGlobal('chrome', globals.chrome ?? {});
  const compat = await import('../browser-compat');
  return { chrome: compat.isChrome(), firefox: compat.isFirefox(), safari: compat.isSafari(), name: compat.getBrowserName() };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('browser detection', () => {
  it('detects Chrome when Chrome also exposes a `browser` namespace (Chrome 158 does)', async () => {
    expect(await detect(CHROME_UA, { browser: {}, chrome: {} })).toEqual({ chrome: true, firefox: false, safari: false, name: 'chrome' });
  });

  it('detects older Chrome with only `chrome`', async () => {
    expect(await detect(CHROME_UA, { chrome: {} })).toMatchObject({ chrome: true, name: 'chrome' });
  });

  it('detects Firefox, which also defines `chrome`', async () => {
    expect(await detect(FIREFOX_UA, { browser: {}, chrome: {} })).toEqual({ chrome: false, firefox: true, safari: false, name: 'firefox' });
  });

  it('detects Safari', async () => {
    expect(await detect(SAFARI_UA, { browser: {}, chrome: {} })).toEqual({ chrome: false, firefox: false, safari: true, name: 'safari' });
  });
});
