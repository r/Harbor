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
    const events = [];
    for await (const e of globalThis.agent.run({ task: 'Do something' })) {
      events.push(e);
    }
    const final = events.find((e) => e.type === 'final');
    expect(final).toBeDefined();
    expect(final.output).toBe('Task completed.');
  });

  it('tools.list() returns configured tools', async () => {
    const tools = await globalThis.agent.tools.list();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools[0].name).toBe('mock-server/echo');
  });

  it('tools.call() returns configured result', async () => {
    const result = await globalThis.agent.tools.call({
      tool: 'mock-server/echo',
      args: { message: 'hi' },
    });
    expect(result).toEqual({ result: 'mock result' });
  });
});
