/**
 * Combined Playwright fixtures for Harbor E2E tests. None of them load the
 * Harbor extension; Playwright can't load it into a Firefox it drives. Tests
 * that need Harbor use the launch-and-RDP scripts in tests/e2e instead
 * (`npm run test:browser`, `npm run test:demo-pages` and the other `test-*.mjs`).
 *
 * - browserContext: basic Firefox browser, no extensions
 * - bridgeInstalled / nativeBridge: the native bridge is installed and spawns
 * - demoServer: local server for the demo files
 */

import { mergeTests } from '@playwright/test';
import { test as extensionTest } from './extension.js';
import { test as nativeBridgeTest } from './native-bridge.js';
import { test as demoServerTest } from './demo-server.js';

// Merge basic fixtures (no extension loading)
export const test = mergeTests(extensionTest, nativeBridgeTest, demoServerTest);

export { expect } from '@playwright/test';

// Re-export types
export type { ExtensionFixtures } from './extension.js';
export type { NativeBridgeFixtures } from './native-bridge.js';
export type { DemoServerFixtures } from './demo-server.js';
