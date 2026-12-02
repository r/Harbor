/**
 * "Allow once" from several tabs of one site, for a site-wide scope such as
 * browser:tabs.read. Each tab keeps its own grant and its own ten minutes, and
 * the grant store (checkPermissions) and the policy engine's lookup
 * (lookupOriginGrant) give the same answer for every tab.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetMockBrowser } from '../../__tests__/test-setup';

type PermissionsModule = typeof import('../permissions');
type OriginGrantsModule = typeof import('../origin-grants');
let permissions: PermissionsModule;
let lookupOriginGrant: OriginGrantsModule['lookupOriginGrant'];

const SITE = 'https://site.example';
const START = 1_000_000;
const MINUTE = 60 * 1000;

/** [the grant store's answer, the policy engine's answer] for this tab. */
async function allowedIn(tabId: number): Promise<[boolean, boolean]> {
  const store = (await permissions.checkPermissions(SITE, ['browser:tabs.read'], tabId)).granted;
  const engine = (await lookupOriginGrant(SITE, 'browser.read.tabs', undefined, tabId))?.effect === 'allow';
  return [store, engine];
}

beforeEach(async () => {
  resetMockBrowser();
  vi.resetModules();
  vi.useFakeTimers({ now: START });
  permissions = await import('../permissions');
  ({ lookupOriginGrant } = await import('../origin-grants'));
});

afterEach(() => {
  vi.useRealTimers();
});

it("a second tab's Allow once leaves the first tab's in place", async () => {
  await permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 3);
  vi.setSystemTime(START + 5 * MINUTE);
  await permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 4);

  expect(await allowedIn(3)).toEqual([true, true]);
  expect(await allowedIn(4)).toEqual([true, true]);
  expect(await allowedIn(5)).toEqual([false, false]);
});

it("each tab's Allow once runs out on its own clock", async () => {
  await permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 3);
  vi.setSystemTime(START + 5 * MINUTE);
  await permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 4);

  // Tab 3's ten minutes include their last moment, and end just after it.
  vi.setSystemTime(START + 10 * MINUTE);
  expect(await allowedIn(3)).toEqual([true, true]);
  vi.setSystemTime(START + 10 * MINUTE + 1);
  expect(await allowedIn(3)).toEqual([false, false]);
  expect(await allowedIn(4)).toEqual([true, true]);
});

it("revoking the site clears every tab's Allow once", async () => {
  await permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 3);
  await permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 4);
  await permissions.revokePermissions(SITE);

  expect(await allowedIn(3)).toEqual([false, false]);
  expect(await allowedIn(4)).toEqual([false, false]);
});

// Ported from the deleted agent-origin-grants.test.ts (its cross-origin
// agent grants are gone, but these concurrent-grant behaviors are generic
// to every "allow once" scope and belong here).

it('keeps "allow once" for every tab that answered, for other scopes too', async () => {
  await permissions.grantPermissions(SITE, ['model:prompt'], 'granted-once', 3);
  await permissions.grantPermissions(SITE, ['model:prompt'], 'granted-once', 4);

  expect((await permissions.getPermissionStatus(SITE, 3)).scopes['model:prompt']).toBe('granted-once');
  expect((await permissions.getPermissionStatus(SITE, 4)).scopes['model:prompt']).toBe('granted-once');
  expect((await permissions.getPermissionStatus(SITE, 5)).scopes['model:prompt']).toBe('not-granted');
});

it('keeps "allow once" for both tabs when they are granted at the same moment', async () => {
  // One prompt answered for two waiting tabs resolves both callers together.
  await Promise.all([
    permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 3),
    permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 4),
  ]);

  expect(await allowedIn(3)).toEqual([true, true]);
  expect(await allowedIn(4)).toEqual([true, true]);
});

it('does not renew an earlier "allow once" for every tab when one tab asks again', async () => {
  // A grant with no tab covers every tab.
  await permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', undefined);
  vi.setSystemTime(START + 5 * MINUTE);
  await permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-once', 4);
  vi.setSystemTime(START + 11 * MINUTE);

  expect(await allowedIn(4)).toEqual([true, true]);
  expect(await allowedIn(7)).toEqual([false, false]);
});

it('keeps a deny and a grant written at the same moment', async () => {
  // Each writer loads the whole stored record, changes it and saves it, so
  // two unserialized writes to the same origin would drop one of them.
  // grantPermissions and denyPermissions go through oneWriteAtATime for
  // exactly this reason; a different scope on each call shows both land.
  await Promise.all([
    permissions.grantPermissions(SITE, ['browser:tabs.read'], 'granted-always', 3),
    permissions.denyPermissions(SITE, ['web:fetch']),
  ]);

  const status = await permissions.getPermissionStatus(SITE, 3);
  expect(status.scopes['browser:tabs.read']).toBe('granted-always');
  expect(status.scopes['web:fetch']).toBe('denied');
});
