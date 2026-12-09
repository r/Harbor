// Checks the harness itself, so a bug in it can't show up as a host passing.
// Run: node --test spec/conformance/test/harness.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { caseTag, samePage, startModel } from '../model.mjs';
import { parseApis } from '../report.mjs';
import { startSite } from '../site/server.mjs';

const adapter = {
  find(tools, step) {
    if (step.open) return tools.find((n) => n === 'open');
    const name = step.page ?? step.report ?? step.server;
    return tools.find((n) => n === name);
  },
  openArgs: (url) => ({ url }),
  opened: (text) => text.startsWith('{"url"'),
};

const toolDefs = (names) =>
  names.map((name) => ({ type: 'function', function: { name, parameters: {} } }));

async function ask(model, { tools, messages, stream = false }) {
  const response = await fetch(`${model.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'conformance-script', stream, tools: toolDefs(tools), messages }),
  });
  if (stream) return response.text();
  return (await response.json()).choices[0].message;
}

function conversation(id = 'x') {
  const messages = [{ role: 'user', content: `${caseTag(id)} start` }];
  return {
    messages,
    answer(call, text) {
      messages.push({ role: 'assistant', tool_calls: [call] });
      messages.push({ role: 'tool', tool_call_id: call.id, content: text });
    },
  };
}

// A host whose page tools aren't tools of their own: the agent lists a page's
// tools with one tool and calls them through another, passing the page handle
// the open returned (Harbor's harbor-mcp works this way).
const listingAdapter = {
  find(tools, step) {
    if (step.open) return tools.find((n) => n === 'open');
    if (step.list) return tools.find((n) => n === 'list_tools');
    if (step.call) return tools.find((n) => n === 'call_tool');
    return tools.find((n) => n === step.server);
  },
  openArgs: (url) => ({ url }),
  opened: (text) => text.startsWith('opened'),
  pages: {
    handleIn: (text) => text.split(' ')[1],
    listArgs: (page) => ({ page }),
    toolsIn: (text) => (text.startsWith('[') ? JSON.parse(text) : null),
    callArgs: (page, tool, input) => ({ page, tool, input }),
  },
};
const LISTING_TOOLS = ['open', 'list_tools', 'call_tool'];

test('a page tool reached through a list and a call tool passes, with the page handle', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin(
    { id: 'x', steps: [{ open: '/a' }, { page: 'echo', args: { text: 'hi' }, expect: 'echo:hi' }] },
    listingAdapter,
    'http://site'
  );
  const chat = conversation();
  const open = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
  chat.answer(open.tool_calls[0], 'opened p-1');
  const list = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
  assert.equal(list.tool_calls[0].function.name, 'list_tools');
  assert.deepEqual(JSON.parse(list.tool_calls[0].function.arguments), { page: 'p-1' });
  chat.answer(list.tool_calls[0], '["other","echo"]');
  const call = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
  assert.equal(call.tool_calls[0].function.name, 'call_tool');
  assert.deepEqual(JSON.parse(call.tool_calls[0].function.arguments), {
    page: 'p-1',
    tool: 'echo',
    input: { text: 'hi' },
  });
  chat.answer(call.tool_calls[0], 'echo:hi');
  const done = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
  assert.equal(done.content, 'CASE_DONE');
  assert.equal(run.status, 'passed');
});

test('a host whose runner opens the page skips open steps', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const runnerOpens = { ...adapter, opensPages: false, find: (tools, step) => (step.open ? undefined : adapter.find(tools, step)) };
  const run = model.begin(
    { id: 'x', steps: [{ open: '/a' }, { page: 'echo', expect: 'echo:hi' }] },
    runnerOpens,
    'http://site'
  );
  const chat = conversation();
  // No open tool offered, and none asked for: the first call is the page tool.
  const echo = await ask(model, { tools: ['echo'], messages: chat.messages });
  assert.equal(echo.tool_calls[0].function.name, 'echo');
  chat.answer(echo.tool_calls[0], 'echo:hi');
  assert.equal((await ask(model, { tools: ['echo'], messages: chat.messages })).content, 'CASE_DONE');
  assert.equal(run.status, 'passed');
});

test('a listed page that never offers the tool waits, then fails', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin(
    { id: 'x', steps: [{ open: '/a' }, { page: 'echo', expect: 'x' }] },
    listingAdapter,
    'http://site'
  );
  const chat = conversation();
  const open = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
  chat.answer(open.tool_calls[0], 'opened p-1');
  for (let i = 0; i < 3; i += 1) {
    const list = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
    assert.equal(list.tool_calls[0].function.name, 'list_tools');
    // "Still loading" isn't a list: it counts as not offered yet.
    chat.answer(list.tool_calls[0], i === 0 ? 'still loading' : '["other"]');
    assert.equal((await ask(model, { tools: LISTING_TOOLS, messages: chat.messages })).content, 'CASE_WAIT');
  }
  const last = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
  chat.answer(last.tool_calls[0], '["other"]');
  assert.equal((await ask(model, { tools: LISTING_TOOLS, messages: chat.messages })).content, 'CASE_FAILED');
  assert.equal(run.status, 'failed');
  assert.match(run.notes[0], /echo was never offered/);
});

test('a listed tool that goes away passes a gone step; one that stays fails it', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  for (const [listed, status] of [['["other"]', 'passed'], ['["once"]', 'failed']]) {
    const run = model.begin(
      { id: 'x', steps: [{ open: '/a' }, { gone: { page: 'once' } }] },
      listingAdapter,
      'http://site'
    );
    const chat = conversation();
    const open = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
    chat.answer(open.tool_calls[0], 'opened p-1');
    let reply = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
    while (reply.tool_calls) {
      chat.answer(reply.tool_calls[0], listed);
      reply = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
    }
    while (reply.content === 'CASE_WAIT') {
      reply = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
      while (reply.tool_calls) {
        chat.answer(reply.tool_calls[0], listed);
        reply = await ask(model, { tools: LISTING_TOOLS, messages: chat.messages });
      }
    }
    assert.equal(run.status, status);
  }
});

test('a case passes when each tool answers as expected', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin(
    { id: 'x', steps: [{ open: '/a' }, { page: 'echo', expect: 'echo:hi' }] },
    adapter,
    'http://site'
  );
  const chat = conversation();
  const open = await ask(model, { tools: ['open', 'echo'], messages: chat.messages });
  assert.equal(open.tool_calls[0].function.name, 'open');
  assert.deepEqual(JSON.parse(open.tool_calls[0].function.arguments), { url: 'http://site/a' });
  chat.answer(open.tool_calls[0], '{"url":"http://site/a"}');
  const echo = await ask(model, { tools: ['open', 'echo'], messages: chat.messages });
  chat.answer(echo.tool_calls[0], 'echo:hi');
  const done = await ask(model, { tools: ['open', 'echo'], messages: chat.messages });
  assert.equal(done.content, 'CASE_DONE');
  assert.equal(run.status, 'passed');
});

test('a wrong answer fails the case and says what came back', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin(
    { id: 'x', steps: [{ page: 'echo', expect: 'echo:hi' }] },
    adapter,
    'http://site'
  );
  const chat = conversation();
  const call = await ask(model, { tools: ['echo'], messages: chat.messages });
  chat.answer(call.tool_calls[0], 'something else');
  const reply = await ask(model, { tools: ['echo'], messages: chat.messages });
  assert.equal(reply.content, 'CASE_FAILED');
  assert.equal(run.status, 'failed');
  assert.match(run.notes[0], /got "something else"/);
});

test('a missing tool waits for later turns, then fails', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin(
    { id: 'x', steps: [{ page: 'echo', expect: 'x' }] },
    adapter,
    'http://site'
  );
  const chat = conversation();
  for (let i = 0; i < 3; i += 1) {
    assert.equal(
      (await ask(model, { tools: ['other'], messages: chat.messages })).content,
      'CASE_WAIT'
    );
  }
  assert.equal(
    (await ask(model, { tools: ['other'], messages: chat.messages })).content,
    'CASE_FAILED'
  );
  assert.equal(run.status, 'failed');
  assert.equal(run.turnsEnded, 4);
});

test('a missing tool for a feature the host may lack is unsupported, not failed', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin(
    { id: 'x', unsupportedIfMissing: 'feature', steps: [{ server: 'ping', expect: 'pong' }] },
    adapter,
    'http://site'
  );
  const chat = conversation();
  for (let i = 0; i < 4; i += 1) await ask(model, { tools: ['other'], messages: chat.messages });
  assert.equal(run.status, 'unsupported');
});

test('an open counts only if it reached the page asked for', () => {
  const site = 'http://127.0.0.1:4000';
  assert.ok(samePage(`${site}/nav-b.html`, `${site}/nav-b.html`));
  assert.ok(samePage(`${site}/nav-b.html#top`, `${site}/nav-b.html`));
  assert.ok(samePage(`${site}`, `${site}/`));
  assert.ok(!samePage(`${site}/nav-a.html`, `${site}/nav-b.html`), 'stuck on the last page');
  assert.ok(!samePage('about:blank', `${site}/nav-b.html`));
  assert.ok(!samePage('http://127.0.0.1:4001/nav-b.html', `${site}/nav-b.html`));
  assert.ok(!samePage(`${site}/nav-b.html?x=1`, `${site}/nav-b.html`));
  assert.ok(!samePage('not a url', `${site}/nav-b.html`));
  assert.ok(!samePage(undefined, `${site}/nav-b.html`));
});

test('a tool that should be gone but stays fails the case', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin({ id: 'x', steps: [{ gone: { page: 'once' } }] }, adapter, 'http://site');
  const chat = conversation();
  for (let i = 0; i < 4; i += 1) await ask(model, { tools: ['once'], messages: chat.messages });
  assert.equal(run.status, 'failed');
  assert.match(run.notes[0], /still offered/);
});

test('text the agent never received fails a seen step, after waiting', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin({ id: 'x', steps: [{ seen: 'marker-1' }] }, adapter, 'http://site');
  const chat = conversation();
  for (let i = 0; i < 3; i += 1) {
    assert.equal(
      (await ask(model, { tools: ['open'], messages: chat.messages })).content,
      'CASE_WAIT'
    );
  }
  await ask(model, { tools: ['open'], messages: chat.messages });
  assert.equal(run.status, 'failed');
});

test('text that reaches the agent on a later turn passes a seen step', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin({ id: 'x', steps: [{ seen: 'marker-1' }] }, adapter, 'http://site');
  const chat = conversation();
  assert.equal(
    (await ask(model, { tools: ['open'], messages: chat.messages })).content,
    'CASE_WAIT'
  );
  chat.messages.push({ role: 'user', content: `${caseTag('x')} continue, marker-1` });
  assert.equal(
    (await ask(model, { tools: ['open'], messages: chat.messages })).content,
    'CASE_DONE'
  );
  assert.equal(run.status, 'passed');
});

test("an open the host refused fails at the open, whatever the host's wording", async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin(
    { id: 'x', steps: [{ open: '/a' }, { page: 'echo', expect: 'echo:hi' }] },
    adapter,
    'http://site'
  );
  const chat = conversation();
  const open = await ask(model, { tools: ['open', 'echo'], messages: chat.messages });
  chat.answer(open.tool_calls[0], 'The site is not allowed right now.');
  assert.equal(
    (await ask(model, { tools: ['open', 'echo'], messages: chat.messages })).content,
    'CASE_FAILED'
  );
  assert.match(run.notes[0], /^open \/a: The site is not allowed/);
});

test("a request from an earlier case doesn't count toward the next one", async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  model.begin({ id: 'first', steps: [{ page: 'echo', expect: 'x' }] }, adapter, 'http://site');
  const second = model.begin(
    { id: 'second', steps: [{ page: 'echo', expect: 'echo:hi' }] },
    adapter,
    'http://site'
  );
  const stale = await ask(model, { tools: ['echo'], messages: conversation('first').messages });
  assert.equal(stale.content, 'Conformance site');
  assert.equal(second.index, 0);
  assert.equal(second.pending, null);
  const chat = conversation('second');
  const call = await ask(model, { tools: ['echo'], messages: chat.messages });
  chat.answer(call.tool_calls[0], 'echo:hi');
  await ask(model, { tools: ['echo'], messages: chat.messages });
  assert.equal(second.status, 'passed');
});

test('requests that are not part of a case get a plain answer', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin({ id: 'x', steps: [{ page: 'echo' }] }, adapter, 'http://site');
  const reply = await ask(model, {
    tools: [],
    messages: [{ role: 'user', content: 'Name this chat' }],
  });
  assert.equal(reply.content, 'Conformance site');
  assert.equal(run.status, null);
});

test('a streamed tool call carries its arguments and ends with [DONE]', async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  model.begin({ id: 'x', steps: [{ page: 'echo', args: { text: 'hi' } }] }, adapter, 'http://site');
  const body = await ask(model, {
    tools: ['echo'],
    messages: conversation().messages,
    stream: true,
  });
  const chunks = body
    .split('\n\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice(6)));
  const call = chunks[0].choices[0].delta.tool_calls[0];
  assert.equal(call.function.name, 'echo');
  assert.deepEqual(JSON.parse(call.function.arguments), { text: 'hi' });
  assert.equal(chunks[1].choices[0].finish_reason, 'tool_calls');
  assert.ok(body.trimEnd().endsWith('data: [DONE]'));
});

test('the page API report is read whether or not the host JSON-encodes it', () => {
  const report = { 'window.agent': false, 'navigator.modelContext': true };
  assert.deepEqual(parseApis(`apis:${JSON.stringify(report)}`), report);
  assert.deepEqual(parseApis(JSON.stringify(`apis:${JSON.stringify(report)}`)), report);
  assert.equal(parseApis('nothing here'), null);
});

test("the site's MCP servers answer tools/list and tools/call", async (t) => {
  const site = await startSite();
  t.after(() => site.close());
  const rpc = async (path, method, params) =>
    (
      await (
        await fetch(site.origin + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
      ).json()
    ).result;
  assert.equal((await rpc('/mcp', 'tools/list')).tools[0].name, 'conformance_server_ping');
  assert.equal(
    (await rpc('/mcp-js', 'tools/call', { name: 'conformance_script_ping' })).content[0].text,
    'pong:script'
  );
  const guide = await (await fetch(`${site.origin}/.well-known/agent-guide.json`)).json();
  assert.match(guide.sections[0].summary, /guide-marker-7f3a/);
});

test("Skink's adapter finds a page tool whose name Skink shortened", async () => {
  const { skinkAdapter } = await import('../hosts/skinkAdapter.mjs');
  const tools = [
    'pages__webpane_open',
    'pages__127_0_0_1_8000_page__conformance_echo',
    'pages__127_0_0_1_18d938__conformance_agent_capabilities',
    'site_127_0_0_1__conformance_server_ping',
  ];
  assert.equal(skinkAdapter.find(tools, { open: '/' }), 'pages__webpane_open');
  assert.equal(
    skinkAdapter.find(tools, { page: 'conformance_echo' }),
    'pages__127_0_0_1_8000_page__conformance_echo'
  );
  assert.equal(
    skinkAdapter.find(tools, { page: 'conformance_agent_capabilities' }),
    'pages__127_0_0_1_18d938__conformance_agent_capabilities'
  );
  assert.equal(
    skinkAdapter.find(tools, { server: 'conformance_server_ping' }),
    'site_127_0_0_1__conformance_server_ping'
  );
  assert.equal(skinkAdapter.find(tools, { page: 'echo' }), undefined);
});

test("a page's own prompt gets its marker echoed, outside any case", async (t) => {
  const model = await startModel();
  t.after(() => model.close());
  const run = model.begin({ id: 'x', steps: [{ page: 'echo' }] }, adapter, 'http://site');
  const reply = await ask(model, {
    tools: [],
    messages: [
      { role: 'system', content: 'You are the conformance model.' },
      { role: 'user', content: 'Answer conformance-prompt:7c41' },
    ],
  });
  assert.equal(reply.content, 'lm-echo:7c41');
  assert.equal(run.status, null);
});

// The Harbor runner swaps Firefox's bridge registration for a run. These use a
// temporary directory in place of the real registration.
async function swapPlaces(t) {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'conformance-swap-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'harbor-conformance-acp-run');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(root);
  return { dir, root, places: { manifest: join(dir, 'hosts', 'harbor_bridge.json'), stateDir: join(dir, 'state') } };
}

test('a machine with no bridge registration gets one for the run, and none after', async (t) => {
  const { readFile, access } = await import('node:fs/promises');
  const { swapBridge, restoreBridge } = await import('../hosts/harbor.mjs');
  const { root, places } = await swapPlaces(t);
  const original = await swapBridge('/build/harbor-bridge', root, places);
  assert.equal(original, null);
  const swapped = JSON.parse(await readFile(places.manifest, 'utf8'));
  assert.equal(swapped.name, 'harbor_bridge');
  assert.deepEqual(swapped.allowed_extensions, ['harbor@krikorian.co']);
  assert.ok(swapped.path.startsWith(root));
  await restoreBridge(original, places);
  await assert.rejects(access(places.manifest));
});

test('an existing bridge registration comes back byte for byte', async (t) => {
  const { readFile, writeFile, mkdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const { swapBridge, restoreBridge } = await import('../hosts/harbor.mjs');
  const { root, places } = await swapPlaces(t);
  const text = '{\n  "name": "harbor_bridge",\n  "path": "/installed/harbor-bridge",\n  "type": "stdio",\n  "allowed_extensions": ["harbor@krikorian.co"]\n}\n';
  await mkdir(dirname(places.manifest), { recursive: true });
  await writeFile(places.manifest, text);
  const original = await swapBridge('/build/harbor-bridge', root, places);
  assert.equal(original, text);
  assert.ok(JSON.parse(await readFile(places.manifest, 'utf8')).path.startsWith(root));
  await restoreBridge(original, places);
  assert.equal(await readFile(places.manifest, 'utf8'), text);
});

test('a killed run on a machine with no registration is repaired to none', async (t) => {
  const { access } = await import('node:fs/promises');
  const { swapBridge, restoreBridge } = await import('../hosts/harbor.mjs');
  const { root, places } = await swapPlaces(t);
  await swapBridge('/build/harbor-bridge', root, places);
  // The run is killed here, so nothing restores. The next run repairs it.
  const original = await swapBridge('/build/harbor-bridge', root, places);
  assert.equal(original, null);
  await restoreBridge(original, places);
  await assert.rejects(access(places.manifest));
});

test("Harbor's own model for a run is the scripted model", async (t) => {
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { writeLlmConfig } = await import('../hosts/harbor.mjs');
  const root = await mkdtemp(join(tmpdir(), 'conformance-llm-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = JSON.parse(await readFile(await writeLlmConfig(root, 'http://127.0.0.1:4321'), 'utf8'));
  assert.equal(config.default_model, 'openai:conformance-script');
  assert.deepEqual(Object.keys(config.providers), ['openai']);
  assert.equal(config.providers.openai.base_url, 'http://127.0.0.1:4321/v1');
});

test('a killed run that swapped an existing registration is repaired to it', async (t) => {
  const { readFile, writeFile, mkdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const { swapBridge, restoreBridge } = await import('../hosts/harbor.mjs');
  const { root, places } = await swapPlaces(t);
  const text = '{"name":"harbor_bridge","path":"/installed/harbor-bridge","type":"stdio","allowed_extensions":["harbor@krikorian.co"]}\n';
  await mkdir(dirname(places.manifest), { recursive: true });
  await writeFile(places.manifest, text);
  await swapBridge('/build/harbor-bridge', root, places);
  // The run is killed here. The next run repairs it, then restores it.
  const original = await swapBridge('/build/harbor-bridge', root, places);
  assert.equal(original, text);
  await restoreBridge(original, places);
  assert.equal(await readFile(places.manifest, 'utf8'), text);
});

test('a swapped registration whose backup is gone is left alone, with a clear error', async (t) => {
  const { readFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { swapBridge } = await import('../hosts/harbor.mjs');
  const { root, places } = await swapPlaces(t);
  await swapBridge('/build/harbor-bridge', root, places);
  const swapped = await readFile(places.manifest, 'utf8');
  await rm(join(places.stateDir, 'harbor_bridge.json.orig'));
  await assert.rejects(swapBridge('/build/harbor-bridge', root, places), /backup .* is gone/);
  assert.equal(await readFile(places.manifest, 'utf8'), swapped);
});
