# WebMCP web-platform-tests conformance run

Generated 2026-12-01 against [web-platform-tests/wpt@db1f949d93f2](https://github.com/web-platform-tests/wpt/tree/db1f949d93f29c04ae8e7f2c89722c748943cf85/webmcp).

Run with `npm run test:wpt-webmcp` from `tests/e2e/`. See `README.md` in this directory for what this covers and why.

**Remaining failures below are a recorded spec-versus-WPT divergence** (`executeTool()`'s JSON-serialized result — see that section below), not a load-timing artifact: injected.ts runs as a main-world content script at `document_start`, so `document.modelContext` is already there before any of these test files' own first script runs.

## Counts

- Applicable files: 26 (23 fully passing)
- Subtests: 127/131 passed
- Not applicable: 60 files

## Applicable files

| File | Status | Subtests | Failing subtest messages |
| --- | --- | --- | --- |
| `webmcp/idlharness.https.window.js` | ok | 53/53 | — |
| `webmcp/tool-activated-event.https.html` | ok | 4/4 | — |
| `webmcp/tool-cancel-event.https.html` | ok | 4/4 | — |
| `webmcp/imperative/getTools.https.html` | ok | 1/1 | — |
| `webmcp/imperative/getTools-imperative-annotations.https.html` | ok | 4/4 | — |
| `webmcp/imperative/getTools-imperative-schema.https.html` | ok | 2/2 | — |
| `webmcp/imperative/object-arguments.https.html` | ok | 0/1 | **tool execution requires a JSON Object input argument; and Arrays are Objects** (FAIL): assert_equals: expected "Success" but got "\"Success\"" |
| `webmcp/imperative/register_tool_signal.https.html` | ok | 4/4 | — |
| `webmcp/imperative/register_tool_toolchange.https.html` | ok | 1/1 | — |
| `webmcp/imperative/register_tool_with_empty_annotation.https.html` | ok | 1/1 | — |
| `webmcp/imperative/register_tool_with_schema.https.html` | ok | 4/4 | — |
| `webmcp/imperative/register_tool_no_schema.https.html` | ok | 1/1 | — |
| `webmcp/imperative/register_tool_name_validation.https.html` | ok | 2/2 | — |
| `webmcp/imperative/register_tool_description_validation.https.html` | ok | 2/2 | — |
| `webmcp/imperative/register_tool_invalid_json_schema.https.html` | ok | 8/8 | — |
| `webmcp/imperative/register-tool-title.https.html` | ok | 3/3 | — |
| `webmcp/imperative/register-tool-input-schema-registers-same-name.https.html` | ok | 1/1 | — |
| `webmcp/imperative/duplicate_tool_registration.https.html` | ok | 1/1 | — |
| `webmcp/imperative/tool-re-registration-race.https.html` | ok | 1/1 | — |
| `webmcp/imperative/executeTool-abort.https.html` | ok | 5/7 | **executeTool() provides a non-aborted default AbortSignal when called without options** (FAIL): assert_equals: expected "success" but got "\"success\""<br>**concurrent executions of the same tool have independent AbortSignals** (FAIL): assert_equals: expected "exec2 result" but got "\"exec2 result\"" |
| `webmcp/imperative/executeTool-invalid-dictionary.https.html` | ok | 2/2 | — |
| `webmcp/imperative/executeTool-error-window-onerror.https.html` | ok | 6/6 | — |
| `webmcp/imperative/executeTool-unregister-resolution-race.https.html` | ok | 1/1 | — |
| `webmcp/imperative/exposedTo-invalid-origins.https.html` | ok | 11/12 | **Aborting a signal from a rejected registration must not unregister a later valid tool with the same name** (FAIL): assert_equals: Executing the cached RegisteredTool must run callback2 expected "callback2" but got "\"callback2\"" |
| `webmcp/imperative/model_context.https.html` | ok | 2/2 | *2 subtest(s) excluded — see "Not applicable subtests" below* |
| `webmcp/imperative/wait-for-tools-until.https.html` | ok | 3/3 | *1 subtest(s) excluded — see "Not applicable subtests" below* |

## Not applicable

| File | Reason |
| --- | --- |
| `webmcp/declarative/adopt-form-from-removed-iframe.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/duplicate-tool-name.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-abort.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-detach-toolactivated.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-flexible-types.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-invalid-input.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-navigation.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-no-autosubmit.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-pseudo-classes.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-respondWith-circular-object.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-respondWith-reject.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-respondWith-unserializable.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/executeTool-respondWith.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/execute_tool_change_event.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/execute_tool_submit_from_js.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/form_removal_submit_crash.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/getTools-declarative-schema.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/name-collision-with-imperative-tool.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/no-frame-documents.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/opaque-origin-tools.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/sandboxed-iframe.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/select-multiple-events.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/toolchange-on-attribute-mutation.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/toolchange-on-control-add-remove.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/toolchange-on-name-change.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/declarative/unregister-during-executeTool.https.html` | the declarative form API isn't in Harbor's document.modelContext and isn't implemented |
| `webmcp/imperative/detached-frame-executeTool.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/detached-frame-getTools.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/detached-frame-modelContext.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/detached-frame-registerTool.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/detached-frame-waitForToolsUntil.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-across-trees.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-caller-navigate-abort.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-detach-toolactivated.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-detach-toolcancel.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-events.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-reentrant-cancellation.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-signal-cross-origin.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-target-detachment.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/executeTool-target-navigation.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/exposedTo-cross-origin-child.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/exposedTo-defaults-cross-origin.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/exposedTo-defaults-same-origin.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/exposedTo-multiple-children.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/exposedTo-window-open.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/initial-about-blank-replacement-register-tool.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/initial-about-blank-replacement-removes-tools.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/initial-about-blank-shared-tool.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/javascript-url-document-replacement.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/opaque-origin-tools.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/same-origin-iframe-registerTool-regression.https.html` | needs iframes or cross-frame exposure; Harbor injects only into the top frame |
| `webmcp/imperative/getTools-filtering.https.html` | needs the WPT server's .sub substitution and cross-origin hosts (get_host_info()), plus iframes |
| `webmcp/imperative/unregister-during-executeTool.https.html` | needs the WPT server's .sub substitution and cross-origin hosts (get_host_info()), plus iframes |
| `webmcp/imperative/abort-signal-after-iframe-removal-crash.https.html` | crash test: no testharness.js assertions, needs a crash-detecting runner |
| `webmcp/imperative/cancel-reentrancy-crash.https.html` | crash test: no testharness.js assertions, needs a crash-detecting runner |
| `webmcp/imperative/executeTool-same-document-navigation-crash.https.html` | crash test: no testharness.js assertions, needs a crash-detecting runner |
| `webmcp/imperative/register-tool-input-schema-removes-iframe-crash.https.html` | crash test: no testharness.js assertions, needs a crash-detecting runner |
| `webmcp/imperative/wait-for-tools-until-detach-crash.https.html` | crash test: no testharness.js assertions, needs a crash-detecting runner |
| `webmcp/imperative/permissions-policy.https.html` | needs Permissions Policy (and iframes) to disable/enable the tools feature |
| `webmcp/imperative/non-secure.html` | needs a genuinely non-secure origin; 127.0.0.1 is a potentially-trustworthy (secure-context) origin even over plain HTTP, so this runner can't produce the insecure context the test requires |

## Not applicable subtests (within an otherwise applicable file)

Most of a file's subtests are applicable, but these specific ones still need iframes, cross-origin hosts, or Permissions Policy, so they are excluded from the counts above and not run as part of this file's own pass/fail numbers.

| File | Subtest | Reason |
| --- | --- | --- |
| `webmcp/imperative/model_context.https.html` | createHTMLDocument().modelContext rejects tool operations with InvalidStateError, with active document first | needs a working ModelContext in a same-origin iframe; Harbor injects only into the top frame |
| `webmcp/imperative/model_context.https.html` | createHTMLDocument().modelContext rejects tool operations with InvalidStateError, with inactive document first | needs a working ModelContext in a same-origin iframe; Harbor injects only into the top frame |
| `webmcp/imperative/wait-for-tools-until.https.html` | waitForToolsUntil() throws NotAllowedError when the tools permissions policy is disabled | needs a cross-origin iframe and Permissions Policy; Harbor injects only into the top frame |

## Spec-versus-WPT: executeTool()'s result

The WebMCP draft's `executeTool()` resolves to the JSON serialization of the tool's result — a JSON *string*, so a string result like `"Success"` serializes to `'"Success"'`, with the quote characters included. Several of this directory's applicable WPT files (for example `object-arguments.https.html`, `executeTool-abort.https.html`) instead assert the bare, unquoted result (`assert_equals(result, "Success")`), which only holds if `executeTool()` returns the value itself rather than its JSON form. Harbor follows the spec text here, not these WPT files: this is a recorded spec-versus-WPT divergence, not a Harbor bug.

