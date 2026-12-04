import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// `agent.run()` takes the options the page API declares and the background
// reads, and no others. The docs, the spec, the demos and the test harness
// may document or pass only those. Options that used to be documented and
// were never read (`tools`, `useAllTools`, `provider`, `requireCitations`,
// `signal`) did nothing, so a page that relied on them was silently wrong.

const SRC = fileURLToPath(new URL('../../', import.meta.url));
const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

function files(dir: string, match: RegExp, skipDirs: string[] = []): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return skipDirs.includes(name) ? [] : files(path, match, skipDirs);
    }
    return match.test(name) ? [path] : [];
  });
}

/** Where people building on Harbor read or copy `agent.run()` calls. */
function docFiles(): string[] {
  return [
    ...files(join(REPO, 'docs'), /\.md$/, ['rfds']),
    ...files(join(REPO, 'spec'), /\.(md|js|mjs|ts|html)$/, ['node_modules']),
    ...files(join(REPO, 'whitepaper'), /\.html$/),
    ...files(join(REPO, 'demo'), /\.(md|html|js|mjs)$/, ['node_modules', 'dist']),
    join(REPO, 'ARCHITECTURE.md'),
    join(REPO, 'README.md'),
    join(REPO, 'QUICKSTART.md'),
  ].filter(existsSync);
}

function keysOf(body: string): string[] {
  return [...body.matchAll(/^\s*(?:readonly\s+)?(\w+)\??\s*:/gm)].map((m) => m[1]);
}

/** The options `agent.run()` declares in the page API. */
function declaredOptions(): string[] {
  const injected = readFileSync(join(SRC, 'page-api', 'injected.ts'), 'utf8');
  const m = injected.match(/\n\s*run\(options: \{([\s\S]*?)\}\)/);
  if (!m) throw new Error('agent.run signature not found in injected.ts');
  return keysOf(m[1]).sort();
}

/** The options the background's agent.run handler reads from the payload. */
function readOptions(): string[] {
  const background = readFileSync(join(SRC, 'page-api', 'background.ts'), 'utf8');
  const handler = background.slice(background.indexOf('async function handleAgentRun('));
  const m = handler.match(/const \{([^}]*)\} = ctx\.payload/);
  if (!m) throw new Error('handleAgentRun payload read not found in background.ts');
  return m[1].split(',').map((s) => s.trim().split(/[\s=:]/)[0]).filter(Boolean).sort();
}

/** The text of the balanced `{ … }` starting at `open`, without its braces. */
function braced(text: string, open: number): string | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(open + 1, i);
  }
  return null;
}

/** Top-level property names of an object literal's body, shorthand included. */
function topLevelKeys(body: string): string[] {
  let flat = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if ('{[('.includes(c)) { depth++; continue; }
    if ('}])'.includes(c)) { depth--; continue; }
    if (depth === 0) flat += c;
  }
  flat = flat.replace(/\/\/[^\n]*/g, '');
  return [...flat.matchAll(/(?:^|[,\n])\s*(\w+)\s*(?=[:,]|$)/g)].map((m) => m[1]);
}

interface Use { file: string; where: string; keys: string[] }

function documentedUses(): Use[] {
  const uses: Use[] = [];
  for (const file of docFiles()) {
    const text = readFileSync(file, 'utf8');
    const rel = relative(REPO, file);
    for (const m of text.matchAll(/(?:interface|dictionary)\s+AgentRunOptions\s*\{/g)) {
      const body = braced(text, m.index! + m[0].length - 1);
      if (body !== null) uses.push({ file: rel, where: 'AgentRunOptions', keys: keysOf(body.replace(/\b(?:required\s+)?(?:sequence<\w+>|DOMString|boolean|unsigned long|AbortSignal)\s+(\w+)\s*;/g, '$1:')) });
    }
    for (const m of text.matchAll(/agent\.run\(options:\s*\{/g)) {
      const body = braced(text, m.index! + m[0].length - 1);
      if (body !== null) uses.push({ file: rel, where: 'AgentRunOptions', keys: keysOf(body) });
    }
    for (const m of text.matchAll(/agent\.run\(\s*\{/g)) {
      const body = braced(text, m.index! + m[0].length - 1);
      if (body !== null) uses.push({ file: rel, where: 'agent.run({ … })', keys: topLevelKeys(body) });
    }
  }
  return uses;
}

describe('agent.run options', () => {
  it('the background reads exactly the options the page API declares', () => {
    expect(readOptions()).toEqual(declaredOptions());
  });

  it('the docs and demos document AgentRunOptions as the options agent.run takes', () => {
    const declared = declaredOptions();
    const defs = documentedUses().filter((u) => u.where === 'AgentRunOptions');
    expect(defs.length).toBeGreaterThan(0);
    for (const d of defs) {
      expect({ file: d.file, keys: [...d.keys].sort() }).toEqual({ file: d.file, keys: declared });
    }
  });

  it('no doc or demo passes agent.run an option it ignores', () => {
    const declared = new Set(declaredOptions());
    const calls = documentedUses().filter((u) => u.where !== 'AgentRunOptions');
    expect(calls.length).toBeGreaterThan(5);
    const unknown = calls.flatMap((u) => u.keys.filter((k) => !declared.has(k)).map((k) => `${k} (${u.file})`));
    expect([...new Set(unknown)].sort()).toEqual([]);
  });

  it('no doc mentions the removed options by their distinctive names', () => {
    const found = docFiles().flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/\b(useAllTools|requireCitations)\b/g)].map((m) => `${m[1]} (${relative(REPO, file)})`),
    );
    expect([...new Set(found)].sort()).toEqual([]);
  });
});
