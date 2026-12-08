// Runs the conformance cases against Harbor in Firefox: the real extension
// and bridge in a temporary Firefox profile, real goose, the scripted model,
// throwaway data directories.
//
// --path outside (the default): goose runs outside the browser, the way a
// person runs their own agent, with Harbor's `harbor-mcp` as one of its MCP
// servers (docs/AGENT_REACHES_TABS.md). goose opens each case's page with
// `open_page` and reaches the page's tools through `list_page_tools` and
// `call_page_tool`. The runner drives goose over ACP, the protocol goose
// speaks to its own clients, so one goose session carries every turn of a case.
//
// --path acp: goose is Harbor's ACP backend, the agent the person picked in
// Harbor's sidebar. The runner opens each case's page and starts
// `window.agent.run()` in it, once per turn. Harbor starts goose and gives it
// what the site offers as one MCP server named after the site's host.
//
// Requires: Firefox, the Firefox extension built (`npm run build`), the bridge
// and harbor-mcp built (`cargo build --release --manifest-path bridge-rs/Cargo.toml`),
// tests/e2e's dependencies installed (`npm ci` in tests/e2e: web-ext and the
// ACP SDK), and goose. Harbor needn't be installed, and nothing about the
// machine's own models matters. Usage, from the repo root:
//
//   node spec/conformance/hosts/harbor.mjs [--path outside|acp] [--goose /path/to/goose] [--harbor-mcp /path/to/harbor-mcp] [--bridge /path/to/harbor-bridge] [--out report.json] [--keep] [--only id,id]
//
// Isolation: goose's config and data live in temporary GOOSE_PATH_ROOT and
// XDG_CONFIG_HOME directories, and Firefox uses a temporary profile.
// `HARBOR_LLM_CONFIG` points the bridge at a temporary llm.json whose only
// model is the scripted one, so a page's LanguageModel is answered by the
// same model goose uses, never by the person's own settings or a model the
// machine happens to have (Apple's on-device model, say).
// `HARBOR_AGENT_SOCKET` points the bridge and harbor-mcp at a socket in a
// temporary directory, never the person's ~/.harbor/agent.sock, and
// `HARBOR_DATA_DIR` gives the bridge a temporary data directory in place of
// ~/.harbor (ACP working directories, OAuth tokens).
// --path acp: `HARBOR_ACP_CONFIG` points the bridge at a temporary acp.json
// naming only goose, never the person's own.
// Those need a bridge that reads them, so for the run the bridge registration
// (Firefox's native messaging manifest, shared by every Firefox on the
// machine) points at a wrapper for this checkout's bridge build. It's restored
// byte for byte when the run ends, or removed if there wasn't one, and a run
// killed outright is repaired by the next one. One run at a time.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CASES } from '../cases.mjs';
import { caseTag, samePage, startModel } from '../model.mjs';
import { startSite } from '../site/server.mjs';
import { printMatrix } from '../report.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CASE_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 20 * 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : (process.argv[index + 1] ?? true);
}

// What goose sees from Harbor: harbor-mcp's four tools under the "harbor"
// extension. A page's own tools aren't tools of their own: the agent lists
// them with list_page_tools and calls them with call_page_tool, passing the
// page handle open_page returned.
export const harborOutsideAdapter = {
  host: 'harbor',
  find(tools, step) {
    const named = (tool) => tools.find((n) => n === `harbor__${tool}`);
    if (step.open) return named('open_page');
    if (step.list) return named('list_page_tools');
    if (step.call) return named('call_page_tool');
    // A site's own MCP server would be a goose extension of its own; harbor-mcp
    // doesn't hand those to an outside agent, so it's never found.
    if (step.server) return tools.find((n) => n.endsWith(`__${step.server}`) && !n.startsWith('harbor__'));
    return undefined;
  },
  openArgs: (url) => ({ url }),
  // open_page answers "Opened <url> as page <handle>. ..." once Harbor has
  // made the tab, before it loads. The page's tools being listed afterwards is
  // what shows it loaded on the right site.
  opened(text, url) {
    const match = /^Opened (\S+) as page (\S+)\./.exec(text);
    return Boolean(match) && samePage(match[1], url);
  },
  pages: {
    handleIn: (text) => /^Opened \S+ as page (\S+)\./.exec(text)?.[1] ?? null,
    listArgs: (page) => ({ page }),
    // A JSON list of tools, or a sentence: no tools yet, still loading, or an
    // error. Anything but a list means the tool isn't offered yet.
    toolsIn(text) {
      try {
        const tools = JSON.parse(text);
        return Array.isArray(tools) ? tools.map((t) => t?.name).filter(Boolean) : null;
      } catch {
        return null;
      }
    },
    callArgs: (page, tool, input) => ({ page, tool, input }),
  },
};

function findHarborMcp() {
  const given = arg('--harbor-mcp') ?? process.env.HARBOR_MCP;
  if (typeof given === 'string') return given;
  return [
    join(ROOT, 'bridge-rs/target/release/harbor-mcp'),
    join(ROOT, 'bridge-rs/target/debug/harbor-mcp'),
    join(homedir(), '.harbor/harbor-mcp'),
  ].find((p) => existsSync(p));
}

// web-ext and the ACP SDK come from tests/e2e's dependencies, so the suite
// itself stays dependency-free.
const e2eRequire = createRequire(join(ROOT, 'tests/e2e/package.json'));
async function e2eImport(specifier) {
  return import(pathToFileURL(e2eRequire.resolve(specifier)).href);
}

async function startFirefox(signal) {
  const webExt = dirname(e2eRequire.resolve('web-ext'));
  const load = (name) => import(pathToFileURL(join(webExt, 'lib', name)).href);
  const [{ createExtensionRunner }, firefoxApp, { connectWithMaxRetries }, { default: getManifest }] =
    await Promise.all([
      load('extension-runners/index.js'),
      load('firefox/index.js'),
      load('firefox/remote.js'),
      load('util/manifest.js'),
    ]);
  const { launchFirefox } = await import(pathToFileURL(join(ROOT, 'scripts/firefox-runner.mjs')).href);
  let remote;
  const session = await launchFirefox(
    { startUrl: 'about:blank', signal },
    {
      createRunner: createExtensionRunner,
      firefoxApp,
      getManifest,
      firefoxClient: async (options) => (remote = await connectWithMaxRetries(options)),
    }
  );
  return { session, client: remote.client, evaluate: evaluator(remote.client) };
}

// Evaluates in a tab over Firefox's remote protocol and waits for the result.
function evaluator(client) {
  const handle = client._handleMessage.bind(client);
  client._handleMessage = (packet) => {
    if (packet.type === 'evaluationResult') client.emit('conformance-eval', packet);
    else handle(packet);
  };
  return async function evaluate(actor, text) {
    let listener;
    const result = new Promise((resolve, reject) => {
      listener = (packet) => {
        if (packet.from !== actor) return;
        if (packet.hasException) reject(new Error(packet.exceptionMessage || 'evaluation failed'));
        else resolve(packet.result);
      };
      client.on('conformance-eval', listener);
    });
    try {
      await client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await Promise.race([
        result,
        sleep(20_000).then(() => {
          throw new Error(`evaluation timed out: ${text.slice(0, 60)}`);
        }),
      ]);
    } finally {
      client.removeListener('conformance-eval', listener);
    }
  };
}

async function findTab(client, prefix) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { tabs = [] } = await client.request('listTabs');
    const tab = tabs.find((t) => t.url.startsWith(prefix));
    if (tab) return tab;
    await sleep(200);
  }
  throw new Error(`no tab at ${prefix}`);
}

// Opens Harbor's sidebar page in the start tab and returns an evaluator for it.
async function openSidebar(firefox) {
  const { client, evaluate } = firefox;
  const { addons } = await client.request('listAddons');
  const harbor = addons.find((a) => a.id === 'harbor@krikorian.co');
  const uuid = /moz-extension:\/\/([a-f0-9-]+)\//.exec(harbor?.manifestURL ?? '')?.[1];
  if (!uuid) throw new Error('Harbor is not loaded in the test Firefox');
  const sidebarUrl = `moz-extension://${uuid}/sidebar.html`;
  const start = await findTab(client, 'about:blank');
  const frame = (await client.request({ to: start.actor, type: 'getTarget' })).frame;
  await client.request({ to: frame.actor, type: 'navigateTo', url: sidebarUrl });
  const sidebar = await findTab(client, sidebarUrl);
  const actor = (await client.request({ to: sidebar.actor, type: 'getTarget' })).frame.consoleActor;
  return (text) => evaluate(actor, text);
}

// Asks until `text` evaluates to true, or throws `message`.
async function until(sval, text, message, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await sval(text).catch((e) => String(e));
    if (last === true) return;
    await sleep(300);
  }
  throw new Error(`${message} (last: ${JSON.stringify(last)})`);
}

// The person turns on "Let your agent open and use pages" in Harbor's
// sidebar before an agent outside the browser can use any page. The run is
// the person, so it turns the setting on, the way tests/e2e/test-outside-agent.mjs does.
async function allowOutsideAgents(sval) {
  await until(
    sval,
    `(() => {
      const box = document.getElementById('outside-agents-enabled');
      if (!box) return false;
      if (!box.checked) { box.checked = true; box.dispatchEvent(new Event('change')); }
      return box.checked;
    })()`,
    'could not turn on "Let your agent open and use pages" in the sidebar'
  );
}

async function writeGooseConfig(root, modelUrl) {
  const gooseRoot = join(root, 'goose');
  await mkdir(join(gooseRoot, 'config'), { recursive: true });
  await mkdir(join(root, 'xdg'), { recursive: true });
  await writeFile(
    join(gooseRoot, 'config', 'config.yaml'),
    [
      'GOOSE_PROVIDER: openai',
      'GOOSE_MODEL: conformance-script',
      `OPENAI_HOST: ${modelUrl}`,
      'GOOSE_MODE: auto',
      'GOOSE_TOOL_PAIR_SUMMARIZATION: false',
      '',
    ].join('\n')
  );
  return {
    GOOSE_PATH_ROOT: gooseRoot,
    XDG_CONFIG_HOME: join(root, 'xdg'),
    GOOSE_DISABLE_KEYRING: '1',
    OPENAI_API_KEY: 'conformance',
  };
}

// goose over ACP, with harbor-mcp as its "harbor" extension and the scripted
// model as its OpenAI provider.
async function startGoose({ goose, harborMcp, socket, modelUrl, root }) {
  const gooseEnv = await writeGooseConfig(root, modelUrl);
  const child = spawn(goose, ['acp'], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...gooseEnv },
  });
  const log = [];
  child.stderr.on('data', (d) => log.push(d.toString()));

  const acp = await e2eImport('@agentclientprotocol/sdk');
  let ready;
  const context = new Promise((resolve) => (ready = resolve));
  let finished;
  const done = new Promise((resolve) => (finished = resolve));
  const app = acp
    .client()
    .onNotification('session/update', () => {})
    // GOOSE_MODE auto shouldn't ask, but if goose does, the run is the person
    // and allows it.
    .onRequest('session/request_permission', ({ options }) => {
      const allow =
        options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once');
      return allow
        ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
        : { outcome: { outcome: 'cancelled' } };
    });
  const connection = app.connectWith(
    acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
    (ctx) => {
      ready(ctx);
      return done;
    }
  );
  const ctx = await context;
  await ctx.request('initialize', {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: 'harbor-conformance', version: '1' },
  });
  const { sessionId } = await ctx.request('session/new', {
    cwd: root,
    mcpServers: [
      {
        name: 'harbor',
        command: harborMcp,
        args: [],
        env: [{ name: 'HARBOR_AGENT_SOCKET', value: socket }],
      },
    ],
  });
  return {
    log,
    prompt: (text) =>
      ctx.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
    async stop() {
      finished();
      await connection.catch(() => {});
      child.kill('SIGTERM');
      await new Promise((resolve) => (child.exitCode !== null ? resolve() : child.on('exit', resolve)));
    },
  };
}

async function runOutsideCase(goose, model, site, testCase) {
  const run = model.begin(testCase, harborOutsideAdapter, site.origin);
  const deadline = Date.now() + CASE_TIMEOUT_MS;
  let text = `${caseTag(testCase.id)} start`;
  while (!run.status && Date.now() < deadline) {
    // A prompt resolves when goose's turn ends: the model either finished the
    // case or said CASE_WAIT, which asks for another turn after a pause.
    await Promise.race([goose.prompt(text), sleep(Math.max(0, deadline - Date.now()))]);
    if (!run.status) await sleep(1500);
    text = `${caseTag(testCase.id)} continue`;
  }
  if (!run.status) {
    run.status = 'failed';
    run.notes.push(`timed out; last tools seen: ${run.toolsSeen.join(', ') || 'none'}`);
  }
  return {
    id: testCase.id,
    title: testCase.title,
    status: run.status,
    notes: run.notes,
    report: run.report,
    toolsSeen: run.toolsSeen,
  };
}

// --- --path acp ----------------------------------------------------------

// What goose sees when Harbor starts it for a page's agent.run(): one MCP
// server named after the site's host, carrying the page's own tools under
// their names and the site's MCP servers' tools as `<server>__<tool>`. goose
// puts the server's name in front of each. The runner opens the page itself,
// so the agent has no open step.
export const harborAcpAdapter = {
  host: 'harbor',
  opensPages: false,
  find(tools, step) {
    const name = step.page ?? step.report ?? step.server;
    return name ? tools.find((n) => n.endsWith(`__${name}`)) : undefined;
  },
  openArgs: () => ({}),
  opened: () => true,
};

const AGENT_ID = 'conformance-goose';
const STATE_DIR = join(homedir(), '.harbor-dev', 'conformance-acp');
const WRAPPER_PREFIX = 'harbor-conformance-acp-';
const NATIVE_MANIFEST =
  process.platform === 'darwin'
    ? join(homedir(), 'Library/Application Support/Mozilla/NativeMessagingHosts/harbor_bridge.json')
    : join(homedir(), '.mozilla/native-messaging-hosts/harbor_bridge.json');

// One run at a time: a second run would take the first one's live swap for a
// stale one. A lock left by a run that died is cleared.
async function acquireLock() {
  await mkdir(STATE_DIR, { recursive: true });
  const lock = join(STATE_DIR, 'run.lock');
  try {
    await writeFile(lock, String(process.pid), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const holder = Number(await readFile(lock, 'utf8').catch(() => ''));
    let alive = false;
    try {
      if (holder > 0) {
        process.kill(holder, 0);
        alive = true;
      }
    } catch {
      // No such process: the lock is stale.
    }
    if (alive) throw new Error(`Another conformance run (pid ${holder}) is using the bridge registration.`);
    await writeFile(lock, String(process.pid));
  }
  return () => rm(lock, { force: true });
}

// The registration bridge-rs/install.sh writes, for a machine without one.
const MANIFEST_TEMPLATE = {
  name: 'harbor_bridge',
  description: 'Harbor Bridge - Local LLM and MCP server for Harbor extension',
  path: '',
  type: 'stdio',
  allowed_extensions: ['harbor@krikorian.co'],
};

// Where the registration and the swap's backup live; tests pass their own.
const REAL_PLACES = { manifest: NATIVE_MANIFEST, stateDir: STATE_DIR };

async function readManifest(manifest) {
  try {
    return await readFile(manifest, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Puts the registration back as `original` was: its text, or no file at all
// when `original` is null.
async function writeManifest(manifest, original) {
  if (original === null) await rm(manifest, { force: true });
  else await writeFile(manifest, original);
}

// Points the bridge registration at a wrapper for `bridge`, and returns the
// original manifest text to restore, or null if there was none. First repairs
// a swap a killed run left. The backup holds the original text, or nothing
// when there was no registration.
export async function swapBridge(bridge, root, { manifest, stateDir } = REAL_PLACES) {
  const backup = join(stateDir, 'harbor_bridge.json.orig');
  await mkdir(stateDir, { recursive: true });
  let current = await readManifest(manifest);
  if (current !== null && String(JSON.parse(current).path ?? '').includes(WRAPPER_PREFIX)) {
    const saved = await readFile(backup, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      throw new Error(
        `The bridge registration at ${manifest} still points at a killed run's wrapper, and its backup ${backup} is gone. Reinstall the bridge (bridge-rs/install.sh) or fix the registration by hand, then run again.`
      );
    });
    current = saved === '' ? null : saved;
    await writeManifest(manifest, current);
    console.log('Restored the bridge registration a killed run left swapped.');
  }
  await writeFile(backup, current ?? '');
  const wrapper = join(root, 'harbor-bridge-native');
  await writeFile(wrapper, `#!/bin/bash\nexec ${JSON.stringify(bridge)} --native-messaging "$@"\n`, {
    mode: 0o755,
  });
  const base = current === null ? MANIFEST_TEMPLATE : JSON.parse(current);
  await mkdir(dirname(manifest), { recursive: true });
  await writeFile(manifest, JSON.stringify({ ...base, path: wrapper }, null, 2) + '\n');
  return current;
}

export async function restoreBridge(original, { manifest } = REAL_PLACES) {
  if (original === undefined) return;
  await writeManifest(manifest, original);
  if ((await readManifest(manifest)) !== original) {
    throw new Error(`The bridge registration didn't restore; check ${manifest} by hand.`);
  }
}

// Harbor's own model settings for the run: the scripted model, and nothing
// else, so a page's LanguageModel gets the same answers on every machine.
export async function writeLlmConfig(root, modelUrl) {
  const path = join(root, 'llm.json');
  await writeFile(
    path,
    JSON.stringify({
      version: 2,
      default_model: 'openai:conformance-script',
      providers: {
        openai: {
          id: 'openai',
          provider_type: 'openai',
          name: 'Conformance model',
          enabled: true,
          api_key: 'conformance',
          base_url: `${modelUrl}/v1`,
          is_type_default: true,
        },
      },
      models: [{ name: 'conformance-script', model_id: 'openai:conformance-script', is_default: true }],
    })
  );
  return path;
}

// The person picks their agent in Harbor's sidebar (Settings, Your agent).
async function selectAgent(sval) {
  await sval(`document.getElementById('open-settings').click(); true`);
  await until(
    sval,
    `(() => {
      const select = document.getElementById('agent-backend-select');
      const option = select && [...select.options].find((o) => o.value === ${JSON.stringify(AGENT_ID)});
      if (!option) return false;
      if (select.value !== option.value) { select.value = option.value; select.dispatchEvent(new Event('change')); }
      return true;
    })()`,
    'goose never appeared in the sidebar\'s agent list'
  );
  await until(
    sval,
    `/^Ready/.test(document.getElementById('agent-check-status')?.textContent ?? '')`,
    'goose never reported Ready in the sidebar',
    60_000
  );
}

// Harbor asks the person before a site uses their agent (model:prompt,
// model:tools) or registers a server (mcp:servers.register). The run is the
// person and allows those, clicking on a timer so the closing prompt window
// can't hang the evaluation. A prompt for any other scope is left unanswered
// and reported, and fails the run: no case should need one.
const EXPECTED_SCOPES = new Set(['model:prompt', 'model:tools', 'mcp:servers.register']);

function grantPromptsWhileRunning(firefox) {
  let running = true;
  const granted = [];
  const refused = [];
  const seen = new Set();
  (async () => {
    while (running) {
      try {
        const { tabs = [] } = await firefox.client.request('listTabs');
        for (const tab of tabs.filter((t) => t.url.includes('/permission-prompt.html'))) {
          const scopes = (new URL(tab.url).searchParams.get('scopes') ?? '').split(',').filter(Boolean);
          if (!scopes.every((scope) => EXPECTED_SCOPES.has(scope))) {
            if (!seen.has(tab.url)) refused.push(scopes.join(','));
            seen.add(tab.url);
            continue;
          }
          const frame = (await firefox.client.request({ to: tab.actor, type: 'getTarget' })).frame;
          await firefox.evaluate(
            frame.consoleActor,
            'setTimeout(() => document.querySelector("#btn-grant")?.click(), 0); true'
          );
          if (!seen.has(tab.url)) granted.push(scopes.join(','));
          seen.add(tab.url);
        }
      } catch {
        // The prompt closed between listing and clicking.
      }
      await sleep(300);
    }
  })();
  return {
    granted,
    refused,
    stop: () => {
      running = false;
    },
  };
}

// Starts one agent.run() turn in whatever page the tab shows now, and
// records how it ended on `window.__conformanceRun`.
function startRunScript(task) {
  return `(() => {
    const state = (window.__conformanceRun = { done: false });
    (async () => {
      try {
        if (!window.agent?.run) throw new Error('no window.agent.run');
        const p = await window.agent.requestPermissions({ scopes: ['model:prompt', 'model:tools'], reason: 'Conformance run' });
        if (!p.granted) throw new Error('permission denied');
        for await (const event of window.agent.run({ task: ${JSON.stringify(task)} })) {
          if (event.type === 'error') state.error = event.error?.message ?? 'error';
        }
      } catch (e) {
        state.error = e.message;
      }
      state.done = true;
    })();
    return true;
  })()`;
}

async function runAcpCase(firefox, sval, model, site, testCase) {
  const run = model.begin(testCase, harborAcpAdapter, site.origin);
  const url = site.origin + (testCase.steps.find((s) => s.open)?.open ?? '/');
  await sval(`browser.tabs.create({ url: ${JSON.stringify(url)}, active: true }).then(() => true)`);
  const tab = await findTab(firefox.client, url);
  const page = async () =>
    (await firefox.client.request({ to: tab.actor, type: 'getTarget' })).frame.consoleActor;
  const pval = async (text) => firefox.evaluate(await page(), text);
  const deadline = Date.now() + CASE_TIMEOUT_MS;
  let text = `${caseTag(testCase.id)} start`;
  let lastError;
  try {
    while (!run.status && Date.now() < deadline) {
      // Give the page a moment to load and register its tools, then start a
      // turn there. A page that navigates away ends the turn with it.
      await until(pval, `document.readyState === 'complete'`, 'the case page never loaded').catch(() => {});
      await sleep(500);
      await pval(startRunScript(text));
      while (Date.now() < deadline && !run.status) {
        const state = await pval('JSON.stringify(window.__conformanceRun ?? null)').catch(() => 'null');
        const parsed = typeof state === 'string' ? JSON.parse(state) : null;
        if (!parsed) break;
        if (parsed.done) {
          lastError = parsed.error;
          break;
        }
        await sleep(300);
      }
      if (!run.status) await sleep(1500);
      text = `${caseTag(testCase.id)} continue`;
    }
  } finally {
    await sval(
      `browser.tabs.query({}).then((tabs) => browser.tabs.remove(tabs.filter((t) => t.url?.startsWith(${JSON.stringify(site.origin)})).map((t) => t.id))).then(() => true)`
    ).catch(() => {});
  }
  if (!run.status) {
    run.status = 'failed';
    run.notes.push(
      `timed out; last tools seen: ${run.toolsSeen.join(', ') || 'none'}${lastError ? `; agent.run: ${lastError}` : ''}`
    );
  }
  return {
    id: testCase.id,
    title: testCase.title,
    status: run.status,
    notes: run.notes,
    report: run.report,
    toolsSeen: run.toolsSeen,
  };
}

function which(command) {
  if (command.includes('/')) return command;
  return execFileSync('which', [command], { encoding: 'utf8' }).trim();
}

// --- Both paths -----------------------------------------------------------

async function main() {
  const path = arg('--path') ?? 'outside';
  if (path !== 'outside' && path !== 'acp') throw new Error(`--path is outside or acp, not ${path}.`);
  const goose = which(typeof arg('--goose') === 'string' ? arg('--goose') : (process.env.GOOSE_BINARY ?? 'goose'));
  const harborMcp = findHarborMcp();
  if (path === 'outside' && (!harborMcp || !existsSync(harborMcp))) {
    throw new Error('No harbor-mcp: build it with `cargo build --release --manifest-path bridge-rs/Cargo.toml`, or pass --harbor-mcp.');
  }
  const bridge =
    typeof arg('--bridge') === 'string' ? arg('--bridge') : join(ROOT, 'bridge-rs/target/release/harbor-bridge');
  if (!existsSync(bridge)) {
    throw new Error(`No bridge build at ${bridge}: build it with \`cargo build --release --manifest-path bridge-rs/Cargo.toml\`, or pass --bridge.`);
  }
  const only = typeof arg('--only') === 'string' ? arg('--only').split(',') : null;
  const cases = only ? CASES.filter((c) => only.includes(c.id)) : CASES;
  const unknown = (only ?? []).filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) throw new Error(`No such case: ${unknown.join(', ')}`);

  const root = await mkdtemp(join(tmpdir(), WRAPPER_PREFIX));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('conformance run timed out')), RUN_TIMEOUT_MS);
  const site = await startSite();
  const model = await startModel();
  let firefox;
  let agent;
  let prompts;
  let releaseLock;
  let original;
  const results = [];
  const report = (result) => {
    results.push(result);
    console.log(
      `${result.status.padEnd(11)} ${result.id}${result.notes.length ? `: ${result.notes.join('; ')}` : ''}`
    );
  };
  // A Ctrl-C or a plain `timeout` still closes the test Firefox and goose,
  // puts the bridge registration back and removes the temporary directory.
  const onSignal = async () => {
    prompts?.stop();
    await Promise.race([
      Promise.allSettled([agent?.stop(), firefox?.session.close()]),
      sleep(15_000),
    ]);
    await restoreBridge(original).catch((e) => console.error(String(e)));
    await releaseLock?.();
    await rm(root, { recursive: true, force: true }).catch(() => {});
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    releaseLock = await acquireLock();
    // The bridge Firefox starts inherits these, and harbor-mcp the socket.
    process.env.HARBOR_LLM_CONFIG = await writeLlmConfig(root, model.url);
    process.env.HARBOR_DATA_DIR = join(root, 'harbor');
    const socket = join(root, 'agent.sock');
    process.env.HARBOR_AGENT_SOCKET = socket;
    if (path === 'outside') {
      original = await swapBridge(bridge, root);
      firefox = await startFirefox(controller.signal);
      await allowOutsideAgents(await openSidebar(firefox));
      prompts = grantPromptsWhileRunning(firefox);
      agent = await startGoose({ goose, harborMcp, socket, modelUrl: model.url, root });
      for (const testCase of cases) report(await runOutsideCase(agent, model, site, testCase));
    } else {
      const acpConfig = join(root, 'acp.json');
      const env = await writeGooseConfig(root, model.url);
      await writeFile(
        acpConfig,
        JSON.stringify({ agents: [{ id: AGENT_ID, name: 'goose (conformance)', command: goose, args: ['acp'], env }] })
      );
      // The bridge Firefox starts inherits this.
      process.env.HARBOR_ACP_CONFIG = acpConfig;
      original = await swapBridge(bridge, root);
      firefox = await startFirefox(controller.signal);
      const sval = await openSidebar(firefox);
      await selectAgent(sval);
      prompts = grantPromptsWhileRunning(firefox);
      for (const testCase of cases) report(await runAcpCase(firefox, sval, model, site, testCase));
    }
  } catch (error) {
    console.error(String(error?.stack ?? error));
    if (agent) {
      await writeFile(join(root, 'goose.log'), agent.log.join(''));
      console.error(`goose log: ${join(root, 'goose.log')}`);
    }
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    prompts?.stop();
    await agent?.stop().catch(() => {});
    await firefox?.session.close().catch(() => {});
    await restoreBridge(original).catch((e) => {
      console.error(String(e));
      process.exitCode = 1;
    });
    await releaseLock?.();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    site.close();
    model.close();
  }

  const matrix = { host: 'harbor', path, at: new Date().toISOString(), cases: results };
  if (prompts) {
    matrix.prompts = { granted: prompts.granted, refused: prompts.refused };
    console.log(`Permission prompts granted: ${prompts.granted.join('; ') || 'none'}`);
    if (prompts.refused.length) {
      console.error(`Permission prompts for scopes no case needs, left unanswered: ${prompts.refused.join('; ')}`);
      process.exitCode = 1;
    }
  }
  printMatrix(matrix);
  const out = arg('--out');
  if (typeof out === 'string') await writeFile(out, JSON.stringify(matrix, null, 2));
  if (arg('--keep')) {
    if (agent) await writeFile(join(root, 'goose.log'), agent.log.join(''));
    console.log(`Kept ${root}`);
  } else {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  if (results.some((r) => r.status === 'failed')) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
