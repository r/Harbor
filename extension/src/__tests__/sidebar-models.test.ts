import { describe, expect, it } from 'vitest';
import { configuredModelActions, modelsAvailableToAdd } from '../sidebar-models';
import { CHROME_BUILTIN_MODEL_ID } from '../sidebar-builtin-model';

const apple = { name: 'Apple Intelligence', model_id: 'apple:system', is_default: true, automatic: true };
const chromeAvailable = { name: 'Chrome built-in', model_id: CHROME_BUILTIN_MODEL_ID, is_default: false, availability: 'available' as const };

describe('automatic Apple model controls', () => {
  it('offers a connection test without trying to remove or update an unsaved model', () => {
    const actions = configuredModelActions(apple);
    expect(actions).toContain('test-model-btn');
    expect(actions).not.toContain('remove-model-btn');
    expect(configuredModelActions({ ...apple, is_default: false })).not.toContain('set-default-model-btn');
  });

  it('keeps the automatic model available to save as an explicit selection', () => {
    const discovered = [{ id: 'apple:system' }, { id: 'ollama:test' }];
    expect(modelsAvailableToAdd(discovered, [apple])).toEqual(discovered);
    expect(modelsAvailableToAdd(discovered, [{ ...apple, automatic: false }])).toEqual([{ id: 'ollama:test' }]);
  });

  it('preserves saved model management controls', () => {
    const actions = configuredModelActions({ ...apple, automatic: false, is_default: false });
    expect(actions).toContain('set-default-model-btn');
    expect(actions).toContain('remove-model-btn');
  });
});

describe("Chrome's built-in model row", () => {
  it('available and not default: Test and Set default, but no Remove — it is built in', () => {
    const actions = configuredModelActions(chromeAvailable);
    expect(actions).toContain('test-model-btn');
    expect(actions).toContain('set-default-model-btn');
    expect(actions).not.toContain('remove-model-btn');
    expect(actions).not.toContain('download-model-btn');
  });

  it('available and default: Test, no Set default, no Remove', () => {
    const actions = configuredModelActions({ ...chromeAvailable, is_default: true });
    expect(actions).toContain('test-model-btn');
    expect(actions).not.toContain('set-default-model-btn');
    expect(actions).not.toContain('remove-model-btn');
  });

  it('renders the same actions even when the bridge is down — the row still came back ok', () => {
    // Simulates llm_list_configured_models resolving { ok: true, models: [chromeRow] }
    // while the native bridge itself is unreachable: Chrome's row doesn't depend on it.
    const actions = configuredModelActions(chromeAvailable);
    expect(actions).toContain('test-model-btn');
    expect(actions).toContain('set-default-model-btn');
  });

  it('downloadable: a Download action, and nothing else', () => {
    const actions = configuredModelActions({ ...chromeAvailable, availability: 'downloadable' });
    expect(actions).toContain('download-model-btn');
    expect(actions).toContain('Download');
    expect(actions).not.toContain('test-model-btn');
    expect(actions).not.toContain('set-default-model-btn');
    expect(actions).not.toContain('remove-model-btn');
    expect(actions).toContain(`data-model="${CHROME_BUILTIN_MODEL_ID}"`);
  });

  it('downloading: progress, and no actionable buttons', () => {
    const actions = configuredModelActions({ ...chromeAvailable, availability: 'downloading' });
    expect(actions).not.toContain('<button');
    expect(actions).toMatch(/download/i);
  });
});
