/**
 * Turns a general model's "here is the corrected text" reply into the
 * Proofreader API's `corrections` list: spans of the *original* `input`
 * string, each with the replacement text for that span
 * (`startIndex`/`endIndex`/`correction`, matching the proofreader-api
 * draft's `ProofreadCorrection`). Harbor asks the model for the corrected
 * text only (see `writing-assistance-handlers.ts`); this file never asks a
 * model anything, and holds no state — it's a pure diff.
 *
 * A general chat model can't reliably name *why* each change was made, so
 * Harbor doesn't ask for `type`/`explanation` per correction (see the
 * `includeCorrectionTypes`/`includeCorrectionExplanations` refusal in
 * writing-assistance-handlers.ts) — only *where* the text changed and what
 * it changed to, which this file computes deterministically from the two
 * strings.
 *
 * Diffs at the granularity of "runs of non-whitespace, or runs of
 * whitespace" (`tokenize` below), not characters: proofreading corrections
 * are naturally word-shaped (a misspelled word, a swapped word, an added
 * comma glued to a word), and a token-level diff is both cheaper than a
 * character-level one on a full paragraph and produces far fewer, more
 * natural spans — a character-level LCS over "teh" → "the" would report
 * three single-character edits instead of one. Concatenating a string's
 * own tokens always reproduces it exactly, so mapping a token run back to
 * character offsets is exact too.
 */

/** Runs of non-whitespace, or runs of whitespace — concatenating them reproduces `text` exactly. */
function tokenize(text: string): string[] {
  return text.match(/\s+|\S+/g) ?? [];
}

/**
 * The classic LCS table over two token arrays, backtracked into a
 * sequence of same-length runs, each either "equal" (both sides keep the
 * same tokens) or "changed" (a deletion, insertion or replacement — this
 * file doesn't need to tell those apart any further than that). Runs
 * always alternate kind and are maximal: two adjacent "changed" runs are
 * never produced where one covers the same ground.
 */
function diffTokens(a: readonly string[], b: readonly string[]): Array<{ equal: boolean; a: string[]; b: string[] }> {
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = length of the LCS of a[i:] and b[j:].
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const runs: Array<{ equal: boolean; a: string[]; b: string[] }> = [];
  const push = (equal: boolean, ta: string, tb: string) => {
    const last = runs[runs.length - 1];
    if (last && last.equal === equal) {
      if (ta) last.a.push(ta);
      if (tb) last.b.push(tb);
    } else {
      runs.push({ equal, a: ta ? [ta] : [], b: tb ? [tb] : [] });
    }
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push(true, a[i], b[j]);
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      push(false, a[i], '');
      i++;
    } else {
      push(false, '', b[j]);
      j++;
    }
  }
  while (i < n) { push(false, a[i], ''); i++; }
  while (j < m) { push(false, '', b[j]); j++; }
  return runs;
}

export interface ProofreadCorrection {
  startIndex: number;
  endIndex: number;
  correction: string;
}

/**
 * The `corrections` for a Proofreader reply: where `corrected` differs
 * from `input`, as spans over `input`'s own character offsets. Identical
 * strings produce no corrections. Every span is in `input`'s own order and
 * never overlaps.
 */
export function computeCorrections(input: string, corrected: string): ProofreadCorrection[] {
  if (input === corrected) return [];
  const runs = diffTokens(tokenize(input), tokenize(corrected));

  const corrections: ProofreadCorrection[] = [];
  let offset = 0;
  for (const run of runs) {
    const originalText = run.a.join('');
    if (run.equal) {
      offset += originalText.length;
      continue;
    }
    const startIndex = offset;
    const endIndex = offset + originalText.length;
    corrections.push({ startIndex, endIndex, correction: run.b.join('') });
    offset = endIndex;
  }
  return corrections;
}
