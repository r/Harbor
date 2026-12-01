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

/**
 * Starts the static server. Returns { server, port, close }.
 *
 * Before HBR-187, this took a `gateOnModelContext` diagnostic option that
 * held every test behind one extra promise_test waiting for
 * `document.modelContext`, to measure conformance with the (then
 * deterministic) load-timing limit set aside. injected.ts now runs as a
 * main-world content script at document_start, so `document.modelContext`
 * is already there before any of these test files' own first script runs
 * — the diagnostic pass and the plain run report the same thing — so that
 * option is gone rather than carried forward as dead weight.
 */
export async function startServer({ cacheRoot, host = '127.0.0.1', port = 8793 }) {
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
