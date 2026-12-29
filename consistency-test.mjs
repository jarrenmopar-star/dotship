import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { worker } from "./mcp/worker.js";
import hostedHandler from "./api/mcp.mjs";
import { rpc as localRpc } from "./mcp/server.mjs";
import { buildLiveStats, configFor, MCP_ENDPOINT } from "./site/features.mjs";

const registry = JSON.parse(readFileSync("registry.json", "utf8"));
const files = ["README.md", "REPO-README.md", "site/llms.txt", "site/.well-known/agent-card.json", "site/.well-known/mcp.json", "server.json"];
const expectedTools = ["check_name", "suggest_names", "score_name", "list_templates", "get_template", "list_registry", "preview_claim", "validate_claim", "list_connectors", "connector_config", "list_devices", "device_status", "device_action", "resolve_name", "verify_name", "search_capability"];
const assertGroup = (label, fn) => { fn(); console.log(`PASS ${label}`); };
assertGroup("registry stays 45 records with stated categories", () => {
  assert.equal(registry.claims.length, 45);
  assert.equal(registry.claims.filter(x => x.status === "founder").length, 12);
  assert.equal(registry.claims.filter(x => x.status === "seed").length, 25);
  assert.equal(registry.claims.filter(x => x.status === "registered").length, 8);
  assert.equal(registry.devices.length, 8);
  assert.equal(registry.claims.filter(x => x.status === "external").length, 0);
});
assertGroup("aliases and 16 advertised tools agree across artifacts", () => {
  const parsed = files.filter(f => f.endsWith(".json")).map(f => [f, JSON.parse(readFileSync(f, "utf8"))]);
  for (const [f, j] of parsed) {
    if (f.endsWith("agent-card.json")) assert.deepEqual([...(j.xDotship?.mcp?.tools || j["x-dotship"].mcp.tools)].sort(), [...expectedTools].sort());
    if (f.endsWith("mcp.json")) assert.deepEqual(j.tools, expectedTools);
    if (f.endsWith("server.json")) assert.equal(j.remotes[0].url, "https://dotship-mcp.vercel.app/api/mcp");
  }
  for (const f of ["README.md", "REPO-README.md", "site/llms.txt"]) {
    const s = readFileSync(f, "utf8"); assert.match(s, /16 tools|MCP tools \(16\)/); assert.match(s, /45 records|45 claims/);
    assert.match(s, /dotship-mcp\.vercel\.app\/api\/mcp/);
  }
  for (const alias of ["router", "switch", "bluray"]) assert.ok(registry.devices.some(d => d.name === alias));
});
assertGroup("new live stats and client configs use exact registry and hosted endpoint", () => {
  const tools = localRpc({ jsonrpc: "2.0", id: 8, method: "tools/list" }).result.tools.map(x => x.name);
  const stats = buildLiveStats(registry, tools);
  assert.equal(stats.totalClaims, registry.claims.length);
  assert.deepEqual(stats.byStatus, { founder: 12, registered: 8, seed: 25 });
  assert.deepEqual(stats.byTrust, { "self-reported": 25, "verified-owner": 20 });
  assert.deepEqual(stats.mcpTools, tools);
  for (const client of ["Claude Code", "Cursor", "VS Code", "Codex"]) assert.ok(configFor(client).includes(MCP_ENDPOINT));
  assert.equal(MCP_ENDPOINT, "https://dotship-mcp.vercel.app/api/mcp");
  for (const file of ["site/index.html", "site/connectivity.html"]) {
    const page = readFileSync(file, "utf8"); assert.match(page, /stats\.html/); assert.match(page, /mcp-config\.html/);
  }
  assert.deepEqual(JSON.parse(readFileSync("site/registry.json", "utf8")), registry);
});

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => new Response(JSON.stringify(registry), { status: 200, headers: { "content-type": "application/json" } });
async function send(adapter, body) {
  const req = new Request(adapter === "worker" ? "https://dotship-mcp.vercel.app/mcp" : "https://dotship-mcp.vercel.app/api/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (adapter === "worker") return worker.fetch(req);
  const headers = {};
  const res = { status(code) { this.code = code; return this; }, setHeader(k, v) { headers[k] = v; }, send(value) { this.body = value; } };
  await hostedHandler({ url: "/api/mcp", method: "POST", headers: { host: "dotship-mcp.vercel.app" }, body }, res);
  return new Response(res.body, { status: res.code, headers });
}
try {
  const rpc = async (adapter, method, params = {}) => (await (await send(adapter, { jsonrpc: "2.0", id: 7, method, params })).json());
  const localTools = localRpc({ jsonrpc: "2.0", id: 7, method: "tools/list" }).result.tools;
  for (const adapter of ["worker", "vercel adapter"]) {
    const init = await rpc(adapter, "initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    const listing = await rpc(adapter, "tools/list"); assert.deepEqual(listing.result.tools.map(x => x.name), expectedTools);
    assert.deepEqual(listing.result.tools, localTools, `${adapter} tool schemas differ from local server`);
    const resolved = await rpc(adapter, "tools/call", { name: "resolve_name", arguments: { name: "wantprompt" } });
    assert.equal(resolved.result.structuredContent.resolved, true);
    assert.equal(resolved.result.structuredContent.handle, "@wantprompt");
    const action = await rpc(adapter, "tools/call", { name: "device_action", arguments: { name: "chromebook", action: "restart" } });
    assert.equal(action.result.structuredContent.result, "pending-approval");
    assert.match(action.result.structuredContent.note, /nothing executed/);
  }
  const samples = {
    check_name: { name: "freeagent" }, suggest_names: { keyword: "river" }, score_name: { name: "freeagent" },
    list_templates: {}, get_template: { id: "agent" }, list_registry: {}, preview_claim: { name: "freeagent", template: "agent", owner: "Example" },
    validate_claim: { name: "freeagent", template: "agent", owner: "Example" }, list_connectors: {},
    connector_config: { connector: registry.connectors[0].name, endpoint: "https://example.test/mcp" }, list_devices: {},
    device_status: { name: registry.devices[0].name }, device_action: { name: registry.devices[0].name, action: "restart" },
    resolve_name: { name: registry.claims[0].name }, verify_name: { name: registry.claims[0].name }, search_capability: { capability: "mcp" }
  };
  for (const [name, args] of Object.entries(samples)) {
    const expected = localRpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }).result.structuredContent;
    const actual = (await rpc("worker", "tools/call", { name, arguments: args })).result.structuredContent;
    assert.deepEqual(actual, expected, `worker differs from local server for ${name}`);
    const viaVercel = (await rpc("vercel adapter", "tools/call", { name, arguments: args })).result.structuredContent;
    assert.deepEqual(viaVercel, expected, `Vercel adapter differs from local server for ${name}`);
  }
  console.log("PASS both hosted adapters: initialize, tools/list, resolve_name, pending-approval");
} finally { globalThis.fetch = originalFetch; }
console.log("ALL CONSISTENCY TESTS PASS (4 groups)");
