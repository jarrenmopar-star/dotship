// DotShip MCP server — zero dependencies, Node >=18.
// Streamable-HTTP style JSON-RPC at POST /mcp, plus GET /health and /.well-known/agent.json
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const registry = JSON.parse(readFileSync(join(here, "..", "registry.json"), "utf8"));
const PORT = process.env.PORT || 8791;
const NAME_RE = /^[a-z][a-z0-9-]{2,29}$/;

export function checkName(raw) {
  const name = String(raw || "").trim().toLowerCase();
  if (!NAME_RE.test(name) || name.includes("--") || name.endsWith("-"))
    return { name, available: false, reason: "Use 3-30 chars: lowercase letters, numbers, single hyphens; start with a letter." };
  if (registry.reserved.includes(name))
    return { name, available: false, reason: "Reserved by DotShip." };
  if (registry.claims.some(c => c.name === name))
    return { name, available: false, reason: "Already claimed." };
  return { name, available: true, handle: `@${name}`, path: `/@${name}`, reason: "Available to claim." };
}

const tools = [
  { name: "check_name", description: "Check whether a DotShip namespace name is available to claim.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "list_templates", description: "List the site templates a claim can generate.", inputSchema: { type: "object", properties: {} } },
  { name: "list_registry", description: "List reserved and claimed DotShip names.", inputSchema: { type: "object", properties: {} } },
  { name: "preview_claim", description: "Preview a claim: handle, template and the exact claim file to submit. Does not register the name.", inputSchema: { type: "object", properties: { name: { type: "string" }, template: { type: "string", enum: ["agent","tool","directory","storefront"] }, owner: { type: "string" } }, required: ["name"] } }
,
  { name: "suggest_names", description: "Suggest available DotShip names from a keyword.", inputSchema: { type: "object", properties: { keyword: { type: "string" } }, required: ["keyword"] } },
  { name: "score_name", description: "Score a name 0-100 for length, clarity and claimability.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "validate_claim", description: "Validate a claim object before submitting it as a pull request.", inputSchema: { type: "object", properties: { name: { type: "string" }, template: { type: "string" }, owner: { type: "string" } }, required: ["name", "template"] } },
  { name: "get_template", description: "Get one template by id with its generated-site outline.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "list_connectors", description: "List connector targets (MCP clients, builders, automations) DotShip generates configs for.", inputSchema: { type: "object", properties: {} } },
  { name: "connector_config", description: "Generate a connection config snippet for a named connector target.", inputSchema: { type: "object", properties: { connector: { type: "string" }, endpoint: { type: "string" } }, required: ["connector"] } }
,
  { name: "list_devices", description: "List registered household devices (public names/capabilities only, no addresses).", inputSchema: { type: "object", properties: {} } },
  { name: "device_status", description: "Registration status for one device. Read-only; not a live online claim.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "device_action", description: "Request a device action. Allowlisted read actions run; state-changing actions return pending-approval, never execute.", inputSchema: { type: "object", properties: { name: { type: "string" }, action: { type: "string" } }, required: ["name", "action"] } }
,
  { name: "resolve_name", description: "Resolve a DotShip name to its tenant record (template, capabilities, trust, url).", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "verify_name", description: "Verify a name's trust label and last-checked date.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "search_capability", description: "Search registry tenants by capability tag.", inputSchema: { type: "object", properties: { capability: { type: "string" } }, required: ["capability"] } }
];

function callTool(name, args = {}) {
  if (name === "check_name") return checkName(args.name);
  if (name === "list_templates") return { templates: registry.templates };
  if (name === "list_registry") return { reserved: registry.reserved, claims: registry.claims };
  if (name === "preview_claim") {
    const check = checkName(args.name);
    const template = registry.templates.find(t => t.id === args.template); if (!template) return { available:false, reason:`Unknown template. Use one of: ${registry.templates.map(t=>t.id).join(", ")}` };
    return { ...check, template: template.id,
      claimFile: check.available ? { path: `registry/${check.name}.json`, content: { name: check.name, template: template.id, owner: String(args.owner || "").slice(0, 80), status: "pending-review" } } : null,
      next: check.available ? "Submit the claim file as a pull request to the DotShip registry repo; approval registers the name." : check.reason };
  }
  if (name === "suggest_names") { const k = String(args.keyword||"").toLowerCase().replace(/[^a-z0-9]/g,"").slice(0,16) || "ship"; const cands=[k,k+"ship",k+"pool","get"+k,k+"hq",k+"io","try"+k,k+"yard"]; return { suggestions: [...new Set(cands)].map(checkName) }; }
  if (name === "score_name") { const c=checkName(args.name); let score=c.available?70:20; if(c.name.length>=4&&c.name.length<=12)score+=20; if(!c.name.includes("-"))score+=10; return { ...c, score: Math.min(100,score) }; }
  if (name === "validate_claim") { const c=checkName(args.name); const t=registry.templates.some(x=>x.id===args.template); const ownerOk=String(args.owner||"").length<=80; return { valid: c.available&&t&&ownerOk, checks:{ name:c, template:t, ownerLength:ownerOk } }; }
  if (name === "get_template") { const t=registry.templates.find(x=>x.id===args.id); if(!t) throw new Error("Unknown template: "+args.id); return { ...t, outline:["Hero with handle","What it is","For AI agents block","Contact / claim footer"] }; }
  if (name === "list_connectors") return { connectors: registry.connectors || [] };
  if (name === "connector_config") { const c=(registry.connectors||[]).find(x=>x.name.toLowerCase()===String(args.connector||"").toLowerCase()); if(!c) throw new Error("Unknown connector: "+args.connector); const ep=args.endpoint||"<ENDPOINT>"; return { connector:c.name, type:c.type, how:c.how.replace("<ENDPOINT>",ep), config:{ mcpServers:{ dotship:{ url:ep } } } }; }
  if (name === "list_devices") return { devices: (registry.devices||[]).map(d=>({handle:d.handle,role:d.role,connector:d.connector,status:d.status})) };
  if (name === "device_status") { const d=(registry.devices||[]).find(x=>x.name===args.name); if(!d) throw new Error("Unknown device: "+args.name); return { handle:d.handle, status:d.status, live:"not claimed — heartbeats planned", capabilities:d.capabilities }; }
  if (name === "device_action") { const d=(registry.devices||[]).find(x=>x.name===args.name); if(!d) throw new Error("Unknown device: "+args.name);
    const readOnly=["status","capabilities","queue-depth"]; const stateChanging=["play","pause","eject","sync","restart","power"];
    if (readOnly.includes(args.action)) return { handle:d.handle, action:args.action, result:"read-only", status:d.status };
    if (stateChanging.includes(args.action)) return { handle:d.handle, action:args.action, result:"pending-approval", note:"State-changing actions need human approval; nothing executed." };
    throw new Error("Action not allowlisted: "+args.action); }
  if (name === "resolve_name") { const c=registry.claims.find(x=>x.name===String(args.name||"").toLowerCase()); if(!c) return { name:args.name, resolved:false, ...checkName(args.name) }; return { resolved:true, handle:"@"+c.name, template:c.template, status:c.status, trust:c.trust, capabilities:c.capabilities||[], url:c.url||null }; }
  if (name === "verify_name") { const c=registry.claims.find(x=>x.name===String(args.name||"").toLowerCase()); if(!c) return { name:args.name, verified:false, reason:"not in registry" }; return { name:c.name, verified:c.trust==="verified-owner", trust:c.trust, last_checked:c.last_checked }; }
  if (name === "search_capability") { const q=String(args.capability||"").toLowerCase(); return { capability:q, matches:registry.claims.filter(c=>(c.capabilities||[]).some(x=>x.includes(q))).map(c=>({handle:"@"+c.name,template:c.template,trust:c.trust})) }; }
  throw new Error(`Unknown tool: ${name}`);
}

const SUPPORTED = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
for (const t of tools) t.annotations = { readOnlyHint: t.name !== "device_action", destructiveHint: false, openWorldHint: false };
function rpc(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return { jsonrpc: "2.0", id: msg && Object.hasOwn(msg, "id") ? msg.id : null, error: { code: -32600, message: "Invalid Request" } };
  const { id, method, params = {} } = msg;
  if (!params || typeof params !== "object" || Array.isArray(params))
    return { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "Invalid params" } };
  try {
    // MCP 2026-07-28 stateless core: no handshake/session; discovery on demand.
    if (method === "server/discover") return { jsonrpc: "2.0", id, result: { protocolVersions: SUPPORTED, capabilities: { tools: {} }, serverInfo: { name: "dotship", version: "2.0.0" }, instructions: "Read tools are public. device_action state-changing requests return pending-approval and never execute." } };
    if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "dotship", version: "2.0.0" } } };
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools } };
    if (method === "tools/call") {
      if (typeof params.name !== "string" || !params.name || (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))))
        return { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "tools/call requires a tool name and an object arguments value" } };
      if (!tools.some(t => t.name === params.name))
        return { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: `Unknown tool: ${params.name}` } };
      const out = callTool(params.name, params.arguments);
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } };
    }
    if (method === "notifications/initialized") return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (e) { return { jsonrpc: "2.0", id, error: { code: -32603, message: String(e.message || e) } }; }
}

const agentCard = { name: "DotShip", description: "Claim a builder namespace name; get a site + MCP layer generated. Pool #2 beside WantPrompt.", version: "1.0.0", mcp: { transport: "streamable-http", path: "/mcp", specVersions: SUPPORTED, tools: tools.map(t => t.name) }, templates: registry.templates.map(t => t.id) };

export const server = createServer((req, res) => {
  const send = (code, body, type = "application/json") => { res.writeHead(code, { "content-type": type, "access-control-allow-origin": "*" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
  if (req.method === "OPTIONS") { res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST,OPTIONS" }); return res.end(); }
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/health") return send(200, { ok: true, service: "dotship-mcp", claims: registry.claims.length });
  if (path === "/.well-known/agent.json" || path === "/.well-known/agent-card.json") return send(200, agentCard);
  if (path === "/registry.json") return send(200, registry);
  if (path === "/mcp" && req.method === "POST") {
    let data = "", tooLarge = false; req.on("data", c => { if (tooLarge) return; data += c; if (Buffer.byteLength(data) > 65536) { tooLarge = true; send(413, { error: "request body too large", maxBytes: 65536 }); } }); req.on("end", () => {
      if (tooLarge) return;
      try { const out = rpc(JSON.parse(data)); out ? send(200, out) : send(202, ""); }
      catch { send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    }); return;
  }
  send(404, { error: "not found", routes: ["/health", "/mcp", "/registry.json", "/.well-known/agent.json"] });
});

if (process.argv[1] === fileURLToPath(import.meta.url)) server.listen(PORT, () => console.log(`dotship-mcp on :${PORT}`));
