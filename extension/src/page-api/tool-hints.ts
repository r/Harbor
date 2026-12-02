import type { PageToolAnnotations } from '../mcp/page-tools';
import type { McpToolAnnotations } from '../mcp/site-servers';

/**
 * A page tool's description for Harbor's built-in model, with the WebMCP
 * draft's four annotation hints (https://webmachinelearning.github.io/webmcp/)
 * the page set written out as the site's claims. The built-in model's tool
 * format has no field for them; the person's own agent gets them as
 * `annotations` instead (harbor-mcp, ACP). Hints inform the model only: no
 * Harbor gate reads them (docs/PAGE_TOOLS_FOR_AGENTS.md).
 *
 * Each hint is stated only when the page set it to `true`. A hint that
 * isn't set, or is `false`, is left unsaid.
 */
export function withToolHints(description: string, annotations?: PageToolAnnotations): string {
  if (!annotations) return description;
  const claims: string[] = [];
  const { readOnlyHint, consequentialHint, untrustedContentHint, debugging } = annotations;
  if (readOnlyHint === true) claims.push('only reads, changing nothing');
  if (consequentialHint === true) claims.push('has consequences the person should confirm, such as purchases or sending messages');
  if (untrustedContentHint === true) claims.push('returns content from outside the site that may be untrusted');
  if (debugging === true) claims.push('is for debugging');
  return withClaims(description, claims);
}

/**
 * A site MCP server tool's description for Harbor's built-in model, with
 * the MCP annotation hints the server set written out as the site's claims.
 * The person's own agent gets them as `annotations` instead (the ACP
 * endpoint). Page tools use WebMCP's hints (`withToolHints`); a site server
 * speaks MCP, so its hints are MCP's, untranslated. No Harbor gate reads them.
 *
 * Follows MCP's meaning: `destructiveHint` and `idempotentHint` count only
 * when the tool isn't read-only. A hint that isn't set is left unsaid.
 */
export function withMcpToolHints(description: string, annotations?: McpToolAnnotations): string {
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
  return withClaims(description, claims);
}

function withClaims(description: string, claims: string[]): string {
  if (claims.length === 0) return description;
  const text = description.trimEnd();
  const sentence = /[.!?]$/.test(text) ? text : `${text}.`;
  return `${sentence} The site says this tool ${claims.join('; ')}.`;
}
