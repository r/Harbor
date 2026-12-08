/**
 * `agent.capabilities().apiVersion` is the version pages negotiate on.
 *
 * 2.0.0 is the first version without `window.ai`, `agent.tools.list/call`
 * and `agent.agents`, so a page can tell the current surface from the one
 * that had them. Bump this test with `API_VERSION` on every shipped surface
 * change, and keep `spec/explainer.md` and `docs/LLMS.txt` in step.
 */
import { describe, expect, it } from 'vitest';
import { loadInjectedApi, ALL_FLAGS_TRUE, resolveFromModule } from './support/api-shape';

const INJECTED_PATH = resolveFromModule(import.meta.url, '../injected.ts');

describe('agent.capabilities().apiVersion', () => {
  it('is 2.0.0, the first version without window.ai, agent.tools and agent.agents', () => {
    const { agent } = loadInjectedApi(INJECTED_PATH, ALL_FLAGS_TRUE);
    expect((agent as { capabilities(): { apiVersion: string } }).capabilities().apiVersion).toBe('2.0.0');
  });
});
