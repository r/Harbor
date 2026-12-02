import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLISHED_DOCS, publishSiteDocs, rewriteDoc } from './publish-site-docs.mjs';

const REPO = 'example/harbor';

function put(root, path, text = '') {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

// A repo with docs/guide.md as the published doc, and a site staged the way
// deploy-pages.yml stages it: whitepaper/ at the root, docs copied alongside.
function fixture(guide) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'publish-docs-repo-'));
  const siteDir = mkdtempSync(join(tmpdir(), 'publish-docs-site-'));
  put(repoRoot, 'docs/guide.md', guide);
  put(repoRoot, 'docs/OTHER.md', '# Other');
  put(repoRoot, 'docs/published.md', '# Published');
  put(repoRoot, 'spec/examples/a.js', '');
  put(repoRoot, 'whitepaper/paper.pdf', '');
  put(siteDir, 'index.html', '');
  put(siteDir, 'paper.pdf', '');
  put(siteDir, 'docs/published.md', '# Published');
  return { repoRoot, siteDir };
}

function rewrite(guide) {
  const { repoRoot, siteDir } = fixture(guide);
  return rewriteDoc({ repoRoot, siteDir, docPath: 'docs/guide.md', repo: REPO });
}

test('keeps a link the site already serves at that path', () => {
  const { text, errors } = rewrite('[p](published.md) and [home](../)');
  assert.deepEqual(errors, []);
  assert.equal(text, '[p](published.md) and [home](../)');
});

test('keeps a link to another published doc before it is copied', () => {
  const { repoRoot, siteDir } = fixture('[o](OTHER.md)');
  const { text, errors } = rewriteDoc({
    repoRoot, siteDir, docPath: 'docs/guide.md', repo: REPO,
    published: ['docs/guide.md', 'docs/OTHER.md'],
  });
  assert.deepEqual(errors, []);
  assert.equal(text, '[o](OTHER.md)');
});

test('points a link at the copy the site serves somewhere else', () => {
  const { text, errors } = rewrite('[paper](../whitepaper/paper.pdf)');
  assert.deepEqual(errors, []);
  assert.equal(text, '[paper](../paper.pdf)');
});

test('sends a repo doc the site does not publish to GitHub, keeping the anchor', () => {
  const { text, errors } = rewrite('See [other](./OTHER.md#some-section "Other").');
  assert.deepEqual(errors, []);
  assert.equal(
    text,
    `See [other](https://github.com/${REPO}/blob/main/docs/OTHER.md#some-section "Other").`,
  );
});

test('sends a repo directory to its GitHub tree page', () => {
  const { text, errors } = rewrite('[ex](../spec/examples/)');
  assert.deepEqual(errors, []);
  assert.equal(text, `[ex](https://github.com/${REPO}/tree/main/spec/examples)`);
});

test('reports a link to a file that is in neither the site nor the repo', () => {
  const { errors } = rewrite('[gone](MISSING.md#x)');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md: MISSING\.md#x/);
});

test('reports a root-relative link, which breaks under a project Pages path', () => {
  const { errors } = rewrite('[root](/docs/OTHER.md)');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /\/docs\/OTHER\.md root-relative/);
});

test('leaves absolute URLs, in-page anchors and code alone', () => {
  const guide = [
    '[web](https://example.com/x.md) [mail](mailto:a@b.c) [here](#top)',
    '`[inline](MISSING.md)`',
    '```md',
    '[fenced](MISSING.md)',
    '```',
  ].join('\n');
  const { text, errors } = rewrite(guide);
  assert.deepEqual(errors, []);
  assert.equal(text, guide);
});

test('checks reference definitions and HTML links too', () => {
  const { text, errors } = rewrite([
    '[o][ref]',
    '[ref]: ./OTHER.md#a',
    '<a href="../whitepaper/paper.pdf">paper</a>',
    '<img src="./GONE.png">',
  ].join('\n'));
  assert.deepEqual(errors, ['docs/guide.md: ./GONE.png not on the site and not in the repo']);
  assert.equal(text, [
    '[o][ref]',
    `[ref]: https://github.com/${REPO}/blob/main/docs/OTHER.md#a`,
    '<a href="../paper.pdf">paper</a>',
    '<img src="./GONE.png">',
  ].join('\n'));
});

test('a fence closes only on its own marker', () => {
  const { errors } = rewrite(['```', '~~~', '```', '[gone](./NOPE.md)'].join('\n'));
  assert.equal(errors.length, 1);
});

test('a directory without index.html goes to GitHub; a mount directory goes to the site', () => {
  const { text, errors } = rewrite('[here](./) [paper home](../whitepaper/)');
  assert.deepEqual(errors, []);
  assert.equal(text, `[here](https://github.com/${REPO}/tree/main/docs) [paper home](../)`);
});

test('encodes paths it writes, and decodes the ones it reads', () => {
  const { repoRoot, siteDir } = fixture('[a](../whitepaper/my%20paper.pdf) [b](<./OTHER.md>)');
  put(repoRoot, 'whitepaper/my paper.pdf');
  put(siteDir, 'my paper.pdf');
  const { text, errors } = rewriteDoc({ repoRoot, siteDir, docPath: 'docs/guide.md', repo: REPO });
  assert.deepEqual(errors, []);
  assert.equal(text, `[a](../my%20paper.pdf) [b](https://github.com/${REPO}/blob/main/docs/OTHER.md)`);
});

test('keeps balanced parentheses in a link target', () => {
  const { repoRoot, siteDir } = fixture('[x](some(file).md "t") after');
  put(repoRoot, 'docs/some(file).md');
  const { text, errors } = rewriteDoc({ repoRoot, siteDir, docPath: 'docs/guide.md', repo: REPO });
  assert.deepEqual(errors, []);
  assert.equal(text, `[x](https://github.com/${REPO}/blob/main/docs/some(file).md "t") after`);
});

test('points a demo link at the site copy under demo/', () => {
  const { repoRoot, siteDir } = fixture('[d](../demo/a/index.html)');
  put(repoRoot, 'demo/a/index.html');
  put(siteDir, 'demo/a/index.html');
  const { text, errors } = rewriteDoc({ repoRoot, siteDir, docPath: 'docs/guide.md', repo: REPO });
  assert.deepEqual(errors, []);
  assert.equal(text, '[d](../demo/a/index.html)');
});

test('reports a link that climbs out of the repo', () => {
  const { errors } = rewrite('[up](../../outside.md)');
  assert.deepEqual(errors, ['docs/guide.md: ../../outside.md points outside the repo']);
});

test('publishSiteDocs writes the rewritten copy and fails on a broken link', () => {
  const ok = fixture('[other](OTHER.md)');
  publishSiteDocs({ ...ok, docs: ['docs/guide.md'], repo: REPO });
  assert.equal(
    readFileSync(join(ok.siteDir, 'docs/guide.md'), 'utf8'),
    `[other](https://github.com/${REPO}/blob/main/docs/OTHER.md)`,
  );

  const bad = fixture('[gone](MISSING.md)');
  assert.throws(
    () => publishSiteDocs({ ...bad, docs: ['docs/guide.md'], repo: REPO }),
    /MISSING\.md/,
  );
});

// Approximates the deploy's staging (no rsync excludes, no demo/). The deploy
// runs the script against the real staged site, so it is the final check.
test("this repo's published docs have no link the site can't serve", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const siteDir = mkdtempSync(join(tmpdir(), 'publish-docs-real-'));
  cpSync(join(repoRoot, 'whitepaper'), siteDir, { recursive: true });
  for (const docPath of PUBLISHED_DOCS) {
    const { errors } = rewriteDoc({ repoRoot, siteDir, docPath, repo: REPO });
    assert.deepEqual(errors, [], docPath);
  }
});
