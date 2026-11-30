/**
 * API-surface parity test.
 *
 * The page-facing contract (window.LanguageModel, window.agent,
 * navigator.modelContext) must not change shape by accident. The fixtures
 * in __tests__/fixtures/ are generated from page-api/injected.ts itself
 * (see generate-api-surface-fixture.mjs) and reviewed as the contract
 * whenever they're regenerated — most recently for HBR-179, which replaced
 * window.ai with window.LanguageModel (the Prompt API). This test asserts
 * the live script still matches that fixture, with all feature flags on
 * and all off.
 */
import { describe, expect, it } from 'vitest';
// Plain JS harness (shared with the fixture generator script): extension/
// has no @types/node, so file/path handling lives here instead of needing
// node:fs/path/url typed from a .ts test.
import { loadInjectedApiShape, ALL_FLAGS_TRUE, ALL_FLAGS_FALSE, resolveFromModule, readJsonFixture } from './support/api-shape';

const INJECTED_PATH = resolveFromModule(import.meta.url, '../injected.ts');
const FLAGS_ELEMENT_ID = 'harbor-page-api-flags';

const allTrueFixture = readJsonFixture(import.meta.url, 'fixtures/api-surface.all-true.json');
const allFalseFixture = readJsonFixture(import.meta.url, 'fixtures/api-surface.all-false.json');

describe('page-api/injected.ts matches the base Web Agents API surface', () => {
  it('with every feature flag on', () => {
    const shape = loadInjectedApiShape(INJECTED_PATH, ALL_FLAGS_TRUE, FLAGS_ELEMENT_ID);
    expect(shape).toEqual(allTrueFixture);
  });

  it('with every feature flag off', () => {
    const shape = loadInjectedApiShape(INJECTED_PATH, ALL_FLAGS_FALSE, FLAGS_ELEMENT_ID);
    expect(shape).toEqual(allFalseFixture);
  });
});
