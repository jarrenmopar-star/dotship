#!/usr/bin/env node
import fs from "node:fs";

const NAME_RE = /^[a-z][a-z0-9-]{2,29}$/;
const CAP_RE = /^[a-z][a-z0-9-]{1,30}$/;

function parseArgs(argv) {
  const out = { file: null, registry: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--issue-body-file") out.file = argv[++i];
    else if (argv[i] === "--registry") out.registry = argv[++i];
    else if (argv[i] === "--json") out.json = true;
    else { console.error("usage error: unknown arg " + argv[i]); process.exit(2); }
  }
  return out;
}

function run() {
  const args = parseArgs(process.argv.slice(2));
  let body = "";
  const registryPath = args.registry;
  if (!registryPath) { console.error("usage error: --registry required"); process.exit(2); }
  if (args.file) {
    try { body = fs.readFileSync(args.file, "utf8"); }
    catch (e) { console.error("io error: cannot read body file"); process.exit(2); }
  } else if (process.env.ISSUE_BODY !== undefined) {
    body = process.env.ISSUE_BODY;
  } else {
    console.error("usage error: --issue-body-file or ISSUE_BODY required");
    process.exit(2);
  }

  const errors = [];
  const warnings = [];
  let digestPresent = false;
  let claim = null;
  let name = null;

  if (body.length > 65536) {
    errors.push("body too large: exceeds 65536 chars");
  }

  let reg;
  try {
    const raw = fs.readFileSync(registryPath, "utf8");
    reg = JSON.parse(raw);
  } catch (e) {
    console.error("registry error: unreadable or invalid JSON");
    process.exit(2);
  }
  if (!reg || !Array.isArray(reg.claims) || !Array.isArray(reg.reserved) || !Array.isArray(reg.templates)) {
    console.error("registry error: missing claims/reserved/templates arrays");
    process.exit(2);
  }

  const fenceMatch = body.length > 65536 ? null : body.match(/```json\s*\n([\s\S]*?)```/);
  let jsonStr = null;
  if (!fenceMatch) {
    if (errors.length === 0) errors.push("missing json fence: no ```json block found");
  } else {
    jsonStr = fenceMatch[1];
  }
  if (jsonStr !== null) {
    try { claim = JSON.parse(jsonStr); }
    catch (e) { errors.push("malformed json: " + e.message); claim = null; }
  }

  const digestMatch = body.match(/Bundle sha256:\s*([0-9a-fA-F]+)/);
  if (digestMatch) {
    const hex = digestMatch[1];
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      errors.push("malformed digest: must be 64 lowercase hex");
    } else {
      digestPresent = true;
    }
  } else {
    warnings.push("digest absent: cannot verify bundle digest from claim alone; verify_bundle still required");
  }

  if (claim && typeof claim === "object" && !Array.isArray(claim)) {
    const allowed = ["name","template","owner","status","desc","capabilities","url"];
    for (const k of Object.keys(claim)) {
      if (!allowed.includes(k)) errors.push("extra key: " + k);
    }
    const n = claim.name;
    if (typeof n !== "string") errors.push("name must be string");
    else {
      if (!NAME_RE.test(n) || n.includes("--") || n.endsWith("-")) errors.push("name invalid format");
      if (reg.reserved.includes(n)) errors.push("name reserved: " + n);
      if (reg.claims.some(c => c.name === n)) errors.push("name taken: " + n);
    }
    if (typeof claim.template !== "string" || !reg.templates.some(t => t.id === claim.template)) errors.push("unknown template");
    if (claim.status !== "pending-review") errors.push("status must be pending-review");
    if (typeof claim.owner !== "string" || claim.owner.length > 80) errors.push("owner invalid: string <=80");
    if (typeof claim.desc !== "string" || claim.desc.length < 1 || claim.desc.length > 280) errors.push("desc invalid: string 1..280");
    const caps = claim.capabilities;
    if (!Array.isArray(caps) || caps.length > 8 || caps.some(c => typeof c !== "string" || !CAP_RE.test(c)) || new Set(caps).size !== caps.length) {
      errors.push("capabilities invalid: up to 8 unique tags");
    }
    if (claim.url !== undefined) { if (typeof claim.url !== "string" || claim.url === "") errors.push("url must be non-empty string"); else {
      const ustr = String(claim.url);
      if (ustr.length > 2048) errors.push("url over 2048 chars");
      else {
        try {
          const u = new URL(ustr);
          if (u.protocol !== "https:" || u.username || u.password) errors.push("url must be https with no credentials");
          if (/^(localhost|.*\.local)$/i.test(u.hostname)) errors.push("url host is private/local");
          if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|0\.)/.test(u.hostname)) errors.push("url host is private/local");
        } catch { errors.push("url is not a valid URL"); }
      } }
    }
    const claimStr = JSON.stringify(claim);
    if (/BEGIN [A-Z ]*PRIVATE KEY|(?:api[_-]?key|password|secret|token)\s*[:=]\s*\S{8,}/i.test(claimStr)) errors.push("secret-like content refused");
    if (/\b(?:10\.\d+|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.\d+|0\.\d+)\.\d+\.\d+\b/.test(claimStr) || /\blocalhost\b|\.local\b/i.test(claimStr)) {
      errors.push("private/local host present in claim");
    }
    if (typeof n === "string") name = n;
  } else if (claim !== null) {
    errors.push("claim must be a JSON object");
  }

  const valid = errors.length === 0;
  const result = { valid, name: name, errors, warnings, digest_present: digestPresent, registers_nothing: true };

  if (args.json) {
    console.log(JSON.stringify(result));
  } else {
    const esc = s => String(s).replace(/`/g, "\\`").replace(/@/g, "@\u200b");
    const errs = errors.slice(0,20);
    const warns = warnings.slice(0,20);
    let md = `# DotShip claim triage: ${valid ? "VALID" : "INVALID"}\n\n`;
    if (name) md += `Name: ${esc(name)}\n\n`;
    if (errs.length) { md += "Errors:\n"; for (const e of errs) md += `- ${esc(e)}\n`; }
    if (warns.length) { md += "\nWarnings:\n"; for (const w of warns) md += `- ${esc(w)}\n`; }
    md += "\n---\nAutomation registers nothing; human review decides. verify_bundle still required.\n";
    if (md.length > 4000) md = md.slice(0, 4000);
    console.log(md);
  }

  process.exit(valid ? 0 : 1);
}

run();
