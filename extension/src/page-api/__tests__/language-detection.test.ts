import { describe, expect, it } from 'vitest';
import { detectLanguagesFromModelOutput } from '../language-detection';

describe('detectLanguagesFromModelOutput', () => {
  it('reports entirely "und" for invalid JSON', () => {
    expect(detectLanguagesFromModelOutput('not json at all')).toEqual([
      { detectedLanguage: 'und', confidence: 1 },
    ]);
  });

  it('reports entirely "und" for a JSON array or a bare JSON value, not an object', () => {
    expect(detectLanguagesFromModelOutput('["en", "fr"]')).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
    expect(detectLanguagesFromModelOutput('0.5')).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
    expect(detectLanguagesFromModelOutput('null')).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
  });

  it('reports entirely "und" for an empty object', () => {
    expect(detectLanguagesFromModelOutput('{}')).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
  });

  it('parses a plain well-formed reply', () => {
    const result = detectLanguagesFromModelOutput('{"en": 0.9, "unknown": 0.1}');
    expect(result).toEqual([
      { detectedLanguage: 'en', confidence: 0.9 },
      { detectedLanguage: 'und', confidence: 0.1 },
    ]);
  });

  it('accepts a ```-fenced reply, with or without a language tag on the fence', () => {
    const fenced = '```json\n{"fr": 0.95, "unknown": 0.05}\n```';
    expect(detectLanguagesFromModelOutput(fenced)).toEqual([
      { detectedLanguage: 'fr', confidence: 0.95 },
      { detectedLanguage: 'und', confidence: 0.05 },
    ]);
    const fencedNoTag = '```\n{"fr": 0.95, "unknown": 0.05}\n```';
    expect(detectLanguagesFromModelOutput(fencedNoTag)).toEqual([
      { detectedLanguage: 'fr', confidence: 0.95 },
      { detectedLanguage: 'und', confidence: 0.05 },
    ]);
  });

  it('drops a non-numeric value (a JSON string instead of a number)', () => {
    const result = detectLanguagesFromModelOutput('{"en": "0.9", "fr": 0.8, "unknown": 0.2}');
    // "en" dropped for being a string; only "fr" and "unknown" remain, renormalized.
    expect(result).toEqual([
      { detectedLanguage: 'fr', confidence: 0.8 },
      { detectedLanguage: 'und', confidence: 0.2 },
    ]);
  });

  it('drops a malformed (not well-formed BCP 47) language tag', () => {
    const result = detectLanguagesFromModelOutput('{"not a tag!!": 0.9, "unknown": 0.1}');
    expect(result).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
  });

  it('clamps a negative value to 0 before anything else, so it never survives renormalization as a result', () => {
    const result = detectLanguagesFromModelOutput('{"en": -0.5, "fr": 0.5, "unknown": 0.5}');
    // "en" clamped to 0 and is excluded by the "value is 0" break;
    // "fr" (0.5) and "unknown" (0.5) sum to 1 already.
    expect(result).toEqual([
      { detectedLanguage: 'fr', confidence: 0.5 },
      { detectedLanguage: 'und', confidence: 0.5 },
    ]);
  });

  it('renormalizes when the reported values sum to more than 1', () => {
    // en: 0.7, fr: 0.7, unknown: 0.6 -> each already in [0, 1], total 2.0 -> scale by 0.5
    const result = detectLanguagesFromModelOutput('{"en": 0.7, "fr": 0.7, "unknown": 0.6}');
    expect(result).toEqual([
      { detectedLanguage: 'en', confidence: 0.35 },
      { detectedLanguage: 'fr', confidence: 0.35 },
      { detectedLanguage: 'und', confidence: 0.3 },
    ]);
  });

  it('renormalizes when the reported values sum to less than 1', () => {
    // en: 0.4, unknown: 0.1 -> total 0.5 -> scale by 2 -> en: 0.8, unknown: 0.2
    const result = detectLanguagesFromModelOutput('{"en": 0.4, "unknown": 0.1}');
    expect(result).toEqual([
      { detectedLanguage: 'en', confidence: 0.8 },
      { detectedLanguage: 'und', confidence: 0.2 },
    ]);
  });

  it('reports entirely "und" when every value (including unknown) is zero', () => {
    const result = detectLanguagesFromModelOutput('{"en": 0, "fr": 0, "unknown": 0}');
    expect(result).toEqual([{ detectedLanguage: 'und', confidence: 1 }]);
  });

  it('folds a model-supplied "und" key into the unknown share, rather than reporting "und" twice (coordinator review, 2026-12-04 — L3)', () => {
    // A model that names "und" as a language instead of using the
    // "unknown" field Harbor actually asked for means the same thing —
    // without this fold, {"und": 0.3, "en": 0.7} would carry "und" twice:
    // once surviving the result algorithm as a language entry in its own
    // right (0.3, after 0.7's own entry), once from the "und"/unknown
    // entry the algorithm always appends last (confidence 0, since
    // nothing was declared under the "unknown" key itself).
    const result = detectLanguagesFromModelOutput('{"und": 0.3, "en": 0.7}');
    expect(result).toEqual([
      { detectedLanguage: 'en', confidence: 0.7 },
      { detectedLanguage: 'und', confidence: 0.3 },
    ]);
  });

  it('merges duplicate entries that canonicalize to the same tag, summing their confidence', () => {
    // "en-US" and "en-us" canonicalize to the same tag.
    const result = detectLanguagesFromModelOutput('{"en-US": 0.5, "en-us": 0.3, "unknown": 0.2}');
    expect(result).toEqual([
      { detectedLanguage: 'en-US', confidence: 0.8 },
      { detectedLanguage: 'und', confidence: 0.2 },
    ]);
  });

  it('clamps a merged duplicate back to 1 if the sum of its own parts would exceed it', () => {
    const result = detectLanguagesFromModelOutput('{"en-US": 0.9, "en-us": 0.9, "unknown": 0.1}');
    // Each already-clamped part sums to 1.8 for the same canonical tag;
    // re-clamped to 1, then renormalized against unknown's own 0.1 -> total 1.1.
    const [first, second] = result;
    expect(first.detectedLanguage).toBe('en-US');
    expect(first.confidence).toBeCloseTo(1 / 1.1, 5);
    expect(second).toEqual({ detectedLanguage: 'und', confidence: expect.closeTo(0.1 / 1.1, 5) });
  });

  it('stops appending once cumulative confidence reaches the 0.99 cutoff, excluding a later entry that would otherwise qualify', () => {
    // fr: 0.5, de: 0.49, es: 0.005, unknown: 0.005 -> sums to 1.
    // After fr (cumulative 0.5) and de (cumulative 0.99), the cutoff is hit
    // exactly, so "es" (0.005, not below unknown's own 0.005) is never
    // reached at all, even though it would otherwise qualify.
    const result = detectLanguagesFromModelOutput('{"fr": 0.5, "de": 0.49, "es": 0.005, "unknown": 0.005}');
    expect(result).toEqual([
      { detectedLanguage: 'fr', confidence: 0.5 },
      { detectedLanguage: 'de', confidence: 0.49 },
      { detectedLanguage: 'und', confidence: 0.005 },
    ]);
  });

  it('omits an entry below the 0.99 cutoff that would also fall below unknown\'s own share', () => {
    // es: 0.9, pt: 0.05, unknown: 0.05 -> sums to 1. After "es" (cumulative 0.9,
    // not yet 0.99), "pt" (0.05) is not less than unknown (0.05) so it's still
    // included; cumulative then reaches 0.95, still under 0.99, but there's
    // nothing left to append.
    const result = detectLanguagesFromModelOutput('{"es": 0.9, "pt": 0.05, "unknown": 0.05}');
    expect(result).toEqual([
      { detectedLanguage: 'es', confidence: 0.9 },
      { detectedLanguage: 'pt', confidence: 0.05 },
      { detectedLanguage: 'und', confidence: 0.05 },
    ]);
  });

  it('breaks before an entry whose value is below unknown\'s own share, even if cumulative confidence has room left', () => {
    // en: 0.5, xx (a noise language): 0.1, unknown: 0.4 -> sums to 1.
    // 0.1 < 0.4, so "xx" is dropped even though cumulative (0.5) is well under 0.99.
    const result = detectLanguagesFromModelOutput('{"en": 0.5, "it": 0.1, "unknown": 0.4}');
    expect(result).toEqual([
      { detectedLanguage: 'en', confidence: 0.5 },
      { detectedLanguage: 'und', confidence: 0.4 },
    ]);
  });

  it('keeps both entries of a tie, in the model\'s own reported order', () => {
    const result = detectLanguagesFromModelOutput('{"en": 0.45, "fr": 0.45, "unknown": 0.1}');
    expect(result).toEqual([
      { detectedLanguage: 'en', confidence: 0.45 },
      { detectedLanguage: 'fr', confidence: 0.45 },
      { detectedLanguage: 'und', confidence: 0.1 },
    ]);
  });

  it('treats a missing "unknown" key as 0', () => {
    const result = detectLanguagesFromModelOutput('{"en": 1}');
    expect(result).toEqual([
      { detectedLanguage: 'en', confidence: 1 },
      { detectedLanguage: 'und', confidence: 0 },
    ]);
  });

  it('always returns at least the final "und" entry, even for a single, fully-confident language', () => {
    const result = detectLanguagesFromModelOutput('{"ja": 1, "unknown": 0}');
    expect(result[result.length - 1]).toEqual({ detectedLanguage: 'und', confidence: 0 });
  });
});
