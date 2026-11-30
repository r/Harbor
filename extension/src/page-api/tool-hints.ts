import type { PageToolAnnotations } from '../mcp/page-tools';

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
  if (claims.length === 0) return description;
  const text = description.trimEnd();
  const sentence = /[.!?]$/.test(text) ? text : `${text}.`;
  return `${sentence} The site says this tool ${claims.join('; ')}.`;
}
