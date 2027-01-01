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
  assert(wf.includes("verdict.json") && wf.includes("ownership") && !wf.includes("grep -q"), "workflow parses verdict JSON for labels");
  assert(wf.includes("set +e"), "workflow survives invalid-claim exit 1");
}

function ownClaimBody(extra) {
  const claim = {
    name: "triage-test-zz",
    template: "agent",
    owner: "me",
    status: "pending-review",
    desc: "hi",
    capabilities: [],
    ...extra,
  };
  return "```json\n" + JSON.stringify(claim) + "\n```\n\nBundle sha256: " + "a".repeat(64) + "\n";
}

function runFlags(body, extraArgs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "triage-flags-"));
  const bodyFile = path.join(dir, "body.txt");
  fs.writeFileSync(bodyFile, body);
  const r = spawnSync(process.execPath, [BIN, "--issue-body-file", bodyFile, "--registry", REG, ...extraArgs], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

function runOwn(body, { json = false, jsonOut = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "triage-own-"));
  const bodyFile = path.join(dir, "body.txt");
  fs.writeFileSync(bodyFile, body);
  const args = ["--issue-body-file", bodyFile, "--registry", REG, "--check-ownership"];
  if (json) args.push("--json");
  if (jsonOut) args.push("--json-out", path.join(dir, "verdict.json"));
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" });
  let out = null;
  if (jsonOut) {
    try {
      out = JSON.parse(fs.readFileSync(path.join(dir, "verdict.json"), "utf8"));
    } catch (e) {
      out = null;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...r, out };
}

// --check-ownership + no-url claim
{
  const body = ownClaimBody({});
  const r = runOwn(body, { jsonOut: true });
  const j = r.out;
  assert(r.status === 0, "no-url exit0");
  assert(j && j.valid === true, "no-url valid true");
  assert(j && j.ownership && j.ownership.status === "skipped" && j.ownership.reason === "no-url", "no-url ownership skipped/no-url");
  assert(j && j.warnings.some((w) => w === "ownership not verified: no url in claim"), "no-url warning present");
  assert(r.stdout.includes("Ownership: SKIPPED (no-url)"), "no-url markdown Ownership line");
  assert(r.stdout.includes("ownership not verified: no url in claim"), "no-url markdown warning");
}

// --check-ownership + private-IP url (existing URL error, no fetch)
{
  const body = ownClaimBody({ url: "https://10.0.0.1/x" });
  const r = runOwn(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1, "private ip exit1");
  assert(j.valid === false, "private ip invalid");
  assert(j.ownership && j.ownership.status === "skipped" && j.ownership.reason === "invalid-url", "private ip ownership skipped/invalid-url");
  assert(j.errors.some((e) => /private|local/i.test(e)), "private ip existing url error");
}

// --json-out writes parseable JSON equal to --json verdict fields
{
  const body = ownClaimBody({});
  const a = runOwn(body, { json: true });
  const b = runOwn(body, { jsonOut: true });
  const ja = JSON.parse(a.stdout);
  assert(b.out && ja && JSON.stringify(ja) === JSON.stringify(b.out), "json-out equals json");
  assert(b.out && b.out.ownership && b.out.ownership.status === "skipped" && b.out.ownership.reason === "no-url", "json-out ownership present");
}

// without --check-ownership ownership is skipped/not-requested
{
  const body = ownClaimBody({ url: "https://example.com" });
  const r = runFlags(body, ["--json"]);
  const j = JSON.parse(r.stdout);
  assert(r.status === 0 && j.valid === true, "without flag valid");
  assert(j.ownership && j.ownership.status === "skipped" && j.ownership.reason === "not-requested", "without flag ownership not-requested");
  const m = runFlags(body, []);
  assert(m.stdout.includes("Ownership: SKIPPED (not-requested)"), "without flag markdown");
}

// invalid name with --check-ownership is skipped/invalid-name without fetching
{
  const body = ownClaimBody({ name: "A", url: "https://example.com" });
  const r = runOwn(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.valid === false, "invalid name exit1");
  assert(j.ownership && j.ownership.status === "skipped" && j.ownership.reason === "invalid-name", "invalid name ownership skipped/invalid-name");
}

// --json-out write failure exits 2 without a verdict on stdout
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "triage-out-"));
  const blocker = path.join(dir, "blocker");
  fs.writeFileSync(blocker, "x");
  const bodyFile = path.join(dir, "body.txt");
  fs.writeFileSync(bodyFile, ownClaimBody({}));
  const r = spawnSync(
    process.execPath,
    [BIN, "--issue-body-file", bodyFile, "--registry", REG, "--check-ownership", "--json-out", path.join(blocker, "verdict.json")],
    { encoding: "utf8" }
  );
  fs.rmSync(dir, { recursive: true, force: true });
  assert(r.status === 2, "json-out write failure exit2");
  assert(!/"valid"/.test(r.stdout), "json-out write failure no verdict on stdout");
}


// v2.5.0: confusable impersonation names rejected by triage
for (const [nm, pat] of [["wantpr0mpt", /confusable.*wantprompt.*skeleton/], ["wantprompt-hq", /confusable.*contains-protected/], ["ea9500", /registered device/]]) {
  const body = "```json\n" + JSON.stringify({ name: nm, template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [] }) + "\n```";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 1 && j.valid === false && j.errors.some(e => pat.test(e)), "triage rejects " + nm + ": " + JSON.stringify(j.errors));
}
// legit near-generic name still passes triage
{
  const body = "```json\n" + JSON.stringify({ name: "routers", template: "agent", owner: "me", status: "pending-review", desc: "hi", capabilities: [] }) + "\n```\n\nBundle sha256: " + "b".repeat(64) + "\n";
  const r = run(body, { json: true });
  const j = JSON.parse(r.stdout);
  assert(r.status === 0 && j.valid === true, "triage allows routers: " + JSON.stringify(j.errors));
}

console.log(`PASS ${passed}`);
if (failed) process.exit(1);
