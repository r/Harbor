// Fetches the WebMCP WPT files this runner needs, at the pinned commit, into
// a gitignored cache (.cache/<commit>/). Nothing here is committed to the
// repo: web-platform-tests/wpt is 3-clause BSD, and we avoid vendoring by
// fetching at run time instead.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPLICABLE_FILES, RESOURCE_FILES, WPT_COMMIT, WPT_REPO } from './manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_ROOT = path.join(__dirname, '.cache', WPT_COMMIT);

async function fetchText(repoPath) {
  const url = `https://raw.githubusercontent.com/${WPT_REPO}/${WPT_COMMIT}/${repoPath}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Fetching ${url} failed: HTTP ${response.status}`);
  }
  return response.text();
}

async function writeCached(relativePath, content) {
  const dest = path.join(CACHE_ROOT, relativePath);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, content, 'utf8');
}

/** Fetches every file the manifest lists, unless already cached for this commit. */
export async function ensureCache({ log = console.log } = {}) {
  const marker = path.join(CACHE_ROOT, '.complete');
  try {
    await fs.access(marker);
    log(`[wpt-webmcp] Using cached WPT files at ${CACHE_ROOT}`);
    return CACHE_ROOT;
  } catch {
    // Not cached yet.
  }

  const files = [...RESOURCE_FILES, ...APPLICABLE_FILES];
  log(`[wpt-webmcp] Fetching ${files.length} files from ${WPT_REPO}@${WPT_COMMIT}...`);
  for (const file of files) {
    const content = await fetchText(file);
    await writeCached(file, content);
  }
  // The idlharness test imports this path; WPT itself has no file there any
  // more, so we serve the webidl2 bundle under the historical name too.
  const webidl2 = await fs.readFile(path.join(CACHE_ROOT, 'resources/webidl2/lib/webidl2.js'), 'utf8');
  await writeCached('resources/WebIDLParser.js', webidl2);

  await fs.writeFile(marker, new Date().toISOString(), 'utf8');
  log(`[wpt-webmcp] Cached at ${CACHE_ROOT}`);
  return CACHE_ROOT;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await ensureCache();
}
