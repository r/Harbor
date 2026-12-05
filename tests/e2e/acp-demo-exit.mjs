// test-acp-demo.mjs exits with this code when its agent isn't configured or
// installed, so run-acp-demos.mjs can record a skip rather than a pass. 77
// is the conventional "skipped" exit code (Automake, Meson).
export const EXIT_SKIP = 77;
