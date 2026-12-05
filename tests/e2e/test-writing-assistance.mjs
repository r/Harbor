// globalThis.Summarizer / Writer / Rewriter / Proofreader / Translator /
// LanguageDetector.
//
// Drives the real extension in a fresh Firefox profile with an RDP
// evaluate-and-poll pattern, clicking Harbor's real permission prompt for
// model:prompt. Needs the native bridge running and a model configured
// (or an agent selected): create() itself calls system.getCapabilities and
// reports 'unavailable' without one.
//
// Requires: the Firefox extension built (npm run build from extension/),
// the native bridge registered, and a model Harbor can reach.
//
// With --agent <id>, runs the same checks against a real ACP agent
// instead of the built-in model, the way test-language-model.mjs does.
//
// Usage:
//   node test-writing-assistance.mjs [--keep-open] [--agent <id>]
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

const PAGE = '<!doctype html><title>Writing assistance e2e</title><pre id="log"></pre>';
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
const deadline = setTimeout(() => controller.abort(new Error('writing-assistance e2e test timed out')), deadlineMs);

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
      remote.client.emit('wa-event', packet);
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
      remote.client.on('wa-event', listener);
      timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
    });
    try {
      await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
      return await result;
    } finally {
      clearTimeout(timer);
      remote.client.removeListener('wa-event', listener);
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
    throw new Error('Page work did not finish; last state: ' + (await value('JSON.stringify(window.__e2e ?? null)')));
  }

  if (agentId) {
    // --- Select the agent as the backend, in Settings -> Your agent, the
    // way test-language-model.mjs / test-site-tools-acp.mjs do.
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

  // --- availability() for all six should answer without ever opening a
  // prompt. Right after Firefox starts, the native bridge may not have
  // connected yet, and availability() honestly reports "unavailable" until
  // it has; with no agent selected nothing else makes Harbor ready. So ask
  // again for a few seconds before concluding there's no model. Translator
  // is asked about a non-identity pair here (en->fr), not an identity arc —
  // an identity arc would report "available" even before the bridge is
  // ready, which wouldn't prove anything about real readiness.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const ask = async () => ({
          summarizer: await Summarizer.availability(),
          writer: await Writer.availability(),
          rewriter: await Rewriter.availability(),
          proofreader: await Proofreader.availability(),
          translator: await Translator.availability({ sourceLanguage: 'en', targetLanguage: 'fr' }),
          languageDetector: await LanguageDetector.availability(),
        });
        let results = await ask();
        for (let i = 0; i < 15 && Object.values(results).some((r) => r !== 'available'); i++) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          results = await ask();
        }
        window.__e2e = { done: true, results };
      } catch (e) { window.__e2e = { done: true, error: e.message }; }
    })();
    true
  `);
  const availState = await settle(page, 30_000);
  assert.equal(availState.error, undefined, 'availability() failed: ' + availState.error);
  for (const [api, result] of Object.entries(availState.results)) {
    if (result !== 'available') {
      throw new Error(
        `${api}.availability() reported '${result}', not 'available' — ` +
        'this test needs the native bridge running with a model configured (or an agent selected). Skipping the rest.',
      );
    }
  }
  console.log("PASS: Summarizer/Writer/Rewriter/Proofreader/Translator/LanguageDetector.availability() all report 'available'.");

  // --- Summarizer: create() + summarize() with a real model answer.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const summarizer = await Summarizer.create({ type: 'tldr', length: 'short' });
        const input = 'The city council voted 7-2 on Tuesday to approve a new downtown bike lane network. ' +
          'Construction will begin in the spring and is expected to take eighteen months, with the first phase ' +
          'connecting the train station to the main shopping district. Supporters say it will cut traffic and ' +
          'improve safety, while some business owners worry about losing street parking during construction.';
        const summary = await summarizer.summarize(input);
        summarizer.destroy();
        window.__e2e = { done: true, type: typeof summary, length: summary.length, summary };
      } catch (e) { window.__e2e = { done: true, error: e.message, name: e.name }; }
    })();
    true
  `);
  const summarizerState = await settle(page, agentId ? 90_000 : 60_000);
  assert.equal(summarizerState.error, undefined, 'Summarizer failed: ' + summarizerState.error);
  assert.equal(summarizerState.type, 'string', 'summarize() must resolve to a string');
  assert.ok(summarizerState.length > 0, 'summarize() must return a non-empty reply');
  console.log(`PASS: Summarizer.summarize() returned a real summary: ${JSON.stringify(summarizerState.summary)}`);

  // --- Writer: create() + write() with a real model answer.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const writer = await Writer.create({ tone: 'formal', length: 'short' });
        const text = await writer.write('A short note thanking a colleague for covering a shift.');
        writer.destroy();
        window.__e2e = { done: true, type: typeof text, length: text.length, text };
      } catch (e) { window.__e2e = { done: true, error: e.message, name: e.name }; }
    })();
    true
  `);
  const writerState = await settle(page, agentId ? 90_000 : 60_000);
  assert.equal(writerState.error, undefined, 'Writer failed: ' + writerState.error);
  assert.equal(writerState.type, 'string', 'write() must resolve to a string');
  assert.ok(writerState.length > 0, 'write() must return a non-empty reply');
  console.log(`PASS: Writer.write() returned real text: ${JSON.stringify(writerState.text)}`);

  // --- Rewriter: create() + rewriteStreaming() — exercises the streaming
  // call for one of the three that have it.
  await page(`
    window.__e2e = null;
    window.__chunks = 0;
    (async () => {
      try {
        const rewriter = await Rewriter.create({ tone: 'more-casual' });
        const stream = rewriter.rewriteStreaming('We regret to inform you that your request has been declined.');
        let text = '';
        for await (const delta of stream) { window.__chunks++; text += delta; }
        rewriter.destroy();
        window.__e2e = { done: true, chunks: window.__chunks, length: text.length, text };
      } catch (e) { window.__e2e = { done: true, error: e.message, chunksSoFar: window.__chunks }; }
    })();
    true
  `);
  const rewriterState = await settle(page, agentId ? 90_000 : 60_000);
  assert.equal(rewriterState.error, undefined, 'Rewriter failed: ' + rewriterState.error);
  assert.ok(rewriterState.length > 0, 'rewriteStreaming() must deliver a non-empty reply');
  console.log(`PASS: Rewriter.rewriteStreaming() delivered ${rewriterState.chunks} chunk(s): ${JSON.stringify(rewriterState.text)}`);

  // --- Proofreader: create() + proofread() with a real model answer, and
  // a real diff-derived corrections array.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const proofreader = await Proofreader.create();
        const result = await proofreader.proofread('I seen the dog yesterday and it was happyer than usual.');
        proofreader.destroy();
        window.__e2e = {
          done: true,
          type: typeof result.correctedInput,
          correctedInput: result.correctedInput,
          corrections: result.corrections,
        };
      } catch (e) { window.__e2e = { done: true, error: e.message, name: e.name }; }
    })();
    true
  `);
  const proofreaderState = await settle(page, agentId ? 90_000 : 60_000);
  assert.equal(proofreaderState.error, undefined, 'Proofreader failed: ' + proofreaderState.error);
  assert.equal(proofreaderState.type, 'string', 'proofread() must resolve correctedInput as a string');
  assert.ok(proofreaderState.correctedInput.length > 0, 'proofread() must return a non-empty correctedInput');
  assert.ok(Array.isArray(proofreaderState.corrections), 'proofread() must return a corrections array');
  console.log(`PASS: Proofreader.proofread() returned: ${JSON.stringify(proofreaderState.correctedInput)}, with ${proofreaderState.corrections.length} correction(s): ${JSON.stringify(proofreaderState.corrections)}`);

  // --- Proofreader with includeCorrectionTypes: unsupported, must not
  // silently succeed.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const availability = await Proofreader.availability({ includeCorrectionTypes: true });
        let createRejected = false;
        let createErrorName = null;
        try {
          await Proofreader.create({ includeCorrectionTypes: true });
        } catch (e) { createRejected = true; createErrorName = e.name; }
        window.__e2e = { done: true, availability, createRejected, createErrorName };
      } catch (e) { window.__e2e = { done: true, error: e.message }; }
    })();
    true
  `);
  const unsupportedState = await settle(page, 10_000);
  assert.equal(unsupportedState.error, undefined, 'Proofreader unsupported-options check failed: ' + unsupportedState.error);
  assert.equal(unsupportedState.availability, 'unavailable', "Proofreader.availability({includeCorrectionTypes:true}) must report 'unavailable'");
  assert.equal(unsupportedState.createRejected, true, 'Proofreader.create({includeCorrectionTypes:true}) must reject');
  assert.equal(unsupportedState.createErrorName, 'NotSupportedError', 'the rejection must be NotSupportedError: ' + unsupportedState.createErrorName);
  console.log('PASS: Proofreader correctly refuses includeCorrectionTypes (NotSupportedError).');

  // --- Translator: create() + translate() with a real model answer,
  // en -> fr.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const translator = await Translator.create({ sourceLanguage: 'en', targetLanguage: 'fr' });
        const french = await translator.translate('Where is the train station?');
        translator.destroy();
        window.__e2e = { done: true, type: typeof french, length: french.length, french };
      } catch (e) { window.__e2e = { done: true, error: e.message, name: e.name }; }
    })();
    true
  `);
  const translatorState = await settle(page, agentId ? 90_000 : 60_000);
  assert.equal(translatorState.error, undefined, 'Translator failed: ' + translatorState.error);
  assert.equal(translatorState.type, 'string', 'translate() must resolve to a string');
  assert.ok(translatorState.length > 0, 'translate() must return a non-empty reply');
  console.log(`PASS: Translator.translate() returned a real translation: ${JSON.stringify(translatorState.french)}`);

  // --- Translator: an identity arc (en-US -> en-GB) must return the input
  // unchanged, with no model call — proven here by it answering instantly,
  // even before this test knows whether a model/agent is configured at all.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const availability = await Translator.availability({ sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
        const translator = await Translator.create({ sourceLanguage: 'en-US', targetLanguage: 'en-GB' });
        const identity = await translator.translate('Check the colour of the tyres.');
        translator.destroy();
        window.__e2e = { done: true, availability, identity };
      } catch (e) { window.__e2e = { done: true, error: e.message, name: e.name }; }
    })();
    true
  `);
  const identityState = await settle(page, 15_000);
  assert.equal(identityState.error, undefined, 'Translator identity-arc check failed: ' + identityState.error);
  assert.equal(identityState.availability, 'available', 'an identity arc must report "available"');
  assert.equal(identityState.identity, 'Check the colour of the tyres.', 'an identity-arc translate() must return the input unchanged');
  console.log('PASS: Translator identity arc (en-US -> en-GB) returns the input unchanged.');

  // --- LanguageDetector: create() + detect() with a real model answer —
  // a French sentence should rank "fr" first.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const detector = await LanguageDetector.create();
        const results = await detector.detect("Bonjour, comment allez-vous aujourd'hui ?");
        detector.destroy();
        window.__e2e = { done: true, isArray: Array.isArray(results), results };
      } catch (e) { window.__e2e = { done: true, error: e.message, name: e.name }; }
    })();
    true
  `);
  const detectorState = await settle(page, agentId ? 90_000 : 60_000);
  assert.equal(detectorState.error, undefined, 'LanguageDetector failed: ' + detectorState.error);
  assert.ok(detectorState.isArray, 'detect() must resolve to an array');
  assert.ok(detectorState.results.length > 0, 'detect() must return at least one result');
  assert.equal(detectorState.results[0].detectedLanguage, 'fr', `a French sentence should rank "fr" first, got: ${JSON.stringify(detectorState.results)}`);
  console.log(`PASS: LanguageDetector.detect() ranked "fr" first: ${JSON.stringify(detectorState.results)}`);

  // --- destroy(): a later call must reject, not hang.
  await page(`
    window.__e2e = null;
    (async () => {
      try {
        const summarizer = await Summarizer.create();
        summarizer.destroy();
        try {
          await summarizer.summarize('Are you still there?');
          window.__e2e = { done: true, rejected: false };
        } catch (e) {
          window.__e2e = { done: true, rejected: true, name: e.name };
        }
      } catch (e) { window.__e2e = { done: true, error: e.message }; }
    })();
    true
  `);
  const destroyState = await settle(page, 30_000);
  assert.equal(destroyState.error, undefined, 'destroy() check failed: ' + destroyState.error);
  assert.equal(destroyState.rejected, true, 'a summarize() after destroy() must reject');
  assert.equal(destroyState.name, 'AbortError', 'a summarize() after destroy() must reject with an AbortError: ' + destroyState.name);
  console.log(`PASS: destroy() ends the instance; a later call rejects (${destroyState.name}).`);

  assert.deepEqual(pageErrors, [], 'no uncaught page errors: ' + JSON.stringify(pageErrors));

  console.log(`PASS: Summarizer/Writer/Rewriter/Proofreader/Translator/LanguageDetector work in Firefox${agentId ? ` (agent: ${agentId})` : ' (built-in model)'}.`);
} finally {
  clearTimeout(deadline);
  if (!keepOpen) await session?.close();
  pageServer.close();
}
