// Real round trip for HBR-148: a page's tools (document.modelContext.
// registerTool, the WebMCP draft's surface — HBR-180) reach the
// background's page-tool registry, and the person's agent (here Harbor's
// built-in agent.run, against a locally pulled Ollama model) can call them
// and get the handler's result back.
//
// Drives the real extension in a fresh Firefox profile against the
// existing demo (demo/web-agents/page-tools/), starting agent.run() in it
// with START_RUN since the page has no Ask button — the same RDP
// evaluate-and-poll pattern test-getting-started.mjs uses, since Firefox
// extension pages aren't reachable through Playwright's page.evaluate.
//
// Requires: the Firefox extension built (npm run build from extension/),
// the native bridge registered, and a tool-capable model already pulled in
// Ollama (this script never pulls one). Skips with a clear message if no
// local model is available.
//
// Usage:
//   node test-page-tools-agent.mjs [--keep-open]
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchFirefox } from '../../scripts/firefox-runner.mjs';

// Starts agent.run() in the demo page with window.__e2eTask, logging to #log.
const START_RUN = `(() => {
      const log = document.getElementById('log');
      const say = (line) => { log.textContent += '\\n' + line; };
      log.textContent = 'Asking your agent...';
      (async () => {
        try {
          const p = await window.agent.requestPermissions({ scopes: ['model:prompt', 'model:tools'], reason: 'e2e: start a run on this page' });
          if (!p.granted) throw new Error('Permission denied');
          for await (const event of window.agent.run({ task: window.__e2eTask, maxToolCalls: 6 })) {
            if (event.type === 'tool_call') say('agent called ' + event.tool);
            if (event.type === 'final') say('\\n' + event.output);
            if (event.type === 'error') say('error: ' + (event.error && event.error.message));
          }
        } catch (e) { say('error: ' + e.message); }
      })();
      return true;
    })()`;

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);
const webExt = path.dirname(require.resolve('web-ext'));
const load = name => import(pathToFileURL(path.join(webExt, 'lib', name)).href);
const [{ createExtensionRunner }, firefoxApp, { connectWithMaxRetries }, { default: getManifest }] = await Promise.all([
  load('extension-runners/index.js'), load('firefox/index.js'), load('firefox/remote.js'), load('util/manifest.js'),
]);

const keepOpen = process.argv.includes('--keep-open');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function checkOllamaHasToolModel() {
  try {
    const res = await fetch('http://127.0.0.1:11434/api/tags');
    if (!res.ok) return false;
    const data = await res.json();
    return Array.isArray(data.models) && data.models.length > 0;
  } catch {
    return false;
  }
}

if (!(await checkOllamaHasToolModel())) {
  console.log('SKIP: no local Ollama model available at 127.0.0.1:11434; this test needs one already pulled (it never pulls one itself).');
  process.exit(0);
}

const server = http.createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = path.resolve(root, 'demo', '.' + pathname, pathname.endsWith('/') ? 'index.html' : '');
  if (!file.startsWith(path.join(root, 'demo') + path.sep)) {
    response.writeHead(404).end();
    return;
  }
  try {
    response.setHeader('Content-Type', file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'application/javascript');
    response.end(await fs.readFile(file));
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/web-agents/page-tools/`;

let session;
let remote;
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(new Error('Page tools agent e2e test timed out')), 280_000);

try {
  session = await launchFirefox({ startUrl: url, signal: controller.signal }, {
    createRunner: createExtensionRunner, firefoxApp, getManifest,
    firefoxClient: async options => remote = await connectWithMaxRetries(options),
  });

  // Route evaluation results and console/page errors through a local emitter,
  // the same way test-getting-started.mjs does, since web-ext's RDP client
  // doesn't classify them on its own.
  const handleMessage = remote.client._handleMessage.bind(remote.client);
  const pageErrors = [];
  remote.client._handleMessage = packet => {
    if (['evaluationResult', 'pageError', 'consoleAPICall'].includes(packet.type)) {
      if (packet.type === 'pageError') pageErrors.push(packet);
      remote.client.emit('page-tools-event', packet);
    } else handleMessage(packet);
  };

  async function evaluate(actor, text, timeoutMs = 20_000) {
    controller.signal.throwIfAborted();
    let listener;
    let timer;
    const result = new Promise((resolve, reject) => {
      listener = packet => {
        if (packet.type !== 'evaluationResult' || packet.from !== actor) return;
        packet.hasException ? reject(new Error(packet.exceptionMessage || 'Page evaluation failed')) : resolve(packet.result);
      };
      remote.client.on('page-tools-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await result;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('page-tools-event', listener);
    }
  }

  const target = async actor => (await remote.client.request({ to: actor, type: 'getTarget' })).frame;

  async function currentFrame(timeoutMs = 10_000) {
    const expires = Date.now() + timeoutMs;
    let lastSeen = [];
    while (Date.now() < expires) {
      const tabs = (await remote.client.request('listTabs'))?.tabs;
      if (!Array.isArray(tabs)) { await sleep(150); continue; }
      lastSeen = tabs.map(t => t.url);
      const tab = tabs.find(t => t.url.startsWith(url));
      if (tab) return target(tab.actor);
      await sleep(200);
    }
    throw new Error('Demo tab not found among: ' + lastSeen.join(', '));
  }

  let frame = await currentFrame();
  // The initial page can load before web-ext installs the extension and its
  // content script, exactly as test-getting-started.mjs notes.
  await evaluate(frame.consoleActor, 'setTimeout(() => location.reload(), 0); true');
  await sleep(1000);
  frame = await currentFrame();
  let value = text => evaluate(frame.consoleActor, text);
  // Without this, the console actor never emits pageError packets at all
  // (test-getting-started.mjs's own pattern), so the pageErrors assertion
  // at the end would pass even on a page that actually threw.
  await remote.client.request({ to: frame.consoleActor, type: 'startListeners', listeners: ['PageError', 'ConsoleAPI'] });

  assert.equal(await value('document.title'), 'Page Tools — Web Agent API');

  // document.modelContext is present from document_start, but the
  // demo's own registerTool() calls still happen in its own script, which
  // can finish after this evaluation starts; this polls for that, not for
  // Harbor's API to appear.
  //
  // The demo (demo/web-agents/page-tools/) registers reading_position,
  // go_to and count_words, all with document.modelContext.registerTool
  // (the WebMCP draft's surface — HBR-180).
  // evaluateJSAsync hands back a grip for a returned promise, not its
  // resolved value (see docs/agent-workflow.md's "Known pitfalls"), so
  // getTools()'s result is stored on window and polled with a plain
  // synchronous read, as test-agent-invoke-lifecycle.mjs does.
  async function currentToolNames() {
    await value('window.__e2eToolNames = null; (async () => { window.__e2eToolNames = (await document.modelContext?.getTools())?.map(t => t.name).sort() ?? null; })(); true');
    for (let i = 0; i < 20; i++) {
      const raw = await value('JSON.stringify(window.__e2eToolNames)');
      if (raw !== 'null') return JSON.parse(raw);
      await sleep(50);
    }
    return null;
  }

  async function waitForDemoTools(timeoutMs = 15_000) {
    const expires = Date.now() + timeoutMs;
    while (Date.now() < expires) {
      const names = await currentToolNames();
      if (names && names.length >= 3) return names;
      await sleep(200);
    }
    throw new Error("The demo never registered its tools (document.modelContext missing, or agent-ready never fired)");
  }

  const initialNames = await waitForDemoTools();
  assert.deepEqual(initialNames, ['count_words', 'go_to', 'reading_position'],
    'The demo must have registered its registerTool-sourced tools before we proceed');

  // --- Outcome 1a: the background registry receives the tools
  // (page_tools.sync answered ok). Spy on the page/content-script channel
  // for the sync's own acknowledgement, then force a fresh sync by
  // registering one more tool, so we observe a real ack rather than
  // inferring it from a later agent call.
  await value(`
    window.__syncAcks = [];
    window.addEventListener('message', (e) => {
      if (e.source !== window) return;
      const d = e.data;
      if (d && d.channel === 'harbor_page_api' && d.response && d.response.result
          && typeof d.response.result.accepted === 'boolean') {
        window.__syncAcks.push(d.response.result.accepted);
      }
    });
    true
  `);
  await value(`
    (async () => {
      await document.modelContext.registerTool({
        name: 'confirm_tools_present',
        description: 'Call this tool with no arguments to confirm the page tools are reachable right now.',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          document.getElementById('log').textContent += '\\npage handler ran: confirm_tools_present';
          return { present: true };
        },
      });
      return true;
    })()
  `);
  {
    const expires = Date.now() + 10_000;
    let acked = false;
    while (Date.now() < expires) {
      const acks = JSON.parse(await value('JSON.stringify(window.__syncAcks)'));
      if (acks.includes(true)) { acked = true; break; }
      await sleep(200);
    }
    assert.ok(acked, 'page_tools.sync for the newly-registered tool must be acknowledged (ok:true) by the background registry');
  }

  async function setTask(task) {
    await value(`window.__e2eTask = ${JSON.stringify(task)}; true`);
  }

  async function clickRun() {
    // The demo has no Ask button (people ask their own agent), so the test
    // starts agent.run() from the page itself, as a site's own code would.
    await value(START_RUN);
  }

  async function grantPermissionIfPrompted(timeoutMs = 15_000) {
    const expires = Date.now() + timeoutMs;
    while (Date.now() < expires) {
      const tabs = (await remote.client.request('listTabs'))?.tabs;
      if (!Array.isArray(tabs)) { await sleep(150); continue; }
      const popup = tabs.find(t => t.url.includes('/permission-prompt.html'));
      if (popup) {
        const prompt = await target(popup.actor);
        await evaluate(prompt.consoleActor, 'document.querySelector("#btn-grant").click(); true');
        return true;
      }
      await sleep(150);
    }
    return false;
  }

  // Waits until the log stops changing for a bit (the run's for-await loop
  // ended, successfully or with an error) rather than matching a specific
  // string that may never appear when we expect the call to fail.
  async function waitForSettledLog(timeoutMs = 90_000) {
    const expires = Date.now() + timeoutMs;
    let last = null;
    let stableSince = null;
    while (Date.now() < expires) {
      const text = await value('document.getElementById("log").textContent');
      // "Asking your agent..." alone means the run is still waiting on the
      // model, however long it stays unchanged; only a log that has moved
      // past it can be settled.
      if (text === last && !/^\s*Asking your agent\.\.\.\s*$/.test(text)) {
        if (stableSince === null) stableSince = Date.now();
        else if (Date.now() - stableSince > 2000) return text;
      } else {
        last = text;
        stableSince = null;
      }
      await sleep(400);
    }
    throw new Error('Run did not settle within ' + timeoutMs + 'ms; last log: ' + last);
  }

  // --- Outcome 1b: a call from the agent side runs the page handler and the
  // result comes back. The first run also exercises the permission prompt.
  await setTask('Call the confirm_tools_present tool now, with no arguments, then briefly say you are done.');
  await clickRun();
  const grantedFirstRun = await grantPermissionIfPrompted();
  assert.ok(grantedFirstRun, 'The permission prompt must appear for the first agent.run on this page');
  const afterFirstRun = await waitForSettledLog();
  assert.match(afterFirstRun, /page handler ran: confirm_tools_present/,
    'agent.run must have called the page tool and run its handler: ' + afterFirstRun);
  console.log('PASS: agent.run reached a freshly-registered page tool through the background registry.');

  // --- Lifetime: a same-document pushState and a hash change keep the
  // tools (docs/PAGE_TOOLS_FOR_AGENTS.md). Exercise one of the demo's own
  // (registerTool-sourced) tools, which was never re-registered by any
  // script of ours, to show the *original* sync survived the navigation.
  await value('history.pushState({}, "", location.pathname + "?e2e=1"); true');
  await value('location.hash = "kept"; true');
  await setTask('Call the go_to tool with anchor "p4", then briefly say you are done.');
  await clickRun();
  const afterPushState = await waitForSettledLog();
  assert.match(afterPushState, /page handler ran: go_to\(p4\)/,
    'A same-document pushState + hash change must keep the page tools available to agent.run: ' + afterPushState);
  console.log('PASS: tools registered before a pushState/hash change are still reachable afterward.');

  // --- Lifetime: a reload drops the tools. confirm_tools_present was never
  // re-registered by the demo's own script (only reading_position, go_to
  // and count_words are), so if the background still offered it after
  // reload, that would itself be the bug. The assertion is the handler
  // never runs, which holds regardless of what the model attempts.
  await value('location.reload(); true');
  await sleep(1000);
  frame = await currentFrame();
  value = text => evaluate(frame.consoleActor, text);
  // A reload is a new document, with its own console actor state — needs
  // its own startListeners call to keep receiving pageError packets.
  await remote.client.request({ to: frame.consoleActor, type: 'startListeners', listeners: ['PageError', 'ConsoleAPI'] });
  // The new document registers the demo's own tools again, but not
  // confirm_tools_present, which this test added only to the old document.
  const namesAfterReload = await waitForDemoTools();
  assert.deepEqual(namesAfterReload, ['count_words', 'go_to', 'reading_position'],
    'The demo must re-register its registerTool-sourced tools on reload');

  await setTask('Call the confirm_tools_present tool now, with no arguments, then briefly say you are done.');
  await clickRun();
  const afterReload = await waitForSettledLog();
  assert.doesNotMatch(afterReload, /page handler ran: confirm_tools_present/,
    'A reload must drop a tool that was registered under the old document, so its handler must not run: ' + afterReload);
  console.log('PASS: a reload dropped the tool registered under the old document.');

  assert.deepEqual(pageErrors, [], 'The page must have no uncaught errors: ' + JSON.stringify(pageErrors));

  console.log('PASS: page tools registered with document.modelContext.registerTool reach the person\'s agent through the background registry, survive a same-document navigation, and are dropped on reload.');
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close();
  server.close();
}
