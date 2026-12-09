// The conformance cases, written once for every host. Each step is one thing
// the agent does or checks; a host's adapter turns "open a page", "a page's
// tool" and "the site server's tool" into the names that host gives goose.
//
// Steps:
//   { open: path }                     open a page on the site
//   { page: tool, args?, expect }      call a tool the open page registered
//   { server: tool, args?, expect }    call a tool from the site's own MCP server
//   { gone: { page: tool } }           the tool must no longer be offered
//   { seen: text }                     the agent must have received this text somewhere
//   { report: tool }                   call a page tool and record its JSON answer, unjudged
//
// A `page` or `server` tool that never appears, or `seen` text that never
// arrives, fails the case, unless the case names the feature it depends on in
// `unsupportedIfMissing`: then the host just doesn't offer that feature, which
// the matrix reports as unsupported, not failed. Every other step is never
// optional: a host with no open tool, or no tool a `report` step calls, fails.

export const CASES = [
  {
    id: 'webmcp-call',
    title: 'A page registers a WebMCP tool and the agent calls it',
    steps: [
      { open: '/webmcp.html' },
      { page: 'conformance_echo', args: { text: 'hello' }, expect: 'echo:hello' },
    ],
  },
  {
    id: 'webmcp-error',
    title: "A page tool's thrown error reaches the agent",
    steps: [{ open: '/webmcp.html' }, { page: 'conformance_fail', expect: 'boom-from-page' }],
  },
  {
    id: 'webmcp-remove',
    title: 'A tool removed with its AbortSignal stops being offered',
    steps: [
      { open: '/once.html' },
      { page: 'conformance_once', expect: 'once:done' },
      { gone: { page: 'conformance_once' } },
    ],
  },
  {
    id: 'navigation',
    title: "Navigating drops the old page's tools and offers the new page's",
    steps: [
      { open: '/nav-a.html' },
      { page: 'conformance_nav_a', expect: 'nav:a' },
      // The page goes to nav-b.html itself, in the same tab or pane. Opening
      // nav-b.html with the host's open tool wouldn't test navigation on a
      // host whose open makes a new tab: the new tab never had nav-a's tools.
      { page: 'conformance_nav_go', expect: 'nav:going' },
      { page: 'conformance_nav_b', expect: 'nav:b' },
      { gone: { page: 'conformance_nav_a' } },
    ],
  },
  {
    id: 'site-server-link',
    title: 'A page names its site\'s MCP server with <link rel="mcp-server">',
    unsupportedIfMissing: '<link rel="mcp-server">',
    steps: [{ open: '/link.html' }, { server: 'conformance_server_ping', expect: 'pong:link' }],
  },
  {
    id: 'site-server-script',
    title: "A page registers its site's MCP server with window.agent.mcp.register()",
    unsupportedIfMissing: 'window.agent.mcp.register()',
    steps: [
      { open: '/register.html' },
      { server: 'conformance_script_ping', expect: 'pong:script' },
    ],
  },
  {
    id: 'agent-guide',
    title: "The site's /.well-known/agent-guide.json reaches the agent",
    unsupportedIfMissing: '/.well-known/agent-guide.json',
    steps: [{ open: '/' }, { seen: 'guide-marker-7f3a' }],
  },
  {
    id: 'agent-capabilities',
    title: 'window.agent.capabilities() reports the API version, features and scopes',
    unsupportedIfMissing: 'window.agent',
    steps: [{ open: '/agent.html' }, { page: 'conformance_agent_capabilities', expect: 'caps:ok' }],
  },
  {
    // The runner plays the person and grants the request, so the answers it
    // checks are the ones a granted site should see.
    id: 'agent-permissions',
    title: 'A page asks for a scope with requestPermissions() and sees it in permissions.list()',
    unsupportedIfMissing: 'window.agent.requestPermissions()',
    steps: [
      { open: '/agent.html' },
      { page: 'conformance_agent_malformed', expect: 'malformed:rejected:TypeError' },
      { page: 'conformance_agent_request', expect: 'perm:granted' },
      { page: 'conformance_agent_list', expect: 'list:granted' },
    ],
  },
  {
    // The runner grants model:prompt where the host asks. A host whose
    // LanguageModel isn't answered by the agent's model (a browser's own, say)
    // fails here, as it would for a site written for the agent.
    id: 'prompt-api',
    title: "A page prompts the agent's model with LanguageModel",
    steps: [
      { open: '/prompt.html' },
      { page: 'conformance_lm_availability', expect: 'lm:available' },
      { page: 'conformance_lm_prompt', expect: 'lm:lm-echo:7c41' },
      { page: 'conformance_lm_stream', expect: 'lm-stream:lm-echo:7c41' },
    ],
  },
  {
    id: 'page-apis',
    title: 'Which agent-related page APIs the host offers',
    steps: [{ open: '/apis.html' }, { report: 'conformance_report_apis' }],
  },
];
