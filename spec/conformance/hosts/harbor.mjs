// Runs the conformance cases against Harbor in Firefox: the real extension
// and bridge in a temporary Firefox profile, real goose, the scripted model,
// throwaway data directories.
//
// --path outside (the default, and the only path so far): goose runs outside
// the browser, the way a person runs their own agent, with Harbor's
// `harbor-mcp` as one of its MCP servers (docs/AGENT_REACHES_TABS.md). goose
// opens each case's page with `open_page` and reaches the page's tools through
// `list_page_tools` and `call_page_tool`. The runner drives goose over ACP,
// the protocol goose speaks to its own clients, so one goose session carries
// every turn of a case.
//
// Requires: the Firefox extension built (`npm run build`), harbor-mcp built
// (`cargo build --release --manifest-path bridge-rs/Cargo.toml`), Harbor's
// native bridge registered with Firefox (bridge-rs/install.sh), tests/e2e's
// dependencies installed (`npm ci` in tests/e2e: web-ext and the ACP SDK),
// and goose. Usage, from the repo root:
//
//   node spec/conformance/hosts/harbor.mjs [--goose /path/to/goose] [--harbor-mcp /path/to/harbor-mcp] [--out report.json] [--keep] [--only id,id]
//
// Isolation: `HARBOR_AGENT_SOCKET` points the bridge and harbor-mcp at a
// socket in a temporary directory, never the person's ~/.harbor/agent.sock.
// goose's config and data live in temporary GOOSE_PATH_ROOT and
// XDG_CONFIG_HOME directories, and Firefox uses a temporary profile. The
// bridge registration is used as installed and never changed.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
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
  return { session, client: remote.client };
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

// The person turns on "Let your agent open and use pages" in Harbor's
// sidebar before an agent outside the browser can use any page. The run is
// the person, so it turns the setting on, the way tests/e2e/test-outside-agent.mjs does.
async function allowOutsideAgents(client) {
  const evaluate = evaluator(client);
  const { addons } = await client.request('listAddons');
  const harbor = addons.find((a) => a.id === 'harbor@krikorian.co');
  const uuid = /moz-extension:\/\/([a-f0-9-]+)\//.exec(harbor?.manifestURL ?? '')?.[1];
  if (!uuid) throw new Error('Harbor is not loaded in the test Firefox');
  const sidebarUrl = `moz-extension://${uuid}/sidebar.html`;
  const start = await findTab(client, 'about:blank');
  const frame = (await client.request({ to: start.actor, type: 'getTarget' })).frame;
  await client.request({ to: frame.actor, type: 'navigateTo', url: sidebarUrl });
  const sidebar = await findTab(client, sidebarUrl);
  const console = (await client.request({ to: sidebar.actor, type: 'getTarget' })).frame.consoleActor;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const on = await evaluate(
      console,
      `(() => {
        const box = document.getElementById('outside-agents-enabled');
        if (!box) return false;
        if (!box.checked) { box.checked = true; box.dispatchEvent(new Event('change')); }
        return box.checked;
      })()`
    );
    if (on === true) return;
    await sleep(500);
  }
  throw new Error('could not turn on "Let your agent open and use pages" in the sidebar');
}

// goose over ACP, with harbor-mcp as its "harbor" extension and the scripted
// model as its OpenAI provider.
async function startGoose({ goose, harborMcp, socket, modelUrl, root }) {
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
  const child = spawn(goose, ['acp'], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GOOSE_PATH_ROOT: gooseRoot,
      XDG_CONFIG_HOME: join(root, 'xdg'),
      GOOSE_DISABLE_KEYRING: '1',
      OPENAI_API_KEY: 'conformance',
    },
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

async function runCase(goose, model, site, testCase) {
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

async function main() {
  const path = arg('--path') ?? 'outside';
  if (path !== 'outside') throw new Error(`--path ${path} isn't supported yet; only --path outside is.`);
  const goose = typeof arg('--goose') === 'string' ? arg('--goose') : (process.env.GOOSE_BINARY ?? 'goose');
  const harborMcp = findHarborMcp();
  if (!harborMcp || !existsSync(harborMcp)) {
    throw new Error('No harbor-mcp: build it with `cargo build --release --manifest-path bridge-rs/Cargo.toml`, or pass --harbor-mcp.');
  }
  const only = typeof arg('--only') === 'string' ? arg('--only').split(',') : null;
  const cases = only ? CASES.filter((c) => only.includes(c.id)) : CASES;
  const unknown = (only ?? []).filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) throw new Error(`No such case: ${unknown.join(', ')}`);

  const root = await mkdtemp(join(tmpdir(), 'harbor-conformance-'));
  const socket = join(root, 'agent.sock');
  // Firefox, and the bridge Firefox starts, inherit this.
  process.env.HARBOR_AGENT_SOCKET = socket;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('conformance run timed out')), RUN_TIMEOUT_MS);
  const site = await startSite();
  const model = await startModel();
  let firefox;
  let agent;
  const results = [];
  try {
    firefox = await startFirefox(controller.signal);
    await allowOutsideAgents(firefox.client);
    agent = await startGoose({ goose, harborMcp, socket, modelUrl: model.url, root });
    for (const testCase of cases) {
      const result = await runCase(agent, model, site, testCase);
      results.push(result);
      console.log(
        `${result.status.padEnd(11)} ${result.id}${result.notes.length ? `: ${result.notes.join('; ')}` : ''}`
      );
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
    await agent?.stop().catch(() => {});
    await firefox?.session.close().catch(() => {});
    site.close();
    model.close();
  }

  const report = { host: 'harbor', path, at: new Date().toISOString(), cases: results };
  printMatrix(report);
  const out = arg('--out');
  if (typeof out === 'string') await writeFile(out, JSON.stringify(report, null, 2));
  if (arg('--keep')) {
    if (agent) await writeFile(join(root, 'goose.log'), agent.log.join(''));
    console.log(`Kept ${root}`);
  } else {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  if (results.some((r) => r.status === 'failed')) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
