import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BIN = path.resolve("bin/claim-triage.mjs");
const REG = path.resolve("registry.json");
let passed = 0, failed = 0;
function run(body, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "triage-"));
  const bodyFile = path.join(dir, "body.txt");
  fs.writeFileSync(bodyFile, body);
  const regPath = extra.regPath || REG;
  const args = ["--issue-body-file", bodyFile, "--registry", regPath];
  if (extra.json) args.push("--json");
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" });
  // cleanup
  fs.rmSync(dir, { recursive: true, force: true });
  if (extra.regFileTmp) fs.rmSync(extra.regFileTmp, { force: true });
  return r;
}
function assert(cond, msg) {
  if (cond) { passed++; } else { failed++; console.error("FAIL: " + msg); }
}

// valid claim
{
  const body = "Claim @triage-test-zz\n\n```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: ["abc"], url: "https://example.com" }) + "\n```\n\nBundle sha256: " + "a".repeat(64) + "\n";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 0 && j.valid === true, "valid claim exit0");
}
// taken name dotship
{
  const body = "```json\n" + JSON.stringify({ name: "dotship", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [] }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.valid === false && j.errors.some(e => /taken|reserved/i.test(e)), "taken name");
}
// claimed-only name from registry (promptio)
{
  const body = "```json\n" + JSON.stringify({ name: "promptio", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [] }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.valid === false, "claimed-only name");
}
// reserved-only admin
{
  const body = "```json\n" + JSON.stringify({ name: "admin", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [] }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.valid === false, "reserved name");
}
// unknown template
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "nope", owner: "me", status: "pending-review", desc: "hi", capabilities: [] }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /template/i.test(e)), "unknown template");
}
// extra key
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [], foo: 1 }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /extra key/i.test(e)), "extra key");
}
// status not pending
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "active", desc: "hi", capabilities: [] }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /status/i.test(e)), "status");
}
// secret-like desc
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "token: abcdefghijklmnop", capabilities: [] }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /secret/i.test(e)), "secret");
}
// private-IP url
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [], url: "https://10.0.0.1/x" }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /private|local/i.test(e)), "private ip");
}
// http url
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [], url: "http://example.com" }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /https/i.test(e)), "http url");
}
// duplicate capabilities
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: ["a","a"] }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /capabilit/i.test(e)), "dup caps");
}
// missing json fence
{
  const body = "no fence here";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /missing json fence|fence/i.test(e)), "missing fence");
}
// malformed json
{
  const body = "```json\n{bad}\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /malformed json/i.test(e)), "malformed json");
}
// oversized body
{
  const body = "x".repeat(65537);
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /too large/i.test(e)), "oversized");
}
// malformed digest
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [] }) + "\n```\nBundle sha256: abc\n";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.errors.some(e => /malformed digest/i.test(e)), "malformed digest");
}
// fence-break + @mention sanitization in markdown
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "```\n@everyone", capabilities: [] }) + "\n```";
  const r = run(body); // markdown
  assert(!r.stdout.includes("@everyone"), "no raw @everyone");
  assert(!/```/.test(r.stdout.replace(/# DotShip claim triage:[^\n]*\n/, "").replace(/---/,"")), "no raw fence from desc");
}
// missing registry file = exit 2
{
  const r = run("```json\n{}\n```", { json: true, regPath: "/tmp/nonexistent-registry-xyz.json" });
  assert(r.status === 2, "missing registry exit2");
}

// regression: version-like numbers in desc are not private IPs
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "local", owner: "me", status: "pending-review", desc: "v1.0.2 rated 10.5, local-first", capabilities: [] }) + "\n```";
  const r = run(body, { json: true });
  assert(r.status === 0 && JSON.parse(r.stdout).valid === true, "version numbers not private IP");
}
// regression: url null fails closed
{
  const body = "```json\n" + JSON.stringify({ name: "triage-test-zz", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [], url: null }) + "\n```";
  const r = run(body, { json: true });
  assert(r.status === 1 && JSON.parse(r.stdout).valid === false, "url null invalid");
}
// regression: workflow label grep matches compact JSON verdict
{
  const wf = fs.readFileSync(".github/workflows/claim-triage.yml", "utf8");
  assert(wf.includes(`grep -q '"valid":true'`), "workflow grep matches JSON.stringify output");
  assert(wf.includes("set +e"), "workflow survives invalid-claim exit 1");
}

console.log(`PASS ${passed}`);
if (failed) process.exit(1);
