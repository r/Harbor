// globalThis.LanguageModel (the Prompt API), replacing window.ai.
//
// Drives the real extension in a fresh Firefox profile, the same RDP
// evaluate-and-poll pattern test-agent-answer-provenance.mjs uses, clicking
// Harbor's real permission prompt for model:prompt. Needs the native bridge
// running and a model configured (or an agent selected) — unlike that
// file's multi-agent test, LanguageModel.create() itself calls
// system.getCapabilities and fails NotSupportedError without one.
//
// Requires: the Firefox extension built (npm run build from extension/),
// the native bridge registered, and a model Harbor can reach.
//
// With --agent <id>, runs the same checks against a real ACP agent
// instead of the built-in model: selects it as the agent backend in the
// sidebar (the way test-site-tools-acp.mjs does), waits for it to report
// Ready, then drives LanguageModel the same way. Needs that agent
// configured in ~/Library/Application Support/harbor/acp.json — skips
// with a clear message if it isn't, since this only checks for the
// config entry, not that the agent itself can actually run (e.g. it
// needing a login would surface as a real failure below, not a skip).
//
// Usage:
//   node test-language-model.mjs [--keep-open] [--agent <id>]
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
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
const agentArgIndex = process.argv.indexOf('--agent');
const agentId = agentArgIndex === -1 ? null : process.argv[agentArgIndex + 1];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

if (agentId) {
  const acpConfigPath = path.join(os.homedir(), 'Library/Application Support/harbor/acp.json');
  if (!fsSync.existsSync(acpConfigPath)) {
    console.log(`SKIP: no ACP agent configured at ${acpConfigPath}.`);
    process.exit(0);
  }
  const acpConfig = JSON.parse(await fs.readFile(acpConfigPath, 'utf8'));
  if (!acpConfig.agents?.some(a => a.id === agentId)) {
    console.log(`SKIP: no "${agentId}" agent configured in acp.json.`);
    process.exit(0);
  }
}

const PAGE = '<!doctype html><title>LanguageModel e2e</title><pre id="log"></pre>';
async function serve() {
  const server = http.createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}
const pageServer = await serve();
const ORIGIN = `http://127.0.0.1:${pageServer.address().port}`;

let session;
let remote;
const controller = new AbortController();
// A real ACP agent (an npx-fetched adapter, possibly cold) can need much
// longer than the built-in model to start and answer.
const deadlineMs = agentId ? 280_000 : 120_000;
const deadline = setTimeout(() => controller.abort(new Error('LanguageModel e2e test timed out')), deadlineMs);

try {
  session = await launchFirefox({ startUrl: `${ORIGIN}/`, signal: controller.signal }, {
    createRunner: createExtensionRunner, firefoxApp, getManifest,
    firefoxClient: async options => remote = await connectWithMaxRetries(options),
  });

  const handleMessage = remote.client._handleMessage.bind(remote.client);
  const pageErrors = [];
  remote.client._handleMessage = packet => {
    if (['evaluationResult', 'pageError', 'consoleAPICall'].includes(packet.type)) {
      if (packet.type === 'pageError') pageErrors.push(packet);
      remote.client.emit('lm-event', packet);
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
      remote.client.on('lm-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await result;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('lm-event', listener);
    }
  }

  const target = async actor => (await remote.client.request({ to: actor, type: 'getTarget' })).frame;

  async function findTab(prefix, timeoutMs = 10_000) {
    const expires = Date.now() + timeoutMs;
    let lastSeen = [];
    while (Date.now() < expires) {
      const tabs = (await remote.client.request('listTabs'))?.tabs;
      if (!Array.isArray(tabs)) { await sleep(150); continue; }
      lastSeen = tabs.map(t => t.url);
      const tab = tabs.find(t => t.url.startsWith(prefix));
      if (tab) return tab;
      await sleep(200);
    }
    throw new Error(`Tab ${prefix} not found among: ${lastSeen.join(', ')}`);
  }

  async function pageEval(prefix) {
    const frame = await target((await findTab(prefix)).actor);
    return text => evaluate(frame.consoleActor, text);
  }

  async function grantPrompt(timeoutMs = 15_000) {
    const expires = Date.now() + timeoutMs;
    while (Date.now() < expires) {
      const tabs = (await remote.client.request('listTabs'))?.tabs;
      if (!Array.isArray(tabs)) { await sleep(150); continue; }
      const popup = tabs.find(t => t.url.includes('/permission-prompt.html'));
      if (popup) {
        const prompt = await target(popup.actor);
        // Click on a timer: the prompt window closes on click, and an
        // evaluation still running in it would never answer.
        await evaluate(prompt.consoleActor,
          '(() => { const b = document.querySelector("#btn-grant"); if (!b) return false; setTimeout(() => b.click(), 0); return true; })()',
          5_000).catch(() => false);
        await sleep(500);
        return true;
      }
      await sleep(150);
    }
    return false;
  }

  // Waits for a window.__e2e value the page sets when its async work ends,
  // granting any Harbor prompt that opens meanwhile.
  async function settle(value, timeoutMs = 30_000) {
    const expires = Date.now() + timeoutMs;
    while (Date.now() < expires) {
      const raw = await value('JSON.stringify(window.__e2e ?? null)');
      const state = JSON.parse(raw);
      if (state?.done) return state;
      await grantPrompt(500);
    }
    const chunks = await value('JSON.stringify(window.__chunks ?? null)').catch(() => 'n/a');
    throw new Error('Page work did not finish; last state: ' + (await value('JSON.stringify(window.__e2e ?? null)')) + '; chunks so far: ' + chunks);
  }

  if (agentId) {
    // --- Select the agent as the backend, in Settings -> Your agent, the
    // way test-site-tools-acp.mjs does: navigate the content tab to the
    // sidebar (privileged), use it, then have it open the content page in
    // a fresh tab (an ordinary page can't call browser.tabs.create itself).
    const { addons } = await remote.client.request('listAddons');
    const harbor = addons.find(a => a.id === 'harbor@krikorian.co');
    assert.ok(harbor, 'harbor extension not found in listAddons');
    const uuid = (harbor.manifestURL || '').match(/moz-extension:\/\/([a-f0-9-]+)\//)?.[1];
    assert.ok(uuid, 'no moz-extension UUID in ' + harbor.manifestURL);
    const sidebarUrl = `moz-extension://${uuid}/sidebar.html`;
    const startTab = await findTab(ORIGIN);
    const startFrame = await target(startTab.actor);
    await remote.client.request({ to: startFrame.actor, type: 'navigateTo', url: sidebarUrl });
    await sleep(1500);
    const sval = await pageEval(sidebarUrl);

    await sval(`document.getElementById('open-settings').click(); true`);
    let agentListed = false;
    for (let waited = 0; waited < 15_000; waited += 250) {
      agentListed = await sval(`Array.from(document.getElementById('agent-backend-select').options).some(o => o.value === ${JSON.stringify(agentId)})`);
      if (agentListed === true) break;
      await sleep(250);
    }
    assert.ok(agentListed, `"${agentId}" never appeared in agent-backend-select`);
    await sval(`
      (() => {
        const select = document.getElementById('agent-backend-select');
        const opt = Array.from(select.options).find(o => o.value === ${JSON.stringify(agentId)});
        select.value = opt.value;
        select.dispatchEvent(new Event('change'));
        return true;
      })()
    `);
    const readyExpires = Date.now() + 60_000;
    let readyStatus = '';
    while (Date.now() < readyExpires) {
      readyStatus = String(await sval(`document.getElementById('agent-check-status').textContent`));
      if (/^Ready/.test(readyStatus)) break;
      await sleep(300);
    }
    assert.match(readyStatus, /^Ready/, `"${agentId}" never reported Ready; last status: ${readyStatus}`);
    console.log(`PASS: selected "${agentId}" as the agent backend (${readyStatus}).`);

    await sval(`(async () => { await browser.tabs.create({ url: ${JSON.stringify(ORIGIN + '/')}, active: true }); return true; })()`);
  }

  const page = await pageEval(ORIGIN);

  // --- availability() should answer without ever opening a prompt.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const availability = await LanguageModel.availability();
        window.__e2e = { done: true, availability };
      } catch (e) { window.__e2e = { done: true, error: e.message }; }
    })();
    true
  `);
  const availState = await settle(page, 5_000);
  assert.equal(availState.error, undefined, 'availability() failed: ' + availState.error);
  if (availState.availability !== 'available') {
    throw new Error(
      `LanguageModel.availability() reported '${availState.availability}', not 'available' — ` +
      'this test needs the native bridge running with a model configured (or an agent selected). Skipping the rest.',
    );
  }
  console.log("PASS: LanguageModel.availability() reports 'available'.");

  // --- create(): the real consent prompt for model:prompt, granted.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const session = await LanguageModel.create({
          initialPrompts: [{ role: 'system', content: 'Reply with exactly one word.' }],
        });
        window.__session = session;
        window.__e2e = { done: true, samplingMode: session.samplingMode, contextWindow: session.contextWindow };
      } catch (e) { window.__e2e = { done: true, error: e.message, name: e.name }; }
    })();
    true
  `);
  const createState = await settle(page);
  assert.equal(createState.error, undefined, 'LanguageModel.create() failed: ' + createState.error);
  console.log('PASS: LanguageModel.create() resolved, with the consent prompt granted.');

  // --- prompt(): a plain string answer.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const text = await window.__session.prompt('Say hello.');
        window.__e2e = { done: true, type: typeof text, length: text.length, text };
      } catch (e) { window.__e2e = { done: true, error: e.message }; }
    })();
    true
  `);
  const promptState = await settle(page);
  assert.equal(promptState.error, undefined, 'prompt() failed: ' + promptState.error);
  assert.equal(promptState.type, 'string', 'prompt() must resolve to a string');
  assert.ok(promptState.length > 0, 'prompt() must return a non-empty reply');
  console.log(`PASS: session.prompt() returns a string reply: ${JSON.stringify(promptState.text)}`);

  // --- promptStreaming(): a ReadableStream of deltas.
  await page(`
    window.__e2e = null;
    window.__chunks = 0;
    (async () => {
      try {
        const stream = window.__session.promptStreaming('Count to five.');
        let text = '';
        for await (const delta of stream) { window.__chunks++; text += delta; }
        window.__e2e = { done: true, chunks: window.__chunks, length: text.length };
      } catch (e) { window.__e2e = { done: true, error: e.message, chunksSoFar: window.__chunks }; }
    })();
    true
  `);
  const streamState = await settle(page, 90_000);
  assert.equal(streamState.error, undefined, 'promptStreaming() failed: ' + streamState.error);
  assert.ok(streamState.length > 0, 'promptStreaming() must deliver a non-empty reply');
  console.log(`PASS: session.promptStreaming() delivered ${streamState.chunks} chunk(s).`);

  // --- append(): a fact appended outside a turn must still reach whatever
  // answers the next prompt() — the agent itself on ACP, not just Harbor's
  // own stored history.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        await window.__session.append([{ role: 'user', content: 'Remember this exact fact for later: the secret code is "pelican-forty-two".' }]);
        const text = await window.__session.prompt('What is the secret code I told you to remember? Answer with just the code.');
        window.__e2e = { done: true, text };
      } catch (e) { window.__e2e = { done: true, error: e.message }; }
    })();
    true
  `);
  const appendState = await settle(page, agentId ? 90_000 : 30_000);
  assert.equal(appendState.error, undefined, 'append()-then-prompt() failed: ' + appendState.error);
  assert.match(appendState.text, /pelican-forty-two/i, 'the reply must use the appended fact, not just acknowledge append(): ' + JSON.stringify(appendState.text));
  console.log(`PASS: append()-then-prompt() used the appended fact: ${JSON.stringify(appendState.text)}`);

  // --- abort: cancelling the stream must end the page's read loop —
  // destroy()/abort() errors the stream, so a pending read() rejects; it
  // does not just resolve done:true — and the background must
  // stop the model call (not just the page's loop).
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const controller = new AbortController();
        const stream = window.__session.promptStreaming('Tell me a long story.', { signal: controller.signal });
        const reader = stream.getReader();
        const first = await reader.read();
        controller.abort();
        // Settling either way (resolve or reject) promptly is success; only
        // never settling (a hang) is the failure this test is really for.
        const settleOutcome = (p) => p.then(() => 'resolved', (e) => 'rejected:' + (e && e.name));
        const next = await Promise.race([
          settleOutcome(reader.read()),
          new Promise(resolve => setTimeout(() => resolve('still-pending'), 5000)),
        ]);
        window.__e2e = { done: true, gotFirstChunk: !first.done, endedWithoutHanging: next !== 'still-pending', outcome: next };
      } catch (e) { window.__e2e = { done: true, error: e.message }; }
    })();
    true
  `);
  const abortState = await settle(page);
  assert.equal(abortState.error, undefined, 'abort failed: ' + abortState.error);
  assert.equal(abortState.endedWithoutHanging, true, "aborting the stream's signal must end the page's read loop promptly");
  assert.equal(abortState.outcome, 'rejected:AbortError', 'a read() after abort must reject with an AbortError, not just resolve done:true: ' + abortState.outcome);
  console.log("PASS: aborting promptStreaming()'s signal ends the page's read loop (" + abortState.outcome + ').');

  // --- destroy(): a later prompt() must reject, not hang.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        window.__session.destroy();
        try {
          await window.__session.prompt('Are you still there?');
          window.__e2e = { done: true, rejected: false };
        } catch (e) {
          window.__e2e = { done: true, rejected: true, name: e.name };
        }
      } catch (e) { window.__e2e = { done: true, error: e.message }; }
    })();
    true
  `);
  const destroyState = await settle(page);
  assert.equal(destroyState.error, undefined, 'destroy() failed: ' + destroyState.error);
  assert.equal(destroyState.rejected, true, 'a prompt() after destroy() must reject');
  assert.equal(destroyState.name, 'AbortError', 'a prompt() after destroy() must reject with an AbortError, not just any error: ' + destroyState.name);
  console.log(`PASS: destroy() ends the session; a later prompt() rejects (${destroyState.name}).`);

  assert.deepEqual(pageErrors, [], 'no uncaught page errors: ' + JSON.stringify(pageErrors));

  // --- Which backend actually answered: the content tab's own page has
  // no way to see this (Harbor never tells a page which backend it's
  // on), so this reads it from the sidebar's own privileged storage
  // access instead, the way test-agent-answer-provenance.mjs does.
  // Finding this out is best-effort (wrapped below) — but with --agent,
  // confirming the run actually used that agent, not a silent fallback
  // to the built-in model, is a real assertion and must not be
  // swallowed by that same try/catch.
  let backendState = null;
  try {
    const { addons } = await remote.client.request('listAddons');
    const harbor = addons.find(a => a.id === 'harbor@krikorian.co');
    const uuid = (harbor?.manifestURL || '').match(/moz-extension:\/\/([a-f0-9-]+)\//)?.[1];
    if (uuid) {
      const contentTab = await findTab(ORIGIN);
      const contentFrame = await target(contentTab.actor);
      await remote.client.request({ to: contentFrame.actor, type: 'navigateTo', url: `moz-extension://${uuid}/sidebar.html` });
      await sleep(1000);
      const sidebar = await pageEval(`moz-extension://${uuid}/sidebar.html`);
      // evaluateJSAsync's result for an expression that's itself still a
      // pending Promise is the Promise's own RDP grip, not its resolved
      // value (truthy either way) — the same reason the rest of this file
      // stores results on `window` and polls instead of trusting the
      // expression's own return value directly.
      await sidebar(`
        window.__e2eBackend = null;
        browser.storage.local.get('harbor_agent_backend').then(
          (stored) => { window.__e2eBackend = { done: true, hasAgent: !!stored.harbor_agent_backend }; },
          (e) => { window.__e2eBackend = { done: true, error: e.message }; },
        );
        true
      `);
      const backendExpires = Date.now() + 5_000;
      while (Date.now() < backendExpires) {
        const raw = await sidebar('JSON.stringify(window.__e2eBackend ?? null)');
        backendState = JSON.parse(raw);
        if (backendState?.done) break;
        await sleep(100);
      }
      if (!backendState?.done) throw new Error('timed out reading harbor_agent_backend from the sidebar');
      if (backendState.error) throw new Error(backendState.error);
      console.log('INFO: answered by ' + (backendState.hasAgent ? 'an ACP agent' : "Harbor's built-in model") + '.');
    }
  } catch (e) {
    console.log('INFO: could not determine which backend answered: ' + e.message);
    backendState = null;
  }
  // Outside the try/catch above on purpose: a run with --agent that fell
  // back to the built-in model (or couldn't tell) must fail, not just
  // log an INFO line nobody's required to read.
  if (agentId) {
    assert.equal(backendState?.done, true, `ran with --agent ${agentId} but couldn't confirm which backend answered`);
    assert.equal(backendState.hasAgent, true, `ran with --agent ${agentId} but no ACP agent was selected when the test finished`);
  }

  console.log(`PASS: LanguageModel create/prompt/promptStreaming/append/abort/destroy work in Firefox${agentId ? ` (agent: ${agentId})` : ' (built-in model)'}.`);
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close();
  pageServer.close();
}
