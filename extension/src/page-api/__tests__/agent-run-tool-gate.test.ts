import { LabelFlow } from '../../policy/label-flow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Small local models call whatever tool they're offered, even for a task
// that needs none ("what's the capital of Kansas?" → time.now). So when a
// built-in agent.run has tools, the model first decides, with no tools
// offered, whether the task needs one. Tools are offered only if it doesn't
// clearly say no.

const mocks = vi.hoisted(() => ({
  harborRequest: vi.fn(),
  hasPermission: vi.fn(),
}));
vi.mock('../harbor-core', () => ({
  createLabelFlow: () => new LabelFlow(),
  describedBySite: (_origin: string, d?: string) => d,
  siteToolsForAgent: vi.fn(async () => []),
  callSiteToolForAgent: vi.fn(),
  openPageToolEndpointForAcp: vi.fn(async () => null), closePageToolEndpoint: vi.fn(async () => {}),
  syncPageTools: vi.fn(), resolvePageToolResult: vi.fn(), forgetPageToolsForConnection: vi.fn(), forgetPageToolsInTab: vi.fn(),
  pageToolsForAgent: vi.fn(async () => null),
  harborRequest: mocks.harborRequest,
  callPageToolForAgent: vi.fn(),
}));
vi.mock('../handlers', () => ({ hasPermission: mocks.hasPermission }));

import { builtinAgentBackend } from '../agent-backend';
import type { StreamToken } from '../types';

const CLOCK = { serverId: 'clock', name: 'now', description: 'The current time' };

type ChatPayload = { messages: Array<{ role: string; content: string }>; tools?: Array<{ name: string }> };

const timeCall = {
  content: '',
  choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 't1', function: { name: 'clock_now', arguments: '{}' } }] } }],
};

async function run(tools: unknown[], modelTurn: (call: number, payload: ChatPayload) => unknown, task = 'What is the capital of Kansas?') {
  let chatCalls = 0;
  const chats: ChatPayload[] = [];
  const toolCalls: unknown[] = [];
  mocks.harborRequest.mockImplementation(async (method: string, payload: ChatPayload) => {
    if (method === 'llm.chat') {
      chats.push(structuredClone(payload));
      const turn = modelTurn(++chatCalls, payload);
      if (turn instanceof Error) throw turn;
      return turn;
    }
    if (method === 'mcp.callTool') {
      toolCalls.push(payload);
      return { result: '12:00' };
    }
    throw new Error(`unexpected ${method}`);
  });
  const events: StreamToken[] = [];
  await builtinAgentBackend.run(
    { origin: 'https://site.example', tabId: 3, task, maxToolCalls: 5, tools: tools as never },
    e => events.push(e),
    new AbortController().signal,
  );
  const page = events.map(e => (e.type === 'token' ? JSON.parse(e.token!) : e));
  return { chats, toolCalls, events, page };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasPermission.mockResolvedValue(true);
});

describe('agent.run asks the model whether it needs tools before offering them', () => {
  it('answers without offering tools when the model says it needs none', async () => {
    const { chats, toolCalls, page } = await run([CLOCK], call =>
      call === 1 ? { content: 'NO' } : { content: 'Topeka.' });

    expect(chats).toHaveLength(2);
    // The deciding turn offers no tools, and names the task and the tools.
    expect(chats[0].tools).toBeUndefined();
    const decide = JSON.stringify(chats[0].messages);
    expect(decide).toContain('What is the capital of Kansas?');
    expect(decide).toContain('clock/now');
    expect(decide).toContain('The current time');
    // The answering turn offers none either.
    expect(chats[1].tools).toBeUndefined();
    expect(chats[1].messages.at(-1)).toEqual({ role: 'user', content: 'What is the capital of Kansas?' });
    expect(toolCalls).toHaveLength(0);
    expect(page.find(e => e.type === 'final')).toEqual({ type: 'final', output: 'Topeka.' });
  });

  it('offers the tools when the model says it needs them', async () => {
    const { chats, toolCalls, page } = await run([CLOCK], call =>
      call === 1 ? { content: 'YES' } : call === 2 ? timeCall : { content: 'It is noon.' }, 'What time is it?');

    expect(chats[0].tools).toBeUndefined();
    expect(chats[1].tools?.map(t => t.name)).toEqual(['clock_now']);
    // The deciding turn isn't part of the conversation the loop sends.
    expect(chats[1].messages.map(m => m.role)).toEqual(['system', 'user']);
    expect(toolCalls).toHaveLength(1);
    expect(page.find(e => e.type === 'final')).toEqual({ type: 'final', output: 'It is noon.' });
  });

  it.each(['no', ' No.', 'NO - this is general knowledge'])('reads %j as no', async (answer) => {
    const { chats } = await run([CLOCK], call => (call === 1 ? { content: answer } : { content: 'Topeka.' }));
    expect(chats[1].tools).toBeUndefined();
  });

  it.each(['', 'Yes.', 'I would use clock/now', 'Not sure', 'Nope'])('offers the tools for an answer that isn\'t a clear no: %j', async (answer) => {
    const { chats } = await run([CLOCK], call => (call === 1 ? { content: answer } : { content: 'Topeka.' }));
    expect(chats[1].tools?.map(t => t.name)).toEqual(['clock_now']);
  });

  it('keeps the page system prompt in the deciding turn', async () => {
    mocks.harborRequest.mockReset();
    const chats: ChatPayload[] = [];
    mocks.harborRequest.mockImplementation(async (_m: string, p: ChatPayload) => {
      chats.push(structuredClone(p));
      return chats.length === 1 ? { content: 'NO' } : { content: 'Topeka.' };
    });
    await builtinAgentBackend.run(
      { origin: 'https://site.example', tabId: 3, task: 'Kansas?', systemPrompt: 'Always check the clock.', maxToolCalls: 5, tools: [CLOCK] as never },
      () => {},
      new AbortController().signal,
    );
    expect(JSON.stringify(chats[0].messages)).toContain('Always check the clock.');
  });

  it("sends the deciding turn with the page's origin and tab, and the run's signal and label flow", async () => {
    await run([CLOCK], call => (call === 1 ? { content: 'NO' } : { content: 'Topeka.' }));
    const [decide, answer] = mocks.harborRequest.mock.calls.filter(([m]) => m === 'llm.chat');
    expect(decide[1]).toMatchObject({ origin: 'https://site.example', tabId: 3 });
    expect(decide[2].signal).toBeInstanceOf(AbortSignal);
    expect(decide[2].labelFlow).toBeInstanceOf(LabelFlow);
    expect(decide[2].labelFlow).toBe(answer[2].labelFlow);
  });

  it('makes no deciding call when the run has no tools', async () => {
    const { chats } = await run([], () => ({ content: 'Topeka.' }));
    expect(chats).toHaveLength(1);
  });

  it('reports a failed deciding call as the run\'s error', async () => {
    const { chats, events } = await run([CLOCK], () => new Error('model down'));
    expect(chats).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: 'ERR_MODEL_FAILED' } });
  });

  it('rechecks model:prompt before the answering turn', async () => {
    const { chats, events } = await run([CLOCK], call => {
      if (call === 1) {
        mocks.hasPermission.mockResolvedValue(false);
        return { content: 'NO' };
      }
      return { content: 'Topeka.' };
    });
    expect(chats).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: 'ERR_PERMISSION_DENIED' } });
  });
});
