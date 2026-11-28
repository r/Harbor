import { describe, expect, it } from 'vitest';
import { withToolHints } from '../tool-hints';

// Harbor's built-in model has no field for a page tool's MCP annotations, so
// the hints the page set go into the description, as the site's claims.

describe('withToolHints', () => {
  it('leaves the description alone when there are no hints', () => {
    expect(withToolHints('From tale.example: Scroll to an anchor')).toBe('From tale.example: Scroll to an anchor');
    expect(withToolHints('From tale.example: Scroll to an anchor', {})).toBe('From tale.example: Scroll to an anchor');
    expect(withToolHints('From tale.example: Scroll', { title: 'Scroll' })).toBe('From tale.example: Scroll');
  });

  it('says the site claims a read-only tool only reads', () => {
    expect(withToolHints('From tale.example: Where the reader is.', { readOnlyHint: true }))
      .toBe('From tale.example: Where the reader is. The site says this tool only reads, changing nothing.');
  });

  it('ends the description with a full stop before the hints', () => {
    expect(withToolHints('From tale.example: Where the reader is', { readOnlyHint: true }))
      .toBe('From tale.example: Where the reader is. The site says this tool only reads, changing nothing.');
  });

  it('ignores destructiveHint and idempotentHint on a read-only tool, as MCP does', () => {
    expect(withToolHints('d.', { readOnlyHint: true, destructiveHint: true, idempotentHint: false }))
      .toBe('d. The site says this tool only reads, changing nothing.');
  });

  it('states each hint set on a tool that can change things', () => {
    expect(withToolHints('d.', { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }))
      .toBe('d. The site says this tool can change things; only adds, never deleting or overwriting; has no further effect if repeated with the same input; stays within the site.');
    expect(withToolHints('d.', { destructiveHint: true, idempotentHint: false, openWorldHint: true }))
      .toBe('d. The site says this tool may delete or overwrite things; may have a further effect each time it is repeated; may reach services outside the site.');
  });
});
