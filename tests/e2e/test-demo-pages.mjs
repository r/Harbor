// Harbor actually reaches the real demo pages: window.agent and
// LanguageModel are injected on each one, not just that the page loads.
//
// This replaces tests/e2e/specs/demos/demo-pages.spec.ts (HBR-122), which
// only ever checked that a page's body was visible. Playwright can't show
// more than that here: specs/demos used a plain `browserContext` fixture
// that never loaded the extension at all, and the only fixture that tries
// (fixtures/webext-firefox.ts) launches a second, disconnected Firefox via
// web-ext that Playwright's own context never touches — by its own
// comments, Playwright can't navigate a moz-extension:// URL either, so
// there's no way to confirm the extension it spawned is the one a
// Playwright-driven page would see.
//
// This instead drives one real Firefox tab through the same launchFirefox
// + RDP pattern as test-mcp-discover.mjs and test-language-model.mjs, which
// do show Harbor's real handlers answering, and navigates it across each
// demo route in turn.
//
// Requires: the Firefox extension built (npm run build from extension/).
//
// Usage:
//   node test-demo-pages.mjs [--keep-open]
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchFirefox } from '../../scripts/firefox-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ROOT = path.resolve(__dirname, '../../demo');

const require = createRequire(import.meta.url);
const webExt = path.dirname(require.resolve('web-ext'));
const load = name => import(pathToFileURL(path.join(webExt, 'lib', name)).href);
const [{ createExtensionRunner }, firefoxApp, { connectWithMaxRetries }, { default: getManifest }] = await Promise.all([
  load('extension-runners/index.js'), load('firefox/index.js'), load('firefox/remote.js'), load('util/manifest.js'),
]);

const keepOpen = process.argv.includes('--keep-open');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.wasm': 'application/wasm',
};

// A minimal static server for demo/, with the directory -> index.html
// fallback a demo route needs (e.g. /web-agents/getting-started/).
async function resolveFile(urlPath) {
  let filePath = path.join(DEMO_ROOT, decodeURIComponent(urlPath));
  if (!filePath.startsWith(DEMO_ROOT)) return null; // no escaping demo/
  let stat = await fs.stat(filePath).catch(() => null);
  if (stat?.isDirectory()) {
    filePath = path.join(filePath, 'index.html');
    stat = await fs.stat(filePath).catch(() => null);
  }
  return stat?.isFile() ? filePath : null;
}

const server = http.createServer(async (request, response) => {
  const urlPath = (request.url || '/').split('?')[0];
  const filePath = await resolveFile(urlPath);
  if (!filePath) {
    response.writeHead(404);
    response.end('Not found: ' + urlPath);
    return;
  }
  const content = await fs.readFile(filePath);
  response.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  response.end(content);
});
await new Promise((resolve, reject) => {
  server.on('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

// The four demo pages HBR-122's failing spec named.
const ROUTES = [
  { path: '/web-agents/getting-started/', check: 'hasHarborAPIs' },
  { path: '/web-agents/summarizer/', check: 'hasHarborAPIs' },
  { path: '/web-agents/time-agent/', check: 'hasHarborAPIs' },
  { path: '/web-agents/bring-your-chatbot/', check: 'hasChatButton' },
];

let session;
let remote;
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(new Error('demo pages e2e test timed out')), 120_000);

try {
  session = await launchFirefox({ startUrl: ORIGIN + ROUTES[0].path, signal: controller.signal }, {
    createRunner: createExtensionRunner, firefoxApp, getManifest,
    firefoxClient: async options => remote = await connectWithMaxRetries(options),
  });

  const handleMessage = remote.client._handleMessage.bind(remote.client);
  remote.client._handleMessage = packet => {
    if (packet.type === 'evaluationResult') remote.client.emit('demo-event', packet);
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
      remote.client.on('demo-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await result;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('demo-event', listener);
    }
  }

  async function findTab(url, timeoutMs = 15_000) {
    const expires = Date.now() + timeoutMs;
    let lastSeen = [];
    while (Date.now() < expires) {
      const { tabs } = await remote.client.request('listTabs');
      lastSeen = tabs.map(t => t.url);
      const tab = tabs.find(t => t.url === url);
      if (tab) return tab;
      await sleep(150);
    }
    throw new Error(`Tab ${url} not found among: ${lastSeen.join(', ')}`);
  }

  const tab = await findTab(ORIGIN + ROUTES[0].path);
  const tabActor = tab.actor;
  const currentFrame = async () => (await remote.client.request({ to: tabActor, type: 'getTarget' })).frame;

  async function navigate(url) {
    const frame = await currentFrame();
    await remote.client.request({ to: frame.actor, type: 'navigateTo', url });
    await findTab(url);
  }

  // window.agent/LanguageModel run as main-world content scripts at
  // document_start, so they're already present once a tab's own scripts
  // can run — no load-timing wait needed.
  const CHECKS = {
    hasHarborAPIs: inPage => inPage(`typeof window.LanguageModel !== 'undefined' && typeof window.agent !== 'undefined'`),
    // The page's only chat UI is the button that calls agent.chat.open();
    // its presence also shows the page's own script ran, not just Harbor's.
    hasChatButton: async inPage =>
      (await inPage(`typeof window.LanguageModel !== 'undefined' && typeof window.agent !== 'undefined'`)) &&
      (await inPage(`document.querySelector('#chat-button') !== null`)),
  };

  for (const [i, route] of ROUTES.entries()) {
    if (i > 0) await navigate(ORIGIN + route.path);
    const frame = await currentFrame();
    const inPage = text => evaluate(frame.consoleActor, text);
    const ok = await CHECKS[route.check](inPage);
    assert.ok(ok, `Harbor is not injected on ${route.path}`);
    console.log(`PASS: Harbor is injected on ${route.path}`);
  }
} catch (error) {
  console.error('FAIL', error.stack || error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close().catch(() => {});
  server.close();
}
