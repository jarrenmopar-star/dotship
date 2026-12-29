export const MCP_ENDPOINT = "https://dotship-mcp.vercel.app/api/mcp";
export const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export function normalizeClaimName(raw) { return String(raw || "").trim().toLowerCase(); }
export function validClaimNameSyntax(raw) {
  const name = normalizeClaimName(raw);
  return /^[a-z][a-z0-9-]{2,29}$/.test(name) && !name.includes("--") && !name.endsWith("-");
}

export function buildLiveStats(registry, toolNames, limit = 8) {
  if (!registry || !Array.isArray(registry.claims) || !Array.isArray(registry.devices) || !Array.isArray(registry.templates) || !Array.isArray(registry.connectors)) {
    throw new TypeError("Registry must include claims, devices, templates, and connectors arrays.");
  }
  if (!Array.isArray(toolNames) || toolNames.some(name => typeof name !== "string" || !name)) throw new TypeError("Tool names must be non-empty strings.");
  if (!Number.isInteger(limit) || limit < 0 || limit > 100) throw new RangeError("Recent claim limit must be an integer from 0 to 100.");
  const countBy = key => Object.fromEntries([...new Set(registry.claims.map(x => String(x?.[key] || "unknown")))].sort().map(value => [value, registry.claims.filter(x => String(x?.[key] || "unknown") === value).length]));
  const recentClaims = [...registry.claims].filter(x => {
    if (typeof x?.claimed !== "string" || !/^\d{4}-\d\d-\d\d$/.test(x.claimed)) return false;
    const date = new Date(`${x.claimed}T00:00:00Z`);
    return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === x.claimed && typeof x.name === "string";
  })
    .sort((a, b) => b.claimed.localeCompare(a.claimed) || a.name.localeCompare(b.name)).slice(0, limit)
    .map(({ name, claimed, status, trust, template }) => ({ name, claimed, status, trust: trust || "unknown", template: template || "unknown" }));
  return { updated: registry.updated, totalClaims: registry.claims.length, devices: registry.devices.length, templates: registry.templates.length, connectors: registry.connectors.length, byStatus: countBy("status"), byTrust: countBy("trust"), recentClaims, mcpTools: [...toolNames] };
}

export function configFor(client) {
  const configs = {
    "Claude Code": `claude mcp add --transport http dotship ${MCP_ENDPOINT}`,
    Cursor: JSON.stringify({ mcpServers: { dotship: { url: MCP_ENDPOINT } } }, null, 2),
    "VS Code": JSON.stringify({ servers: { dotship: { type: "http", url: MCP_ENDPOINT } } }, null, 2),
    Codex: `[mcp_servers.dotship]\nurl = "${MCP_ENDPOINT}"`
  };
  if (!Object.hasOwn(configs, client)) throw new RangeError(`Unsupported MCP client: ${String(client)}`);
  return configs[client];
}
