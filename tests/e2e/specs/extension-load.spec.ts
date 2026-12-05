/**
 * Smoke test that Playwright can launch Firefox. Whether Harbor itself loads
 * is checked by `npm run test:browser` and `npm run test:demo-pages`.
 */

import { test, expect } from '../fixtures/index.js';

test.describe('Extension Loading', () => {
  test('Firefox launches successfully', async ({ browserContext }) => {
    // Basic smoke test - Firefox should launch
    const page = await browserContext.newPage();
    await page.goto('about:blank');
    expect(page).toBeTruthy();
  });
});
