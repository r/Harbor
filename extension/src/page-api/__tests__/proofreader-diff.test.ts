import { describe, expect, it } from 'vitest';
import { computeCorrections } from '../proofreader-diff';

describe('computeCorrections', () => {
  it('returns no corrections for identical text', () => {
    expect(computeCorrections('The cat sat.', 'The cat sat.')).toEqual([]);
  });

  it('reports a single misspelled word as one correction, not one per character', () => {
    const input = 'I seen the dog yesterday.';
    const corrected = 'I saw the dog yesterday.';
    const corrections = computeCorrections(input, corrected);
    expect(corrections).toHaveLength(1);
    const [c] = corrections;
    expect(input.slice(c.startIndex, c.endIndex)).toBe('seen');
    expect(c.correction).toBe('saw');
  });

  it('reports an inserted word as a zero-width span at the insertion point', () => {
    const input = 'I went store.';
    const corrected = 'I went to the store.';
    const corrections = computeCorrections(input, corrected);
    expect(corrections).toHaveLength(1);
    const [c] = corrections;
    expect(c.startIndex).toBe(c.endIndex);
    expect(input.slice(0, c.startIndex) + c.correction + input.slice(c.endIndex)).toBe(corrected);
  });

  it('reports a deleted word with an empty correction', () => {
    const input = 'This is is a test.';
    const corrected = 'This is a test.';
    const corrections = computeCorrections(input, corrected);
    expect(corrections).toHaveLength(1);
    const [c] = corrections;
    expect(c.correction).toBe('');
    expect(input.slice(0, c.startIndex) + c.correction + input.slice(c.endIndex)).toBe(corrected);
  });

  it('reports two separate corrections for two separate errors, in order', () => {
    const input = 'Teh quick brown fox jump over the lasy dog.';
    const corrected = 'The quick brown fox jumps over the lazy dog.';
    const corrections = computeCorrections(input, corrected);
    expect(corrections.length).toBeGreaterThanOrEqual(2);
    // Spans are in input order and never overlap.
    for (let i = 1; i < corrections.length; i++) {
      expect(corrections[i].startIndex).toBeGreaterThanOrEqual(corrections[i - 1].endIndex);
    }
  });

  it('applying every correction to the input reproduces the corrected text exactly', () => {
    const cases: Array<[string, string]> = [
      ['Teh quick brown fox jump over the lasy dog.', 'The quick brown fox jumps over the lazy dog.'],
      ['Its a nice day isnt it', "It's a nice day, isn't it?"],
      ['', 'Something new entirely.'],
      ['Something that should be removed entirely.', ''],
      ['No errors here at all.', 'No errors here at all.'],
    ];
    for (const [input, corrected] of cases) {
      const corrections = computeCorrections(input, corrected);
      let rebuilt = '';
      let cursor = 0;
      for (const c of corrections) {
        rebuilt += input.slice(cursor, c.startIndex) + c.correction;
        cursor = c.endIndex;
      }
      rebuilt += input.slice(cursor);
      expect(rebuilt).toBe(corrected);
    }
  });

  it('corrections never overlap and stay within the input bounds', () => {
    const input = 'A rather long sentence with several small mistaeks sprinkled throughout it for good measure.';
    const corrected = 'A rather long sentence with several small mistakes sprinkled throughout it, for good measure.';
    const corrections = computeCorrections(input, corrected);
    for (const c of corrections) {
      expect(c.startIndex).toBeGreaterThanOrEqual(0);
      expect(c.endIndex).toBeLessThanOrEqual(input.length);
      expect(c.startIndex).toBeLessThanOrEqual(c.endIndex);
    }
  });
});
