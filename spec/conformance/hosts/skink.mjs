// Runs the conformance cases against Skink's desktop app: real app, real
// goose, the scripted model, throwaway data directories. Skink is the goose
// distribution at github.com/samuelcole/goose (branch skink). Usage, after
// `cd <skink>/ui && pnpm install && pnpm --filter @aaif/goose-acp-client run build`:
//
//   GOOSE_BINARY=/path/to/goose node spec/conformance/hosts/skink.mjs --skink <skink checkout> [--out report.json] [--keep] [--only id,id]
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CASES } from '../cases.mjs';
import { caseTag, samePage, startModel } from '../model.mjs';
import { startSite } from '../site/server.mjs';
import { printMatrix } from '../report.mjs';

const SKINK = arg('--skink') ?? process.env.SKINK_REPO;
if (typeof SKINK !== 'string') {
  throw new Error('Pass --skink <path to a Skink checkout>, or set SKINK_REPO.');
}
const DESKTOP = join(resolve(SKINK), 'ui/desktop');
const { chromium } = createRequire(join(DESKTOP, 'package.json'))('@playwright/test');
const CASE_TIMEOUT_MS = 120_000;
const APP_START_TIMEOUT_MS = 180_000;

// What goose sees from Skink: the pane's tools under the "pages" extension,
// a page's own tools folded under "<host> page", and the site's server as
// its own "site_<host>" extension.
export const skinkAdapter = {
  host: 'skink',
  find(tools, step) {
    if (step.open) return tools.find((n) => n === 'webpane_open' || n.endsWith('__webpane_open'));
    const pageTool = step.page ?? step.report;
    if (pageTool) return tools.find((n) => n.endsWith(`page__${pageTool}`));
    if (step.server)
      return tools.find((n) => n.startsWith('site_') && n.endsWith(`__${step.server}`));
    return undefined;
  },
  openArgs: (url) => ({ url }),
  // webpane_open answers with the page it reached, as JSON; anything else
  // (a refusal, a cancellation, an error) means the page didn't open.
  opened(text, url) {
    try {
      const page = JSON.parse(text);
      return samePage(page.url, url) && !(page.status >= 400);
    } catch {
      return false;
    }
  },
};

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : (process.argv[index + 1] ?? true);
}

function freePort() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect(port, deadline) {
  while (Date.now() < deadline) {
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch {
      await sleep(500);
    }
  }
  throw new Error('The app never opened its debugging port');
}

async function mainWindow(browser, deadline) {
  while (Date.now() < deadline) {
    for (const page of browser.contexts().flatMap((c) => c.pages())) {
      if (/^http:\/\/localhost:\d+\//.test(page.url()) || page.url().startsWith('file:')) {
        if (await page.locator('[data-testid="chat-input"]').count()) return page;
      }
    }
    await sleep(500);
  }
  throw new Error('The app never showed a chat input');
}

// Opening a site asks the user first. The conformance run is the user, and
// grants it, so every case starts from "the user said yes".
function grantSitesWhileRunning(page) {
  let running = true;
  (async () => {
    while (running) {
      try {
        const prompt = page.getByText(/Let the agent open .* and use what it offers\?/);
        if (await prompt.count()) {
          await page
            .getByRole('button', { name: 'Always', exact: true })
            .first()
            .click({ timeout: 2000 });
        }
      } catch {
        // The prompt went away between looking and clicking.
      }
      await sleep(300);
    }
  })();
  return () => {
    running = false;
  };
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The app, its Vite server and goose share one process group. Wait for all of
// them to exit, so nothing is still writing into the data directories when
// they're removed.
async function stopApp(pid) {
  if (!groupAlive(pid)) return;
  process.kill(-pid, 'SIGTERM');
  const deadline = Date.now() + 15_000;
  while (groupAlive(pid) && Date.now() < deadline) await sleep(250);
  if (groupAlive(pid)) process.kill(-pid, 'SIGKILL');
}

async function send(page, text) {
  const input = page.locator('[data-testid="chat-input"]');
  await input.click();
  await input.fill(text);
  await input.press('Enter');
}

async function runCase(page, model, site, testCase) {
  const run = model.begin(testCase, skinkAdapter, site.origin);
  const deadline = Date.now() + CASE_TIMEOUT_MS;
  let turns = 0;
  await send(page, `${caseTag(testCase.id)} start`);
  while (!run.status && Date.now() < deadline) {
    if (run.turnsEnded > turns) {
      turns = run.turnsEnded;
      await sleep(1500);
      if (!run.status) await send(page, `${caseTag(testCase.id)} continue`);
    }
    await sleep(250);
  }
  if (!run.status) {
    run.status = 'failed';
    run.notes.push(`timed out; last tools seen: ${run.toolsSeen.join(', ') || 'none'}`);
  }
  await sleep(1500);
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
  const goose = process.env.GOOSE_BINARY;
  if (!goose) throw new Error('Set GOOSE_BINARY to the goose binary the app should run.');
  const only = typeof arg('--only') === 'string' ? arg('--only').split(',') : null;
  const cases = only ? CASES.filter((c) => only.includes(c.id)) : CASES;
  const unknown = (only ?? []).filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) throw new Error(`No such case: ${unknown.join(', ')}`);

  const root = await mkdtemp(join(tmpdir(), 'skink-conformance-'));
  const gooseRoot = join(root, 'goose');
  await mkdir(join(gooseRoot, 'config'), { recursive: true });
  await mkdir(join(root, 'xdg'), { recursive: true });

  const site = await startSite();
  const model = await startModel();
  await writeFile(
    join(gooseRoot, 'config', 'config.yaml'),
    [
      'GOOSE_PROVIDER: openai',
      'GOOSE_MODEL: conformance-script',
      `OPENAI_HOST: ${model.url}`,
      'GOOSE_TOOL_PAIR_SUMMARIZATION: false',
      '',
    ].join('\n')
  );

  const debugPort = await freePort();
  const app = spawn(
    'pnpm',
    ['run', 'start-gui', '--', `--user-data-dir=${join(root, 'electron')}`],
    {
      cwd: DESKTOP,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GOOSE_BINARY: goose,
        GOOSE_PATH_ROOT: gooseRoot,
        XDG_CONFIG_HOME: join(root, 'xdg'),
        GOOSE_DISABLE_KEYRING: '1',
        OPENAI_API_KEY: 'conformance',
        ENABLE_PLAYWRIGHT: 'true',
        PLAYWRIGHT_DEBUG_PORT: String(debugPort),
        ELECTRON_IS_DEV: '1',
        NODE_ENV: 'development',
        GOOSE_ALLOWLIST_BYPASS: 'true',
      },
    }
  );
  const appLog = [];
  app.stdout.on('data', (d) => appLog.push(d.toString()));
  app.stderr.on('data', (d) => appLog.push(d.toString()));

  let results = [];
  let browser;
  let stopGranting = () => {};
  try {
    const deadline = Date.now() + APP_START_TIMEOUT_MS;
    browser = await connect(debugPort, deadline);
    const page = await mainWindow(browser, deadline);
    stopGranting = grantSitesWhileRunning(page);
    for (const testCase of cases) {
      const result = await runCase(page, model, site, testCase);
      results.push(result);
      console.log(
        `${result.status.padEnd(11)} ${result.id}${result.notes.length ? `: ${result.notes.join('; ')}` : ''}`
      );
    }
  } catch (error) {
    console.error(String(error));
    await writeFile(join(root, 'app.log'), appLog.join(''));
    console.error(`App log: ${join(root, 'app.log')}`);
    process.exitCode = 1;
  } finally {
    stopGranting();
    await browser?.close().catch(() => {});
    await stopApp(app.pid);
    site.close();
    model.close();
  }

  const report = { host: 'skink', at: new Date().toISOString(), cases: results };
  printMatrix(report);
  const out = arg('--out');
  if (typeof out === 'string') await writeFile(out, JSON.stringify(report, null, 2));
  if (arg('--keep')) {
    await writeFile(join(root, 'app.log'), appLog.join(''));
    console.log(`Kept ${root}`);
  } else {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  if (results.some((r) => r.status === 'failed')) process.exitCode = 1;
}

await main();
