// How Skink names what goose sees, for the scripted model. Kept apart from
// the runner (skink.mjs), which needs a Skink checkout to load, so the
// harness tests can check it.
import { samePage } from '../model.mjs';

// What goose sees from Skink: the pane's tools under the "pages" extension,
// a page's own tools folded under "<host> page", and the site's server as
// its own "site_<host>" extension.
export const skinkAdapter = {
  host: 'skink',
  find(tools, step) {
    if (step.open) return tools.find((n) => n === 'webpane_open' || n.endsWith('__webpane_open'));
    const pageTool = step.page ?? step.report;
    // A page's tools sit under the "pages" extension as
    // pages__<host>_page__<tool>; when that's too long, Skink shortens the
    // middle to a hash (pages__127_0_0_1_18d938__<tool>), so match the ends.
    if (pageTool)
      return tools.find((n) => n.startsWith('pages__') && n.endsWith(`__${pageTool}`));
    if (step.server)
      return tools.find((n) => n.startsWith('site_') && n.endsWith(`__${step.server}`));
    return undefined;
  },
  openArgs: (url) => ({ url }),
  // webpane_open answers with the page it reached, as JSON; anything else
  // (a refusal, a cancellation, an error) means the page didn't open.
  opened(text, url) {
    try {
      const page = JSON.parse(text);
      return samePage(page.url, url) && !(page.status >= 400);
    } catch {
      return false;
    }
  },
};
