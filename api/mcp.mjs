// DotShip hosted MCP endpoint — Cloudflare Worker, zero deps.
// Read-only registry tools; device_action state-changing = pending-approval, never executes.
const REG = "https://jarrenmopar-star.github.io/dotship/registry.json";
let cache = null, cacheAt = 0;
async function registry() {
  if (cache && Date.now() - cacheAt < 300000) return cache;
  const r = await fetch(REG); cache = await r.json(); cacheAt = Date.now(); return cache;
}
const NAME_RE = /^[a-z][a-z0-9-]{2,29}$/;
function checkName(reg, raw) {
  const name = String(raw || "").trim().toLowerCase();
  if (!NAME_RE.test(name) || name.includes("--") || name.endsWith("-"))
    return { name, available: false, reason: "Use 3-30 chars: lowercase letters, numbers, single hyphens; start with a letter." };
  if ((reg.reserved || []).includes(name)) return { name, available: false, reason: "Reserved by DotShip." };
  if (reg.claims.some(c => c.name === name)) return { name, available: false, reason: "Already claimed." };
  return { name, available: true, handle: "@" + name, reason: "Available to claim." };
}
const str=(description,extra={})=>({type:"string",description,...extra}); const tool=(name,description,properties={},required=[])=>({name,description,inputSchema:{type:"object",properties,required,additionalProperties:false},tool("list_templates","List DotShip site templates (id, title, blurb) that a claimed name can ship with. Takes no arguments."),tool("get_template","Get one DotShip template by id, including its sections and claim next steps.",{id:str("Template id from list_templates, e.g. builder-card.",{minLength:1})},["id"]),tool("list_registry","List claimed DotShip builder names in the public registry with template, trust, and capabilities. Takes no arguments."),tool("preview_claim","Preview the registry entry and site a claim would create, without claiming anything.",{name:str("Builder name to preview a claim for.",NAME),template:str("Template id the previewed claim would ship with.",{minLength:1}),owner:str("Optional owner handle shown on the previewed registry entry.")},["name","template"]),tool("validate_claim","Validate a proposed claim (name rules, availability, template exists) and return errors or the exact next step.",{name:str("Builder name the proposed claim would register.",NAME),template:str("Template id the proposed claim would use; must exist in list_templates.",{minLength:1})},["name","template"]),tool("list_connectors","List DotShip device/transport connectors (name, type, description) agents can attach to a claimed name. Takes no arguments."),tool("connector_config","Get setup instructions for one connector, with your MCP endpoint substituted into the snippet.",{connector:str("Connector name from list_connectors, case-insensitive.",{minLength:1}),endpoint:str("Optional MCP endpoint URL to embed in the config snippet.",{format:"uri"})},["connector"]),tool("list_devices","List devices registered to claimed DotShip names, with role, connector, and capabilities. Takes no arguments."),tool("device_status","Get status and capabilities of the device registered to a claimed DotShip name.",{name:str("Claimed builder name whose registered device to inspect.",NAME)},["name"]),tool("device_action","Request an allowlisted action on a claimed name device; read-only actions answer immediately, state-changing ones return pending-approval and never execute without human approval.",{name:str("Claimed builder name whose device should receive the action.",NAME),action:str("Allowlisted device action to request.",{enum:["status","capabilities","queue-depth","play","pause","eject","sync","restart","power"]})},["name","action"]),tool("resolve_name","Resolve a DotShip builder name to its registry entry, handle, capabilities, and resolve URL.",{name:str("Builder name to resolve against the registry.",NAME)},["name"]),tool("verify_name","Check whether a claimed DotShip name is verified-owner trust, and when it was last checked.",{name:str("Claimed builder name whose verification trust to check.",NAME)},["name"]),tool("search_capability","Search claimed DotShip names whose capabilities contain a capability keyword.",{capability:str("Capability keyword to search for, e.g. mcp, video, or storage.",{minLength:1})},["capability"]) ];tool("list_templates","List DotShip site templates (id, title, blurb) that a claimed name can ship with. Takes no arguments."),tool("get_template","Get one DotShip template by id, including its sections and claim next steps.",{id:str("Template id from list_templates, e.g. builder-card.",{minLength:1})},["id"]),tool("list_registry","List claimed DotShip builder names in the public registry with template, trust, and capabilities. Takes no arguments."),tool("preview_claim","Preview the registry entry and site a claim would create, without claiming anything.",{name:str("Builder name to preview a claim for.",NAME),template:str("Template id the previewed claim would ship with.",{minLength:1}),owner:str("Optional owner handle shown on the previewed registry entry.")},["name","template"]),tool("validate_claim","Validate a proposed claim (name rules, availability, template exists) and return errors or the exact next step.",{name:str("Builder name the proposed claim would register.",NAME),template:str("Template id the proposed claim would use; must exist in list_templates.",{minLength:1})},["name","template"]),tool("list_connectors","List DotShip device/transport connectors (name, type, description) agents can attach to a claimed name. Takes no arguments."),tool("connector_config","Get setup instructions for one connector, with your MCP endpoint substituted into the snippet.",{connector:str("Connector name from list_connectors, case-insensitive.",{minLength:1}),endpoint:str("Optional MCP endpoint URL to embed in the config snippet.",{format:"uri"})},["connector"]),tool("list_devices","List devices registered to claimed DotShip names, with role, connector, and capabilities. Takes no arguments."),tool("device_status","Get status and capabilities of the device registered to a claimed DotShip name.",{name:str("Claimed builder name whose registered device to inspect.",NAME)},["name"]),tool("device_action","Request an allowlisted action on a claimed name device; read-only actions answer immediately, state-changing ones return pending-approval and never execute without human approval.",{name:str("Claimed builder name whose device should receive the action.",NAME),action:str("Allowlisted device action to request.",{enum:["status","capabilities","queue-depth","play","pause","eject","sync","restart","power"]})},["name","action"]),tool("resolve_name","Resolve a DotShip builder name to its registry entry, handle, capabilities, and resolve URL.",{name:str("Builder name to resolve against the registry.",NAME)},["name"]),tool("verify_name","Check whether a claimed DotShip name is verified-owner trust, and when it was last checked.",{name:str("Claimed builder name whose verification trust to check.",NAME)},["name"]),tool("search_capability","Search claimed DotShip names whose capabilities contain a capability keyword.",{capability:str("Capability keyword to search for, e.g. mcp, video, or storage.",{minLength:1})},["capability"]) ];
async function callTool(reg, name, a = {}) {
  switch (name) {
    case "check_name": return checkName(reg, a.name);
    case "suggest_names": { const k = String(a.keyword || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16) || "ship";
      return { suggestions: [...new Set([k, k+"ship", k+"pool", "get"+k, k+"hq", k+"io", "try"+k, k+"yard"])].map(n => checkName(reg, n)) }; }
    case "score_name": { const c = checkName(reg, a.name); let s = c.available ? 70 : 20;
      if (c.name.length >= 4 && c.name.length <= 12) s += 20; if (!c.name.includes("-")) s += 10;
      return { ...c, score: Math.min(100, s) }; }
    case "list_templates": return { templates: reg.templates };
    case "get_template": { const t = reg.templates.find(x => x.id === a.id); if (!t) throw new Error("Unknown template: " + a.id); return t; }
    case "list_registry": return { reserved: reg.reserved, claims: reg.claims };
    case "preview_claim": { const c = checkName(reg, a.name); const t = reg.templates.find(x => x.id === a.template);
      if (!t) return { available: false, reason: "Unknown template. Use one of: " + reg.templates.map(x => x.id).join(", ") };
      return { ...c, template: t.id, claimFile: c.available ? { path: `registry/${c.name}.json`, content: { name: c.name, template: t.id, owner: String(a.owner || "").slice(0, 80), status: "pending-review" } } : null,
        next: c.available ? "Submit via the claim form or pull request; human review registers the name." : c.reason }; }
    case "validate_claim": { const c = checkName(reg, a.name); const t = reg.templates.some(x => x.id === a.template);
      return { valid: c.available && t, checks: { name: c, template: t } }; }
    case "list_connectors": return { connectors: reg.connectors || [] };
    case "connector_config": { const c = (reg.connectors || []).find(x => x.name.toLowerCase() === String(a.connector || "").toLowerCase());
      if (!c) throw new Error("Unknown connector: " + a.connector);
      return { connector: c.name, type: c.type, how: String(c.how || "").replace("<ENDPOINT>", a.endpoint || "<ENDPOINT>") }; }
    case "list_devices": return { devices: (reg.devices || []).map(d => ({ handle: d.handle, role: d.role, connector: d.connector, status: d.status })) };
    case "device_status": { const d = (reg.devices || []).find(x => x.name === a.name); if (!d) throw new Error("Unknown device: " + a.name);
      return { handle: d.handle, status: d.status, live: "not claimed — heartbeats planned", capabilities: d.capabilities }; }
    case "device_action": { const d = (reg.devices || []).find(x => x.name === a.name); if (!d) throw new Error("Unknown device: " + a.name);
      if (["status","capabilities","queue-depth"].includes(a.action)) return { handle: d.handle, action: a.action, result: "read-only", status: d.status };
      if (["play","pause","eject","sync","restart","power"].includes(a.action))
        return { handle: d.handle, action: a.action, result: "pending-approval", note: "State-changing actions need human approval; nothing executed." };
      throw new Error("Action not allowlisted: " + a.action); }
    case "resolve_name": { const c = reg.claims.find(x => x.name === String(a.name || "").toLowerCase());
      if (!c) return { name: a.name, resolved: false, ...checkName(reg, a.name) };
      return { resolved: true, handle: "@" + c.name, template: c.template, status: c.status, trust: c.trust, capabilities: c.capabilities || [], url: c.url || null,
        resolve_url: `https://jarrenmopar-star.github.io/dotship/registry/${c.name}.json` }; }
    case "verify_name": { const c = reg.claims.find(x => x.name === String(a.name || "").toLowerCase());
      if (!c) return { name: a.name, verified: false, reason: "not in registry" };
      return { name: c.name, verified: c.trust === "verified-owner", trust: c.trust, last_checked: c.last_checked }; }
    case "search_capability": { const q = String(a.capability || "").toLowerCase();
      return { capability: q, matches: reg.claims.filter(c => (c.capabilities || []).some(x => x.includes(q)))
        .map(c => ({ handle: "@" + c.name, template: c.template, trust: c.trust })) }; }
    default: throw new Error("Unknown tool: " + name);
  }
}
const SUPPORTED = ["2026-07-28","2025-11-25","2025-06-18","2025-03-26"];
async function rpc(msg) {
  const { id, method, params = {} } = msg;
  try {
    if (method === "server/discover") return { jsonrpc: "2.0", id, result: { protocolVersions: SUPPORTED, capabilities: { tools: {} }, serverInfo: { name: "dotship", version: "2.0.0" } } };
    if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "dotship", version: "2.0.0" } } };
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") { const out = await callTool(await registry(), params.name, params.arguments);
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } }; }
    if (method === "notifications/initialized") return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } };
  } catch (e) { return { jsonrpc: "2.0", id, error: { code: -32603, message: String(e.message || e) } }; }
}
const worker = {
  async fetch(req) {
    const url = new URL(req.url);
    const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type,mcp-protocol-version,mcp-method,mcp-name", "access-control-allow-methods": "GET,POST,OPTIONS" } });
    if (url.pathname === "/health") { const r = await registry(); return json(200, { ok: true, service: "dotship-mcp", claims: r.claims.length, tools: TOOLS.length }); }
    if (url.pathname === "/mcp" && req.method === "POST") {
      let msg; try { msg = await req.json(); } catch { return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
      const out = await rpc(msg); return out ? json(200, out) : new Response(null, { status: 202, headers: { "access-control-allow-origin": "*" } });
    }
    return json(404, { error: "not found", routes: ["/health", "/mcp"] });
  }
};

// Vercel adapter: bridge Node req/res to fetch handler above.
export default async function handler(req, res) {
  const u = new URL(req.url, "https://" + req.headers.host); if (u.pathname === "/api/mcp") u.pathname = "/mcp"; const url = u.toString();
  const init = { method: req.method, headers: req.headers };
  if (req.method !== "GET" && req.method !== "HEAD") init.body = JSON.stringify(req.body || {});
  const out = await worker.fetch(new Request(url, init));
  res.status(out.status);
  out.headers.forEach((v, k) => res.setHeader(k, v));
  res.send(await out.text());
}
