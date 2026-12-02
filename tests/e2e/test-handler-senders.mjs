// Real round trip: which senders reach Harbor's background message handlers.
//
// Harbor's own pages (the sidebar, the directory, the permission prompt)
// talk to the background with runtime.sendMessage. A script running in a
// site's tab with the extension's id, which is what Harbor's content script
// is, must get "Not available to this sender" from those handlers, and must
// not be able to answer an open permission prompt for the person.
//
// Drives the real extension in a fresh Firefox profile. The sidebar is
// loaded in a tab and sends the messages itself. To send from a site's tab
// with the same sender Harbor's content script has (Harbor's extension id,
// the tab, the site's URL), the sidebar runs a script in the site's tab with
// scripting.executeScript.
//
// Checks:
//   1. The sidebar's own messages still answer.
//   2. The same messages sent from a site's tab are refused.
//   3. With a real permission prompt open for the site, a
//      permission_prompt_response sent from the site's tab grants nothing,
//      and the prompt stays open; the person's own click still grants.
//
// Requires: the Firefox extension built (npm run build from extension/) and
// the native bridge registered with a model Harbor can reach (check 3 asks
// for model:prompt through LanguageModel.create()).
//
// Usage:
//   node test-handler-senders.mjs [--keep-open]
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

// Messages the sidebar sends that had no sender check before.
const SIDEBAR_TYPES = [
  'list_all_permissions',
  'llm_list_providers',
  'llm_list_configured_models',
  'sidebar_get_servers',
  'bridge_check_health',
  'session.list',
  'audit.query',
  'oauth_get_credentials_status',
];
const REFUSAL = 'Not available to this sender';

const PAGE = '<!doctype html><title>Handler senders e2e</title><pre id="log"></pre>';
const pageServer = http.createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end(PAGE);
});
await new Promise(resolve => pageServer.listen(0, '127.0.0.1', resolve));
// Firefox's manifest grants host access to http://localhost/*, not to
// http://127.0.0.1/*, and scripting.executeScript needs it.
const ORIGIN = `http://localhost:${pageServer.address().port}`;

let session;
let remote;
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(new Error('handler senders e2e test timed out')), 150_000);

try {
  session = await launchFirefox({ startUrl: `${ORIGIN}/`, signal: controller.signal }, {
    createRunner: createExtensionRunner, firefoxApp, getManifest,
    firefoxClient: async options => remote = await connectWithMaxRetries(options),
  });

  const handleMessage = remote.client._handleMessage.bind(remote.client);
  remote.client._handleMessage = packet => {
    if (['evaluationResult', 'pageError', 'consoleAPICall'].includes(packet.type)) {
      remote.client.emit('hs-event', packet);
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
      remote.client.on('hs-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await result;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('hs-event', listener);
    }
  }

  const target = async actor => (await remote.client.request({ to: actor, type: 'getTarget' })).frame;

  async function findTab(match, timeoutMs = 10_000) {
    const expires = Date.now() + timeoutMs;
    let lastSeen = [];
    while (Date.now() < expires) {
      const tabs = (await remote.client.request('listTabs'))?.tabs;
      if (Array.isArray(tabs)) {
        lastSeen = tabs.map(t => t.url);
        const tab = tabs.find(t => (typeof match === 'string' ? t.url.startsWith(match) : match(t.url)));
        if (tab) return tab;
      }
      await sleep(200);
    }
    throw new Error(`Tab not found among: ${lastSeen.join(', ')}`);
  }

  async function pageEval(match) {
    const frame = await target((await findTab(match)).actor);
    return text => evaluate(frame.consoleActor, text);
  }

  // An evaluation of an async function returns a grip for its promise, not
  // its value, so the work stores its JSON result on window and this polls.
  let asyncCounter = 0;
  async function evalAsync(val, expression, timeoutMs = 20_000) {
    const key = `__hs${++asyncCounter}`;
    await val(`(() => { (async () => { try { window.${key} = JSON.stringify({ value: await (${expression}) }); } catch (e) { window.${key} = JSON.stringify({ error: String(e) }); } })(); return true; })()`);
    const expires = Date.now() + timeoutMs;
    while (Date.now() < expires) {
      const raw = await val(`window.${key} ?? null`);
      if (typeof raw === 'string') {
        const parsed = JSON.parse(raw);
        if (parsed.error) throw new Error(parsed.error);
        return parsed.value;
      }
      await sleep(150);
    }
    throw new Error('Async evaluation never finished: ' + expression.slice(0, 80));
  }

  // --- Open the sidebar in the start tab, and the site in a new tab.
  const { addons } = await remote.client.request('listAddons');
  const harbor = addons.find(a => a.id === 'harbor@krikorian.co');
  assert.ok(harbor, 'harbor extension not found in listAddons');
  const uuid = (harbor.manifestURL || '').match(/moz-extension:\/\/([a-f0-9-]+)\//)?.[1];
  assert.ok(uuid, 'no moz-extension UUID in ' + harbor.manifestURL);
  const sidebarUrl = `moz-extension://${uuid}/sidebar.html`;
  const startFrame = await target((await findTab(ORIGIN)).actor);
  await remote.client.request({ to: startFrame.actor, type: 'navigateTo', url: sidebarUrl });
  await sleep(1500);
  const sidebar = await pageEval(sidebarUrl);
  const siteTab = await evalAsync(sidebar, `browser.tabs.create({ url: ${JSON.stringify(ORIGIN + '/')}, active: true })`);
  const siteTabId = siteTab.id;
  await findTab(ORIGIN);
  await sleep(1000);

  const sendFromSidebar = type => evalAsync(sidebar, `browser.runtime.sendMessage({ type: ${JSON.stringify(type)} })`);
  // Runs in the site's tab as an extension content script: the sender the
  // background sees has Harbor's id, the tab, and the site's URL.
  const sendFromSiteTab = message => evalAsync(sidebar, `
    browser.scripting.executeScript({
      target: { tabId: ${siteTabId} },
      func: (m) => browser.runtime.sendMessage(m),
      args: [${JSON.stringify(message)}],
    }).then(results => results[0]?.result ?? null)
  `);

  // --- 1 and 2: the same messages, from the sidebar and from the site's tab.
  for (const type of SIDEBAR_TYPES) {
    const fromSidebar = await sendFromSidebar(type);
    assert.notEqual(fromSidebar?.error, REFUSAL, `sidebar was refused ${type}`);
    assert.ok(fromSidebar && typeof fromSidebar === 'object', `sidebar got no answer for ${type}: ${JSON.stringify(fromSidebar)}`);

    const fromSite = await sendFromSiteTab({ type });
    assert.deepEqual(fromSite, { ok: false, error: REFUSAL }, `site's tab reached ${type}: ${JSON.stringify(fromSite)}`);
  }
  console.log(`PASS: the sidebar's ${SIDEBAR_TYPES.length} messages answer the sidebar and refuse the site's tab.`);

  // --- 3: an open permission prompt can't be answered from the site's tab.
  const site = await pageEval(ORIGIN);
  await site(`(() => { window.__create = 'pending'; LanguageModel.create().then(() => { window.__create = 'granted'; }, e => { window.__create = 'refused:' + e.name; }); return true; })()`);
  const promptTab = await findTab(url => url.includes('/permission-prompt.html'), 15_000);
  await sleep(800);

  await sendFromSiteTab({ type: 'permission_prompt_response', response: { granted: true, grantType: 'granted-always' } });
  await sleep(1000);
  assert.equal(await site('window.__create'), 'pending', 'a permission_prompt_response from the site\'s tab settled the request');
  const stillOpen = (await remote.client.request('listTabs')).tabs.some(t => t.actor === promptTab.actor);
  assert.ok(stillOpen, 'the permission prompt closed after a response from the site\'s tab');
  const grants = await sendFromSidebar('list_all_permissions');
  const siteGrant = (grants.permissions || []).find(p => p.origin === ORIGIN);
  assert.ok(!siteGrant || Object.values(siteGrant.scopes || {}).every(s => s === 'not-granted'), `site was granted: ${JSON.stringify(siteGrant)}`);
  console.log('PASS: a permission_prompt_response from the site\'s tab granted nothing, and the prompt stayed open.');

  // The person's own click on the real prompt still grants.
  const prompt = await target(promptTab.actor);
  await evaluate(prompt.consoleActor,
    '(() => { const b = document.querySelector("#btn-grant"); if (!b) return false; setTimeout(() => b.click(), 0); return true; })()',
    5_000).catch(() => false);
  let created = 'pending';
  for (let waited = 0; waited < 20_000 && created === 'pending'; waited += 250) {
    await sleep(250);
    created = await site('window.__create');
  }
  assert.equal(created, 'granted', `clicking Allow in the real prompt did not grant: ${created}`);
  console.log('PASS: clicking Allow in Harbor\'s own prompt still grants.');

  console.log('PASS: only Harbor\'s own pages reach its page-only handlers in Firefox.');
} catch (error) {
  console.error('FAIL:', error?.message || error);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close?.().catch(() => {});
  pageServer.close();
}
