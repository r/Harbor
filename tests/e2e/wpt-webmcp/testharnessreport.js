// Harbor's testharnessreport.js for the WebMCP WPT conformance run.
//
// testharnessreport.js is testharness.js's own per-environment customization
// point (see https://web-platform-tests.org/writing-tests/testharness-api.html#harness-report):
// every environment that runs WPT tests supplies its own, instead of using
// WPT's own wptrunner-specific one. This file is original to Harbor, not
// copied from web-platform-tests/wpt.
//
// It stores results on `window.__wptResults` instead of posting to a
// wptrunner transport, so run.mjs can poll for them over RDP: an
// `evaluateJSAsync` call returns a grip for the returned promise, not its
// resolved value (see docs/agent-workflow.md's "Known pitfalls"), so results
// must land on `window` and be read back with a second, synchronous-looking
// evaluation.
(function () {
  const STATUS_NAMES = ['PASS', 'FAIL', 'TIMEOUT', 'NOTRUN', 'PRECONDITION_FAILED'];
  const nameFor = status => STATUS_NAMES[status] ?? String(status);

  window.__wptResults = { done: false, tests: [], harnessStatus: null };

  add_completion_callback((tests, harnessStatus) => {
    window.__wptResults = {
      done: true,
      harnessStatus: harnessStatus ? { status: nameFor(harnessStatus.status), message: harnessStatus.message ?? null } : null,
      tests: tests.map(test => ({
        name: test.name,
        status: nameFor(test.status),
        message: test.message ?? null,
      })),
    };
  });
})();
