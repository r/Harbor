import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHROME_INJECTED_MATCHES } from '../chrome-injection';

const manifest = JSON.parse(readFileSync(join(__dirname, '../../../manifest.chrome.json'), 'utf8')) as {
  host_permissions?: string[];
  content_scripts?: Array<{ matches: string[]; js: string[] }>;
};

describe("Chrome's runtime page API registration", () => {
  it('has host permission for every page it matches', () => {
    // A runtime-registered script silently doesn't inject where the
    // extension lacks host permission, so a missing pattern means those
    // pages get no window.agent or LanguageModel at all.
    for (const pattern of CHROME_INJECTED_MATCHES) {
      expect(manifest.host_permissions).toContain(pattern);
    }
  });

  it('matches the same pages as the declared isolated-world content script', () => {
    const contentScript = manifest.content_scripts?.find((cs) => cs.js.some((f) => f.endsWith('content-script.js')));
    expect([...CHROME_INJECTED_MATCHES].sort()).toEqual([...(contentScript?.matches ?? [])].sort());
  });
});
