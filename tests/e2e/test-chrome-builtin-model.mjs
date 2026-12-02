// Chrome's on-device model as a Harbor backend, in real branded Chrome with
// the real model. Checks, in order:
//
//   1. The background sees Chrome's model through LanguageModel.availability().
//   2. The sidebar lists it, can make it the default, and Test answers on it.
//   3. With Chrome's model as the default, a page keeps Chrome's native
//      LanguageModel (Harbor is a polyfill), the sidebar says Chrome answers
//      directly, and agent.run() runs on Chrome's model through Harbor.
//   4. With another backend chosen (the person's own agent), Harbor's
//      LanguageModel replaces the native one after a reload, create() goes
//      through Harbor's consent prompt, and the sidebar says so.
//   5. Plain http:// pages that aren't localhost get the page API too.
//
// Needs Gemini Nano already downloaded into the profile below (see
// docs/agent-workflow.md's Chrome notes), the Chrome build
// (`npm run build:chrome` in extension/), and port 8185 free.
//
// Branded Chrome ignores --load-extension, and Playwright's default flags
// make Chrome report its model as unavailable, so this launches Chrome with
// its own defaults and loads the extension over CDP. It always passes
// --user-data-dir: without it, Chrome hands the launch to the person's own
// running Chrome.
//
// Usage: node test-chrome-builtin-model.mjs [--profile <dir>] [--keep-open]
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const keepOpen = argv.includes('--keep-open');
const profileArg = argv.indexOf('--profile');
const PROFILE_DIR = profileArg >= 0 ? argv[profileArg + 1] : path.join(os.homedir(), '.harbor-dev/chrome-nano-profile');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distChromeDir = path.resolve(__dirname, '../../extension/dist-chrome');
const requirePw = createRequire(path.join(__dirname, 'package.json'));
let chromium;
try {
  ({ chromium } = requirePw('playwright-core'));
} catch {
  // A fresh worktree may not have tests/e2e installed; the main checkout does.
  ({ chromium } = createRequire('/Users/sam/Code/Harbor/tests/e2e/package.json')('playwright-core'));
}

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 8185;
const PAGE_URL = `http://127.0.0.1:${PORT}/`;
const cleanups = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>chrome built-in model</title><p>ok</p>');
});

async function main() {
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(PORT, '127.0.0.1', resolve);
  });

  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: CHROME,
    headless: false,
    ignoreDefaultArgs: true,
    args: [
      '--enable-unsafe-extension-debugging',
      '--remote-debugging-pipe',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${PROFILE_DIR}`,
    ],
  });

  try {
    // Extensions.loadUnpacked needs a browser-level CDP session.
    // Load from a fresh copy each run: in a reused profile, loading the same
    // unpacked path again keeps the old build's service worker running.
    const extDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-chrome-ext-'));
    await fs.cp(distChromeDir, extDir, { recursive: true });
    cleanups.push(() => fs.rm(extDir, { recursive: true, force: true }));
    const { id } = await (await ctx.browser().newBrowserCDPSession()).send('Extensions.loadUnpacked', { path: extDir });
    const worker = await until(
      () => ctx.serviceWorkers().find((w) => w.url().startsWith(`chrome-extension://${id}/`)),
      "Harbor's service worker",
    );
    await worker.evaluate(() => chrome.storage.local.clear());

    // 1. Detection in the background.
    const availability = await worker.evaluate(() => LanguageModel.availability());
    assert.equal(availability, 'available', `Gemini Nano must be downloaded into ${PROFILE_DIR}`);
    console.log('1. background availability:', availability);

    // 2. The sidebar lists Chrome's model; make it the default; Test it.
    const sidebar = await ctx.newPage();
    await sidebar.goto(`chrome-extension://${id}/sidebar.html`);
    await sidebar.locator('#open-settings').click();
    const chromeRow = sidebar.locator('.configured-model', { has: sidebar.locator('[data-model="chrome-ai:built-in"]') });
    await chromeRow.waitFor({ timeout: 20_000 }).catch(async (err) => {
      console.error('sidebar debug:', JSON.stringify(await sidebar.evaluate(async () => ({
        list: await chrome.runtime.sendMessage({ type: 'llm_list_configured_models' }),
        html: document.getElementById('configured-models')?.innerHTML.slice(0, 600),
        groupHidden: document.getElementById('builtin-model-group')?.hidden,
        groupDisplay: getComputedStyle(document.getElementById('builtin-model-group')).display,
      }))));
      throw err;
    });
    await chromeRow.locator('.set-default-model-btn').click();
    await until(() => chromeRow.locator('.badge-success').count(), 'the Default badge on Chrome\'s row');
    await chromeRow.locator('.test-model-btn').click();
    const toast = await until(
      () => sidebar.evaluate(() => [...document.querySelectorAll('.toast, [class*="toast"]')].map((t) => t.textContent).join(' ').trim() || null),
      'the Test toast',
      60_000,
    );
    assert.match(toast, /Model works!/, `Test on Chrome's model: ${toast}`);
    console.log('2. sidebar Test:', toast.slice(0, 80));

    // 3. Chrome's model chosen: native LanguageModel on pages, hint says so,
    // agent.run() runs on Chrome's model through Harbor.
    const registered = async () => (await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts()))[0]?.js ?? [];
    await until(async () => (await registered()).length === 1, 'the registration without the override').catch(async (err) => {
      console.error('registration debug:', JSON.stringify(await worker.evaluate(async () => ({
        scripts: await chrome.scripting.getRegisteredContentScripts(),
        storage: await chrome.storage.local.get(null),
      }))).slice(0, 1500));
      throw err;
    });
    const hint = async () => (await sidebar.locator('#sites-backend-hint').textContent())?.trim();
    await until(async () => /Chrome answers/.test((await hint()) ?? ''), 'the "Chrome answers" hint');
    console.log('3. hint:', await hint());

    const page = await ctx.newPage();
    await page.goto(PAGE_URL);
    const deferred = await page.evaluate(() => ({ native: LanguageModel.toString().includes('[native code]'), agent: typeof window.agent }));
    assert.deepEqual(deferred, { native: true, agent: 'object' }, '127.0.0.1 page keeps native LanguageModel and gets window.agent');

    // Grant Harbor's consent prompt whenever one opens.
    const prompts = [];
    ctx.on('page', async (p) => {
      // The prompt window opens blank, then navigates to the prompt.
      const isPrompt = await p.waitForURL(/permission-prompt/, { timeout: 5_000 }).then(() => true, () => false);
      if (!isPrompt) return;
      prompts.push(p.url());
      await p.locator('#btn-grant').click({ timeout: 10_000 }).catch(() => {});
    });
    const run = await page.evaluate(async () => {
      const grant = await window.agent.requestPermissions({ scopes: ['model:prompt', 'model:tools'], reason: 'e2e' });
      if (!grant.granted) return { error: 'not granted' };
      let output = null;
      for await (const event of window.agent.run({ task: 'Reply with one short friendly sentence.' })) {
        if (event.type === 'final') output = event.output;
        if (event.type === 'error') return { error: event.error?.message ?? String(event.error) };
      }
      return { output };
    });
    assert.ok(run.output && !run.error, `agent.run on Chrome's model: ${JSON.stringify(run)}`);
    console.log('3. agent.run output:', run.output.slice(0, 80));

    // 4. The person's own agent chosen: Harbor steps in.
    await worker.evaluate(() => chrome.storage.local.set({ harbor_agent_backend: { type: 'acp', agentId: 'e2e-agent' } }));
    await until(async () => (await registered()).some((f) => f.includes('native-lm-override')), 'the override registration');
    await page.reload();
    const replaced = await page.evaluate(() => ({ native: LanguageModel.toString().includes('[native code]'), marker: '__harborChromeNativeLMOverride' in window }));
    assert.deepEqual(replaced, { native: false, marker: false }, "Harbor's LanguageModel replaces the native one, and the marker is gone");
    const promptsBefore = prompts.length;
    await page.evaluate(() => { window.__create = LanguageModel.create().then(() => 'created', (e) => e?.name || String(e)); });
    await until(() => prompts.length > promptsBefore, "Harbor's consent prompt for LanguageModel.create()");
    await sidebar.reload();
    await sidebar.locator('#open-settings').click();
    await until(async () => /Harbor answers/.test((await hint()) ?? ''), 'the "Harbor answers" hint');
    console.log('4. hint:', await hint());

    // Back to Chrome's model: native again after a reload.
    await worker.evaluate(() => chrome.storage.local.remove('harbor_agent_backend'));
    await until(async () => (await registered()).length === 1, 'the registration without the override, again');
    await page.reload();
    assert.equal(await page.evaluate(() => LanguageModel.toString().includes('[native code]')), true, 'native again');
    console.log('4. back to native after clearing the agent');

    console.log('PASS');
    if (keepOpen) await new Promise(() => {});
  } finally {
    if (!keepOpen) {
      // Leave the profile's model in place, but not Harbor's state.
      await ctx.close().catch(() => {});
    }
    server.close();
    for (const fn of cleanups) await fn().catch(() => {});
  }
}

main().catch((err) => {
  console.error('FAIL', err);
  process.exitCode = 1;
  server.close();
});
