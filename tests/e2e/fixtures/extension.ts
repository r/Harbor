/**
 * Playwright fixture for a plain Firefox browser context.
 *
 * This context has no extensions. Playwright can't load Harbor into a Firefox
 * it drives, so tests that need Harbor itself use the launch-and-RDP scripts
 * in tests/e2e (`npm run test:browser`, `npm run test:demo-pages` and the
 * other `test-*.mjs`).
 */

import { test as base, firefox, type BrowserContext } from '@playwright/test';

export type ExtensionFixtures = {
  /** Basic browser context without extensions - for simple page tests */
  browserContext: BrowserContext;
};

export const test = base.extend<ExtensionFixtures>({
  browserContext: async ({}, use) => {
    const browser = await firefox.launch({
      headless: false,
      firefoxUserPrefs: {
        'devtools.chrome.enabled': true,
      },
    });

    const browserContext = await browser.newContext();
    await use(browserContext);
    await browserContext.close();
    await browser.close();
  },
});

export { expect } from '@playwright/test';
