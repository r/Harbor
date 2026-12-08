# Web Agent Control Demos

Self-contained demos that exercise active-tab interaction APIs. Each step increases complexity and uses the same-tab security model.

## Demos

- **Basic Actions** (`basic-actions/`) — Click, fill, and select on a simple form.
- **Multi-step Form** (`multi-step-form/`) — Validation and step transitions; the page waits on its own DOM changes, not a Web Agent API call.
- **Research Agent** (`research-agent/`) — Search the web (falling back to Wikipedia search), fetch the result pages with `agent.browser.fetch`, and synthesize with AI.

## APIs Covered

### Active Tab (same-page)
- `agent.browser.activeTab.click(selector)`
- `agent.browser.activeTab.fill(selector, value)`
- `agent.browser.activeTab.select(selector, value)`
- `agent.browser.activeTab.scroll(direction, amount?)`

### Web Fetch
- `agent.browser.fetch(url)` — Used by the Research Agent to fetch search result pages, with the `web:fetch` scope.

## Permissions & Flags

- `browser:activeTab.interact` — Required for click/fill/select/scroll.
- `web:fetch` — Required for the Research Agent's `agent.browser.fetch`.
- Feature flag: "Browser Interaction" must be enabled for active-tab interactions.
- Feature flag: "Browser Control" must be enabled for `agent.browser.fetch`.
