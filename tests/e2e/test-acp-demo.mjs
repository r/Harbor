// End-to-end demo of a page's two model calls on the person's own ACP
// agent: window.agent.run() and a LanguageModel session, run on goose,
// Claude Code or Codex in Firefox (step 6 of docs/ACP_BACKEND_DESIGN.md).
//
// Drives the real extension in a fresh Firefox profile. Selects the agent
// in the sidebar (Settings -> Your agent), then injects both calls into the
// existing demo/web-agents/page-tools/ page and runs them there, as a site's
// own code would. That page has no Ask button: people ask their own agent.
//
// What counts as Harbor answering, not a permission denial or a silent
// fallback:
//   - each call's prompt carries a fresh random code and asks for it back,
//     and the reply must contain it, so only a model that read this prompt
//     can pass;
//   - while each call is in flight, the agent's own process must be running
//     under the bridge this test's Firefox started, and no other configured agent's
//     process may be. A page can't ask which agent answered (design decision
//     11), so the test checks the bridge side instead.
//
// A skip is not a pass. When the agent isn't configured in acp.json, or its
// command isn't installed (an absolute path that doesn't exist, or a bare
// command the bridge can't find), this prints "SKIP: ..." and exits with
// EXIT_SKIP (77). run-acp-demos.mjs counts that separately.
//
// With --record <dir>, saves screenshots through Firefox's own devtools
// protocol (never by app name, so the person's own Firefox is never
// captured): the sidebar showing the selected agent, then the page as each
// call runs. ffmpeg, when present, joins them into <dir>/<agent>.mp4.
//
// Requires: the Firefox extension built (npm run build from extension/) and
// the native bridge registered. Uses the person's own
// ~/Library/Application Support/harbor/acp.json and never writes to it.
//
// Usage:
//   node test-acp-demo.mjs --agent <goose|claude-code|codex> [--record <dir>] [--keep-open]
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchFirefox } from '../../scripts/firefox-runner.mjs';
import { EXIT_SKIP } from './acp-demo-exit.mjs';

// How each preset's process shows up under the bridge. npx-started agents
// run through `npm exec`, so match the adapter package's name rather than
// the command.
const AGENT_PROCESS = {
  goose: /(^|\/)goose\s+acp(\s|$)/,
  'claude-code': /claude-agent-acp/,
  codex: /codex-acp/,
};

const arg = name => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
};
const agentId = arg('--agent');
const recordDir = arg('--record');
const keepOpen = process.argv.includes('--keep-open');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const skip = reason => {
  console.log(`SKIP: ${reason}`);
  process.exit(EXIT_SKIP);
};

if (!agentId || !AGENT_PROCESS[agentId]) {
  console.error(`Usage: node test-acp-demo.mjs --agent <${Object.keys(AGENT_PROCESS).join('|')}> [--record <dir>] [--keep-open]`);
  process.exit(2);
}

const acpConfigPath = path.join(os.homedir(), 'Library/Application Support/harbor/acp.json');
if (!fsSync.existsSync(acpConfigPath)) skip(`no ACP agent configured at ${acpConfigPath}.`);
const acpConfig = JSON.parse(await fs.readFile(acpConfigPath, 'utf8'));
const agentConfig = acpConfig.agents?.find(a => a.id === agentId);
if (!agentConfig) skip(`no "${agentId}" agent configured in acp.json.`);
if (path.isAbsolute(agentConfig.command) && !fsSync.existsSync(agentConfig.command)) {
  skip(`"${agentId}" is configured with ${agentConfig.command}, which isn't installed.`);
}

// --- Processes: which agent is running under the bridge this test's Firefox started.
function processTable() {
  return execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map(line => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
}
const isBridge = p => /harbor-bridge/.test(p.command);
// web-ext (fx-runner) spawns the test's Firefox directly from this node
// process, so only a bridge whose parent is a Firefox child of this process
// counts: never one started by the person's own Firefox or by another test
// run, even one that overlaps this one.
const isTestFirefox = p => p.ppid === process.pid && /firefox/i.test(p.command);

/**
 * Samples the process tree every 200 ms until stopped, counting only agent
 * processes that started after the watch began (so the sidebar's own agent
 * check can't count as the call). An agent.run on a fast agent can start and
 * end its agent process within two seconds, so one look after the call
 * finishes isn't enough.
 */
function watchAgents() {
  const before = new Set(agentsUnderOurBridge().processes.map(p => p.pid));
  const agents = new Set();
  let bridges = 0;
  const sample = () => {
    const now = agentsUnderOurBridge();
    bridges = Math.max(bridges, now.bridges);
    for (const p of now.processes) if (!before.has(p.pid)) agents.add(p.agent);
  };
  const timer = setInterval(sample, 200);
  return { stop() { clearInterval(timer); sample(); return { agents, bridges }; } };
}

/** The configured agents running under the bridge this test's Firefox started. */
function agentsUnderOurBridge() {
  const table = processTable();
  const children = new Map();
  for (const p of table) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const testFirefoxes = new Set(table.filter(isTestFirefox).map(p => p.pid));
  const ours = table.filter(p => isBridge(p) && testFirefoxes.has(p.ppid));
  const processes = [];
  const stack = ours.flatMap(b => children.get(b.pid) ?? []);
  while (stack.length) {
    const p = stack.pop();
    for (const [agent, pattern] of Object.entries(AGENT_PROCESS)) if (pattern.test(p.command)) processes.push({ pid: p.pid, agent });
    stack.push(...(children.get(p.pid) ?? []));
  }
  return { bridges: ours.length, processes };
}

// --- The demo's own static server, loopback, on a free port.
const root = fileURLToPath(new URL('../../', import.meta.url));
const demoServer = http.createServer(async (request, response) => {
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
await new Promise(resolve => demoServer.listen(0, '127.0.0.1', resolve));
const demoUrl = `http://127.0.0.1:${demoServer.address().port}/web-agents/page-tools/`;

const require = createRequire(import.meta.url);
const webExt = path.dirname(require.resolve('web-ext'));
const load = name => import(pathToFileURL(path.join(webExt, 'lib', name)).href);
const [{ createExtensionRunner }, firefoxApp, { connect, connectWithMaxRetries }, { default: getManifest }] = await Promise.all([
  load('extension-runners/index.js'), load('firefox/index.js'), load('firefox/remote.js'), load('util/manifest.js'),
]);

let session;
let remote;
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(new Error(`ACP demo e2e test (${agentId}) timed out`)), 400_000);
let skipReason = null;

try {
  session = await launchFirefox({ startUrl: demoUrl, signal: controller.signal }, {
    createRunner: createExtensionRunner, firefoxApp, getManifest,
    // Stop web-ext's connection retry loop at the deadline, as firefox-runner.mjs does.
    firefoxClient: async options => remote = await connectWithMaxRetries(options, {
      connectToFirefox: port => {
        controller.signal.throwIfAborted();
        return connect(port);
      },
    }),
  });

  const pageErrors = [];
  const handleMessage = remote.client._handleMessage.bind(remote.client);
  remote.client._handleMessage = packet => {
    if (['evaluationResult', 'pageError', 'consoleAPICall'].includes(packet.type)) {
      if (packet.type === 'pageError') pageErrors.push(packet.pageError?.errorMessage ?? JSON.stringify(packet));
      remote.client.emit('acp-demo-event', packet);
    } else handleMessage(packet);
  };

  async function evaluate(actor, text, timeoutMs = 20_000) {
    controller.signal.throwIfAborted();
    let listener, timer;
    const result = new Promise((resolve, reject) => {
      listener = packet => {
        if (packet.type !== 'evaluationResult' || packet.from !== actor) return;
        packet.hasException ? reject(new Error(packet.exceptionMessage || 'Page evaluation failed')) : resolve(packet.result);
      };
      remote.client.on('acp-demo-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      // The timer covers the send as well, so a stalled connection fails in time.
      await Promise.race([remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true }), result]);
      const value = await result;
      // Long strings (a long reply, say) come back as a grip; read them whole.
      if (value?.type === 'longString') {
        return (await remote.client.request({ to: value.actor, type: 'substring', start: 0, end: value.length })).substring;
      }
      return value;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('acp-demo-event', listener);
    }
  }

  const target = async actor => (await remote.client.request({ to: actor, type: 'getTarget' })).frame;

  // browser.tabs.query match patterns can't include a port, and listTabs
  // can lag a navigation, so poll and match by prefix (docs/agent-workflow.md).
  async function findTab(url, { timeoutMs = 15_000, exact = false } = {}) {
    const expires = Date.now() + timeoutMs;
    let lastSeen = [];
    while (Date.now() < expires) {
      const tabs = (await remote.client.request('listTabs'))?.tabs;
      if (Array.isArray(tabs)) {
        lastSeen = tabs.map(t => t.url);
        const tab = tabs.find(t => (exact ? t.url === url : t.url.startsWith(url)));
        if (tab) return tab;
      }
      await sleep(200);
    }
    throw new Error(`Tab matching ${url} not found among: ${lastSeen.join(', ')}`);
  }

  // --- Recording, through the devtools protocol's own screenshot actor.
  let frameIndex = 0;
  let screenshotActor = null;
  async function snap(frame, label) {
    if (!recordDir) return;
    try {
      screenshotActor ??= (await remote.client.request({ to: 'root', type: 'getRoot' })).screenshotActor;
      // Without a rect, the actor can try to capture an unbounded area and
      // fail with "The resulting image was probably too large".
      const [width, height, left, top] = JSON.parse(await evaluate(frame.consoleActor, 'JSON.stringify([innerWidth, innerHeight, scrollX, scrollY])'));
      const { value } = await remote.client.request({
        to: screenshotActor, type: 'capture',
        args: { browsingContextID: frame.browsingContextID, fullpage: false, dpr: 1, snapshotScale: 1, rect: { left, top, width, height } },
      });
      // A data URL this large comes back as a long-string grip; read it whole.
      let url = value?.data;
      if (url?.type === 'longString') {
        url = (await remote.client.request({ to: url.actor, type: 'substring', start: 0, end: url.length })).substring;
      }
      const data = typeof url === 'string' ? url.replace(/^data:image\/png;base64,/, '') : null;
      if (!data) throw new Error('no image data in ' + JSON.stringify(value).slice(0, 200));
      const file = path.join(recordDir, `${agentId}-${String(frameIndex++).padStart(4, '0')}.png`);
      await fs.writeFile(file, Buffer.from(data, 'base64'));
    } catch (error) {
      console.log(`INFO: screenshot "${label}" failed: ${error.message}`);
    }
  }
  if (recordDir) {
    await fs.mkdir(recordDir, { recursive: true });
    for (const old of await fs.readdir(recordDir)) {
      if (old.startsWith(`${agentId}-`) && old.endsWith('.png')) await fs.unlink(path.join(recordDir, old));
    }
  }

  // --- Turn the start tab into the sidebar page, then open the demo page
  // in its own tab from that privileged context.
  const { addons } = await remote.client.request('listAddons');
  const harbor = addons.find(a => a.id === 'harbor@krikorian.co');
  assert.ok(harbor, 'harbor extension not found in listAddons');
  const uuid = (harbor.manifestURL || '').match(/moz-extension:\/\/([a-f0-9-]+)\//)?.[1];
  assert.ok(uuid, 'no moz-extension UUID in ' + harbor.manifestURL);
  const sidebarUrl = `moz-extension://${uuid}/sidebar.html`;

  const startFrame = await target((await findTab(demoUrl)).actor);
  await remote.client.request({ to: startFrame.actor, type: 'navigateTo', url: sidebarUrl });
  await sleep(1500);
  const sidebarTab = await findTab(sidebarUrl);
  const sidebarFrame = await target(sidebarTab.actor);
  const sval = text => evaluate(sidebarFrame.consoleActor, text);

  // --- Select the agent in Settings -> Your agent, and wait for its check.
  await sval(`document.getElementById('open-settings').click(); true`);
  let listed = false;
  for (let waited = 0; waited < 15_000 && !listed; waited += 250) {
    listed = await sval(`Array.from(document.getElementById('agent-backend-select').options).some(o => o.value === ${JSON.stringify(agentId)})`) === true;
    if (!listed) await sleep(250);
  }
  assert.ok(listed, `"${agentId}" never appeared in the sidebar's agent list`);
  await sval(`
    (() => {
      const select = document.getElementById('agent-backend-select');
      select.value = ${JSON.stringify(agentId)};
      select.dispatchEvent(new Event('change'));
      return true;
    })()
  `);
  let status = '';
  for (const expires = Date.now() + 90_000; Date.now() < expires;) {
    status = String(await sval(`document.getElementById('agent-check-status').textContent`));
    if (/^Ready/.test(status) || /^Command not found/.test(status)) break;
    await sleep(300);
  }
  // Only a bare command can be missing from the bridge's search. For an
  // absolute path that exists (checked above), "Command not found" is a
  // spawn failure in Harbor or the agent, not a missing install, so it fails.
  if (/^Command not found/.test(status) && !path.isAbsolute(agentConfig.command)) {
    skipReason = `"${agentId}" isn't installed (${status.trim()})`;
    throw new Error(skipReason);
  }
  assert.match(status, /^Ready/, `"${agentId}" never reported Ready; last status: ${status}`);
  console.log(`PASS: selected ${agentConfig.name} as the agent (${status.trim()}).`);
  await sval(`document.getElementById('agent-check-status').scrollIntoView({ block: 'center' }); true`);
  await snap(sidebarFrame, 'sidebar with the selected agent');

  await sval(`browser.tabs.create({ url: ${JSON.stringify(demoUrl)}, active: true }); true`);
  const demoFrame = await target((await findTab(demoUrl, { exact: true })).actor);
  const dval = text => evaluate(demoFrame.consoleActor, text);
  for (const expires = Date.now() + 15_000; Date.now() < expires;) {
    if (await dval(`typeof window.agent?.run === 'function' && 'LanguageModel' in self`) === true) break;
    await sleep(200);
  }

  async function grantPrompts(windowMs = 8_000) {
    let granted = 0;
    for (;;) {
      let popup = null;
      for (const expires = Date.now() + windowMs; Date.now() < expires && !popup;) {
        const tabs = (await remote.client.request('listTabs'))?.tabs ?? [];
        popup = tabs.find(t => t.url.includes('/permission-prompt.html'));
        if (!popup) await sleep(150);
      }
      if (!popup) return granted;
      const prompt = await target(popup.actor);
      const text = await evaluate(prompt.consoleActor, 'document.body.textContent').catch(() => '');
      console.log('Granting permission prompt:', JSON.stringify(String(text).replace(/\s+/g, ' ').trim().slice(0, 160)));
      await snap(prompt, 'permission prompt');
      // The prompt window closes on click, so click on a timer and return first.
      await evaluate(prompt.consoleActor, 'setTimeout(() => document.querySelector("#btn-grant").click(), 0); true');
      granted++;
      await sleep(300);
    }
  }

  /** Polls `read` (a page expression returning JSON or null) until it settles, recording as it goes. */
  async function waitFor(read, label, timeoutMs) {
    let lastSnap = 0;
    for (const expires = Date.now() + timeoutMs; Date.now() < expires;) {
      if (Date.now() - lastSnap > 2_000) {
        await snap(demoFrame, label);
        lastSnap = Date.now();
      }
      const raw = await dval(read);
      if (typeof raw === 'string') return JSON.parse(raw);
      if (raw !== null && !['null', 'undefined'].includes(raw?.type)) throw new Error(`${label}: unexpected page value ${JSON.stringify(raw)}`);
      await sleep(400);
    }
    throw new Error(`${label} did not finish within ${timeoutMs}ms`);
  }

  function assertOnlyThisAgent({ agents: sawAgents, bridges }, call) {
    assert.ok(bridges > 0, `${call}: no harbor-bridge process started by this test's Firefox was found`);
    assert.ok(sawAgents.has(agentId), `${call}: ${agentConfig.name}'s process never ran under this Firefox's bridge (saw: ${[...sawAgents].join(', ') || 'none'})`);
    const others = [...sawAgents].filter(id => id !== agentId);
    assert.deepEqual(others, [], `${call}: another agent ran under this Firefox's bridge: ${others.join(', ')}`);
  }

  // --- 1. window.agent.run() on the selected agent.
  const runCode = `harbor-${crypto.randomBytes(4).toString('hex')}`;
  const runWatch = watchAgents();
  await dval(`
    (() => {
      const log = document.getElementById('log');
      const say = (line) => { log.textContent += '\\n' + line; };
      log.textContent = 'agent.run(): asking your agent...';
      window.__e2eRun = null;
      (async () => {
        const events = [];
        try {
          const p = await window.agent.requestPermissions({ scopes: ['model:prompt', 'model:tools'], reason: 'Demo: run a task on your agent' });
          if (!p.granted) throw new Error('Permission denied');
          const task = 'Reply with exactly this code and nothing else: ${runCode}';
          for await (const event of window.agent.run({ task })) {
            events.push(event.type);
            if (event.type === 'tool_call') say('your agent called ' + event.tool);
            if (event.type === 'final') { say('Your agent answered: ' + event.output); window.__e2eRun = { ok: true, output: String(event.output ?? ''), events }; }
            if (event.type === 'error') { say('error: ' + (event.error && event.error.message)); window.__e2eRun = { ok: false, error: event.error && (event.error.code || event.error.message), events }; }
          }
          window.__e2eRun ??= { ok: false, error: 'run ended without a final event', events };
        } catch (e) {
          say('error: ' + e.message);
          window.__e2eRun = { ok: false, error: e.name + ': ' + e.message, events };
        }
      })();
      return true;
    })()
  `);
  assert.ok(await grantPrompts() > 0, 'agent.run must ask for model:prompt and model:tools');
  const run = await waitFor('window.__e2eRun ? JSON.stringify(window.__e2eRun) : null', 'agent.run', 180_000);
  const runProcesses = runWatch.stop();
  assert.equal(run.ok, true, 'agent.run failed: ' + JSON.stringify(run));
  assert.match(run.output, new RegExp(runCode), `agent.run's answer must contain the code from its task: ${JSON.stringify(run.output)}`);
  assertOnlyThisAgent(runProcesses, 'agent.run');
  console.log(`PASS: agent.run answered on ${agentConfig.name}: ${JSON.stringify(run.output.slice(0, 120))}`);
  await snap(demoFrame, 'agent.run answered');

  // --- 2. A LanguageModel session on the same agent.
  const promptCode = `harbor-${crypto.randomBytes(4).toString('hex')}`;
  const lmWatch = watchAgents();
  await dval(`
    (() => {
      const log = document.getElementById('log');
      const say = (line) => { log.textContent += '\\n' + line; };
      say('\\nLanguageModel: asking your agent...');
      window.__e2eLm = null;
      (async () => {
        try {
          const availability = await LanguageModel.availability();
          if (availability !== 'available') throw new Error('availability() returned ' + availability);
          window.__e2eLmSession = await LanguageModel.create();
          const text = await window.__e2eLmSession.prompt('Reply with exactly this code and nothing else: ${promptCode}');
          say('Your agent answered: ' + text);
          window.__e2eLm = { ok: true, text: String(text) };
        } catch (e) {
          say('error: ' + e.message);
          window.__e2eLm = { ok: false, error: e.name + ': ' + e.message };
        }
      })();
      return true;
    })()
  `);
  await grantPrompts();
  const lm = await waitFor('window.__e2eLm ? JSON.stringify(window.__e2eLm) : null', 'LanguageModel', 180_000);
  const lmProcesses = lmWatch.stop();
  assert.equal(lm.ok, true, 'LanguageModel failed: ' + JSON.stringify(lm));
  assert.match(lm.text, new RegExp(promptCode), `LanguageModel's answer must contain the code from its prompt: ${JSON.stringify(lm.text)}`);
  assertOnlyThisAgent(lmProcesses, 'LanguageModel');
  console.log(`PASS: a LanguageModel session answered on ${agentConfig.name}: ${JSON.stringify(lm.text.slice(0, 120))}`);
  await snap(demoFrame, 'LanguageModel answered');
  await dval(`window.__e2eLmSession?.destroy(); true`);

  assert.deepEqual(pageErrors, [], 'no uncaught page errors: ' + JSON.stringify(pageErrors));
  console.log(`\nPASS: agent.run and LanguageModel ran on ${agentConfig.name} in Firefox, and only ${agentConfig.name} ran under Harbor's bridge.`);
} catch (error) {
  if (!skipReason) throw error;
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close().catch(() => {});
  demoServer.close();
  if (recordDir && !skipReason) {
    try {
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '1', '-i', path.join(recordDir, `${agentId}-%04d.png`),
        '-vf', 'scale=960:800:force_original_aspect_ratio=decrease,pad=960:800:(ow-iw)/2:(oh-ih)/2:color=white', '-pix_fmt', 'yuv420p', path.join(recordDir, `${agentId}.mp4`)],
        // Stays inside run-acp-demos.mjs's 450 s kill: the test's own deadline is 400 s.
        { timeout: 30_000 });
      console.log(`Recording: ${path.join(recordDir, `${agentId}.mp4`)}`);
    } catch (error) {
      console.log(`INFO: screenshots are in ${recordDir}; joining them failed: ${error.message}`);
    }
  }
}
if (skipReason) skip(skipReason);
