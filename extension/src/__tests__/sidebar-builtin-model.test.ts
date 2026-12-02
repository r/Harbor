import { describe, expect, it, vi } from 'vitest';
import {
  builtinModelGroupHint,
  CHROME_BUILTIN_MODEL_ID,
  downloadBuiltInModel,
  hasNativeLanguageModel,
  sitesBackendHint,
  type MonitorTarget,
  type NativeLanguageModel,
} from '../sidebar-builtin-model';

describe('hasNativeLanguageModel', () => {
  it('is true only when this page itself has a native LanguageModel function (Chrome)', () => {
    expect(hasNativeLanguageModel({ LanguageModel: function () {} } as unknown as typeof globalThis)).toBe(true);
  });

  it('is false with no LanguageModel at all (Firefox)', () => {
    expect(hasNativeLanguageModel({} as unknown as typeof globalThis)).toBe(false);
  });

  it('is false when LanguageModel exists but is not a function', () => {
    expect(hasNativeLanguageModel({ LanguageModel: {} } as unknown as typeof globalThis)).toBe(false);
  });
});

describe('downloadBuiltInModel', () => {
  it('calls LanguageModel.create with a monitor, reports progress, and destroys the session when done', async () => {
    const destroy = vi.fn();
    let capturedMonitor: ((m: MonitorTarget) => void) | undefined;
    const create = vi.fn(async (options: { monitor(m: MonitorTarget): void }) => {
      capturedMonitor = options.monitor;
      return { destroy };
    });
    const languageModel: NativeLanguageModel = { create };

    const progress: number[] = [];
    await downloadBuiltInModel(languageModel, (fraction) => progress.push(fraction));

    expect(create).toHaveBeenCalledTimes(1);
    expect(capturedMonitor).toBeTypeOf('function');

    // Simulate Chrome firing downloadprogress events on the monitor target
    // create() was given, the way Chrome's own Prompt API does.
    const listeners: Array<(e: { loaded: number }) => void> = [];
    const monitorTarget: MonitorTarget = {
      addEventListener: (_type, listener) => listeners.push(listener),
    };
    capturedMonitor!(monitorTarget);
    listeners.forEach((l) => l({ loaded: 0.5 }));
    listeners.forEach((l) => l({ loaded: 1 }));

    expect(progress).toEqual([0.5, 1]);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects calmly when there is no native LanguageModel to download with', async () => {
    await expect(downloadBuiltInModel(undefined, () => {})).rejects.toThrow(/built-in model/i);
  });

  it('does not throw when the session has no destroy method', async () => {
    const create = vi.fn(async () => undefined);
    await expect(downloadBuiltInModel({ create }, () => {})).resolves.toBeUndefined();
  });
});

describe('sitesBackendHint', () => {
  it("says Chrome answers directly, and Harbor isn't involved, for 'chrome'", () => {
    const text = sitesBackendHint('chrome', {}, false);
    expect(text).toContain('Chrome');
    expect(text).toContain("Prompt API");
    expect(text).toContain("Harbor isn't involved");
  });

  it("says the same for 'none' (nothing chosen yet)", () => {
    expect(sitesBackendHint('none', {}, false)).toBe(sitesBackendHint('chrome', {}, false));
  });

  it("names the selected agent for 'agent', instead of Chrome's model", () => {
    const text = sitesBackendHint('agent', { agentName: 'goose' }, false);
    expect(text).toContain('goose');
    expect(text).toContain("Chrome's built-in model");
    expect(text).toContain('asks before each site uses it');
  });

  it("falls back to Harbor's built-in model for 'harbor' with no specific default model", () => {
    const text = sitesBackendHint('harbor', {}, false);
    expect(text).toContain("Harbor's built-in model");
  });

  it("names the default model for 'harbor' when one is set", () => {
    const text = sitesBackendHint('harbor', { defaultModelName: 'Apple Intelligence' }, false);
    expect(text).toContain('Apple Intelligence');
  });

  it('adds a reload note only after a change this session', () => {
    expect(sitesBackendHint('chrome', {}, false)).not.toMatch(/reload/i);
    expect(sitesBackendHint('chrome', {}, true)).toMatch(/reload open tabs/i);
  });

  it('never names a protocol', () => {
    for (const backend of ['agent', 'chrome', 'harbor', 'none'] as const) {
      expect(sitesBackendHint(backend, { agentName: 'goose', defaultModelName: 'gpt' }, true)).not.toMatch(/\b(MCP|ACP|OAuth)\b/);
    }
  });
});

describe('builtinModelGroupHint', () => {
  it('leaves the base copy alone when Chrome has no row in the list', () => {
    expect(builtinModelGroupHint(false)).toBe(
      "Sites use these when they run on Harbor's built-in model instead of your own agent.",
    );
  });

  it("calls out Chrome's own model as the exception once its row is present", () => {
    const text = builtinModelGroupHint(true);
    expect(text).toContain('Harbor');
    expect(text).toContain('Chrome');
    expect(text).toMatch(/straight to Chrome/);
  });
});

describe('CHROME_BUILTIN_MODEL_ID', () => {
  it('is the id the background and the sidebar agree on', () => {
    expect(CHROME_BUILTIN_MODEL_ID).toBe('chrome-ai:built-in');
  });
});
