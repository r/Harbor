/**
 * Chrome only: a MAIN-world marker, run as a classic script immediately
 * before injected.js in the same runtime content-script registration
 * (see chrome-injection.ts). chrome-injection.ts lists it in a
 * registration's `js` array only when the person's chosen backend means
 * Harbor's own globals — `LanguageModel` and, the same way, Summarizer,
 * Writer, Rewriter, Proofreader, Translator and LanguageDetector —
 * should replace Chrome's native ones on this page — never otherwise, so
 * a page where Harbor should stay out of the way never sees this script
 * run at all.
 *
 * Sets a single, valueless signal on `window`. injected.ts reads it and
 * deletes it as the very first thing its own registration block does, so
 * the property never survives long enough for a page script to observe
 * it (both scripts run at document_start, in this array order, strictly
 * before the page's own scripts get a turn) and never leaks anything
 * about the page, the person, or which backend was actually chosen —
 * only "override: yes".
 *
 * The property name is a bare literal, not an imported constant: both
 * this file and injected.ts build as standalone classic scripts (see
 * build.mjs's SCRIPT_INJECTED_FILES check), so there is no shared module
 * to hold one. Keep the two literals in sync by hand.
 */
export {};

(window as unknown as Record<string, unknown>).__harborChromeNativeLMOverride = true;
