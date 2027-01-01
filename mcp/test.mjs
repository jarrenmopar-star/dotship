import { spawn } from "node:child_process";
import assert from "node:assert";
const srv = spawn("node", ["mcp/server.mjs"], { env: { ...process.env, PORT: "8799" }, stdio: "ignore" });
const base = "http://127.0.0.1:8799";
const rpc = async (method, params) => (await (await fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json());
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base + "/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const health = await (await fetch(base + "/health")).json(); assert.equal(health.ok, true);
  const init = await rpc("initialize", { protocolVersion: "2025-03-26" }); assert.equal(init.result.serverInfo.name, "dotship");
  const tools = await rpc("tools/list"); assert.equal(tools.result.tools.length, 22);
  for (const t of tools.result.tools) for (const h of ["readOnlyHint","destructiveHint","idempotentHint","openWorldHint"]) assert.equal(typeof t.annotations?.[h], "boolean", t.name+" missing "+h);
  const free = await rpc("tools/call", { name: "check_name", arguments: { name: "janes-bakery" } }); assert.equal(free.result.structuredContent.available, true);
  const taken = await rpc("tools/call", { name: "check_name", arguments: { name: "wantprompt" } }); assert.equal(taken.result.structuredContent.available, false);
  const bad = await rpc("tools/call", { name: "check_name", arguments: { name: "NO WAY!" } }); assert.equal(bad.result.structuredContent.available, false);
  const prev = await rpc("tools/call", { name: "preview_claim", arguments: { name: "janes-bakery", template: "storefront", owner: "Jane" } });
  assert.equal(prev.result.structuredContent.claimFile.path, "registry/janes-bakery.json");
  const card = await (await fetch(base + "/.well-known/agent.json")).json(); assert.equal(card.name, "DotShip");
  const conf = await rpc("tools/call", { name: "check_confusables", arguments: { name: "wantpr0mpt" } }); assert.equal(conf.result.structuredContent.confusable, true); assert.equal(conf.result.structuredContent.available, false);
  console.log("ALL TESTS PASS (9 assertions groups)");
} finally { srv.kill(); }
