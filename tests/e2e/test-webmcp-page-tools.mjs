// A page's own tools, entirely through the WebMCP draft's surface
// (document.modelContext.registerTool/getTools/executeTool), with no
// Harbor permission and no round trip through the background: a page
// registers a tool, lists it, and calls it directly. This is the
// replacement for the removed `window.agent.tools.list()`/`call()`, with
// no alias; this test also checks that the removal landed, along with
// the removal of `window.agent.agents` entirely. It also drives the
// page through a real back/forward-cache Back round, checking that the
// page's tools resync and that Harbor's own background still answers
// for real afterward.
//
// Needs no model, no bridge and no MCP server — agent.mcp.discover()
// only reads the page's own declared MCP servers, so it answers
// without either.
//
// Requires: the Firefox extension built (npm run build from extension/).
//
// Usage:
//   node test-webmcp-page-tools.mjs [--keep-open]
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { launchFirefox } from '../../scripts/firefox-runner.mjs';

const require = createRequire(import.meta.url);
const webExt = path.dirname(require.resolve('web-ext'));
const load = name => import(pathToFileURL(path.join(webExt, 'lib', name)).href);
const [{ createExtensionRunner }, firefoxApp, { connectWithMaxRetries }, { default: getManifest }] = await Promise.all([
  load('extension-runners/index.js'), load('firefox/index.js'), load('firefox/remote.js'), load('util/manifest.js'),
]);

const keepOpen = process.argv.includes('--keep-open');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const PAGE = `<!doctype html>
<title>webmcp page tools e2e</title>
<p>webmcp page tools fixture</p>`;

// A second page for the back/forward-cache round: the fixture page
// navigates itself here, and this page presses Back, the way a person
// following a link and then going back would.
const AWAY_PAGE = `<!doctype html>
<title>webmcp page tools e2e (away)</title>
<p>away from the webmcp page tools fixture</p>`;

const server = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(request.url.startsWith('/away') ? AWAY_PAGE : PAGE);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

let session;
let remote;
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(new Error('WebMCP page tools e2e test timed out')), 180_000);

try {
  session = await launchFirefox({ startUrl: `${ORIGIN}/`, signal: controller.signal }, {
    createRunner: createExtensionRunner, firefoxApp, getManifest,
    firefoxClient: async options => remote = await connectWithMaxRetries(options),
  });

  const handleMessage = remote.client._handleMessage.bind(remote.client);
  remote.client._handleMessage = packet => {
    if (packet.type === 'evaluationResult') remote.client.emit('webmcp-event', packet);
    else handleMessage(packet);
  };

  async function evaluate(actor, text, timeoutMs = 20_000) {
    controller.signal.throwIfAborted();
    let listener;
    let timer;
    const result = new Promise((resolve, reject) => {
      listener = packet => {
        if (packet.from !== actor) return;
        packet.hasException ? reject(new Error(packet.exceptionMessage || 'Page evaluation failed')) : resolve(packet.result);
      };
      remote.client.on('webmcp-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await result;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('webmcp-event', listener);
    }
  }

  let tab;
  for (let i = 0; i < 50 && !tab; i++) {
    const { tabs } = await remote.client.request('listTabs');
    tab = tabs.find(t => t.url.startsWith(ORIGIN));
    if (!tab) await sleep(200);
  }
  assert.ok(tab, `tab ${ORIGIN} not found`);
  const { frame } = await remote.client.request({ to: tab.actor, type: 'getTarget' });
  const inPage = text => evaluate(frame.consoleActor, text);

  // Finds the (single) tab currently at an exact URL, and returns an
  // evaluate function bound to its current frame. Used for the
  // back/forward-cache round below, where the same tab's URL changes
  // over time rather than a new tab being opened.
  async function pageEvalAt(url, timeoutMs = 15_000) {
    const expires = Date.now() + timeoutMs;
    let lastSeen = [];
    while (Date.now() < expires) {
      const { tabs } = await remote.client.request('listTabs');
      if (!Array.isArray(tabs)) { await sleep(150); continue; }
      lastSeen = tabs.map(t => t.url);
      const found = tabs.find(t => t.url === url);
      if (found) {
        const { frame: foundFrame } = await remote.client.request({ to: found.actor, type: 'getTarget' });
        return text => evaluate(foundFrame.consoleActor, text);
      }
      await sleep(200);
    }
    throw new Error(`Tab at ${url} not found among: ${lastSeen.join(', ')}`);
  }

  // Harbor injects document.modelContext after load; wait for it.
  for (let i = 0; i < 50 && (await inPage('typeof document.modelContext?.registerTool')) !== 'function'; i++) await sleep(200);
  assert.equal(await inPage('typeof document.modelContext?.registerTool'), 'function',
    'document.modelContext.registerTool was never injected');

  // --- registerTool + getTools(): the page's own tool is listed.
  await inPage(`
    (async () => {
      await document.modelContext.registerTool({
        name: 'echo',
        description: 'Echoes its input back, JSON-stringified by executeTool().',
        execute: async (input) => ({ echoed: input }),
      });
      return true;
    })()
  `);
  await inPage(`window.__e2eTools = null; (async () => { window.__e2eTools = (await document.modelContext.getTools()).map(t => t.name); })(); true`);
  let toolNames = null;
  for (let i = 0; i < 50 && toolNames === null; i++) {
    const raw = await inPage('JSON.stringify(window.__e2eTools)');
    if (raw !== 'null') toolNames = JSON.parse(raw);
    else await sleep(100);
  }
  assert.deepEqual(toolNames, ['echo'], `getTools() must list the page's own tool: ${JSON.stringify(toolNames)}`);
  console.log('PASS: registerTool registered the page\'s own tool, and getTools() listed it.');

  // --- executeTool(): runs the page's own handler directly, with no
  // Harbor permission prompt, and resolves to the JSON form of the result.
  await inPage(`
    window.__e2eResult = null;
    (async () => {
      const [tool] = await document.modelContext.getTools();
      window.__e2eResult = await document.modelContext.executeTool(tool, { x: 1 });
    })();
    true
  `);
  let executeResult = null;
  for (let i = 0; i < 50 && executeResult === null; i++) {
    executeResult = await inPage('window.__e2eResult');
    if (executeResult === null) await sleep(100);
  }
  assert.equal(executeResult, JSON.stringify({ echoed: { x: 1 } }),
    `executeTool() must resolve to the JSON form of the tool's result: ${executeResult}`);
  console.log('PASS: executeTool() ran the page\'s own handler and resolved to the JSON form of its result.');

  // --- window.agent.tools is removed, with no alias. A page reaches its own
  // tools only through document.modelContext.
  const agentToolsType = await inPage('typeof window.agent.tools');
  assert.equal(agentToolsType, 'undefined', `window.agent.tools must not exist: it is a ${agentToolsType}`);
  console.log('PASS: window.agent.tools is gone, with no alias.');

  // --- window.agent.agents is removed too, with no alias.
  const agentAgentsType = await inPage('typeof window.agent.agents');
  assert.equal(agentAgentsType, 'undefined', `window.agent.agents must not exist: it is a ${agentAgentsType}`);
  console.log('PASS: window.agent.agents is gone, with no alias.');

  // --- A real back/forward-cache Back round. The page sets a marker,
  // navigates itself away (as a person following a link would), and the
  // next page presses Back (as the person would). A navigation started
  // this way is restored by Firefox reliably, where one driven by
  // `tabs.update` often reloads instead — see docs/agent-workflow.md's
  // "Known pitfalls" on the back/forward cache.
  const AWAY_URL = `${ORIGIN}/away`;
  await inPage(`window.__bfcacheMarker = 'original document'; true`);
  await inPage(`setTimeout(() => { location.href = ${JSON.stringify(AWAY_URL)}; }, 0); true`);

  const away = await pageEvalAt(AWAY_URL);
  await away(`setTimeout(() => history.back(), 0); true`);

  const restored = await pageEvalAt(`${ORIGIN}/`);
  const marker = await restored('String(window.__bfcacheMarker)');
  assert.equal(marker, 'original document',
    'Back reloaded the page instead of restoring it from the back/forward cache');
  console.log('PASS: Back restored the page from the back/forward cache (the marker survived), not a reload.');

  // The page's own tool, registered before the page left, must be
  // resynced and callable again after the restore, through the same
  // document.modelContext path used above. If Back had reloaded the page
  // instead, there would be no tool here to find: nothing in this fixture
  // re-registers it on load.
  await restored(`
    window.__e2eRestoredResult = null;
    (async () => {
      const [tool] = await document.modelContext.getTools();
      window.__e2eRestoredResult = tool ? await document.modelContext.executeTool(tool, { x: 2 }) : 'no tool found';
    })();
    true
  `);
  let restoredResult = null;
  for (let i = 0; i < 50 && restoredResult === null; i++) {
    restoredResult = await restored('window.__e2eRestoredResult');
    if (restoredResult === null) await sleep(100);
  }
  assert.equal(restoredResult, JSON.stringify({ echoed: { x: 2 } }),
    `the restored page's own tool must resync and answer through document.modelContext: ${restoredResult}`);
  console.log('PASS: the page\'s own tool resynced and answered after the bfcache restore.');

  // The restored page's port to Harbor's background must still answer for
  // real, not just pass by returning a success that was actually
  // produced by swallowing a failure (see docs/agent-workflow.md's
  // "Known pitfalls" on tests passing without Harbor actually
  // answering). LanguageModel.availability() looks like that kind of
  // check, but isn't one: its page-side wrapper catches every
  // sendRequest failure, including a dead port's eventual request
  // timeout, and resolves 'unavailable' regardless — so it would pass
  // here even if the restore left the port broken.
  // agent.mcp.discover() needs no model, no bridge and no permission
  // (its handler only reads this page's own <link rel="mcp-server">
  // tags — see extension/src/agents/handlers/mcp-website.ts), and its
  // page-side wrapper does not catch a failed sendRequest, so a dead
  // port surfaces here as a real rejection instead of a quiet pass.
  await restored(`
    window.__e2eDiscover = null;
    (async () => {
      try { window.__e2eDiscover = { ok: true, result: await window.agent.mcp.discover() }; }
      catch (e) { window.__e2eDiscover = { ok: false, error: e.message }; }
    })();
    true
  `);
  let discoverState = null;
  for (let i = 0; i < 50 && discoverState === null; i++) {
    const raw = await restored('JSON.stringify(window.__e2eDiscover)');
    if (raw !== 'null') discoverState = JSON.parse(raw);
    else await sleep(100);
  }
  assert.equal(discoverState.ok, true,
    `agent.mcp.discover() must resolve, not reject, after the bfcache restore — the port to Harbor's background must still be alive: ${JSON.stringify(discoverState)}`);
  assert.deepEqual(discoverState.result, [],
    `agent.mcp.discover() must give a real answer after restore: ${JSON.stringify(discoverState)}`);
  console.log('PASS: agent.mcp.discover() answered for real after the bfcache restore — the port to Harbor\'s background survived.');

  console.log('\nPASS: a page\'s own tools work entirely through document.modelContext (registerTool/getTools/executeTool), with no Harbor permission.');
} catch (error) {
  console.error('FAIL', error.stack || error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close().catch(() => {});
  server.close();
}
