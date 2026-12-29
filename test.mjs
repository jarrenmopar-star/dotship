import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rpc } from "./mcp/server.mjs";
import { buildLiveStats, configFor, escapeHtml, MCP_ENDPOINT } from "./site/features.mjs";

const call = (name, args = {}) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
let groups = 0;
const check = (fn) => { fn(); groups++; };
check(() => assert.equal(rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }).result.serverInfo.name, "dotship"));
const tools = rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }).result.tools;
check(() => assert.equal(tools.length, 16));
check(() => assert.equal(call("check_name", { name: "janes-bakery" }).result.structuredContent.available, true));
check(() => assert.equal(call("check_name", { name: "wantprompt" }).result.structuredContent.available, false));
check(() => assert.equal(call("check_name", { name: "NO WAY!" }).result.structuredContent.available, false));
check(() => assert.equal(call("check_name", { name: "bad-" }).result.structuredContent.available, false));
check(() => assert.equal(call("preview_claim", { name: "janes-bakery", template: "storefront", owner: "Jane" }).result.structuredContent.claimFile.path, "registry/janes-bakery.json"));
check(() => assert.equal(call("check_name", { name: "janes-bakery" }).result.structuredContent.available, true));
check(() => assert.equal(call("device_action", { name: "chromebook", action: "restart" }).result.structuredContent.result, "pending-approval"));
check(() => assert.match(call("device_action", { name: "chromebook", action: "restart" }).result.structuredContent.note, /nothing executed/i));
const card = JSON.parse(readFileSync("site/.well-known/agent-card.json", "utf8"));
check(() => assert.equal(card.name, "DotShip"));
check(() => assert.deepEqual([...card["x-dotship"].mcp.tools].sort(), tools.map(t => t.name).sort()));
check(() => assert.deepEqual(card["x-dotship"].mcp.specVersions, ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]));
for (const file of ["site/.well-known/agent.json", "site/.well-known/mcp.json"]) {
  const advertised = JSON.parse(readFileSync(file, "utf8"));
  const names = file.endsWith("agent.json") ? advertised.mcp.tools : advertised.tools;
  check(() => assert.deepEqual([...names].sort(), tools.map(t => t.name).sort()));
}
check(() => assert.equal(rpc({ jsonrpc: "1.0", id: 2, method: "ping" }).error.code, -32600));
check(() => assert.equal(rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { arguments: [] } }).error.code, -32602));
check(() => assert.equal(rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "not_a_tool", arguments: {} } }).error.code, -32602));
const registry = JSON.parse(readFileSync("registry.json", "utf8"));
check(() => {
  const stats = buildLiveStats(registry, tools.map(t => t.name));
  assert.equal(stats.totalClaims, 45); assert.equal(stats.devices, 8); assert.equal(stats.templates, 12); assert.equal(stats.connectors, 27);
  assert.deepEqual(stats.byStatus, { founder: 12, registered: 8, seed: 25 }); assert.equal(stats.byTrust["verified-owner"], 20);
  assert.equal(stats.recentClaims.length, 8); assert.deepEqual(stats.mcpTools, tools.map(t => t.name));
});
check(() => assert.equal(buildLiveStats({ ...registry, claims: [] }, [], 8).recentClaims.length, 0));
check(() => {
  const invalidDate = { name: "bad-date", claimed: "2026-02-31", status: "seed", trust: "self-reported", template: "agent" };
  const stats = buildLiveStats({ ...registry, claims: [...registry.claims, invalidDate] }, [], 100);
  assert.equal(stats.totalClaims, 46); assert.ok(!stats.recentClaims.some(x => x.name === "bad-date"));
  assert.equal(registry.claims.length, 45);
});
check(() => assert.throws(() => buildLiveStats({}, []), /Registry must include/));
check(() => assert.throws(() => buildLiveStats(registry, ["", 1]), /Tool names/));
check(() => assert.throws(() => buildLiveStats(registry, [], -1), /limit/));
check(() => assert.throws(() => buildLiveStats(registry, [], 101), /limit/));
check(() => {
  for (const client of ["Claude Code", "Cursor", "VS Code", "Codex"]) assert.ok(configFor(client).includes(MCP_ENDPOINT));
  assert.match(configFor("Cursor"), /mcpServers/); assert.match(configFor("VS Code"), /"type": "http"/); assert.match(configFor("Codex"), /^\[mcp_servers\.dotship\]/);
});
check(() => assert.throws(() => configFor("Unknown client"), /Unsupported MCP client/));
check(() => assert.equal(escapeHtml(`<img src=x onerror='x'>&`), "&lt;img src=x onerror=&#39;x&#39;&gt;&amp;"));
check(() => {
  const home = readFileSync("site/index.html", "utf8"), connectivity = readFileSync("site/connectivity.html", "utf8");
  for (const page of [home, connectivity]) { assert.match(page, /stats\.html/); assert.match(page, /mcp-config\.html/); }
  assert.ok(home.includes(MCP_ENDPOINT)); assert.match(home, /catch\{\$\("copyCfg"\)/);
  assert.match(readFileSync("site/stats.html", "utf8"), /registry\.json/); assert.match(readFileSync("site/mcp-config.html", "utf8"), /navigator\.clipboard/);
});
console.log(`ALL TESTS PASS (${groups} assertion groups; offline RPC)`);
