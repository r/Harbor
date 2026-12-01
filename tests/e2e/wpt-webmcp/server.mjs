// Minimal static server for the WebMCP WPT conformance run. Serves the
// cached WPT files, Harbor's own testharnessreport.js (overriding the
// fetched one), and a generated wrapper for the one `.window.js` test.
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WINDOW_JS_WRAPPERS } from './manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.idl': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function contentTypeFor(filePath) {
  return CONTENT_TYPES[path.extname(filePath)] ?? 'application/octet-stream';
}

function wrapperHtml(sourcePath, { scripts }) {
  const basename = path.basename(sourcePath);
  const tags = scripts.map(src => `<script src="${src}"></script>`).join('\n');
  // Reproduces the minimal boilerplate WPT's own server generates for a
  // `.window.js` test (a title, the META-declared scripts, then the test
  // script itself), since we aren't running WPT's server.
  return `<!doctype html>\n<meta charset="utf-8">\n<title>${basename}</title>\n${tags}\n<script src="/${sourcePath}"></script>\n`;
}

// A promise_test, queued right after testharnessreport.js loads, that waits
// for document.modelContext to exist before letting any later test start —
// promise_tests run in sequence, so this holds every test body in the file
// until Harbor's page API is actually there. Off by default (see
// `gateOnModelContext` below): it changes what's being measured (the page
// as it sees the API today, vs. with load timing set aside), not a fix.
const MODEL_CONTEXT_GATE = `<script>promise_test(async () => {
  const t0 = performance.now();
  while (!document.modelContext) {
    if (performance.now() - t0 > 10000) throw new Error('document.modelContext never appeared');
    await new Promise(r => setTimeout(r, 10));
  }
  window.__harborModelContextWaitMs = Math.round(performance.now() - t0);
}, '__harbor_wait_for_model_context');</script>`;

/**
 * Starts the static server. Returns { server, port, close }.
 *
 * `gateOnModelContext`, off by default, holds every test in a served
 * `.html` file behind one extra promise_test that waits for
 * `document.modelContext` (see MODEL_CONTEXT_GATE above), and rewrites a
 * sync `test(fn)` call to `promise_test(async fn)` so it also queues behind
 * the gate instead of running at parse time. This is the diagnostic mode:
 * it answers "once the race in run.mjs's own RESULTS.md output is set
 * aside, does the rest of the logic conform?", not "does the page see the
 * API today?" — which is what a run without this flag measures.
 */
export async function startServer({ cacheRoot, host = '127.0.0.1', port = 8793, gateOnModelContext = false }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${host}:${port}`);
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/') pathname = '/index.html';

      if (pathname === '/resources/testharnessreport.js') {
        const body = await fs.readFile(path.join(__dirname, 'testharnessreport.js'));
        res.writeHead(200, { 'Content-Type': contentTypeFor(pathname) });
        res.end(body);
        return;
      }

      const wrapperEntry = Object.values(WINDOW_JS_WRAPPERS).find(w => `/${w.url}` === pathname);
      if (wrapperEntry) {
        const sourcePath = Object.keys(WINDOW_JS_WRAPPERS).find(key => WINDOW_JS_WRAPPERS[key] === wrapperEntry);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(wrapperHtml(sourcePath, wrapperEntry));
        return;
      }

      const filePath = path.join(cacheRoot, pathname);
      if (!filePath.startsWith(cacheRoot)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (gateOnModelContext && filePath.endsWith('.html')) {
        let body = await fs.readFile(filePath, 'utf8');
        const tag = '<script src="/resources/testharnessreport.js"></script>';
        if (body.includes(tag)) {
          body = body.replace(tag, tag + '\n' + MODEL_CONTEXT_GATE);
          // A sync test(fn) would still run at parse time, ahead of the
          // gate; convert it to a promise_test with the same body so it
          // queues behind the gate too. Assertions are unchanged.
          body = body.replace(/(^|\n)test\((t? ?=>|\(\) =>|t =>)/g, (m, nl, arrow) => `${nl}promise_test(async ${arrow}`);
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(body);
        return;
      }
      const body = await fs.readFile(filePath);
      res.writeHead(200, { 'Content-Type': contentTypeFor(filePath) });
      res.end(body);
    } catch (error) {
      if (error.code === 'ENOENT') {
        res.writeHead(404);
        res.end('Not found: ' + req.url);
      } else {
        res.writeHead(500);
        res.end('Server error: ' + error.message);
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  return {
    server,
    port,
    url: (pathname) => `http://${host}:${port}/${pathname}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
