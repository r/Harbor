/**
 * Example unit test using the Web Agent API mock.
 * Run with: npx vitest run example.test.mjs
 * (or copy to your test dir and use your runner)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { installWebAgentsMock } from './mock.js';

describe('Web Agent API mock', () => {
  let mock;

  beforeEach(() => {
    mock = installWebAgentsMock(globalThis);
    mock.permissions.grantAll();
    mock.languageModel.textSessionResponse = 'Hello from mock';
    mock.agent.runOutput = 'Task completed.';
  });

  afterEach(() => {
    mock.uninstall();
  });

  it('requestPermissions rejects a malformed call with TypeError, as Harbor does', async () => {
    const malformed = [undefined, {}, { scopes: [] }, { scopes: ['not:a-scope'] }, { scopes: ['model:prompt'], reason: 7 }, { scopes: ['mcp:tools.call'], tools: 'a/b' }];
    for (const options of malformed) {
      await expect(globalThis.agent.requestPermissions(options)).rejects.toBeInstanceOf(TypeError);
    }
  });

  it('requestPermissions returns granted when grantAll() was called', async () => {
    const result = await globalThis.agent.requestPermissions({
      scopes: ['model:prompt'],
      reason: 'Test',
    });
    expect(result.granted).toBe(true);
    expect(result.scopes['model:prompt']).toBe('granted-always');
  });

  it('LanguageModel.create().prompt() returns configured response', async () => {
    const session = await globalThis.LanguageModel.create();
    try {
      const reply = await session.prompt('Hi');
      expect(reply).toBe('Hello from mock');
    } finally {
      session.destroy();
    }
  });

  it('promptStreaming() yields text deltas in order and ends', async () => {
    mock.languageModel.textSessionStreamTokens = ['Hello', '', ' world'];
    const session = await globalThis.LanguageModel.create();
    const chunks = [];
    for await (const chunk of session.promptStreaming('Hi')) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual(['Hello', ' world']);
  });

  it('promptStreaming() errors a failed read with the configured error', async () => {
    mock.languageModel.nextError = { message: 'Model unavailable' };
    const session = await globalThis.LanguageModel.create();
    const reader = session.promptStreaming('Hi')[Symbol.asyncIterator]();
    await expect(reader.next()).rejects.toMatchObject({ name: 'OperationError', message: 'Model unavailable' });
  });

  it('LanguageModel.availability() reflects the configured state', async () => {
    expect(await globalThis.LanguageModel.availability()).toBe('available');
    mock.languageModel.availability = 'unavailable';
    expect(await globalThis.LanguageModel.availability()).toBe('unavailable');
    await expect(globalThis.LanguageModel.create()).rejects.toMatchObject({ name: 'NotSupportedError' });
  });

  it('agent.run() yields final event with configured output', async () => {
    // agent.run() checks both model:prompt and model:tools before it
    // starts, the way Harbor does — grantAll() alone grants nothing until
    // the page actually asks.
    await globalThis.agent.requestPermissions({ scopes: ['model:prompt', 'model:tools'] });
    const events = [];
    for await (const e of globalThis.agent.run({ task: 'Do something' })) {
      events.push(e);
    }
    const final = events.find((e) => e.type === 'final');
    expect(final).toBeDefined();
    expect(final.output).toBe('Task completed.');
  });

  it('agent.run() refuses with an error event when model:tools is missing', async () => {
    await globalThis.agent.requestPermissions({ scopes: ['model:prompt'] });
    const events = [];
    for await (const e of globalThis.agent.run({ task: 'Do something' })) events.push(e);
    expect(events).toEqual([{ type: 'error', error: expect.objectContaining({ code: 'ERR_PERMISSION_DENIED' }) }]);
  });

  it('agent.run() refuses with an error event when toolCalling is off', async () => {
    await globalThis.agent.requestPermissions({ scopes: ['model:prompt', 'model:tools'] });
    mock.featureFlags.set('toolCalling', false);
    const events = [];
    for await (const e of globalThis.agent.run({ task: 'Do something' })) events.push(e);
    expect(events).toEqual([{ type: 'error', error: expect.objectContaining({ code: 'ERR_FEATURE_DISABLED' }) }]);
  });

  it('requestPermissions() and permissions.list() report allowedTools', async () => {
    const result = await globalThis.agent.requestPermissions({
      scopes: ['mcp:tools.call'],
      tools: ['time-wasm/time.now'],
    });
    expect(result.allowedTools).toEqual(['time-wasm/time.now']);
    const status = await globalThis.agent.permissions.list();
    expect(status.allowedTools).toEqual(['time-wasm/time.now']);
  });

  it('window.agent.tools is gone, with no alias', async () => {
    expect(globalThis.agent.tools).toBeUndefined();
  });
});
