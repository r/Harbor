/**
 * A tool's identity, the same on every path: `serverId/name`.
 *
 * Server IDs never contain `/` (`page:<host>`, `site:<host>:<slug>`, and
 * installed servers' IDs, which `addServer` and the bridge's
 * `mcp.register_tools` refuse otherwise), so the identity splits at the first
 * `/` and a tool name may contain `/` itself. This is the form a site names tools in
 * `agent.requestPermissions({ tools })`, and the form the allowlist stores.
 *
 * A model or an MCP client can't take that form as a tool name, so each path
 * that offers tools gives them names in its target's alphabet with
 * `uniqueToolName`, and keeps its own map from that name back to the tool.
 */

export function toolId(serverId: string, name: string): string {
  return `${serverId}/${name}`;
}

/** `serverId/name` → its parts, splitting at the first `/`; null if there's no server part. */
export function parseToolId(id: string): { serverId: string; name: string } | null {
  const slash = id.indexOf('/');
  if (slash <= 0 || slash === id.length - 1) return null;
  return { serverId: id.slice(0, slash), name: id.slice(slash + 1) };
}

/** Why `serverId` can't name a server, or null if it can: it would break the split at the first `/`. */
export function serverIdError(serverId: string): string | null {
  return serverId.includes('/') ? `Server ID "${serverId}" can't contain "/"` : null;
}

/** The tool's own name, for display: everything after the server part. */
export function toolDisplayName(id: string): string {
  return parseToolId(id)?.name ?? id;
}

/** The names a target accepts: which characters, and how many. */
export interface ToolNameRule {
  invalid: RegExp;
  maxLength: number;
}

/** Model tool-calling APIs: OpenAI's limit of 64, and no `.` or `-` for the strictest providers. */
export const MODEL_TOOL_NAME: ToolNameRule = { invalid: /[^A-Za-z0-9_]/g, maxLength: 64 };

/** MCP's tool-name alphabet and length. */
export const MCP_TOOL_NAME: ToolNameRule = { invalid: /[^A-Za-z0-9_.-]/g, maxLength: 128 };

/**
 * `base` made valid under `rule`, with a numbered suffix if the name is
 * already in `taken`, so every name maps to exactly one tool. The name is
 * added to `taken`.
 */
export function uniqueToolName(base: string, taken: Set<string>, rule: ToolNameRule): string {
  const safe = base.replace(rule.invalid, '_').slice(0, rule.maxLength) || '_';
  let name = safe;
  for (let n = 2; taken.has(name); n++) {
    const suffix = `_${n}`;
    name = `${safe.slice(0, Math.max(0, rule.maxLength - suffix.length))}${suffix}`;
  }
  taken.add(name);
  return name;
}
