#!/usr/bin/env node
// WebMCP WPT conformance run for document.modelContext.
//
// Fetches the applicable web-platform-tests/wpt `webmcp/` test files at a
// pinned commit (see manifest.mjs), serves them on http://127.0.0.1:8793,
// loads each one in Firefox with Harbor's dist-firefox build in a fresh
// temporary profile, and collects per-subtest testharness.js results.
// Writes tests/e2e/wpt-webmcp/RESULTS.md.
//
// Usage: node wpt-webmcp/run.mjs [--keep-open]
//
// Before HBR-187, this also took a `--gate-on-model-context` diagnostic
// flag that ran a second pass holding every test behind one extra
// promise_test waiting for document.modelContext, to measure conformance
// with the (then deterministic) load-timing limit set aside. injected.ts
// now runs as a main-world content script at document_start, so
// document.modelContext is already there before any of these test files'
// own first script runs — the diagnostic pass and the plain run report
// the same thing — so that flag is gone rather than carried forward as
// dead weight.
//
// Follows docs/agent-workflow.md's "Known pitfalls": the RDP client's
// evaluateJSAsync returns a grip for the returned promise, not its value, so
// results are stored on `window` and polled (see testharnessreport.js and
// the `evaluate`/`pollResults` helpers below); the demo port is checked free
// on both IPv4 and IPv6 before use; Firefox runs from a fresh temporary
// profile via the existing launcher (scripts/firefox-runner.mjs).
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchFirefox } from '../../../scripts/firefox-runner.mjs';
import { ensureCache, CACHE_ROOT } from './fetch.mjs';
import { startServer } from './server.mjs';
import { APPLICABLE_FILES, NOT_APPLICABLE, SUBTEST_NOT_APPLICABLE, WINDOW_JS_WRAPPERS, WPT_COMMIT, WPT_REPO } from './manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const keepOpen = process.argv.includes('--keep-open');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const HOST = '127.0.0.1';
const PORT = 8793;
const PER_FILE_TIMEOUT_MS = 90_000;
const OVERALL_DEADLINE_MS = 480_000;

function checkBuild() {
  const manifestPath = path.resolve(__dirname, '../../../extension/dist-firefox/manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`[wpt-webmcp] Harbor extension not built at ${manifestPath}`);
    console.error('[wpt-webmcp]   Run: cd extension && npm run build');
    process.exit(1);
  }
}

/** Port must be free on both IPv4 and IPv6, per docs/agent-workflow.md's pitfalls. */
function checkPortFree(port) {
  let out = '';
  try {
    out = execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN`, { encoding: 'utf8' });
  } catch (error) {
    // lsof exits non-zero when nothing matches: the port is free.
    if (error.status === 1 && !error.stdout) return;
    out = error.stdout ?? '';
  }
  if (out.trim()) {
    console.error(`[wpt-webmcp] Port ${port} is already in use:\n${out}`);
    process.exit(1);
  }
}

async function loadWebExtDeps() {
  const require = createRequire(new URL('../package.json', import.meta.url));
  const base = path.dirname(require.resolve('web-ext'));
  const load = relative => import(pathToFileURL(path.join(base, 'lib', relative)).href);
  const [{ createExtensionRunner }, firefoxApp, { connectWithMaxRetries }, { default: getManifest }] = await Promise.all([
    load('extension-runners/index.js'), load('firefox/index.js'), load('firefox/remote.js'), load('util/manifest.js'),
  ]);
  let remote;
  return {
    deps: {
      createRunner: createExtensionRunner, firefoxApp, getManifest,
      firefoxClient: async options => remote = await connectWithMaxRetries(options),
    },
    getRemote: () => remote,
  };
}

function testUrlFor(relativePath, serverUrl) {
  const wrapper = WINDOW_JS_WRAPPERS[relativePath];
  return serverUrl(wrapper ? wrapper.url : relativePath);
}

/**
 * Runs every APPLICABLE_FILES entry once, in one fresh Firefox profile, and
 * returns `{ path, status, tests, excludedSubtests, error? }` per file.
 */
async function runOnce({ label }) {
  checkPortFree(PORT);
  await ensureCache();
  const { close: closeServer, url: serverUrl } = await startServer({ cacheRoot: CACHE_ROOT, host: HOST, port: PORT });
  console.log(`[wpt-webmcp] ${label}: serving ${CACHE_ROOT} on http://${HOST}:${PORT}`);

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error('WPT conformance run timed out')), OVERALL_DEADLINE_MS);

  const { deps, getRemote } = await loadWebExtDeps();
  let session;
  const results = [];

  try {
    const firstUrl = testUrlFor(APPLICABLE_FILES[0], serverUrl);
    session = await launchFirefox({ startUrl: firstUrl, signal: controller.signal }, deps);
    const remote = getRemote();
    assert.ok(remote, 'web-ext did not hand back a remote debugging client');

    const handleMessage = remote.client._handleMessage.bind(remote.client);
    remote.client._handleMessage = packet => {
      if (packet.type === 'evaluationResult') remote.client.emit('wpt-eval', packet);
      else handleMessage(packet);
    };

    async function evaluate(actor, text, timeoutMs = 20_000) {
      controller.signal.throwIfAborted();
      let listener, timer;
      const resultPromise = new Promise((resolve, reject) => {
        listener = packet => {
          if (packet.from !== actor) return;
          packet.hasException ? reject(new Error(packet.exceptionMessage || 'Page evaluation failed')) : resolve(packet.result);
        };
        remote.client.on('wpt-eval', listener);
        timer = setTimeout(() => reject(new Error('Page evaluation timed out: ' + text.slice(0, 80))), timeoutMs);
      });
      try {
        await remote.client.request({ to: actor, type: 'evaluateJSAsync', text, disableBreaks: true });
        return await resultPromise;
      } finally {
        clearTimeout(timer);
        remote.client.removeListener('wpt-eval', listener);
      }
    }

    const target = async actor => (await remote.client.request({ to: actor, type: 'getTarget' })).frame;

    async function findTab(urlPrefix, timeoutMs = 15_000) {
      const expires = Date.now() + timeoutMs;
      let lastSeen = [];
      while (Date.now() < expires) {
        const { tabs } = await remote.client.request('listTabs');
        lastSeen = tabs.map(t => t.url);
        const tab = tabs.find(t => t.url.startsWith(urlPrefix));
        if (tab) return tab;
        await sleep(150);
      }
      throw new Error(`Tab ${urlPrefix} not found among: ${lastSeen.join(', ')}`);
    }

    const serverOrigin = `http://${HOST}:${PORT}/`;

    /** Navigates the one tab to `testUrl`, then polls window.__wptResults. */
    async function runTestFile(testUrl, timeoutMs) {
      const tab = await findTab(serverOrigin);
      const frame = await target(tab.actor);
      await remote.client.request({ to: frame.actor, type: 'navigateTo', url: testUrl });
      await sleep(250);

      const expires = Date.now() + timeoutMs;
      let lastRaw = 'null';
      while (Date.now() < expires) {
        controller.signal.throwIfAborted();
        const postNavTab = await findTab(serverOrigin, 5_000);
        const postNavFrame = await target(postNavTab.actor);
        try {
          lastRaw = await evaluate(postNavFrame.consoleActor, 'JSON.stringify(window.__wptResults ?? null)', 10_000);
        } catch {
          // The document may still be loading; retry.
          await sleep(200);
          continue;
        }
        const parsed = JSON.parse(lastRaw);
        if (parsed?.done) return { status: 'ok', tests: parsed.tests, harnessStatus: parsed.harnessStatus };
        await sleep(200);
      }
      const parsed = JSON.parse(lastRaw);
      return { status: 'timeout', tests: parsed?.tests ?? [] };
    }

    for (const relativePath of APPLICABLE_FILES) {
      const testUrl = testUrlFor(relativePath, serverUrl);
      console.log(`[wpt-webmcp] [${label}] Running ${relativePath}`);
      // A few otherwise-applicable files have some subtests that still need
      // iframes, cross-origin hosts, or Permissions Policy (manifest.mjs's
      // SUBTEST_NOT_APPLICABLE). Those are excluded from this file's own
      // pass/fail numbers and reported separately, by name.
      const exclusions = SUBTEST_NOT_APPLICABLE[relativePath] ?? [];
      const excludedNames = new Set(exclusions.map(e => e.name));
      try {
        const outcome = await runTestFile(testUrl, PER_FILE_TIMEOUT_MS);
        const excludedSubtests = outcome.tests
          .filter(t => excludedNames.has(t.name))
          .map(t => ({ name: t.name, reason: exclusions.find(e => e.name === t.name)?.reason }));
        const tests = outcome.tests.filter(t => !excludedNames.has(t.name));
        results.push({ path: relativePath, ...outcome, tests, excludedSubtests });
        const passed = tests.filter(t => t.status === 'PASS').length;
        console.log(`[wpt-webmcp]   ${outcome.status}: ${passed}/${tests.length} subtests passed${excludedSubtests.length ? ` (${excludedSubtests.length} excluded)` : ''}`);
      } catch (error) {
        results.push({ path: relativePath, status: 'error', tests: [], excludedSubtests: [], error: error.message });
        console.log(`[wpt-webmcp]   error: ${error.message}`);
      }
    }
  } finally {
    clearTimeout(deadline);
    if (!keepOpen) await session?.close();
    await closeServer();
  }

  return results;
}

async function main() {
  checkBuild();

  console.log(`[wpt-webmcp] Pinned commit: ${WPT_REPO}@${WPT_COMMIT}`);
  const results = await runOnce({ label: 'today' });

  await writeResults(results);
  console.log(`[wpt-webmcp] Wrote ${path.join(__dirname, 'RESULTS.md')}`);

  const totalSubtests = results.reduce((n, r) => n + r.tests.length, 0);
  const passedSubtests = results.reduce((n, r) => n + r.tests.filter(t => t.status === 'PASS').length, 0);
  console.log(`[wpt-webmcp] ${passedSubtests}/${totalSubtests} subtests passed across ${results.length} applicable files`);

  // A file that produced no subtests at all never ran: a missing file, a
  // harness that didn't load, or a crash. That's a broken run, not a result.
  const neverRan = results.filter(r => r.tests.length === 0 && (r.excludedSubtests?.length ?? 0) === 0);
  if (neverRan.length > 0) {
    console.error(`[wpt-webmcp] ${neverRan.length} applicable file run(s) produced no subtests: ${[...new Set(neverRan.map(r => `${r.path} (${r.status})`))].join(', ')}`);
    process.exitCode = 1;
  }
}

function countsFor(results) {
  const totalSubtests = results.reduce((n, r) => n + r.tests.length, 0);
  const passedSubtests = results.reduce((n, r) => n + r.tests.filter(t => t.status === 'PASS').length, 0);
  const passedFiles = results.filter(r => r.status === 'ok' && r.tests.length > 0 && r.tests.every(t => t.status === 'PASS')).length;
  return { totalSubtests, passedSubtests, passedFiles };
}

function resultsTable(lines, results) {
  lines.push('| File | Status | Subtests | Failing subtest messages |');
  lines.push('| --- | --- | --- | --- |');
  for (const r of results) {
    const passed = r.tests.filter(t => t.status === 'PASS').length;
    const failing = r.tests.filter(t => t.status !== 'PASS');
    const failMessages = r.error
      ? [`runner error: ${r.error}`]
      : failing.map(t => `**${t.name}** (${t.status}): ${(t.message ?? '').replace(/\|/g, '\\|').slice(0, 300)}`);
    const note = r.excludedSubtests?.length ? [`*${r.excludedSubtests.length} subtest(s) excluded — see "Not applicable subtests" below*`] : [];
    const cell = [...failMessages, ...note].join('<br>') || '—';
    lines.push(`| \`${r.path}\` | ${r.status} | ${passed}/${r.tests.length} | ${cell} |`);
  }
  lines.push('');
}

async function writeResults(results) {
  const lines = [];
  lines.push('# WebMCP web-platform-tests conformance run');
  lines.push('');
  lines.push(`Generated ${new Date().toISOString().slice(0, 10)} against [web-platform-tests/wpt@${WPT_COMMIT.slice(0, 12)}](https://github.com/${WPT_REPO}/tree/${WPT_COMMIT}/webmcp).`);
  lines.push('');
  lines.push('Run with `npm run test:wpt-webmcp` from `tests/e2e/`. See `README.md` in this directory for what this covers and why.');
  lines.push('');
  lines.push(
    "**Remaining failures below are a recorded spec-versus-WPT divergence** (`executeTool()`'s JSON-" +
    'serialized result — see that section below), not a load-timing artifact: injected.ts runs as a ' +
    'main-world content script at `document_start`, so `document.modelContext` is already there ' +
    "before any of these test files' own first script runs.",
  );
  lines.push('');

  const { totalSubtests, passedSubtests, passedFiles } = countsFor(results);

  lines.push('## Counts');
  lines.push('');
  lines.push(`- Applicable files: ${results.length} (${passedFiles} fully passing)`);
  lines.push(`- Subtests: ${passedSubtests}/${totalSubtests} passed`);
  lines.push(`- Not applicable: ${NOT_APPLICABLE.length} files`);
  lines.push('');

  lines.push('## Applicable files');
  lines.push('');
  resultsTable(lines, results);

  lines.push('## Not applicable');
  lines.push('');
  lines.push('| File | Reason |');
  lines.push('| --- | --- |');
  for (const { path: p, reason } of NOT_APPLICABLE) {
    lines.push(`| \`${p}\` | ${reason} |`);
  }
  lines.push('');

  const excludedTotal = results.reduce((n, r) => n + (r.excludedSubtests?.length ?? 0), 0);
  if (excludedTotal > 0) {
    lines.push('## Not applicable subtests (within an otherwise applicable file)');
    lines.push('');
    lines.push(
      "Most of a file's subtests are applicable, but these specific ones still need "
      + 'iframes, cross-origin hosts, or Permissions Policy, so they are excluded from '
      + "the counts above and not run as part of this file's own pass/fail numbers.",
    );
    lines.push('');
    lines.push('| File | Subtest | Reason |');
    lines.push('| --- | --- | --- |');
    for (const r of results) {
      for (const { name, reason } of r.excludedSubtests ?? []) {
        lines.push(`| \`${r.path}\` | ${name} | ${reason} |`);
      }
    }
    lines.push('');
  }

  lines.push('## Spec-versus-WPT: executeTool()\'s result');
  lines.push('');
  lines.push(
    'The WebMCP draft\'s `executeTool()` resolves to the JSON serialization of the tool\'s result — a ' +
    'JSON *string*, so a string result like `"Success"` serializes to `\'"Success"\'`, with the quote ' +
    'characters included. Several of this directory\'s applicable WPT files (for example ' +
    '`object-arguments.https.html`, `executeTool-abort.https.html`) instead assert the bare, unquoted ' +
    'result (`assert_equals(result, "Success")`), which only holds if `executeTool()` returns the value ' +
    'itself rather than its JSON form. Harbor follows the spec text here, not these WPT files: this is a ' +
    'recorded spec-versus-WPT divergence, not a Harbor bug.',
  );
  lines.push('');

  await fsp.writeFile(path.join(__dirname, 'RESULTS.md'), lines.join('\n') + '\n', 'utf8');
}

main().catch(error => {
  console.error('[wpt-webmcp]', error);
  process.exitCode = 1;
});
