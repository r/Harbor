# WebMCP web-platform-tests conformance run

Runs the parts of the WebMCP [web-platform-tests](https://github.com/web-platform-tests/wpt)
(`webmcp/`) that apply to Harbor's `document.modelContext` polyfill, and
records the pass rate. This is a conformance check against the upstream test
suite, not a fix in itself — see `../../../docs/agent-workflow.md` for how
this project tracks fixing what it finds.

## What this covers

Harbor injects `document.modelContext` as a content script into the top
frame only (`all_frames: false` in the extension manifest). That's a known,
deliberate limit of a content-script polyfill: it has no way to reach other
frames, other origins, or the browser's own cross-origin and permissions-policy
machinery. `manifest.mjs` classifies every WebMCP test file at the pinned
commit as either applicable to that shape, or not applicable with a one-line
reason (iframes/cross-frame exposure, `.sub` cross-origin hosts, the
declarative form API (out of scope — Harbor's imperative `registerTool()`
surface matches the draft; the declarative form-inferred surface is a
separate, later addition this doesn't cover), a crash test, or Permissions
Policy). A file can also be applicable overall but still have a handful of
its own subtests that need iframes, cross-origin hosts, or Permissions
Policy (`SUBTEST_NOT_APPLICABLE` in `manifest.mjs`); those are excluded from
that file's own numbers and listed separately, by name. Every applicable
file (and subtest) is run; `RESULTS.md` records the outcome per file and per
subtest, and lists every N/A file or subtest with its reason.

## How it works

1. `fetch.mjs` fetches the applicable test files and the harness/resource
   files they need, at a pinned `web-platform-tests/wpt` commit, into a
   gitignored cache (`.cache/<commit>/`). Nothing from WPT is vendored into
   the repo; WPT is 3-clause BSD licensed, and this avoids carrying its
   license notice here at all by never committing its bytes.
2. `server.mjs` serves that cache on `http://127.0.0.1:8793` (checked free on
   both IPv4 and IPv6 first; bound to `127.0.0.1`, not `localhost`). It
   serves Harbor's own `testharnessreport.js` (this directory, original
   code) in place of the fetched one — that file is testharness.js's own
   per-environment customization point, not test content — and generates the
   minimal wrapper HTML that WPT's own server would generate for the one
   `.window.js` test.
3. `run.mjs` builds on `127.0.0.1` being a secure context (loopback
   addresses are potentially-trustworthy origins per the Secure Contexts
   spec even over plain HTTP), so the `.https.html` tests run without a
   certificate. It launches Firefox with Harbor's `dist-firefox` build in a
   fresh temporary profile (`scripts/firefox-runner.mjs`, the same launcher
   `tests/e2e`'s other browser tests use), navigates to each applicable test
   in turn, and polls `window.__wptResults` (set by `testharnessreport.js`'s
   `add_completion_callback` hook) over the remote debugging protocol.
   `evaluateJSAsync` hands back a grip for the returned promise, not its
   resolved value, so results are read back from `window` rather than from
   the evaluation's own return — see docs/agent-workflow.md's "Known
   pitfalls".
4. Results are written to `RESULTS.md` in this directory.

## Running it

```sh
cd tests/e2e
npm run test:wpt-webmcp
```

Requires the Firefox build (`cd extension && npm run build`) and network
access to `raw.githubusercontent.com`. Run under a kill-safe timeout, for
example `timeout -s KILL 600 npm run test:wpt-webmcp`. Pass `--keep-open` to
leave the result Firefox window open for inspection; otherwise the browser,
the local server, and the temporary profile are all cleaned up when the run
ends.

Pass `--gate-on-model-context` (`npm run test:wpt-webmcp:gated`, or
`npm run test:wpt-webmcp -- --gate-on-model-context`) to also run a second,
diagnostic pass that holds every test behind one extra check waiting for
`document.modelContext` to exist, so the load-timing limit below (see
"Known limits") can't hide what the rest of a test otherwise checks.
`RESULTS.md` then reports both numbers, the diagnostic one clearly labeled.
This flag is off by default because it changes what's being measured — the
page as it sees the API today, not with load timing set aside — and running
it doubles how long the whole thing takes.

## Updating the pinned commit

Re-pin `WPT_COMMIT` in `manifest.mjs` to a newer `web-platform-tests/wpt`
commit, then re-read every file under `webmcp/` at that commit (file names
and contents can change) and update `APPLICABLE_FILES`/`NOT_APPLICABLE`
accordingly before trusting a new `RESULTS.md`.

## Known limits

- Any failure classed under "needs iframes or cross-frame exposure" reflects
  Harbor's top-frame-only polyfill, not something this run can fix. The same
  applies to the per-subtest exclusions above (`SUBTEST_NOT_APPLICABLE`).
- In Firefox, the `<script>` Harbor's content script inserts to inject
  `document.modelContext` only runs once the page's own parser has
  finished — deterministically, not depending on network timing — so a
  WPT file's parse-time script never sees it. `RESULTS.md`'s "Root cause"
  section has the direct reproduction. `--gate-on-model-context` (above)
  runs a second pass that sets this aside.
- `registerTool()`'s `exposedTo` validates each entry (an invalid URL, or an
  origin that isn't potentially trustworthy, rejects with `SecurityError`)
  and accepts a valid, trustworthy one — it has no effect, since there's no
  other frame for it to reach, but it no longer always rejects.
- `executeTool()`'s result is the JSON serialization of what the tool
  returned, per the spec text, which several WPT files assert as the bare
  value instead — a recorded spec-versus-WPT divergence, not a Harbor bug
  (see `RESULTS.md`'s "Spec-versus-WPT" section).
- This isn't a substitute for running the real WPT test runner (`wpt run`)
  against a built extension; it's a lighter-weight, Harbor-specific harness
  that reuses Harbor's own Firefox launcher instead of WPT's server and
  multi-host setup.
