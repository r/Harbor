// Chrome only: injected.js is registered at runtime (chrome-injection.ts),
// not declared in manifest.chrome.json — so Harbor can decide, per load,
// whether a page sees Chrome's native `LanguageModel` (the default, since
// Harbor is a polyfill) or Harbor's own (only when the person has chosen
// a different backend). Checks both outcomes on a real page, in a real
// branded Chrome:
//
//   - with no override: `LanguageModel` is Chrome's native one
//     (`LanguageModel.toString()` contains "[native code]"), and
//     `window.agent` exists too.
//   - with the override on, after a reload: `LanguageModel` is Harbor's
//     own (not native code), and `window.agent` still exists.
//
// background.ts isn't wired to call chrome-injection.ts yet (that's the
// coordinator's job at integration — see HBR-185's unit brief), so this
// drives the registration directly: it bundles chrome-injection.ts
// (statically, with esbuild) into a standalone service worker, swaps
// dist-chrome/manifest.json's background entry to point at it instead of
// the real background.js just for this run, and calls
// `self.__harborTestSyncChromeInjection` — a global that standalone
// worker sets at load time — over Playwright's Worker API. A dynamic
// `import()` from inside a running service worker turns out not to
// work at all here (Chrome disallows it from ServiceWorkerGlobalScope
// per the HTML spec, https://github.com/w3c/ServiceWorker/issues/1356),
// which is exactly why this bundles the call in statically instead of
// trying to inject it into the real background.js live. The manifest
// edit and the standalone worker file are reverted in cleanup() and
// never committed (dist-chrome/ is gitignored) — once background.ts
// calls chrome-injection.ts itself, this same assertion-and-reload shape
// still applies; only how `override` gets decided changes.
//
// Branded Chrome ignores --load-extension, and Playwright's own default
// args make Chrome hide window.ai/LanguageModel, so this launches with
// ignoreDefaultArgs and loads the extension over CDP's
// Extensions.loadUnpacked instead (chrome://extensions doesn't work
// headlessly or scriptably here either).
//
// Requires: the Chrome extension built (npm run build:chrome from
// extension/), port 8185 free on 127.0.0.1, and
// "/Applications/Google Chrome.app" present. Never pass --user-data-dir
// pointing at a real profile — this always uses a fresh temp one and
// never touches the person's own running Chrome. The checked page is
// loaded as "localhost" (which still resolves to the 127.0.0.1-bound
// server below), because manifest.chrome.json's host_permissions cover
// 'http://localhost/*' but not a bare 'http://*/*'.
//
// Usage:
//   node test-chrome-native-lm-decision.mjs [--keep-open]
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const keepOpen = process.argv.includes('--keep-open');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(__dirname, '../../extension');
const distChromeDir = path.join(extensionDir, 'dist-chrome');

// playwright-core isn't a dependency of this worktree's tests/e2e/ (a
// fresh HBR-185 unit worktree only has extension/ installed) — only the
// main checkout has it, so it's required from there explicitly. esbuild
// comes from extension/node_modules instead, since that's what's
// actually installed in this worktree.
const requireFromMainCheckout = createRequire(path.join('/Users/sam/Code/Harbor/tests/e2e', 'package.json'));
const { chromium } = requireFromMainCheckout('playwright-core');
const requireFromExtension = createRequire(path.join(extensionDir, 'package.json'));
const { build } = requireFromExtension('esbuild');

const CHROME_EXECUTABLE = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 8185;
const PROFILE_DIR = '/tmp/hbr185-u2-profile';

const PAGE_HTML = '<!doctype html><title>harbor chrome lm decision</title><p>ok</p>';

async function main() {
  await fs.rm(PROFILE_DIR, { recursive: true, force: true });
  await fs.mkdir(PROFILE_DIR, { recursive: true });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(PAGE_HTML);
  });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(PORT, '127.0.0.1', resolve);
  });
  console.log(`[test] serving on http://127.0.0.1:${PORT}`);

  const testBackgroundPath = path.join(distChromeDir, 'test-background.js');
  const manifestPath = path.join(distChromeDir, 'manifest.json');
  const originalManifest = await fs.readFile(manifestPath, 'utf-8');

  let ctx;
  try {
    // A temporary, uncommitted stand-in for background.ts calling
    // chrome-injection.ts directly: a standalone service worker that
    // statically bundles the real module (plus its only dependency,
    // browser-compat.ts) and exposes `syncChromeInjection` as a global,
    // swapped in for the real background.js only in this run's copy of
    // dist-chrome/manifest.json. Reverted in the `finally` below —
    // dist-chrome/ is gitignored, and the swap never touches
    // extension/src.
    await build({
      stdin: {
        contents: `
          import { syncChromeInjection } from './chrome-injection.ts';
          self.__harborTestSyncChromeInjection = syncChromeInjection;
        `,
        loader: 'ts',
        resolveDir: path.join(extensionDir, 'src/page-api'),
      },
      bundle: true,
      format: 'esm',
      target: ['es2022'],
      outfile: testBackgroundPath,
      logLevel: 'warning',
    });

    const manifest = JSON.parse(originalManifest);
    assert.equal(manifest.background.service_worker, 'background.js', 'unexpected background entry in dist-chrome/manifest.json');
    manifest.background.service_worker = 'test-background.js';
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
      executablePath: CHROME_EXECUTABLE,
      headless: false,
      ignoreDefaultArgs: true,
      args: [
        '--enable-unsafe-extension-debugging',
        '--remote-debugging-pipe',
        '--no-first-run',
        '--no-default-browser-check',
        '--user-data-dir=' + PROFILE_DIR,
      ],
    });

    const cdp = await ctx.browser().newBrowserCDPSession();
    const loaded = await cdp.send('Extensions.loadUnpacked', { path: distChromeDir });
    console.log('[test] loaded extension', loaded);

    // Other extensions/components in this profile (component extensions
    // Chrome ships itself, for instance) have service workers of their
    // own, so `waitForEvent('serviceworker')` can resolve to one of
    // those instead of ours. Poll until this extension's own worker
    // shows up.
    const worker = await (async () => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const match = ctx.serviceWorkers().find((w) => w.url().includes(`chrome-extension://${loaded.id}/`));
        if (match) return match;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(`Timed out waiting for the loaded extension's (${loaded.id}) service worker`);
    })();
    console.log('[test] service worker:', worker.url());

    await worker.evaluate(() => {
      if (typeof self.__harborTestSyncChromeInjection !== 'function') {
        throw new Error('test background did not attach __harborTestSyncChromeInjection');
      }
    });

    // --- No override: Chrome's native LanguageModel, untouched. ---
    await worker.evaluate((override) => self.__harborTestSyncChromeInjection(override), false);
    console.log('[test] registered (no override):', await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts()));

    const page = await ctx.newPage();
    // manifest.chrome.json's host_permissions only cover
    // 'http://localhost/*' for plain http (not a bare 'http://*/*'), so
    // the page has to be loaded as "localhost", not "127.0.0.1", for
    // injected.js's MAIN-world registration to actually run on it — the
    // server itself still binds 127.0.0.1 only, per the usual port-check
    // convention.
    await page.goto(`http://localhost:${PORT}/`);
    const withoutOverride = await page.evaluate(() => ({
      languageModelSource: typeof LanguageModel !== 'undefined' ? LanguageModel.toString() : null,
      hasAgent: typeof window.agent !== 'undefined',
    }));
    console.log('[test] without override:', {
      hasLanguageModel: !!withoutOverride.languageModelSource,
      isNative: withoutOverride.languageModelSource?.includes('[native code]'),
      hasAgent: withoutOverride.hasAgent,
    });
    assert.ok(withoutOverride.languageModelSource, 'expected a LanguageModel on the page');
    assert.ok(
      withoutOverride.languageModelSource.includes('[native code]'),
      'expected Chrome\'s native LanguageModel with no override',
    );
    assert.equal(withoutOverride.hasAgent, true, 'expected window.agent to exist with no override');

    // --- Override on: Harbor's own LanguageModel, after a reload. ---
    await worker.evaluate((override) => self.__harborTestSyncChromeInjection(override), true);
    await page.reload();
    const withOverride = await page.evaluate(() => ({
      languageModelSource: typeof LanguageModel !== 'undefined' ? LanguageModel.toString() : null,
      hasAgent: typeof window.agent !== 'undefined',
    }));
    console.log('[test] with override:', {
      hasLanguageModel: !!withOverride.languageModelSource,
      isNative: withOverride.languageModelSource?.includes('[native code]'),
      hasAgent: withOverride.hasAgent,
    });
    assert.ok(withOverride.languageModelSource, 'expected a LanguageModel on the page');
    assert.ok(
      !withOverride.languageModelSource.includes('[native code]'),
      'expected Harbor\'s own LanguageModel once the override is on',
    );
    assert.equal(withOverride.hasAgent, true, 'expected window.agent to exist with the override on');

    console.log('[test] PASS');

    if (keepOpen) {
      console.log('[test] --keep-open: leaving Chrome open. Ctrl-C to exit.');
      await new Promise(() => {});
    }
  } finally {
    if (ctx && !keepOpen) await ctx.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await fs.writeFile(manifestPath, originalManifest).catch(() => {});
    await fs.rm(testBackgroundPath, { force: true }).catch(() => {});
    if (!keepOpen) await fs.rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[test] FAIL', err);
  process.exitCode = 1;
});
