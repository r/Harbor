#!/usr/bin/env node
// Copies the repo docs that the Pages site publishes into the staged site, and
// fixes their relative links so each one resolves when read on the site.
//
// The source docs keep relative links, which work on GitHub and in a checkout.
// In each published copy, a relative link becomes:
//   - unchanged, if the site serves the target at that path;
//   - the site's own copy, if the site serves the target elsewhere
//     (whitepaper/ is the site root, demo/ is served as demo/);
//   - the target's GitHub page, if it's in the repo but not on the site,
//     keeping any #anchor.
// A link to something in neither place, or a root-relative link, fails the run.
//
// Usage: node scripts/publish-site-docs.mjs <staged-site-dir>
// Run it after whitepaper/ and demo/ are staged (see deploy-pages.yml).

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLISHED_DOCS = ['docs/BUILDING_ON_WEB_AGENTS_API.md', 'spec/README.md'];

const DEFAULT_REPO = 'r/harbor';
const BRANCH = 'main';

// Where the site serves a repo path, when deploy-pages.yml copies it somewhere else.
const SITE_MOUNTS = [
  ['whitepaper/', ''],
  ['demo/', 'demo/'],
];

const LINK = /\]\(\s*(<[^>]*>|[^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?\s*)\)/g;
const CODE_SPAN = /(`+)[\s\S]*?\1/g;
const FENCE = /^\s{0,3}(```|~~~)/;

function isDir(path) {
  return existsSync(path) && statSync(path).isDirectory();
}

// GitHub Pages serves a file, or a directory that has an index.html.
function siteServes(siteDir, sitePath) {
  const full = join(siteDir, sitePath);
  if (!existsSync(full)) return false;
  return !isDir(full) || existsSync(join(full, 'index.html'));
}

function servedElsewhere(repoPath) {
  for (const [from, to] of SITE_MOUNTS) {
    if (repoPath.startsWith(from)) return to + repoPath.slice(from.length);
  }
  return null;
}

function resolveLink(target, { repoRoot, siteDir, docPath, repo, published }) {
  const bare = target.startsWith('<') ? target.slice(1, -1) : target;
  if (/^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith('#') || bare.startsWith('//')) {
    return { keep: true };
  }
  if (bare.startsWith('/')) {
    return { error: 'root-relative links break under the Pages project path; use a relative link' };
  }

  const cut = bare.search(/[?#]/);
  const path = decodeURI(cut === -1 ? bare : bare.slice(0, cut));
  const suffix = cut === -1 ? '' : bare.slice(cut);
  const docDir = posix.dirname(docPath);

  // Published copies sit at the same relative path as their source, so the
  // link resolves to the same path in the site and in the repo.
  const resolved = posix.normalize(posix.join(docDir, path));
  if (resolved.startsWith('..')) return { error: 'points outside the repo' };
  const repoPath = resolved === '.' ? '' : resolved.replace(/\/$/, '');

  if (published.includes(repoPath) || siteServes(siteDir, repoPath)) return { keep: true };

  const served = servedElsewhere(repoPath);
  if (served !== null && siteServes(siteDir, served)) {
    let rel = posix.relative(docDir, served) || '.';
    if (path.endsWith('/') && !rel.endsWith('/')) rel += '/';
    return { href: rel + suffix };
  }

  const inRepo = join(repoRoot, repoPath);
  if (repoPath && existsSync(inRepo)) {
    const kind = isDir(inRepo) ? 'tree' : 'blob';
    return { href: `https://github.com/${repo}/${kind}/${BRANCH}/${encodeURI(repoPath)}${suffix}` };
  }

  return { error: 'not on the site and not in the repo' };
}

function codeSpans(line) {
  return [...line.matchAll(CODE_SPAN)].map((m) => [m.index, m.index + m[0].length]);
}

/**
 * Returns the published text of one doc, the links it changed, and any links
 * that would still be broken on the site.
 */
export function rewriteDoc({ repoRoot, siteDir, docPath, repo = DEFAULT_REPO, published = PUBLISHED_DOCS }) {
  const source = readFileSync(join(repoRoot, docPath), 'utf8');
  const changes = [];
  const errors = [];
  let inFence = false;

  const lines = source.split('\n').map((line) => {
    if (FENCE.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    const spans = codeSpans(line);
    return line.replace(LINK, (match, target, title, offset) => {
      if (spans.some(([start, end]) => offset >= start && offset < end)) return match;
      const result = resolveLink(target, { repoRoot, siteDir, docPath, repo, published });
      if (result.error) {
        errors.push(`${docPath}: ${target} ${result.error}`);
        return match;
      }
      if (result.keep) return match;
      changes.push(`${docPath}: ${target} -> ${result.href}`);
      return `](${result.href}${title})`;
    });
  });

  return { text: lines.join('\n'), changes, errors };
}

/** Writes each doc's published copy into siteDir. Throws if any link would break. */
export function publishSiteDocs({ repoRoot, siteDir, docs = PUBLISHED_DOCS, repo = DEFAULT_REPO }) {
  const results = docs.map((docPath) => ({ docPath, ...rewriteDoc({ repoRoot, siteDir, docPath, repo, published: docs }) }));
  const errors = results.flatMap((r) => r.errors);
  if (errors.length) {
    throw new Error(`Published docs have links the site can't serve:\n  ${errors.join('\n  ')}`);
  }
  for (const { docPath, text } of results) {
    mkdirSync(dirname(join(siteDir, docPath)), { recursive: true });
    writeFileSync(join(siteDir, docPath), text);
  }
  return results.flatMap((r) => r.changes);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const siteDir = process.argv[2];
  if (!siteDir) {
    console.error('Usage: node scripts/publish-site-docs.mjs <staged-site-dir>');
    process.exit(2);
  }
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const changes = publishSiteDocs({
      repoRoot,
      siteDir: resolve(siteDir),
      repo: process.env.GITHUB_REPOSITORY || DEFAULT_REPO,
    });
    for (const change of changes) console.log(change);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
