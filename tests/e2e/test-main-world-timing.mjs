// Harbor's page APIs must exist before the page's own scripts run.
//
// A page's FIRST <head> inline script — the earliest a page can possibly
// run its own code, during HTML parsing — records whether LanguageModel,
// window.agent, ModelContext and document.modelContext instanceof
// ModelContext are already defined, onto window.__e2e. This only proves
// anything if that script runs synchronously during parsing (no `defer`,
// `async` or `type="module"`, all of which would let it run later than a
// classic inline script does), and before anything else on the page: it
// is the first element in <head>, before even <title>.
//
// The checked page is opened in its own tab, created from the sidebar
// (a privileged extension page) after navigating there once already —
// not web-ext's own `startUrl`, which Firefox can navigate before the
// add-on has finished installing, racing the very thing this test
// checks. (On a load that wins that race, the page would never show the
// APIs regardless of whether injected.js is wired up at all — a false
// red, not a real one.)
//
// injected.js runs as a main-world content script at document_start, so
// this passes against the current build.
//
// Requires: the Firefox extension built (npm run build from extension/).
// No native bridge or model needed — this never calls into Harbor, it
// only checks what the page sees synchronously at parse time.
//
// Usage:
//   node test-main-world-timing.mjs [--keep-open]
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

const START_PAGE = '<!doctype html><title>start</title><p>start</p>';
const CHECK_PAGE = `<!doctype html>
<html>
<head>
<script>
window.__e2e = {
  languageModel: typeof LanguageModel,
  agent: typeof window.agent,
  modelContext: typeof ModelContext,
  documentModelContext: typeof document.modelContext,
  modelContextInstance: (function () {
    try {
      return document.modelContext instanceof ModelContext;
    } catch (e) {
      return 'threw: ' + (e && e.message);
    }
  })(),
};
</script>
<title>Main-world timing e2e</title>
</head>
<body>
<p>ok</p>
</body>
</html>`;

async function serve() {
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end(request.url.startsWith('/check') ? CHECK_PAGE : START_PAGE);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

const pageServer = await serve();
const ORIGIN = `http://127.0.0.1:${pageServer.address().port}`;

let session;
let remote;
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(new Error('Main-world timing e2e test timed out')), 60_000);

try {
  session = await launchFirefox({ startUrl: `${ORIGIN}/start`, signal: controller.signal }, {
    createRunner: createExtensionRunner, firefoxApp, getManifest,
    firefoxClient: async options => remote = await connectWithMaxRetries(options),
  });

  const handleMessage = remote.client._handleMessage.bind(remote.client);
  remote.client._handleMessage = packet => {
    if (['evaluationResult', 'pageError', 'consoleAPICall'].includes(packet.type)) {
      remote.client.emit('timing-event', packet);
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
      remote.client.on('timing-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await result;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('timing-event', listener);
    }
  }

  const target = async actor => (await remote.client.request({ to: actor, type: 'getTarget' })).frame;

  async function findTab(url, timeoutMs = 15_000) {
    const expires = Date.now() + timeoutMs;
    let lastSeen = [];
    while (Date.now() < expires) {
      // `listTabs` can come back without a `tabs` array for a moment
      // right after a tab is created over RDP; treat that the same as
      // not having found the tab yet, rather than crashing on it.
      const tabs = (await remote.client.request('listTabs'))?.tabs;
      if (Array.isArray(tabs)) {
        lastSeen = tabs.map(t => t.url);
        const tab = tabs.find(t => t.url.startsWith(url));
        if (tab) return tab;
      }
      await sleep(200);
    }
    throw new Error(`Tab matching ${url} not found among: ${lastSeen.join(', ')}`);
  }

  // Find the extension's internal UUID, then navigate to its sidebar — a
  // privileged extension page, reachable only once Harbor has actually
  // finished installing. Opening the checked page from there (rather than
  // as web-ext's own startUrl) means Harbor is already fully up by the
  // time it loads, so a page that never shows the APIs is a real red, not
  // a false one from racing the add-on's own install.
  const { addons } = await remote.client.request('listAddons');
  const harbor = addons.find(a => a.id === 'harbor@krikorian.co');
  assert.ok(harbor, 'harbor extension not found in listAddons');
  const uuid = (harbor.manifestURL || '').match(/moz-extension:\/\/([a-f0-9-]+)\//)?.[1];
  assert.ok(uuid, 'no moz-extension UUID in ' + harbor.manifestURL);
  const sidebarUrl = `moz-extension://${uuid}/sidebar.html`;

  const startTab = await findTab(`${ORIGIN}/start`);
  const startFrame = await target(startTab.actor);
  await remote.client.request({ to: startFrame.actor, type: 'navigateTo', url: sidebarUrl });
  await sleep(1500);
  const sidebarTab = await findTab(sidebarUrl);
  const sidebarFrame = await target(sidebarTab.actor);

  const checkUrl = `${ORIGIN}/check`;
  await evaluate(sidebarFrame.consoleActor, `browser.tabs.create({ url: ${JSON.stringify(checkUrl)} }); true`);
  const checkTab = await findTab(checkUrl);
  const checkFrame = await target(checkTab.actor);

  const raw = await evaluate(checkFrame.consoleActor, 'JSON.stringify(window.__e2e ?? null)');
  const recorded = JSON.parse(raw);
  console.log('Recorded at parse time:', recorded);

  assert.ok(recorded, 'window.__e2e was never set — the page\'s first <head> script never ran');
  assert.equal(recorded.languageModel, 'function', 'typeof LanguageModel must be "function" at parse time, got: ' + recorded.languageModel);
  assert.equal(recorded.agent, 'object', 'typeof window.agent must be "object" at parse time, got: ' + recorded.agent);
  assert.equal(recorded.modelContext, 'function', 'typeof ModelContext must be "function" at parse time, got: ' + recorded.modelContext);
  assert.equal(recorded.documentModelContext, 'object', 'typeof document.modelContext must be "object" at parse time, got: ' + recorded.documentModelContext);
  assert.equal(recorded.modelContextInstance, true, 'document.modelContext instanceof ModelContext must be true at parse time, got: ' + recorded.modelContextInstance);

  console.log('\nPASS: LanguageModel, window.agent, ModelContext and document.modelContext all exist before the page\'s first script runs.');
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close().catch(() => {});
  pageServer.close();
}
