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

// 30s per file: long enough for a slow connection, short enough that a
// hung fetch still fails the run instead of hanging it.
const FETCH_TIMEOUT_MS = 30_000;

async function fetchText(repoPath) {
  const url = `https://raw.githubusercontent.com/${WPT_REPO}/${WPT_COMMIT}/${repoPath}`;
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`Fetching ${url} timed out or failed: ${e.message}`, { cause: e });
  }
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

function currentFileList() {
  // Sorted so the comparison below doesn't depend on manifest.mjs's own
  // array order; WebIDLParser.js isn't in this list — it's a copy of a
  // file from RESOURCE_FILES, re-derived below, not fetched on its own.
  return [...new Set([...RESOURCE_FILES, ...APPLICABLE_FILES])].sort();
}

/**
 * Fetches every file the manifest lists, unless a cache already on disk
 * for this commit was built from that exact same file list. The marker
 * records the list it was built from (not just a commit + timestamp) so a
 * manifest.mjs change that adds or removes files — same pinned commit,
 * different `APPLICABLE_FILES` — invalidates a stale cache instead of
 * silently reusing it and skipping the new files (a real runner defect
 * this project hit once already: see RESULTS.md's history).
 */
export async function ensureCache({ log = console.log } = {}) {
  const marker = path.join(CACHE_ROOT, '.complete');
  const files = currentFileList();
  let stale = true;
  try {
    const recorded = JSON.parse(await fs.readFile(marker, 'utf8'));
    const recordedFiles = Array.isArray(recorded?.files) ? recorded.files : null;
    stale = recordedFiles === null || recordedFiles.length !== files.length
      || recordedFiles.some((f, i) => f !== files[i]);
    // A matching marker isn't enough: a file deleted from the cache would
    // otherwise be served as a 404 and show up as a silent timeout.
    if (!stale) {
      for (const file of files) {
        try {
          await fs.access(path.join(CACHE_ROOT, file));
        } catch {
          stale = true;
          break;
        }
      }
    }
  } catch {
    // Missing, or from before this marker format existed — stale either way.
    stale = true;
  }
  if (!stale) {
    log(`[wpt-webmcp] Using cached WPT files at ${CACHE_ROOT}`);
    return CACHE_ROOT;
  }

  // Start clean: a file manifest.mjs no longer lists shouldn't linger from
  // an earlier run and get served anyway.
  await fs.rm(CACHE_ROOT, { recursive: true, force: true });
  log(`[wpt-webmcp] Fetching ${files.length} files from ${WPT_REPO}@${WPT_COMMIT}...`);
  for (const file of files) {
    const content = await fetchText(file);
    await writeCached(file, content);
  }
  // The idlharness test imports this path; WPT itself has no file there any
  // more, so we serve the webidl2 bundle under the historical name too.
  const webidl2 = await fs.readFile(path.join(CACHE_ROOT, 'resources/webidl2/lib/webidl2.js'), 'utf8');
  await writeCached('resources/WebIDLParser.js', webidl2);

  // Every file this run needed is now verified on disk (writeCached would
  // have thrown otherwise), so the marker's file list is written last,
  // once there's nothing left that could leave it recording a lie.
  await fs.writeFile(marker, JSON.stringify({ commit: WPT_COMMIT, fetchedAt: new Date().toISOString(), files }), 'utf8');
  log(`[wpt-webmcp] Cached at ${CACHE_ROOT}`);
  return CACHE_ROOT;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await ensureCache();
}
