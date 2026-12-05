/**
 * Turns a general model's free-text reply to Harbor's own
 * language-detection prompt (handlers/writing-assistance-handlers.ts) into
 * `LanguageDetector.prototype.detect()`'s result list
 * (https://github.com/webmachinelearning/translation-api#the-LanguageDetector-class).
 * This file never asks a model anything and holds no state — it's a pure
 * parse-and-normalize step, in the same spirit as proofreader-diff.ts.
 *
 * Harbor asks the model for one JSON object: a map of BCP 47 language tag
 * to confidence, plus an `"unknown"` key for the share of the input the
 * model doesn't attribute to any language it considered — e.g.
 * `{"en": 0.7, "fr": 0.2, "unknown": 0.1}`. A general chat model's JSON is
 * not to be trusted at face value, so everything below the parse step is
 * deterministic cleanup Harbor does itself, never the model:
 *
 *  1. Parse the reply as JSON (accepting a ```-fenced code block, since
 *     models often wrap JSON in one despite being asked not to).
 *  2. Drop any entry whose key isn't a well-formed BCP 47 language tag, or
 *     whose value isn't a finite number (a string like `"0.5"` doesn't
 *     count — the model was asked for a JSON number, not a JSON string).
 *  3. Canonicalize each remaining tag (so `"en-US"` and `"en-us"` merge),
 *     summing confidences that land on the same canonical tag. A tag that
 *     canonicalizes to `"und"` is folded into `unknown` instead, rather
 *     than kept as its own language entry — a model that names "und" as
 *     a language means the same thing `unknown` does, and keeping both
 *     would let the final result carry two separate `"und"` entries.
 *  4. Clamp every value (language entries and `unknown`) to [0, 1].
 *  5. Renormalize so every language value plus `unknown` sums to exactly
 *     1 — unless everything is zero, in which case the result is the same
 *     as unparseable output: entirely `unknown`.
 *  6. Apply translation-api's own [=detect languages=] result algorithm,
 *     unchanged: sort descending, append until either a zero or
 *     below-`unknown` value is reached or cumulative confidence reaches
 *     0.99, then append `{ detectedLanguage: "und", confidence: unknown }`.
 *
 * Unparseable model output (not JSON, not an object, or an object with no
 * valid entries at all) becomes `[{ detectedLanguage: "und", confidence: 1 }]`
 * — "no idea" is still a valid, honest answer.
 */

export interface LanguageDetectionResult {
  detectedLanguage: string;
  confidence: number;
}

/** Whether `tag` is a well-formed BCP 47 language tag — the same check injected.ts's own `isWellFormedLanguageTag` makes, independently, since this file must stay a pure module with no dependency on it. */
function isWellFormedLanguageTag(tag: string): boolean {
  try {
    Intl.getCanonicalLocales(tag);
    return true;
  } catch {
    return false;
  }
}

function canonicalizeTag(tag: string): string {
  return Intl.getCanonicalLocales(tag)[0] ?? tag;
}

/** Strips a single ``` ... ``` fence (with an optional language tag on the opening line, e.g. ```json) around `text`, if present; otherwise returns `text` unchanged. */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```[a-zA-Z0-9]*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return match ? match[1] : trimmed;
}

/**
 * Parses `raw` as a JSON object (optionally fenced) and returns its own
 * entries, completely unvalidated — every entry's key and value still
 * need the checks `detectLanguages` below applies. Returns null for
 * anything that isn't a JSON object (invalid JSON, a JSON array, a bare
 * JSON number/string, `null`).
 */
function parseModelObject(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFence(raw));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

interface NormalizedDetection {
  /** Canonical language tag → confidence, already clamped and renormalized; never contains `"unknown"`. */
  languages: Map<string, number>;
  /** The renormalized share attributed to no considered language. */
  unknown: number;
}

/**
 * Steps 2–5 of this file's header: drops malformed/non-numeric entries,
 * canonicalizes and merges duplicate tags, clamps to [0, 1], and
 * renormalizes so `languages`' values plus `unknown` sum to 1 (or, if
 * everything was zero or dropped, reports entirely `unknown`).
 */
function normalizeDetection(parsed: Record<string, unknown>): NormalizedDetection {
  const languages = new Map<string, number>();
  // A model that names "und" as a language, rather than using the
  // "unknown" field Harbor actually asked for, means the same thing: no
  // language it considered fits. Folded in here (coordinator review,
  // 2026-12-04 — L3) rather than left in `languages`, or the final
  // result could carry two separate "und" entries — one from this key
  // surviving the result algorithm below, one from the "und"/unknown
  // entry that algorithm always appends last.
  let undFromLanguages = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'unknown') continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (!isWellFormedLanguageTag(key)) continue;
    const clamped = Math.min(1, Math.max(0, value));
    const canonical = canonicalizeTag(key);
    if (canonical === 'und') {
      undFromLanguages += clamped;
      continue;
    }
    languages.set(canonical, (languages.get(canonical) ?? 0) + clamped);
  }
  // Re-clamp after merging: two entries each already in [0, 1] can sum to
  // more than 1 for the same canonical tag (e.g. "en-US": 0.7, "en-us": 0.7).
  for (const [tag, value] of languages) languages.set(tag, Math.min(1, value));

  const rawUnknown = parsed.unknown;
  const declaredUnknown = typeof rawUnknown === 'number' && Number.isFinite(rawUnknown)
    ? Math.min(1, Math.max(0, rawUnknown))
    : 0;
  const unknown = Math.min(1, declaredUnknown + undFromLanguages);

  const total = unknown + [...languages.values()].reduce((sum, v) => sum + v, 0);
  if (total <= 0) return { languages: new Map(), unknown: 1 };
  if (total === 1) return { languages, unknown };
  const scale = 1 / total;
  const renormalized = new Map<string, number>();
  for (const [tag, value] of languages) renormalized.set(tag, value * scale);
  return { languages: renormalized, unknown: unknown * scale };
}

/**
 * translation-api's own [=detect languages=] result algorithm
 * (#language-detector-algorithm), applied exactly: sort descending by
 * confidence (a stable sort, so entries tied at the same confidence keep
 * `languages`' own iteration order — insertion order, here always the
 * order `normalizeDetection` visited `parsed`'s own keys), stop at a zero
 * or below-`unknown` value or once cumulative confidence reaches 0.99,
 * then always append the `"und"`/`unknown` entry last.
 */
function applyResultAlgorithm({ languages, unknown }: NormalizedDetection): LanguageDetectionResult[] {
  const sorted = [...languages.entries()].sort((a, b) => b[1] - a[1]);
  const results: LanguageDetectionResult[] = [];
  let cumulative = 0;
  for (const [tag, value] of sorted) {
    if (value === 0) break;
    if (value < unknown) break;
    results.push({ detectedLanguage: tag, confidence: value });
    cumulative += value;
    if (cumulative >= 0.99) break;
  }
  results.push({ detectedLanguage: 'und', confidence: unknown });
  return results;
}

/**
 * The whole pipeline: a model's raw reply in, `detect()`'s own result
 * list out. Always returns at least one entry (the final `"und"` one);
 * unparseable input is `[{ detectedLanguage: "und", confidence: 1 }]`.
 */
export function detectLanguagesFromModelOutput(raw: string): LanguageDetectionResult[] {
  const parsed = parseModelObject(raw);
  if (parsed === null) return [{ detectedLanguage: 'und', confidence: 1 }];
  return applyResultAlgorithm(normalizeDetection(parsed));
}
