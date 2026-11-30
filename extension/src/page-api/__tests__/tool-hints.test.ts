import { describe, expect, it } from 'vitest';
import { withToolHints } from '../tool-hints';

// Harbor's built-in model has no field for a page tool's WebMCP
// annotations, so the hints the page set go into the description, as the
// site's claims (https://webmachinelearning.github.io/webmcp/).

describe('withToolHints', () => {
  it('leaves the description alone when there are no hints', () => {
    expect(withToolHints('From tale.example: Scroll to an anchor')).toBe('From tale.example: Scroll to an anchor');
    expect(withToolHints('From tale.example: Scroll to an anchor', {})).toBe('From tale.example: Scroll to an anchor');
  });

  it('leaves the description alone when every hint is false or unset', () => {
    expect(withToolHints('From tale.example: Scroll', { readOnlyHint: false, consequentialHint: false, untrustedContentHint: false, debugging: false }))
      .toBe('From tale.example: Scroll');
  });

  it('says the site claims a read-only tool only reads', () => {
    expect(withToolHints('From tale.example: Where the reader is.', { readOnlyHint: true }))
      .toBe('From tale.example: Where the reader is. The site says this tool only reads, changing nothing.');
  });

  it('ends the description with a full stop before the hints', () => {
    expect(withToolHints('From tale.example: Where the reader is', { readOnlyHint: true }))
      .toBe('From tale.example: Where the reader is. The site says this tool only reads, changing nothing.');
  });

  it('states consequentialHint', () => {
    expect(withToolHints('d.', { consequentialHint: true }))
      .toBe('d. The site says this tool has consequences the person should confirm, such as purchases or sending messages.');
  });

  it('states untrustedContentHint', () => {
    expect(withToolHints('d.', { untrustedContentHint: true }))
      .toBe('d. The site says this tool returns content from outside the site that may be untrusted.');
  });

  it('states debugging', () => {
    expect(withToolHints('d.', { debugging: true }))
      .toBe('d. The site says this tool is for debugging.');
  });

  it('states every hint set together, in a fixed order', () => {
    expect(withToolHints('d.', { readOnlyHint: true, consequentialHint: true, untrustedContentHint: true, debugging: true }))
      .toBe('d. The site says this tool only reads, changing nothing; has consequences the person should confirm, such as purchases or sending messages; returns content from outside the site that may be untrusted; is for debugging.');
  });
});
