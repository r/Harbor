import { describe, expect, it } from 'vitest';
import { withMcpToolHints, withToolHints, withWebMcpOnlyToolHints } from '../tool-hints';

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

describe('withMcpToolHints', () => {
  it('leaves the description alone with no hints', () => {
    expect(withMcpToolHints('From shop.example: Search')).toBe('From shop.example: Search');
    expect(withMcpToolHints('From shop.example: Search', {})).toBe('From shop.example: Search');
  });

  it("states a read-only tool, ignoring the hints MCP says don't apply to one", () => {
    expect(withMcpToolHints('d', { readOnlyHint: true, destructiveHint: true, idempotentHint: false }))
      .toBe('d. The site says this tool only reads, changing nothing.');
  });

  it("states each of MCP's hints the server set, true or false", () => {
    expect(withMcpToolHints('d.', { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }))
      .toBe('d. The site says this tool can change things; may delete or overwrite things; has no further effect if repeated with the same input; may reach services outside the site.');
    expect(withMcpToolHints('d.', { destructiveHint: false, idempotentHint: false, openWorldHint: false }))
      .toBe('d. The site says this tool only adds, never deleting or overwriting; may have a further effect each time it is repeated; stays within the site.');
  });
});

// The ACP endpoint also sends all four hints as MCP `annotations`, but an MCP
// client may keep only MCP's (readOnlyHint), so the other three go into the
// description as well. readOnlyHint arrives as a field and isn't repeated.
describe('withWebMcpOnlyToolHints', () => {
  it('leaves the description alone with no hints, all hints false, or only readOnlyHint', () => {
    expect(withWebMcpOnlyToolHints('From tale.example: Scroll')).toBe('From tale.example: Scroll');
    expect(withWebMcpOnlyToolHints('From tale.example: Scroll', {})).toBe('From tale.example: Scroll');
    expect(withWebMcpOnlyToolHints('From tale.example: Scroll', { readOnlyHint: false, consequentialHint: false, untrustedContentHint: false, debugging: false }))
      .toBe('From tale.example: Scroll');
    expect(withWebMcpOnlyToolHints('From tale.example: Scroll', { readOnlyHint: true })).toBe('From tale.example: Scroll');
  });

  it('states the three WebMCP-only hints in the same words as the built-in model, without readOnlyHint', () => {
    const all = { readOnlyHint: true, consequentialHint: true, untrustedContentHint: true, debugging: true };
    expect(withWebMcpOnlyToolHints('From tale.example: Buy', all))
      .toBe('From tale.example: Buy. The site says this tool has consequences the person should confirm, such as purchases or sending messages; '
        + 'returns content from outside the site that may be untrusted; is for debugging.');
    expect(withToolHints('From tale.example: Buy', all))
      .toBe('From tale.example: Buy. The site says this tool only reads, changing nothing; has consequences the person should confirm, such as purchases or sending messages; '
        + 'returns content from outside the site that may be untrusted; is for debugging.');
  });
});
