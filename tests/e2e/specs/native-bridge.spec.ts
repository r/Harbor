/**
 * Tests for native bridge installation and connectivity.
 */

import { test, expect } from '../fixtures/index.js';

test.describe('Native Bridge', () => {
  test('native bridge binary and manifest are installed', async ({ bridgeInstalled }) => {
    expect(bridgeInstalled).toBe(true);
  });

  test('native bridge process can be spawned', async ({ nativeBridge }) => {
    expect(nativeBridge).toBeTruthy();
    expect(nativeBridge.pid).toBeGreaterThan(0);
    expect(nativeBridge.killed).toBe(false);
  });
});
