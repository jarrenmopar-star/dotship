#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
import { checkOwnership, isPublicIp } from "../lib/ownership.mjs";

const NAME_RE = /^[a-z][a-z0-9-]{2,29}$/;
const CAP_RE = /^[a-z][a-z0-9-]{1,30}$/;

// check_confusables: impersonation guard. Exact-match alone let wantpr0mpt/dotshlp/
// wantprompt-hq claim as available. Protected = founder + verified-owner (non-device)
// claims, reserved names, devices+aliases. Match by confusable skeleton (leet/homoglyph
// rn->m, vv->w, ph->f, hyphen-strip, repeat-collapse), founder-name containment, or
// Damerau edit-distance-1 (devices skeleton-only, so routers/pixels stay claimable).
function nameSkeleton(raw){ let s=String(raw||"").trim().toLowerCase().replace(/^@/,"").replace(/\.dotship$/,"").replace(/-/g,"");
  s=s.replace(/rn/g,"m").replace(/vv/g,"w").replace(/ph/g,"f");
  s=s.replace(/0/g,"o").replace(/[1l]/g,"i").replace(/3/g,"e").replace(/4/g,"a").replace(/5/g,"s").replace(/7/g,"t").replace(/8/g,"b");
  return s.replace(/(.)\1+/g,"$1"); }
function damerau1(a,b){ if(a===b) return true; const la=a.length,lb=b.length; if(Math.abs(la-lb)>1) return false;
  if(la===lb){ const d=[]; for(let i=0;i<la;i++) if(a[i]!==b[i]) d.push(i);
    if(d.length===1) return true;
    return d.length===2&&d[1]===d[0]+1&&a[d[0]]===b[d[1]]&&a[d[1]]===b[d[0]]; }
  const s=la<lb?a:b,l=la<lb?b:a; let i=0,j=0,skipped=false;
  while(i<s.length&&j<l.length){ if(s[i]===l[j]){i++;j++;} else if(!skipped){skipped=true;j++;} else return false; }
  return true; }
function protectedNames(reg){ const out=[],seen=new Set();
  const add=(name,kind)=>{ if(name&&!seen.has(name)){ seen.add(name); out.push({name,kind}); } };
  for(const c of reg.claims||[]){ if(c.status==="founder") add(c.name,"founder");
    else if(c.trust==="verified-owner"&&c.status!=="registered") add(c.name,"verified"); }
  for(const n of reg.reserved||[]) add(n,"reserved");
  for(const d of reg.devices||[]){ add(d.name,"device"); for(const al of d.aliases||[]) add(al,"device"); }
  return out; }
function confusableMatch(reg,raw){ const name=String(raw||"").trim().toLowerCase().replace(/^@/,"").replace(/\.dotship$/,"");
  const sk=nameSkeleton(name); if(!sk) return null;
  let contains=null,edit=null;
  for(const p of protectedNames(reg)){ if(p.name===name) continue; const psk=nameSkeleton(p.name);
    if(sk===psk) return {name:p.name,kind:p.kind,via:"skeleton"};
    if(!contains&&p.kind==="founder"&&psk.length>=6&&sk.includes(psk)) contains={name:p.name,kind:p.kind,via:"contains-protected"};
    if(!edit&&p.kind!=="device"&&p.name.replace(/-/g,"").length>=5&&damerau1(name.replace(/-/g,""),p.name.replace(/-/g,"")))
      edit={name:p.name,kind:p.kind,via:"edit-distance-1"}; }
  return contains||edit; }
function checkConfusables(reg,raw,check){ const name=String(raw||"").trim().toLowerCase().replace(/^@/,"").replace(/\.dotship$/,"");
  const m=confusableMatch(reg,name);
  const exact=(reg.devices||[]).some(d=>d.name===name||(Array.isArray(d.aliases)&&d.aliases.includes(name)))?"device"
    :(reg.reserved||[]).includes(name)?"reserved":(reg.claims||[]).some(c=>c.name===name)?"claimed":null;
  return { name, skeleton:nameSkeleton(name), confusable:!!m, protected_match:m, exact,
    available:check?check.available:false,
    reason:m?("Too close to protected name @"+m.name+" ("+m.via+"); impersonation guard.")
      :exact?("Exact "+exact+" name; not claimable."):(check?check.reason:"No protected-name conflict.") }; }
const CANONICAL_TENANT = "https://jarrenmopar-star.github.io/dotship/tenant.html?name=";

function parseArgs(argv) {
  const out = { file: null, registry: null, json: false, checkOwnership: false, jsonOut: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--issue-body-file") out.file = argv[++i];
    else if (argv[i] === "--registry") out.registry = argv[++i];
    else if (argv[i] === "--json") out.json = true;
    else if (argv[i] === "--check-ownership") out.checkOwnership = true;
    else if (argv[i] === "--json-out") {
      const value = argv[++i];
      if (value === undefined) {
        console.error("usage error: --json-out requires a path");
        process.exit(2);
      }
      out.jsonOut = value;
    } else {
      console.error("usage error: unknown arg " + argv[i]);
      process.exit(2);
    }
  }
  return out;
}

function claimUrlError(value) {
  if (typeof value !== "string" || value === "") return "url must be non-empty string";
  if (value.length > 2048) return "url over 2048 chars";
  let u;
  try {
    u = new URL(value);
  } catch {
    return "url is not a valid URL";
  }
  if (u.protocol !== "https:" || u.username || u.password) return "url must be https with no credentials";
  if (/^(localhost|.*\.local)$/i.test(u.hostname)) return "url host is private/local";
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|0\.)/.test(u.hostname)) return "url host is private/local";
  return null;
}

function isValidName(name) {
  return typeof name === "string" && NAME_RE.test(name) && !name.includes("--") && !name.endsWith("-");
}

function isPrivateIpLiteralUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  return net.isIP(host) !== 0 && !isPublicIp(host);
}

function ownershipWarning(ownership, name) {
  if (ownership.status === "not-found") {
    const canonical = isValidName(name) ? CANONICAL_TENANT + name : "";
    return "ownership not verified: claimed page does not link to " + canonical + " — add that link to prove control";
  }
  if (ownership.reason === "no-url") return "ownership not verified: no url in claim";
  return "ownership not verified: claimed page could not be checked (" + ownership.reason + ")";
}

function ownershipLine(ownership) {
  if (ownership.status === "verified") return "Ownership: VERIFIED (proof link found)";
  if (ownership.status === "skipped") return "Ownership: SKIPPED (" + ownership.reason + ")";
  return "Ownership: NOT VERIFIED (" + ownership.reason + ")";
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  let body = "";
  const registryPath = args.registry;
  if (!registryPath) {
    console.error("usage error: --registry required");
    process.exit(2);
  }
  if (args.file) {
    try {
      body = fs.readFileSync(args.file, "utf8");
    } catch (e) {
      console.error("io error: cannot read body file");
      process.exit(2);
    }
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
    try {
      claim = JSON.parse(jsonStr);
    } catch (e) {
      errors.push("malformed json: " + e.message);
      claim = null;
    }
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
    const allowed = ["name", "template", "owner", "status", "desc", "capabilities", "url"];
    for (const k of Object.keys(claim)) {
      if (!allowed.includes(k)) errors.push("extra key: " + k);
    }
    const n = claim.name;
    if (typeof n !== "string") errors.push("name must be string");
    else {
      if (!NAME_RE.test(n) || n.includes("--") || n.endsWith("-")) errors.push("name invalid format");
      if (reg.reserved.includes(n)) errors.push("name reserved: " + n);
      if (reg.claims.some((c) => c.name === n)) errors.push("name taken: " + n);
      if ((reg.devices || []).some((d) => d.name === n || (Array.isArray(d.aliases) && d.aliases.includes(n)))) errors.push("name reserved for a registered device: " + n);
      const conf = confusableMatch(reg, n);
      if (conf) errors.push("name confusable with protected name: " + n + " ~ " + conf.name + " (" + conf.via + ")");
    }
    if (typeof claim.template !== "string" || !reg.templates.some((t) => t.id === claim.template)) errors.push("unknown template");
    if (claim.status !== "pending-review") errors.push("status must be pending-review");
    if (typeof claim.owner !== "string" || claim.owner.length > 80) errors.push("owner invalid: string <=80");
    if (typeof claim.desc !== "string" || claim.desc.length < 1 || claim.desc.length > 280) errors.push("desc invalid: string 1..280");
    const caps = claim.capabilities;
    if (!Array.isArray(caps) || caps.length > 8 || caps.some((c) => typeof c !== "string" || !CAP_RE.test(c)) || new Set(caps).size !== caps.length) {
      errors.push("capabilities invalid: up to 8 unique tags");
    }
    if (claim.url !== undefined) {
      const urlErr = claimUrlError(claim.url);
      if (urlErr) errors.push(urlErr);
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

  let ownership = { status: "skipped", reason: "not-requested" };
  if (args.checkOwnership) {
    if (!claim || typeof claim !== "object" || Array.isArray(claim)) {
      ownership = { status: "skipped", reason: "no-claim" };
    } else if (!isValidName(claim.name)) {
      ownership = { status: "skipped", reason: "invalid-name" };
    } else if (claim.url === undefined) {
      ownership = { status: "skipped", reason: "no-url" };
    } else {
      const urlErr = claimUrlError(claim.url);
      if (urlErr) {
        ownership = { status: "skipped", reason: "invalid-url" };
      } else if (isPrivateIpLiteralUrl(claim.url)) {
        ownership = { status: "skipped", reason: "invalid-url" };
      } else {
        ownership = await checkOwnership(claim.name, claim.url);
      }
    }
  }

  if (args.checkOwnership && ownership.status !== "verified") {
    warnings.push(ownershipWarning(ownership, name));
  }

  const result = { valid, name: name, errors, warnings, digest_present: digestPresent, registers_nothing: true, ownership };

  if (args.jsonOut) {
    try {
      fs.writeFileSync(args.jsonOut, JSON.stringify(result));
    } catch (e) {
      console.error("io error: cannot write json output");
      process.exit(2);
    }
  }

  if (args.json) {
    console.log(JSON.stringify(result));
  } else {
    const esc = (s) => String(s).replace(/`/g, "\\`").replace(/@/g, "@\u200b");
    const errs = errors.slice(0, 20);
    const warns = warnings.slice(0, 20);
    let md = `# DotShip claim triage: ${valid ? "VALID" : "INVALID"}\n\n`;
    if (name) md += `Name: ${esc(name)}\n\n`;
    md += ownershipLine(ownership) + "\n\n";
    if (errs.length) {
      md += "Errors:\n";
      for (const e of errs) md += `- ${esc(e)}\n`;
    }
    if (warns.length) {
      md += "\nWarnings:\n";
      for (const w of warns) md += `- ${esc(w)}\n`;
    }
    md += "\n---\nAutomation registers nothing; human review decides. verify_bundle still required.\n";
    if (md.length > 4000) md = md.slice(0, 4000);
    console.log(md);
  }

  process.exitCode = valid ? 0 : 1;
}

run().catch((error) => {
  console.error("tool error: " + (error && error.message ? error.message : "unknown error"));
  process.exit(2);
});
