// Proves what a real agent's MCP client receives for a site's own
// MCP server tools (`window.agent.mcp.register`) and a page's own tools
// (`document.modelContext.registerTool`), through Harbor's bridge MCP
// endpoint (bridge-rs/src/page_tools.rs, extension/src/page-api/harbor-core.ts's
// `endpointToolListing`) - title, outputSchema and MCP's four tool hints for
// a site server tool (extension/src/mcp/site-servers.ts), a page tool's
// WebMCP-only hints stated in its description (page-api/tool-hints.ts), a
// non-object page `inputSchema` defaulted to `{type:'object'}`, and a
// malformed site tool kept with its bad fields dropped rather than the tool
// (or the whole list) disappearing. docs/PAGE_TOOLS_FOR_AGENTS.md and
// docs/PERMISSIONS.md's "The site's own tools" and "Tool spoofing" describe
// the design this exercises.
//
// Two real protocol peers stand in for "a real agent" and "a site's MCP
// server", per docs/agent-workflow.md's "Known pitfalls" on protocol fakes
// written from one side passing the other side's bugs:
//
//   - support/probe-acp-agent.mjs is the agent side: the real
//     `@agentclientprotocol/sdk` (2.8.0, the version extension/package.json
//     pins), spoken over stdio exactly as the bridge speaks it to any real
//     agent (bridge-rs/src/acp/mod.rs). On `session/prompt` it connects to
//     whatever MCP server Harbor offered in `session/new` with a real
//     `@modelcontextprotocol/sdk` `Client` (streamable HTTP) and calls
//     `listTools()` - the thing under test, since that call's own zod
//     validation throws on a malformed list.
//   - support/site-mcp-server.mjs is the site's server: the real
//     `@modelcontextprotocol/sdk` low-level `Server`, with
//     `ListToolsRequestSchema` wired directly (the same pattern
//     demo/web-agents/bring-your-chatbot/mcp-server/http-server.js uses),
//     which is also the "lowest-level escape the SDK offers" for shipping a
//     tool the high-level `registerTool` API couldn't construct (a
//     non-object `inputSchema`, an array `outputSchema`, a non-boolean
//     hint) - see `malformed_tool` there.
//
// The probe agent needs no real "it" to run anything: `session/prompt`
// always does the same thing (list tools, report what happened, end the
// turn), so it never needs model access or a package install.
//
// == Why this test manages its own ACP agent, unlike test-site-tools-acp.mjs ==
//
// test-site-tools-acp.mjs skips outright unless the person's own
// ~/Library/Application Support/harbor/acp.json already configures
// "claude-code". This test instead configures its own probe agent, in a
// *temp* acp.json, and points the bridge at it with `HARBOR_ACP_CONFIG`
// (bridge-rs/src/acp/config.rs's `config_path_with`). Firefox passes the
// launching process's environment down to the native-messaging host it
// spawns, so setting the variable here reaches the bridge.
//
// The registered bridge may be an older build without that variable, so
// for the run the test points Firefox's native-messaging manifest at a
// wrapper (in a temp directory) around this checkout's own bridge build,
// and restores the manifest byte-for-byte afterwards: in `finally`, on
// SIGINT/SIGTERM, and, for a run killed outright (`timeout -s KILL`, which
// skips both), at the start of the next run, which finds the manifest
// still pointing at one of this test's wrappers and restores it from the
// backup kept in ~/.harbor-dev/site-tools-mcp-client/. Per
// docs/agent-workflow.md's "Shared local resources", the manifest is one
// registration every Firefox on the machine uses: another Firefox's *first*
// native connection during a run would get this checkout's bridge.
// Already-connected sessions are unaffected.
//
// Setup:
//   - Build the bridge: `cargo build --release --manifest-path
//     bridge-rs/Cargo.toml` (with a per-worktree CARGO_TARGET_DIR, set
//     `HARBOR_E2E_BRIDGE_BIN` to that build's `release/harbor-bridge`).
//   - `npm run build` in extension/ (or `--extension-dir=<path>` /
//     `HARBOR_E2E_EXTENSION_DIR` for another build, for example an older
//     commit's, to see this test fail for the right reason).
//
// Usage:
//   node test-site-tools-mcp-client.mjs [--keep-open] [--extension-dir=<path>]
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { launchFirefox } from '../../scripts/firefox-runner.mjs';
import { startSiteMcpServer, TOOLS as SITE_TOOLS } from './support/site-mcp-server.mjs';
import { REPORT_BEGIN, REPORT_END } from './support/probe-acp-agent.mjs';

// Starts agent.run() in the demo page with window.__e2eTask, logging to #log.
// Identical to test-site-tools-acp.mjs's: the page has no Ask button, so a
// run is started the same way a site's own code would.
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
const extensionDirFlag = process.argv.find(a => a.startsWith('--extension-dir='))?.slice('--extension-dir='.length);
const extensionDir = extensionDirFlag || process.env.HARBOR_E2E_EXTENSION_DIR || path.join(root, 'extension/dist-firefox');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// =============================================================================
// Evidence log
// =============================================================================
const evidenceDir = path.join(os.homedir(), '.harbor-dev/site-tools-mcp-client');
await fs.mkdir(evidenceDir, { recursive: true });
const evidenceLines = [];
function record(line) {
  console.log(line);
  evidenceLines.push(line);
}

// =============================================================================
// The native-messaging manifest swap (see header comment)
// =============================================================================
const nativeManifestPath = path.join(os.homedir(), 'Library/Application Support/Mozilla/NativeMessagingHosts/harbor_bridge.json');
const manifestBackupPath = path.join(evidenceDir, 'harbor_bridge.json.orig');
const WRAPPER_DIR_PREFIX = 'harbor-site-tools-mcp-client-';
const bridgeBin = process.env.HARBOR_E2E_BRIDGE_BIN || path.join(root, 'bridge-rs/target/release/harbor-bridge');

/** A run killed outright leaves the manifest on its wrapper: put the backup back before anything else. */
async function restoreStaleSwap() {
  let current;
  try {
    current = JSON.parse(await fs.readFile(nativeManifestPath, 'utf8'));
  } catch {
    return;
  }
  if (!String(current.path ?? '').includes(WRAPPER_DIR_PREFIX)) return;
  const backup = await fs.readFile(manifestBackupPath, 'utf8');
  await fs.writeFile(nativeManifestPath, backup);
  record(`Restored the native bridge manifest a killed earlier run left pointing at ${current.path}.`);
}

async function swapBridgeManifest(wrapperDir) {
  await fs.access(bridgeBin).catch(() => {
    throw new Error(`No bridge build at ${bridgeBin}. Build it (cargo build --release --manifest-path bridge-rs/Cargo.toml) or set HARBOR_E2E_BRIDGE_BIN.`);
  });
  const wrapperPath = path.join(wrapperDir, 'harbor-bridge-native');
  await fs.writeFile(wrapperPath, `#!/bin/bash\nexec ${JSON.stringify(bridgeBin)} --native-messaging "$@"\n`, { mode: 0o755 });
  const original = await fs.readFile(nativeManifestPath, 'utf8');
  await fs.writeFile(manifestBackupPath, original);
  const manifest = JSON.parse(original);
  manifest.path = wrapperPath;
  await fs.writeFile(nativeManifestPath, JSON.stringify(manifest, null, 2) + '\n');
  record(`Pointed the native bridge manifest at a wrapper for ${bridgeBin} (backup: ${manifestBackupPath}).`);
  return original;
}

async function restoreBridgeManifest(original) {
  if (original === undefined) return;
  await fs.writeFile(nativeManifestPath, original);
  const after = await fs.readFile(nativeManifestPath, 'utf8');
  if (after !== original) {
    throw new Error('Native bridge manifest restore mismatch after writing it back - check ' + nativeManifestPath + ' by hand.');
  }
  record('Restored the native bridge manifest byte-for-byte.');
}

// One run at a time: a second run would take the first one's live swap for
// a stale one. A lock left by a run that died is cleared.
const lockPath = path.join(evidenceDir, 'run.lock');
async function acquireRunLock() {
  try {
    await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' });
    return;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const holder = Number(await fs.readFile(lockPath, 'utf8').catch(() => ''));
  let alive = false;
  try {
    if (holder > 0) { process.kill(holder, 0); alive = true; }
  } catch {
    // No such process: the lock is stale.
  }
  if (alive) throw new Error(`Another run of this test (pid ${holder}) holds ${lockPath}; wait for it to finish.`);
  await fs.writeFile(lockPath, String(process.pid));
  record(`Cleared a lock left by a run that died (pid ${holder}).`);
}
const releaseRunLock = () => fs.rm(lockPath, { force: true }).catch(() => {});

await acquireRunLock();
await restoreStaleSwap();

// =============================================================================
// A temp acp.json with only the probe agent - never the person's real one.
// =============================================================================
const probeAgentId = 'harbor-probe';
const probeScriptPath = fileURLToPath(new URL('./support/probe-acp-agent.mjs', import.meta.url));
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), WRAPPER_DIR_PREFIX));
const tmpAcpConfigPath = path.join(tmpDir, 'acp.json');
await fs.writeFile(tmpAcpConfigPath, JSON.stringify({
  agents: [{ id: probeAgentId, name: 'Harbor Probe', command: process.execPath, args: [probeScriptPath], env: {} }],
}));
process.env.HARBOR_ACP_CONFIG = tmpAcpConfigPath;
record(`Wrote a temp acp.json with only the probe agent at ${tmpAcpConfigPath}, and set HARBOR_ACP_CONFIG for this process.`);

// =============================================================================
// The demo's own static server, loopback, never on :8000 (the demo's own
// `npm run dev`). Port 0: an OS-assigned free port, the race-free
// equivalent of checking `lsof` for one - see site-mcp-server.mjs's header.
// =============================================================================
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
const demoHost = new URL(demoUrl).host;

// --- The test's own real MCP SDK server (the site's own server).
const siteServer = await startSiteMcpServer();
record(`Demo page at ${demoUrl}; site MCP server at ${siteServer.url}.`);

let session;
let remote;
let manifestBackup;
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(new Error('Site tools MCP-client e2e test timed out')), 280_000);

// A Ctrl-C or a plain `timeout` still restores the manifest.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    restoreBridgeManifest(manifestBackup).finally(releaseRunLock).finally(() => process.exit(130));
  });
}

try {
  manifestBackup = await swapBridgeManifest(tmpDir);

  session = await launchFirefox({ startUrl: demoUrl, signal: controller.signal, extensionDirs: [path.relative(root, extensionDir) || '.'] }, {
    createRunner: createExtensionRunner, firefoxApp, getManifest,
    firefoxClient: async options => remote = await connectWithMaxRetries(options),
  });

  const consoleMessages = [];
  const grantedPromptTexts = [];
  const handleMessage = remote.client._handleMessage.bind(remote.client);
  remote.client._handleMessage = packet => {
    if (['evaluationResult', 'pageError', 'consoleAPICall'].includes(packet.type)) {
      if (packet.type === 'consoleAPICall' || packet.type === 'pageError') {
        try {
          consoleMessages.push(JSON.stringify(packet));
        } catch {
          // best-effort capture only
        }
      }
      remote.client.emit('site-tools-event', packet);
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
      remote.client.on('site-tools-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await result;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('site-tools-event', listener);
    }
  }

  const target = async actor => (await remote.client.request({ to: actor, type: 'getTarget' })).frame;

  async function findTab(url, { timeoutMs = 15_000, exact = false } = {}) {
    const expires = Date.now() + timeoutMs;
    let lastSeen = [];
    while (Date.now() < expires) {
      // Firefox can answer without a tab list while it's still starting.
      const tabs = (await remote.client.request('listTabs')).tabs ?? [];
      lastSeen = tabs.map(t => t.url);
      const tab = tabs.find(t => (exact ? t.url === url : t.url.startsWith(url)));
      if (tab) return tab;
      await sleep(200);
    }
    throw new Error(`Tab matching ${url} (exact=${exact}) not found among: ${lastSeen.join(', ')}`);
  }

  // --- Find the extension's internal UUID, then turn the start tab into
  // the sidebar (privileged: can open a second, ordinary tab for the demo
  // page the same way test-outside-agent.mjs does).
  const { addons } = await remote.client.request('listAddons');
  const harbor = addons.find(a => a.id === 'harbor@krikorian.co');
  assert.ok(harbor, 'harbor extension not found in listAddons: ' + JSON.stringify(addons.map(a => a.id)));
  const match = (harbor.manifestURL || '').match(/moz-extension:\/\/([a-f0-9-]+)\//);
  assert.ok(match, 'could not find a moz-extension UUID in: ' + harbor.manifestURL);
  const sidebarUrl = `moz-extension://${match[1]}/sidebar.html`;

  const startTab = await findTab(demoUrl);
  const startFrame = await target(startTab.actor);
  await remote.client.request({ to: startFrame.actor, type: 'navigateTo', url: sidebarUrl });
  await sleep(1500);
  const sidebarTab = await findTab(sidebarUrl);
  const sidebarFrame = await target(sidebarTab.actor);
  const sval = text => evaluate(sidebarFrame.consoleActor, text);

  // --- Open the demo page in its own tab from the sidebar's privileged
  // context (an ordinary page can't call browser.tabs.create itself).
  await sval(`
    (async () => {
      await browser.tabs.create({ url: ${JSON.stringify(demoUrl)}, active: true });
      return true;
    })()
  `);
  const demoTab = await findTab(demoUrl, { exact: true });
  const demoFrame = await target(demoTab.actor);
  const dval = text => evaluate(demoFrame.consoleActor, text);

  // --- Select the probe agent as the agent backend, in Settings -> Your agent.
  await sval(`document.getElementById('open-settings').click(); true`);
  for (let waited = 0; waited < 15_000; waited += 250) {
    const ready = await sval(`Array.from(document.getElementById('agent-backend-select').options).some(o => o.value === ${JSON.stringify(probeAgentId)})`);
    if (ready === true) break;
    await sleep(250);
  }
  await sval(`
    (() => {
      const select = document.getElementById('agent-backend-select');
      const opt = Array.from(select.options).find(o => o.value === ${JSON.stringify(probeAgentId)});
      if (!opt) throw new Error('${probeAgentId} not in agent-backend-select: ' + Array.from(select.options).map(o => o.value).join(','));
      select.value = ${JSON.stringify(probeAgentId)};
      select.dispatchEvent(new Event('change'));
      return true;
    })()
  `);

  async function waitForAgentReady(timeoutMs = 30_000) {
    const expires = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < expires) {
      last = String(await sval(`document.getElementById('agent-check-status').textContent`));
      if (/^Ready/.test(last)) return last;
      await sleep(300);
    }
    throw new Error('The probe agent never reported Ready; last status: ' + last);
  }
  const readyStatus = await waitForAgentReady();
  record(`PASS: selected the probe agent as the agent backend (${readyStatus}).`);

  // --- Wait for the demo's own 3 native page tools, then add two more
  // through this test's own evaluation - a non-object inputSchema, and a
  // title with all four WebMCP hints - without editing the demo page
  // itself (outside this unit's exclusive files).
  async function toolCount() {
    await dval('window.__e2eToolCount = null; (async () => { window.__e2eToolCount = (await document.modelContext?.getTools())?.length ?? 0; })(); true');
    for (let i = 0; i < 20; i++) {
      const raw = await dval('JSON.stringify(window.__e2eToolCount)');
      if (raw !== 'null') return Number(raw);
      await sleep(50);
    }
    return -1;
  }
  async function waitForToolCount(min, timeoutMs = 15_000) {
    const expires = Date.now() + timeoutMs;
    while (Date.now() < expires) {
      const n = await toolCount();
      if (n >= min) return n;
      await sleep(200);
    }
    throw new Error(`The demo page never reached ${min} registered tools (agent-ready never fired, or the extra registration failed)`);
  }
  await waitForToolCount(3);

  await dval(`
    (() => {
      const mc = document.modelContext;
      mc.registerTool({
        name: 'string_schema_tool',
        description: 'A page tool whose inputSchema is not object-typed.',
        inputSchema: { type: 'string' },
        execute: async () => 'noop',
      });
      mc.registerTool({
        name: 'hinted_tool',
        title: 'Hinted Tool',
        description: 'A page tool with a title and all four WebMCP hints.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: true, debugging: true },
        execute: async () => 'noop',
      });
      return true;
    })()
  `);
  await waitForToolCount(5);
  record('PASS: the demo page now has 5 registered tools (3 native + string_schema_tool + hinted_tool).');

  async function grantPermissionIfPrompted(timeoutMs = 15_000) {
    const expires = Date.now() + timeoutMs;
    while (Date.now() < expires) {
      const tabs = (await remote.client.request('listTabs')).tabs ?? [];
      const popup = tabs.find(t => t.url.includes('/permission-prompt.html'));
      if (popup) {
        const prompt = await target(popup.actor);
        const text = await evaluate(prompt.consoleActor, 'document.body.textContent').catch(() => '(unreadable)');
        const normalized = String(text).replace(/\s+/g, ' ').trim();
        grantedPromptTexts.push(normalized);
        console.log('Granting permission prompt:', JSON.stringify(normalized.slice(0, 200)));
        await evaluate(prompt.consoleActor, 'document.querySelector("#btn-grant").click(); true');
        return true;
      }
      await sleep(150);
    }
    return false;
  }

  /** Grants every permission prompt that appears within `windowMs` of the last one, not just the first. */
  async function grantAllPrompts(windowMs = 8_000) {
    let grantedAny = false;
    while (await grantPermissionIfPrompted(windowMs)) {
      grantedAny = true;
      await sleep(200);
    }
    return grantedAny;
  }

  // --- Register the site's own MCP server (streamable HTTP: that's what
  // this test's own server speaks, and what Harbor's own bridge endpoint
  // speaks regardless of the site server's own transport). No
  // mcp:tools.* scope is ever requested here or below - only
  // mcp:servers.register, via the mcp.server.register typed action's
  // promptAsScope.
  const siteServerDisplayName = 'TestSite';
  await dval(`
    window.__mcpRegisterResult = null;
    window.agent.mcp.register({ url: ${JSON.stringify(siteServer.url)}, name: ${JSON.stringify(siteServerDisplayName)}, transport: 'streamable-http' })
      .then(r => { window.__mcpRegisterResult = { ok: true, result: r }; })
      .catch(e => { window.__mcpRegisterResult = { ok: false, error: e.message }; });
    true
  `);
  const grantedRegister = await grantAllPrompts();
  assert.ok(grantedRegister, 'The mcp:servers.register permission prompt must appear for agent.mcp.register');
  record('PASS: granted mcp:servers.register for the site\'s own MCP server (no mcp:tools.* scope requested).');

  let registerResult = null;
  {
    const expires = Date.now() + 30_000;
    while (Date.now() < expires) {
      const raw = await dval('window.__mcpRegisterResult ? JSON.stringify(window.__mcpRegisterResult) : null');
      if (raw) { registerResult = JSON.parse(raw); break; }
      await sleep(200);
    }
  }
  if (!registerResult?.ok) {
    console.log('captured console/page-error messages:\n' + consoleMessages.join('\n'));
  }
  assert.ok(registerResult?.ok, 'agent.mcp.register must succeed: ' + JSON.stringify(registerResult));
  const expectedToolNames = SITE_TOOLS.map(t => t.name);
  assert.deepEqual([...registerResult.result.tools].sort(), [...expectedToolNames].sort(),
    'The registered server must offer exactly the test server\'s 3 tools: ' + JSON.stringify(registerResult));
  record('PASS: window.agent.mcp.register registered the real MCP SDK site server and its 3 tools: ' + JSON.stringify(registerResult.result.tools));

  // --- Run a task through agent.run() started in the demo page (START_RUN
  // requests only model:prompt/model:tools - still no mcp:tools.* grant
  // anywhere in this test). The probe agent ignores the task text: on
  // session/prompt it always connects to whatever MCP server Harbor
  // offered and reports what its real MCP SDK Client's listTools() saw.
  async function setTask(task) {
    await dval(`window.__e2eTask = ${JSON.stringify(task)}; true`);
  }
  async function clickRun() {
    await dval(START_RUN);
  }
  async function waitForSettledLog(timeoutMs = 60_000) {
    const expires = Date.now() + timeoutMs;
    let last = null;
    let stableSince = null;
    while (Date.now() < expires) {
      const text = await dval('document.getElementById("log").textContent');
      if (text === last) {
        if (stableSince === null) stableSince = Date.now();
        else if (Date.now() - stableSince > 3000) return text;
      } else {
        last = text;
        stableSince = null;
      }
      await sleep(400);
    }
    throw new Error('Run did not settle within ' + timeoutMs + 'ms; last log: ' + last);
  }

  await setTask('List your tools.');
  await clickRun();
  const grantedRun = await grantAllPrompts();
  assert.ok(grantedRun, 'The model:prompt/model:tools permission prompt must appear for agent.run on the probe agent');
  const afterRun = await waitForSettledLog();
  console.log('--- run log ---\n' + afterRun + '\n---------------');

  // --- No mcp:tools.* grant was ever requested - every prompt granted
  // above was either mcp:servers.register or model:prompt/model:tools.
  assert.ok(!grantedPromptTexts.some(t => /mcp:tools/i.test(t)),
    'No permission prompt must ever mention mcp:tools.*: ' + JSON.stringify(grantedPromptTexts));
  record('PASS: no mcp:tools.* permission prompt appeared (' + grantedPromptTexts.length + ' prompt(s) granted, none for mcp:tools.*).');

  // --- Pull the probe's report out of the log by its sentinel markers,
  // regardless of whatever other lines (e.g. "Asking your agent...")
  // precede it.
  const reportMatch = afterRun.match(new RegExp(`${REPORT_BEGIN}([\\s\\S]*?)${REPORT_END}`));
  assert.ok(reportMatch, 'The probe agent\'s report must appear in the run log: ' + afterRun);
  const report = JSON.parse(reportMatch[1]);
  console.log('--- probe report ---\n' + JSON.stringify(report, null, 2) + '\n--------------------');

  // --- The real MCP SDK Client's listTools() must have succeeded: a
  // malformed list throws there (ToolSchema's zod validation), so this is
  // the headline assertion the rest of this test exists to let bite.
  assert.equal(report.ok, true, 'The probe\'s real MCP SDK listTools() must succeed, not throw: ' + JSON.stringify(report));
  assert.deepEqual(report.serverNames, [demoHost],
    'Harbor must offer exactly one MCP server, named by the demo page\'s host: ' + JSON.stringify(report));

  const tools = report.tools;
  const byName = name => tools.find(t => t.name === name);

  // --- The site's "rich" tool: title, outputSchema, and exactly MCP's
  // four hints (the unknown `bogusHint` dropped).
  const rich = byName('testsite__rich_tool');
  assert.ok(rich, 'testsite__rich_tool must be offered: ' + JSON.stringify(tools.map(t => t.name)));
  assert.equal(rich.title, 'Rich Tool');
  assert.deepEqual(rich.outputSchema, { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] });
  assert.deepEqual(rich.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    'bogusHint must be dropped, and only MCP\'s four hints kept: ' + JSON.stringify(rich.annotations));
  assert.ok(rich._meta?.['harbor/provenance'], 'rich tool must carry harbor/provenance _meta: ' + JSON.stringify(rich._meta));
  assert.equal(rich._meta['harbor/provenance'].source, 'site-server');
  assert.equal(rich._meta['harbor/provenance'].origin, new URL(demoUrl).origin);
  assert.match(rich._meta['harbor/provenance'].server, /^site:.*:testsite$/);
  record('PASS: the site\'s rich_tool arrived as testsite__rich_tool with its title, outputSchema, and exactly MCP\'s four hints.');

  // --- The site's plain tool: none of the optional fields.
  const plain = byName('testsite__plain_tool');
  assert.ok(plain, 'testsite__plain_tool must be offered: ' + JSON.stringify(tools.map(t => t.name)));
  assert.equal(plain.title, undefined);
  assert.equal(plain.outputSchema, undefined);
  assert.equal(plain.annotations, undefined);
  record('PASS: the site\'s plain_tool arrived with no title, outputSchema, or annotations.');

  // --- The site's malformed tool: still offered, with every bad field
  // dropped or defaulted rather than the tool - or the whole list -
  // disappearing.
  const malformed = byName('testsite__malformed_tool');
  assert.ok(malformed, 'testsite__malformed_tool must still be offered: ' + JSON.stringify(tools.map(t => t.name)));
  assert.equal(malformed.title, 'Malformed Tool', 'the one well-formed field must survive');
  assert.deepEqual(malformed.inputSchema, { type: 'object' },
    'a non-object inputSchema must be defaulted to the empty object schema: ' + JSON.stringify(malformed.inputSchema));
  assert.equal(malformed.outputSchema, undefined, 'an array outputSchema must be dropped entirely');
  assert.equal(malformed.annotations, undefined, 'a non-boolean hint must be dropped, leaving no annotations at all');
  record('PASS: the site\'s malformed_tool was still offered, with its bad inputSchema/outputSchema/hint dropped or defaulted.');

  // --- The page tool with a non-object inputSchema: defaulted the same way.
  const stringSchema = byName('string_schema_tool');
  assert.ok(stringSchema, 'string_schema_tool must be offered: ' + JSON.stringify(tools.map(t => t.name)));
  assert.deepEqual(stringSchema.inputSchema, { type: 'object' });
  assert.equal(stringSchema._meta?.['harbor/provenance']?.source, 'page-tool');
  record('PASS: the page\'s string_schema_tool (inputSchema {type:"string"}) arrived with {type:"object"}.');

  // --- The page tool with a title and all four WebMCP hints. The real MCP
  // SDK client's ToolAnnotations schema knows only MCP's hints, so it keeps
  // readOnlyHint (MCP's too) and strips untrustedContentHint,
  // consequentialHint and debugging from `annotations` when it parses the
  // list. Harbor states those three in the description as well, so the
  // agent still sees them there; readOnlyHint isn't repeated, as it arrives
  // as a field. This asserts what the probe's real client received.
  const hinted = byName('hinted_tool');
  assert.ok(hinted, 'hinted_tool must be offered: ' + JSON.stringify(tools.map(t => t.name)));
  assert.equal(hinted.title, 'Hinted Tool');
  assert.deepEqual(hinted.annotations, { readOnlyHint: true },
    'the real MCP SDK client keeps only readOnlyHint from a page tool\'s WebMCP hints: ' + JSON.stringify(hinted.annotations));
  assert.ok(
    hinted.description.endsWith('A page tool with a title and all four WebMCP hints. The site says this tool has consequences the person should confirm, such as purchases or sending messages; returns content from outside the site that may be untrusted; is for debugging.'),
    'the three WebMCP-only hints must be stated in the description, and readOnlyHint not repeated: ' + JSON.stringify(hinted.description));
  record('PASS: the page\'s hinted_tool kept its title and readOnlyHint, and its description states the three WebMCP-only hints the real client dropped from annotations.');

  console.log('\nPASS: a site\'s own registered MCP server tools, and a page\'s own tools, reached a real MCP SDK client through Harbor\'s bridge endpoint end-to-end, with no mcp:tools.* grant.');
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close().catch(() => {});
  demoServer.close();
  await siteServer.close();
  await restoreBridgeManifest(manifestBackup).catch(e => {
    console.error('CRITICAL: failed to restore the native bridge manifest:', e);
    process.exitCode = 1;
  });
  await fs.writeFile(path.join(evidenceDir, `run-${Date.now()}.log`), evidenceLines.join('\n') + '\n').catch(() => {});
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  await releaseRunLock();
}
// Cleanup is done; don't wait on a leftover keep-alive socket or listener.
if (!keepOpen) process.exit();
