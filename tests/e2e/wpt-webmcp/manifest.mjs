// Single source of truth for the WebMCP web-platform-tests conformance run.
// Pins the upstream commit, lists the files this runner fetches, and
// classifies every webmcp/ test file as applicable to a top-frame
// content-script polyfill, or N/A with a one-line reason.
//
// Re-pin WPT_COMMIT to update. The classification was done by reading each
// file's source at that commit (see RESULTS.md for the date and commit).

// web-platform-tests/wpt, pinned for reproducibility.
export const WPT_COMMIT = 'db1f949d93f29c04ae8e7f2c89722c748943cf85';
export const WPT_REPO = 'web-platform-tests/wpt';

// Harness and resource files fetched verbatim from WPT. Harbor's own
// testharnessreport.js (in this directory) is served instead of upstream's,
// since that file is the standard per-environment customization point.
export const RESOURCE_FILES = [
  'resources/testharness.js',
  'resources/idlharness.js',
  // Exposes `window.WebIDL2`, the global idlharness.js expects from the path
  // the webmcp idlharness test imports as `/resources/WebIDLParser.js`. WPT
  // itself has no file at that path any more; this is the replacement
  // bundle. Fetched once and served under both names.
  'resources/webidl2/lib/webidl2.js',
  'interfaces/webmcp.idl',
  'interfaces/html.idl',
  'interfaces/dom.idl',
  // Unused by any logic in the one applicable file that imports it
  // (register-tool-title.https.html never calls get_host_info()), but the
  // <script> tag must still resolve.
  'common/get-host-info.sub.js',
  'webmcp/resources/helpers.js',
  'webmcp/imperative/resources/helpers.js',
];

// Test files applicable to a top-frame-only content-script polyfill. Run
// every one of these and record pass/fail per subtest.
export const APPLICABLE_FILES = [
  'webmcp/idlharness.https.window.js',
  'webmcp/tool-activated-event.https.html',
  'webmcp/tool-cancel-event.https.html',
  'webmcp/imperative/getTools.https.html',
  'webmcp/imperative/getTools-imperative-annotations.https.html',
  'webmcp/imperative/getTools-imperative-schema.https.html',
  'webmcp/imperative/object-arguments.https.html',
  'webmcp/imperative/register_tool_signal.https.html',
  'webmcp/imperative/register_tool_toolchange.https.html',
  'webmcp/imperative/register_tool_with_empty_annotation.https.html',
  'webmcp/imperative/register_tool_with_schema.https.html',
  'webmcp/imperative/register_tool_no_schema.https.html',
  'webmcp/imperative/register_tool_name_validation.https.html',
  'webmcp/imperative/register_tool_description_validation.https.html',
  'webmcp/imperative/register_tool_invalid_json_schema.https.html',
  'webmcp/imperative/register-tool-title.https.html',
  'webmcp/imperative/register-tool-input-schema-registers-same-name.https.html',
  'webmcp/imperative/duplicate_tool_registration.https.html',
  'webmcp/imperative/tool-re-registration-race.https.html',
  'webmcp/imperative/executeTool-abort.https.html',
  'webmcp/imperative/executeTool-invalid-dictionary.https.html',
  'webmcp/imperative/executeTool-error-window-onerror.https.html',
  'webmcp/imperative/executeTool-unregister-resolution-race.https.html',
  'webmcp/imperative/exposedTo-invalid-origins.https.html',
  // Each has some subtests applicable to a top-frame-only polyfill and some
  // that aren't (iframes, cross-origin, Permissions Policy) — see
  // SUBTEST_NOT_APPLICABLE below, which names the ones that aren't.
  'webmcp/imperative/model_context.https.html',
  'webmcp/imperative/wait-for-tools-until.https.html',
];

/**
 * Per-subtest exclusions for a file that's otherwise applicable: a subtest
 * name to a one-line reason, for the subtests within an APPLICABLE_FILES
 * entry that still need iframes, cross-origin hosts, or Permissions Policy.
 * RESULTS.md counts these separately from the file's own pass/fail numbers
 * and lists them with NOT_APPLICABLE's reasons.
 */
export const SUBTEST_NOT_APPLICABLE = {
  'webmcp/imperative/model_context.https.html': [
    {
      name: 'createHTMLDocument().modelContext rejects tool operations with InvalidStateError, with active document first',
      reason: 'needs a working ModelContext in a same-origin iframe; Harbor injects only into the top frame',
    },
    {
      name: 'createHTMLDocument().modelContext rejects tool operations with InvalidStateError, with inactive document first',
      reason: 'needs a working ModelContext in a same-origin iframe; Harbor injects only into the top frame',
    },
  ],
  'webmcp/imperative/wait-for-tools-until.https.html': [
    {
      name: 'waitForToolsUntil() throws NotAllowedError when the tools permissions policy is disabled',
      reason: "needs a cross-origin iframe and Permissions Policy; Harbor injects only into the top frame",
    },
  ],
};

// `webmcp/idlharness.https.window.js` is a `.window.js` test: WPT's own
// server wraps it in a generated HTML document with testharness.js and the
// META-declared scripts. We reproduce that wrapping ourselves (server.mjs
// generates it from this template), since we aren't running WPT's server.
export const WINDOW_JS_WRAPPERS = {
  'webmcp/idlharness.https.window.js': {
    url: 'webmcp/idlharness.https.window-wrapper.html',
    scripts: ['/resources/testharness.js', '/resources/testharnessreport.js', '/resources/WebIDLParser.js', '/resources/idlharness.js'],
  },
};

// Every other webmcp/ test file at the pinned commit, with a one-line reason
// it doesn't apply to Harbor's top-frame-only content-script polyfill.
export const NOT_APPLICABLE = [
  // The declarative form API (tools declared via HTML attributes on a
  // <form>, rather than registerTool()) isn't implemented — Harbor's
  // document.modelContext only covers the imperative API.
  ...[
    'adopt-form-from-removed-iframe.https.html',
    'duplicate-tool-name.https.html',
    'executeTool-abort.https.html',
    'executeTool-detach-toolactivated.https.html',
    'executeTool-flexible-types.https.html',
    'executeTool-invalid-input.https.html',
    'executeTool-navigation.https.html',
    'executeTool-no-autosubmit.https.html',
    'executeTool-pseudo-classes.https.html',
    'executeTool-respondWith-circular-object.https.html',
    'executeTool-respondWith-reject.https.html',
    'executeTool-respondWith-unserializable.https.html',
    'executeTool-respondWith.https.html',
    'execute_tool_change_event.https.html',
    'execute_tool_submit_from_js.https.html',
    'form_removal_submit_crash.https.html',
    'getTools-declarative-schema.https.html',
    'name-collision-with-imperative-tool.https.html',
    'no-frame-documents.https.html',
    'opaque-origin-tools.https.html',
    'sandboxed-iframe.https.html',
    'select-multiple-events.https.html',
    'toolchange-on-attribute-mutation.https.html',
    'toolchange-on-control-add-remove.https.html',
    'toolchange-on-name-change.https.html',
    'unregister-during-executeTool.https.html',
  ].map(name => ({
    path: `webmcp/declarative/${name}`,
    reason: "the declarative form API isn't in Harbor's document.modelContext and isn't implemented",
  })),

  // Needs iframes or cross-frame exposure. Harbor injects into the top frame
  // only (`all_frames: false`).
  ...[
    'detached-frame-executeTool.https.html',
    'detached-frame-getTools.https.html',
    'detached-frame-modelContext.https.html',
    'detached-frame-registerTool.https.html',
    'detached-frame-waitForToolsUntil.https.html',
    'executeTool-across-trees.https.html',
    'executeTool-caller-navigate-abort.https.html',
    'executeTool-detach-toolactivated.https.html',
    'executeTool-detach-toolcancel.https.html',
    'executeTool-events.https.html',
    'executeTool-reentrant-cancellation.https.html',
    'executeTool-signal-cross-origin.https.html',
    'executeTool-target-detachment.https.html',
    'executeTool-target-navigation.https.html',
    'exposedTo-cross-origin-child.https.html',
    'exposedTo-defaults-cross-origin.https.html',
    'exposedTo-defaults-same-origin.https.html',
    'exposedTo-multiple-children.https.html',
    'exposedTo-window-open.https.html',
    'initial-about-blank-replacement-register-tool.https.html',
    'initial-about-blank-replacement-removes-tools.https.html',
    'initial-about-blank-shared-tool.https.html',
    'javascript-url-document-replacement.https.html',
    'opaque-origin-tools.https.html',
    'same-origin-iframe-registerTool-regression.https.html',
  ].map(name => ({ path: `webmcp/imperative/${name}`, reason: 'needs iframes or cross-frame exposure; Harbor injects only into the top frame' })),

  // Needs the WPT server's `.sub` host substitution and real cross-origin
  // hosts (get_host_info()), as well as iframes.
  ...[
    'getTools-filtering.https.html',
    'unregister-during-executeTool.https.html',
  ].map(name => ({ path: `webmcp/imperative/${name}`, reason: "needs the WPT server's .sub substitution and cross-origin hosts (get_host_info()), plus iframes" })),

  // These files have no testharness.js and no assertions: pass/fail for
  // them is "did the browser process survive", which needs a crash
  // detecting runner, not ours.
  ...[
    'abort-signal-after-iframe-removal-crash.https.html',
    'cancel-reentrancy-crash.https.html',
    'executeTool-same-document-navigation-crash.https.html',
    'register-tool-input-schema-removes-iframe-crash.https.html',
    'wait-for-tools-until-detach-crash.https.html',
  ].map(name => ({ path: `webmcp/imperative/${name}`, reason: 'crash test: no testharness.js assertions, needs a crash-detecting runner' })),

  { path: 'webmcp/imperative/permissions-policy.https.html', reason: 'needs Permissions Policy (and iframes) to disable/enable the tools feature' },

  {
    path: 'webmcp/imperative/non-secure.html',
    reason: "needs a genuinely non-secure origin; 127.0.0.1 is a potentially-trustworthy (secure-context) origin even over plain HTTP, so this runner can't produce the insecure context the test requires",
  },
];
