import type { PageToolAnnotations } from '../mcp/page-tools';

/**
 * A page tool's description for Harbor's built-in model, with the MCP
 * annotation hints the page set written out as the site's claims. The
 * built-in model's tool format has no field for them; the person's own agent
 * gets them as `annotations` instead (harbor-mcp, ACP). Hints inform the
 * model only: no Harbor gate reads them (docs/PAGE_TOOLS_FOR_AGENTS.md).
 *
 * Follows MCP's meaning: `destructiveHint` and `idempotentHint` count only
 * when the tool isn't read-only. A hint that isn't set is left unsaid.
 */
export function withToolHints(description: string, annotations?: PageToolAnnotations): string {
  if (!annotations) return description;
  const claims: string[] = [];
  const { readOnlyHint, destructiveHint, idempotentHint, openWorldHint } = annotations;
  if (readOnlyHint === true) {
    claims.push('only reads, changing nothing');
  } else {
    if (readOnlyHint === false) claims.push('can change things');
    if (destructiveHint === true) claims.push('may delete or overwrite things');
    if (destructiveHint === false) claims.push('only adds, never deleting or overwriting');
    if (idempotentHint === true) claims.push('has no further effect if repeated with the same input');
    if (idempotentHint === false) claims.push('may have a further effect each time it is repeated');
  }
  if (openWorldHint === true) claims.push('may reach services outside the site');
  if (openWorldHint === false) claims.push('stays within the site');
  if (claims.length === 0) return description;
  const text = description.trimEnd();
  const sentence = /[.!?]$/.test(text) ? text : `${text}.`;
  return `${sentence} The site says this tool ${claims.join('; ')}.`;
}
