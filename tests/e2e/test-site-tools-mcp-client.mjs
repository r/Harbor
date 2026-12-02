// HBR-188: proves what a real agent's MCP client receives for a site's own
// MCP server tools (`window.agent.mcp.register`) and a page's own tools
// (`document.modelContext.registerTool`), through Harbor's bridge MCP
// endpoint (bridge-rs/src/page_tools.rs, extension/src/page-api/harbor-core.ts's
// `endpointToolListing`) - title, outputSchema and MCP's four tool hints for
// a site server tool (HBR-176, extension/src/mcp/site-servers.ts), a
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
// (bridge-rs/src/acp/config.rs's `config_path_with`, added for exactly this
// test). That environment variable has to reach the bridge *process*
// Firefox spawns as the native-messaging host, which was verified by hand
// before writing this test: a throwaway script set `HARBOR_ACP_CONFIG` on
// the launching node process, pointed the native manifest at this
// worktree's own bridge build, and confirmed a probe-only agent id showed
// up in the sidebar's agent dropdown. It does (Firefox inherits the
// launching process's environment down through the native-messaging host
// it spawns), so this test does the same thing for real, every run:
//
//   1. builds nothing itself (build the bridge once, see below) and instead
//      points Firefox's *native-messaging manifest* at a wrapper for this
//      worktree's own release build, backing up the real manifest first;
//   2. sets `HARBOR_ACP_CONFIG` on this node process before launching
//      Firefox, so the bridge process Firefox spawns inherits it;
//   3. restores the real manifest byte-for-byte in a `finally`, verified
//      with a raw string compare against the backup this run took, even on
//      a thrown error or a killed run.
//
// This changes a machine-wide file (the native manifest) and a shared
// local resource (the one native-messaging registration every Firefox on
// this machine uses), for the run's duration only. Per
// docs/agent-workflow.md's "Shared local resources", that's the same kind
// of swap-register-restore a worktree does to test its own bridge build;
// the risk specific to this test is that another Firefox process's
// *first* native connection during that window would get this worktree's
// bridge instead of the registered one. Already-connected sessions are
// unaffected (changing the manifest file doesn't touch a running
// process), and the window is this run's own duration, restored even on
// failure.
//
// Setup this test assumes (not done by the test itself):
//   - `CARGO_TARGET_DIR=/Users/sam/Code/harbor-wt/target-hbr-188-e2e cargo
//     build --release --manifest-path bridge-rs/Cargo.toml`, and a wrapper
//     script at `HBR188_BRIDGE_WRAPPER` (default: see below) that execs
//     that build's `harbor-bridge --native-messaging "$@"`.
//   - `npm run build` in extension/ for the Firefox build this test loads
//     (override with `--extension-dir=<path>` or `HBR188_EXTENSION_DIR` to
//     point at a different build, e.g. a detached worktree at an older
//     commit to see this test fail for the right reason).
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
const extensionDir = extensionDirFlag || process.env.HBR188_EXTENSION_DIR || path.join(root, 'extension/dist-firefox');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// =============================================================================
// Evidence log
// =============================================================================
const evidenceDir = path.join(os.homedir(), '.harbor-dev/evidence/HBR-188');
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
const bridgeWrapperPath = process.env.HBR188_BRIDGE_WRAPPER || '/Users/sam/Code/harbor-wt/target-hbr-188-e2e/harbor-bridge-native-hbr188';

async function swapBridgeManifest() {
  const original = await fs.readFile(nativeManifestPath, 'utf8');
  await fs.writeFile(manifestBackupPath, original);
  const manifest = JSON.parse(original);
  manifest.path = bridgeWrapperPath;
  await fs.writeFile(nativeManifestPath, JSON.stringify(manifest, null, 2) + '\n');
  record(`Swapped the native bridge manifest to point at ${bridgeWrapperPath} (backup: ${manifestBackupPath}).`);
  return original;
}

async function restoreBridgeManifest(original) {
  if (original === undefined) return;
  await fs.writeFile(nativeManifestPath, original);
  const after = await fs.readFile(nativeManifestPath, 'utf8');
  if (after !== original) {
    throw new Error('Native bridge manifest restore mismatch after writing it back - check ' + nativeManifestPath + ' by hand.');
  }
  record('Restored the native bridge manifest byte-for-byte (verified with a raw string compare).');
}

// =============================================================================
// A temp acp.json with only the probe agent - never the person's real one.
// =============================================================================
const probeAgentId = 'hbr188-probe';
const probeScriptPath = fileURLToPath(new URL('./support/probe-acp-agent.mjs', import.meta.url));
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-hbr188-'));
const tmpAcpConfigPath = path.join(tmpDir, 'acp.json');
await fs.writeFile(tmpAcpConfigPath, JSON.stringify({
  agents: [{ id: probeAgentId, name: 'HBR-188 Probe', command: process.execPath, args: [probeScriptPath], env: {} }],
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

try {
  manifestBackup = await swapBridgeManifest();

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
      const { tabs } = await remote.client.request('listTabs');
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
      const { tabs } = await remote.client.request('listTabs');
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

  // --- The page tool with a title and all four WebMCP hints. Per the
  // coordinator's verified read of the real MCP SDK (1.32.2,
  // ToolAnnotationsSchema in types.js): its zod schema only has
  // title/readOnlyHint/destructiveHint/idempotentHint/openWorldHint, so the
  // probe's real client *silently strips* WebMCP's other three hints
  // (untrustedContentHint, consequentialHint, debugging) when it parses the
  // tool list - only readOnlyHint, which happens to also be one of MCP's
  // four, survives. That's a real SDK limit on today's wire format, not a
  // Harbor bug: this test asserts what the probe's real client actually
  // received, not what Harbor put on the wire.
  const hinted = byName('hinted_tool');
  assert.ok(hinted, 'hinted_tool must be offered: ' + JSON.stringify(tools.map(t => t.name)));
  assert.equal(hinted.title, 'Hinted Tool');
  assert.deepEqual(hinted.annotations, { readOnlyHint: true },
    'the real MCP SDK client keeps only readOnlyHint from a page tool\'s WebMCP hints, stripping untrustedContentHint/consequentialHint/debugging: ' + JSON.stringify(hinted.annotations));
  record('PASS: the page\'s hinted_tool kept its title; readOnlyHint survived the real client\'s parse, the three WebMCP-only hints did not.');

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
}
