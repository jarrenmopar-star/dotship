// DotShip MCP server — zero dependencies, Node >=18.
// Streamable-HTTP style JSON-RPC at POST /mcp, plus GET /health and /.well-known/agent.json
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const registry = JSON.parse(readFileSync(join(here, "..", "registry.json"), "utf8"));
const PORT = process.env.PORT || 8791;
const NAME_RE = /^[a-z][a-z0-9-]{2,29}$/;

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

export function checkName(raw) {
  const name = String(raw || "").trim().toLowerCase();
  if (!NAME_RE.test(name) || name.includes("--") || name.endsWith("-"))
    return { name, available: false, reason: "Use 3-30 chars: lowercase letters, numbers, single hyphens; start with a letter." };
  if ((registry.devices||[]).some(d => d.name === name || (Array.isArray(d.aliases) && d.aliases.includes(name))))
    return { name, available: false, reason: "Reserved for a registered device." };
  if (registry.reserved.includes(name))
    return { name, available: false, reason: "Reserved by DotShip." };
  if (registry.claims.some(c => c.name === name))
    return { name, available: false, reason: "Already claimed." };
  const conf = confusableMatch(registry, name);
  if (conf) return { name, available: false, confusable_with: conf, reason: "Too close to protected name @" + conf.name + " (" + conf.via + "); impersonation guard." };
  return { name, available: true, handle: `@${name}`, path: `/@${name}`, reason: "Available to claim." };
}


// check_names: batch availability (<=25), deduped after normalization.
function checkNames(names){
  if(!Array.isArray(names)||names.length===0) throw new Error("check_names requires a non-empty names array");
  if(names.length>25) throw new Error("check_names accepts at most 25 names");
  if(names.some(n=>typeof n!=="string")) throw new Error("check_names names must all be strings");
  const seen=new Set(), results=[];
  for(const raw of names){ const key=raw.trim().toLowerCase(); if(seen.has(key)) continue; seen.add(key); results.push(checkName(raw)); }
  const available=results.filter(r=>r.available).map(r=>r.name);
  return { results, available, summary:{ requested:names.length, unique:results.length, available:available.length, unavailable:results.length-available.length } };
}
const normName=raw=>String(raw||"").trim().toLowerCase().replace(/^@/,"").replace(/\.dotship$/,"");
function checkEndpoint(ep){ if(ep===undefined||ep==="") return "<ENDPOINT>"; let u; try{ u=new URL(String(ep)); }catch{ throw new Error("endpoint must be a valid https URL"); }
  if(u.protocol!=="https:"||u.username||u.password) throw new Error("endpoint must be https with no credentials");
  if(/^(localhost|.*\.local)$/i.test(u.hostname)||/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|0\.)/.test(u.hostname)) throw new Error("endpoint host is private/local");
  return u.toString(); }

// claim_request: bundle -> ready-to-submit packet (prefilled issue URL, PR file, ownership proof). Registers nothing.
function buildClaimRequest(r, digest){
  if(!r.bundle) return { available:false, name:r.name, reason:r.reason, submission:null };
  const n=r.name, claimFile=r.bundle.files[0];
  // Neutralize fence-breaks and @mentions inside the JSON shown in the issue body; \uXXXX stays valid JSON.
  const safeJson=claimFile.content.replace(/`/g,"\\u0060").replace(/@/g,"\\u0040");
  const body="DotShip claim request\n\n```json\n"+safeJson+"```\n\nBundle sha256: "+digest+"\nVerify before review: verify_bundle(files, digest) must pass.\nOwnership proof: add a link to https://jarrenmopar-star.github.io/dotship/tenant.html?name="+n+" on your URL, or reply from a matching account.\nStatus stays pending-review until human approval; nothing is registered by opening this issue.";
  const issueUrl="https://github.com/jarrenmopar-star/dotship/issues/new?title="+encodeURIComponent("Claim @"+n)+"&body="+encodeURIComponent(body)+"&labels=claim";
  if(issueUrl.length>7500) return { available:false, name:n, reason:"submission URL over 7500 chars; shorten url/desc", submission:null };
  return { available:true, name:n, handle:"@"+n, template:r.template, status:"pending-review", bundle_digest:digest,
    submission:{ issue_url:issueUrl, issue_title:"Claim @"+n, labels:["claim"],
      pr:{ branch:"claim/"+n, path:claimFile.path, content:claimFile.content, commit_message:"Claim @"+n+" (pending-review)" },
      ownership_proof:{ html:'<a href="https://jarrenmopar-star.github.io/dotship/tenant.html?name='+n+'" rel="me">DotShip @'+n+"</a>",
        llms:"- DotShip: https://jarrenmopar-star.github.io/dotship/tenant.html?name="+n },
      steps:["Open issue_url and submit (GitHub account required), or open a PR adding pr.path on pr.branch.","Add ownership_proof.html to your URL if you gave one.","Human review registers the name; until then status is pending-review and the name is not yours."] },
    registers_nothing:true, charges_nothing:true };
}


// Device aliases: role name (router) and model name (ea9500) resolve to one canonical
// device, so the two registries agree without a breaking rename. Ambiguity fails closed.
function resolveDevice(reg, raw){
  const q=String(raw||"").trim().toLowerCase().replace(/\.dotship$/,"");
  if(!q) return null;
  const hits=[];
  for(const d of reg.devices||[]){
    if(d.name===q) hits.push({device:d,via:"name"});
    else if(Array.isArray(d.aliases)&&d.aliases.includes(q)) hits.push({device:d,via:"alias"});
  }
  if(hits.length>1) throw new Error("Ambiguous device: "+q+" matches "+hits.map(h=>h.device.name).join(", "));
  return hits.length?{...hits[0],requested:q}:null;
}

// registry_audit: integrity + privacy gate over the public registry.
function canon(v){ if(Array.isArray(v)) return v.map(canon); if(v&&typeof v==="object"){ const o={}; for(const k of Object.keys(v).sort()) o[k]=canon(v[k]); return o; } return v; }
function auditRegistry(reg, digest){
  const knownVocab=["status","capabilities","queue-depth","play","pause","eject","sync","restart","power"];
  const errors=[], warnings=[];
  const claims=reg.claims||[], reserved=reg.reserved||[], templates=(reg.templates||[]).map(t=>t.id);
  const seen=new Map();
  for(const c of claims){ if(seen.has(c.name)) errors.push("duplicate claim: "+c.name); seen.set(c.name,c);
    if(!NAME_RE.test(c.name||"")) errors.push("invalid claim name: "+c.name);
    if(c.template && !templates.includes(c.template)) errors.push("unknown template for "+c.name+": "+c.template);
    if(c.url && !String(c.url).startsWith("https://")) errors.push("non-https url for "+c.name);
    if(reserved.includes(c.name) && c.status!=="founder") errors.push("reserved name claimed by non-founder: "+c.name);
    const caps=c.capabilities||[]; if(new Set(caps).size!==caps.length) warnings.push("duplicate capabilities: "+c.name);
    const age=c.last_checked ? (Date.now()-Date.parse(c.last_checked))/864e5 : Infinity;
    if(!(age<=45)) warnings.push("stale last_checked ("+(c.last_checked||"missing")+"): "+c.name);
    const conf=confusableMatch(reg,c.name); if(conf) errors.push("confusable with protected name: "+c.name+" ~ "+conf.name+" ("+conf.via+")");
  }
  if(new Set(reserved).size!==reserved.length) errors.push("duplicate reserved names");
  if(reg.counts && reg.counts.records!==claims.length) errors.push("counts.records drift: "+reg.counts.records+" != "+claims.length);
  if(reg.counts && reg.counts.external!==claims.filter(c=>!["founder","seed","registered"].includes(c.status)).length) errors.push("counts.external drift");
  if(reg.connectors_count!==undefined && reg.connectors_count!==(reg.connectors||[]).length) errors.push("connectors_count drift");
  const devSeen=new Set(); const aliasSeen=new Map(); const devNames=new Set((reg.devices||[]).map(d=>d.name));
  for(const d of reg.devices||[]){ if(devSeen.has(d.name)) errors.push("duplicate device name: "+d.name); devSeen.add(d.name);
    if(d.aliases!==undefined){ if(!Array.isArray(d.aliases)||d.aliases.length>4) errors.push("aliases must be an array of at most 4: "+d.name);
      else for(const al of d.aliases){ if(!/^[a-z][a-z0-9-]{1,29}$/.test(al)) errors.push("invalid device alias: "+d.name+": "+al);
        if(al===d.name) errors.push("device alias equals its own name: "+d.name);
        if(devNames.has(al)&&al!==d.name) errors.push("device alias collides with device name: "+d.name+": "+al);
        if(aliasSeen.has(al)) errors.push("duplicate device alias: "+al+" ("+aliasSeen.get(al)+", "+d.name+")"); aliasSeen.set(al,d.name);
        if(reserved.includes(al)||claims.some(c=>c.name===al)) errors.push("device alias collides with claim/reserved name: "+d.name+": "+al); } }
    if(d.handle!==d.name+".dotship") warnings.push("device handle mismatch: "+d.name);
    const acts=d.actions;
    if(!Array.isArray(acts)||acts.length===0) errors.push("actions missing or empty: "+d.name);
    if(Array.isArray(acts)){ if(new Set(acts).size!==acts.length) errors.push("duplicate action: "+d.name);
      for(const a of acts) if(!knownVocab.includes(a)) errors.push("action outside known vocabulary: "+d.name+": "+a);
      if(!acts.includes("status")) errors.push("actions missing status: "+d.name); }
  }
  const blob=JSON.stringify(reg);
  const leaks=[[/\b(?:10\.\d+|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)\d+\.\d+\b/,"private/CGNAT IP"],[/\blocalhost\b|\.local\b/i,"local hostname"],[/BEGIN [A-Z ]*PRIVATE KEY/,"private key"],[/(?:api[_-]?key|password|secret|token)\s*[:=]\s*["'][^"']{8,}["']/i,"secret assignment"]];
  for(const [re,label] of leaks) if(re.test(blob)) errors.push("privacy leak: "+label);
  return { ok: errors.length===0, errors, warnings, digest, counts:{claims:claims.length,reserved:reserved.length,templates:templates.length,connectors:(reg.connectors||[]).length,devices:(reg.devices||[]).length}, updated:reg.updated||null };
}

// claim_bundle: available name -> complete deploy-ready tenant package, fail-closed.
const escHtml=s=>String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function buildBundle(check, reg, a={}){
  const fail=reason=>({ available:false, name:check.name, reason, bundle:null });
  if(!check.available) return fail(check.reason);
  const t=(reg.templates||[]).find(x=>x.id===a.template);
  if(!t) return fail("Unknown template. Use one of: "+(reg.templates||[]).map(x=>x.id).join(", "));
  const owner=String(a.owner||"").trim(), desc=String(a.desc||"").trim();
  if(owner.length>80) return fail("owner over 80 chars");
  if(desc.length>280) return fail("desc over 280 chars");
  const caps=a.capabilities===undefined?[]:a.capabilities;
  if(!Array.isArray(caps)||caps.length>8||caps.some(c=>typeof c!=="string"||!/^[a-z][a-z0-9-]{1,30}$/.test(c))||new Set(caps).size!==caps.length)
    return fail("capabilities: up to 8 unique tags, lowercase letters/numbers/hyphens");
  let url=null;
  if(a.url!==undefined&&a.url!==""){ if(String(a.url).length>2048) return fail("url over 2048 chars"); try{ const u=new URL(String(a.url));
    if(u.protocol!=="https:"||u.username||u.password) return fail("url must be https with no credentials");
    if(/^(localhost|.*\.local)$/i.test(u.hostname)||/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|0\.)/.test(u.hostname)) return fail("url host is private/local");
    url=u.toString(); }catch{ return fail("url is not a valid URL"); } }
  const blob=owner+" "+desc+" "+caps.join(" ")+" "+(url||"");
  if(/BEGIN [A-Z ]*PRIVATE KEY|(?:api[_-]?key|password|secret|token)\s*[:=]\s*\S{8,}/i.test(blob)) return fail("secret-like content refused");
  const n=check.name, handle="@"+n;
  const claim={ name:n, template:t.id, owner, status:"pending-review", desc:desc||t.desc, capabilities:caps, ...(url?{url}:{}) };
  const agent={ name:handle, template:t.id, description:claim.desc, capabilities:caps, ...(url?{url}:{}), dotship:{ handle, status:"pending-review", registry:"https://jarrenmopar-star.github.io/dotship/registry.json" } };
  const html="<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>"+escHtml(handle)+" — DotShip</title><meta name=\"description\" content=\""+escHtml(claim.desc)+"\"></head><body><main><h1>"+escHtml(handle)+"</h1><p>"+escHtml(claim.desc)+"</p>"+(owner?"<p>By "+escHtml(owner)+"</p>":"")+(caps.length?"<p>Capabilities: "+escHtml(caps.join(", "))+"</p>":"")+(url?"<p><a href=\""+escHtml(url)+"\">Visit</a></p>":"")+"<footer>Claimed via <a href=\"https://jarrenmopar-star.github.io/dotship/\">DotShip</a> — human page + agent layer, one name.</footer></main></body></html>\n";
  const llms="# "+handle+"\n\n> "+claim.desc+"\n\n- Template: "+t.id+"\n"+(caps.length?"- Capabilities: "+caps.join(", ")+"\n":"")+(url?"- URL: "+url+"\n":"")+"- DotShip registry: https://jarrenmopar-star.github.io/dotship/registry.json\n- Status: pending-review (not registered until human approval)\n";
  const files=[
    { path:"registry/"+n+".json", content:JSON.stringify(claim,null,2)+"\n" },
    { path:"site/@"+n+"/index.html", content:html },
    { path:"site/@"+n+"/.well-known/agent.json", content:JSON.stringify(agent,null,2)+"\n" },
    { path:"site/@"+n+"/llms.txt", content:llms }
  ];
  return { available:true, name:n, handle, template:t.id, bundle:{ files, manifest:files.map(f=>({path:f.path,bytes:new TextEncoder().encode(f.content).length})) },
    next:"Submit registry/"+n+".json for human review; deploy site/@"+n+"/ as-is. Nothing is registered or charged by this call." };
}

// verify_bundle: re-check a claim_bundle before submit/deploy. Fail-closed, never throws.
function verifyBundle(files, digest, reg, check){
  const errors=[]; let name=null;
  const bad=m=>errors.push(m);
  if(!Array.isArray(files)||files.length!==4) return {valid:false,errors:["exactly 4 files required"],name:null,digest_matches:null};
  let total=0; const byPath=new Map();
  for(const f of files){
    if(!f||typeof f!=="object"||Array.isArray(f)||Object.keys(f).sort().join(",")!=="content,path"||typeof f.path!=="string"||typeof f.content!=="string"){ bad("each file must be {path,content} strings only"); continue; }
    if(byPath.has(f.path)) bad("duplicate path: "+f.path);
    byPath.set(f.path,f.content); total+=f.content.length;
  }
  if(total>32768) bad("bundle over 32768 chars");
  const claimPath=[...byPath.keys()].find(p=>/^registry\/[a-z0-9-]+\.json$/.test(p));
  if(claimPath) name=claimPath.slice(9,-5);
  if(!name||!/^[a-z][a-z0-9-]{2,29}$/.test(name)||name.includes("--")||name.endsWith("-")) bad("invalid claim name in registry path");
  if(digest!==undefined&&digest!==null&&(typeof digest!=="string"||!/^[0-9a-f]{64}$/.test(digest))) bad("digest must be 64 lowercase hex");
  if(errors.length||!name) return {valid:false,errors,name,digest_matches:null};
  const expected=["registry/"+name+".json","site/@"+name+"/index.html","site/@"+name+"/.well-known/agent.json","site/@"+name+"/llms.txt"];
  for(const p of expected) if(!byPath.has(p)) bad("missing "+p);
  for(const p of byPath.keys()) if(!expected.includes(p)) bad("unexpected path: "+p);
  if(!check||check.name!==name||!check.available) bad("name no longer available: "+((check&&check.reason)||"unknown"));
  let claim=null, agent=null;
  try{ claim=JSON.parse(byPath.get(expected[0])||""); }catch{ bad("claim file is not valid JSON"); }
  try{ agent=JSON.parse(byPath.get(expected[2])||""); }catch{ bad("agent.json is not valid JSON"); }
  if(claim&&typeof claim==="object"&&!Array.isArray(claim)){
    const allowed=["name","template","owner","status","desc","capabilities","url"];
    for(const k of Object.keys(claim)) if(!allowed.includes(k)) bad("unexpected claim key: "+k);
    if(claim.name!==name) bad("claim name mismatch");
    if(claim.status!=="pending-review") bad("claim status must be pending-review");
    if(!(reg.templates||[]).some(t=>t.id===claim.template)) bad("unknown template: "+claim.template);
    if(typeof claim.owner!=="string"||claim.owner.length>80) bad("owner must be string <=80");
    if(typeof claim.desc!=="string"||!claim.desc||claim.desc.length>280) bad("desc must be 1-280 chars");
    const caps=claim.capabilities;
    if(!Array.isArray(caps)||caps.length>8||caps.some(c=>typeof c!=="string"||!/^[a-z][a-z0-9-]{1,30}$/.test(c))||new Set(caps).size!==caps.length) bad("capabilities invalid");
    if(claim.url!==undefined){ try{ const u=new URL(String(claim.url));
      if(u.protocol!=="https:"||u.username||u.password) bad("url must be https, no credentials");
      if(/^(localhost|.*\.local)$/i.test(u.hostname)||/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|0\.)/.test(u.hostname)) bad("url host private/local");
    }catch{ bad("url invalid"); } }
  } else if(claim!==null) bad("claim must be an object");
  if(agent&&claim&&typeof agent==="object"&&!Array.isArray(agent)){
    if(agent.name!=="@"+name) bad("agent name mismatch");
    if(agent.template!==claim.template) bad("agent template mismatch");
    if(agent.description!==claim.desc) bad("agent description mismatch");
    if(JSON.stringify(agent.capabilities)!==JSON.stringify(claim.capabilities)) bad("agent capabilities mismatch");
    if((agent.url||null)!==(claim.url||null)) bad("agent url mismatch");
    if(!agent.dotship||agent.dotship.handle!=="@"+name||agent.dotship.status!=="pending-review") bad("agent dotship handle/status mismatch");
  } else if(agent!==null) bad("agent.json must be an object");
  const html=byPath.get(expected[1])||"", llms=byPath.get(expected[3])||"";
  if(!html.includes("@"+name)) bad("index.html missing handle");
  if(/<script|javascript\s*:/i.test(html)) bad("index.html contains script/javascript: URL");
  if(claim&&typeof claim.desc==="string"&&/[<>&]/.test(claim.desc)&&html.includes(claim.desc)) bad("index.html desc not escaped");
  if(!llms.includes("@"+name)||!llms.includes("pending-review")) bad("llms.txt missing handle/pending-review");
  const blob=[...byPath.values()].join("\n");
  if(/BEGIN [A-Z ]*PRIVATE KEY|(?:api[_-]?key|password|secret|token)\s*[:=]\s*\S{8,}/i.test(blob)) bad("secret-like content");
  if(/\b(?:10\.\d+|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)\d+\.\d+\b|\blocalhost\b|\.local\b/i.test(blob)) bad("private/local address in bundle");
  return {valid:errors.length===0,errors,name,digest_matches:null};
}

// v2.9.0 search_registry: one ranked query across claims, devices, templates
// and connectors, instead of search_capability's unranked substring filter
// over claims only. Only public mapped fields are searchable or returned:
// claim owner, device setup/capabilities/francobase_keys and connector how
// are never indexed (no oracle leak through match/no-match) and never echoed.
// Scoring is deterministic: exact name 100, name prefix 60, name substring
// 40, exact capability 50, capability substring 25, template/role/kind/
// status/action exact 20 (substring 12), description substring 10, plus 15
// per matched term so multi-term coverage outranks a single-field hit.
// Trust never adds score; it only breaks ties (verified-owner first), then
// type order, then name. Fail-closed -32602 on bad query/types/limit.
function searchRegistry(reg, args = {}) {
  const bad = (m) => { throw rpcErr(-32602, m); };
  if (!args || typeof args !== "object" || Array.isArray(args)) bad("search_registry requires an arguments object");
  if (typeof args.query !== "string") bad("search_registry query must be a string");
  const query = args.query.replace(/[\u0000-\u001f\u007f]/g, " ").trim().toLowerCase().replace(/\s+/g, " ");
  if (!query || query.length > 120) bad("search_registry query must be 1-120 chars");
  const terms = [...new Set(query.split(/[^a-z0-9]+/).filter(Boolean))];
  if (!terms.length) bad("search_registry query must contain a letter or number");
  if (terms.length > 8) bad("search_registry query accepts at most 8 terms");
  const TYPES = ["claim", "device", "template", "connector"];
  let types = TYPES;
  if (args.types !== undefined) {
    if (!Array.isArray(args.types) || !args.types.length || args.types.length > 4 ||
        args.types.some(t => !TYPES.includes(t)) || new Set(args.types).size !== args.types.length)
      bad("search_registry types must be a non-empty unique subset of claim/device/template/connector");
    types = args.types;
  }
  let limit = 10;
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 25)
      bad("search_registry limit must be an integer 1-25");
    limit = args.limit;
  }
  const entities = [];
  if (types.includes("claim")) for (const c of reg.claims || []) entities.push({
    out: { type: "claim", name: c.name, handle: "@" + c.name, template: c.template || null,
      status: c.status || null, trust: c.trust || null, capabilities: c.capabilities || [],
      desc: c.desc || null, url: c.url || null },
    trustRank: c.trust === "verified-owner" ? 2 : c.trust === "self-reported" ? 1 : 0,
    fields: { name: [c.name, "@" + c.name], capability: c.capabilities || [],
      template: [c.template], status: [c.status, c.trust], description: [c.desc] } });
  if (types.includes("device")) for (const d of reg.devices || []) entities.push({
    out: { type: "device", name: d.name, handle: d.handle, aliases: d.aliases || [],
      role: d.role || null, status: d.status || null, actions: d.actions || [] },
    trustRank: 0,
    fields: { name: [d.name, d.handle, ...(d.aliases || [])], role: [d.role],
      action: d.actions || [], status: [d.status] } });
  if (types.includes("template")) for (const t of reg.templates || []) entities.push({
    out: { type: "template", name: t.id, label: t.label || null, desc: t.desc || null },
    trustRank: 0,
    fields: { name: [t.id, t.label], description: [t.desc] } });
  if (types.includes("connector")) for (const c of reg.connectors || []) entities.push({
    out: { type: "connector", name: c.name, kind: c.type || null },
    trustRank: 0,
    fields: { name: [c.name], kind: [c.type] } });
  const WEIGHTS = { name: [100, 60, 40], capability: [50, 25, 25],
    template: [20, 12, 12], role: [20, 12, 12], kind: [20, 12, 12],
    status: [20, 12, 12], action: [20, 12, 12], description: [10, 10, 10] };
  const scored = [];
  for (const e of entities) {
    let score = 0; const matchedTerms = [], matchedFields = new Set();
    for (const term of terms) {
      let termHit = false;
      for (const [field, values] of Object.entries(e.fields)) {
        let best = 0;
        for (const v of values) {
          if (typeof v !== "string" || !v) continue;
          const lv = v.toLowerCase(), w = WEIGHTS[field];
          if (lv === term) best = Math.max(best, w[0]);
          else if (lv.startsWith(term)) best = Math.max(best, w[1]);
          else if (lv.includes(term)) best = Math.max(best, w[2]);
        }
        if (best) { score += best; matchedFields.add(field); termHit = true; }
      }
      if (termHit) matchedTerms.push(term);
    }
    if (score) scored.push({ ...e.out, score: score + 15 * matchedTerms.length,
      matched_terms: matchedTerms, matched_fields: [...matchedFields].sort(),
      _trust: e.trustRank });
  }
  const typeOrder = { claim: 0, device: 1, template: 2, connector: 3 };
  scored.sort((a, b) => b.score - a.score || b._trust - a._trust ||
    typeOrder[a.type] - typeOrder[b.type] || String(a.name).localeCompare(String(b.name)));
  const matches = scored.slice(0, limit).map(({ _trust, ...rest }) => rest);
  return { query, terms, types, total: scored.length, matches, truncated: scored.length > matches.length };
}
const tools = [
  { name: "check_name", description: "Check whether a DotShip namespace name is available to claim. Device names/aliases are protected.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "check_names", description: "Check up to 25 DotShip names in one call: deduped results, available list, summary counts. Device names/aliases are protected.", inputSchema: { type: "object", properties: { names: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 25 } }, required: ["names"] } },
  { name: "check_confusables", description: "Impersonation guard: is a name confusable with a protected founder/verified/reserved/device name (leet/homoglyph skeleton, founder-name containment, edit-distance-1)? check_name enforces the same guard.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "list_templates", description: "List the site templates a claim can generate.", inputSchema: { type: "object", properties: {} } },
  { name: "list_registry", description: "List reserved and claimed DotShip names.", inputSchema: { type: "object", properties: {} } },
  { name: "preview_claim", description: "Preview a claim: handle, template and the exact claim file to submit. Does not register the name.", inputSchema: { type: "object", properties: { name: { type: "string" }, template: { type: "string", enum: registry.templates.map(t=>t.id) }, owner: { type: "string" } }, required: ["name"] } }
,
  { name: "suggest_names", description: "Suggest available DotShip names from a keyword.", inputSchema: { type: "object", properties: { keyword: { type: "string" } }, required: ["keyword"] } },
  { name: "score_name", description: "Score a name 0-100 for length, clarity and claimability.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "validate_claim", description: "Validate a claim object before submitting it as a pull request.", inputSchema: { type: "object", properties: { name: { type: "string" }, template: { type: "string" }, owner: { type: "string" } }, required: ["name", "template"] } },
  { name: "get_template", description: "Get one template by id with its generated-site outline.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "list_connectors", description: "List connector targets (MCP clients, builders, automations) DotShip generates configs for.", inputSchema: { type: "object", properties: {} } },
  { name: "connector_config", description: "Generate a connection config snippet for a named connector target.", inputSchema: { type: "object", properties: { connector: { type: "string" }, endpoint: { type: "string" } }, required: ["connector"] } }
,
  { name: "list_devices", description: "List registered household devices (public names/capabilities only, no addresses).", inputSchema: { type: "object", properties: {} } },
  { name: "device_status", description: "Registration status for one device by canonical name or alias (e.g. router or ea9500). Read-only; not a live online claim.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "device_action", description: "Request a device action. Only actions declared for that device in the registry are accepted; declared read actions run, declared state-changing actions return pending-approval and never execute, undeclared actions are refused.", inputSchema: { type: "object", properties: { name: { type: "string" }, action: { type: "string" } }, required: ["name", "action"] } }
,
  { name: "resolve_name", description: "Resolve a DotShip name to its tenant record (template, capabilities, trust, url).", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "verify_name", description: "Verify a name's trust label and last-checked date.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "search_capability", description: "Search registry tenants by capability tag.", inputSchema: { type: "object", properties: { capability: { type: "string" } }, required: ["capability"] } },
  { name: "search_registry", description: "Ranked search across the whole registry (claims, devices, templates, connectors) in one query: deterministic score, matched terms/fields, trust only breaks ties. Public fields only; owner/device setup/connector how are never indexed or returned.", inputSchema: { type: "object", properties: { query: { type: "string" }, types: { type: "array", items: { type: "string", enum: ["claim","device","template","connector"] }, minItems: 1, maxItems: 4 }, limit: { type: "integer", minimum: 1, maximum: 25 } }, required: ["query"] } },
  { name: "claim_bundle", description: "Generate a complete deploy-ready tenant bundle for an available name: claim file, index.html, .well-known/agent.json, llms.txt, manifest + sha256 digest. Fail-closed on taken/reserved names, bad template, private/non-https URLs, secret-like content. Registers nothing, charges nothing.", inputSchema: { type: "object", properties: { name: { type: "string" }, template: { type: "string", enum: registry.templates.map(t=>t.id) }, owner: { type: "string" }, desc: { type: "string" }, capabilities: { type: "array", items: { type: "string" } }, url: { type: "string" } }, required: ["name", "template"] } },
  { name: "verify_bundle", description: "Verify a claim_bundle before submitting/deploying: exact 4 paths, claim/agent/html/llms consistency, name still available, pending-review only, no script/secret/private content, sha256 digest match. Fail-closed, registers nothing.", inputSchema: { type: "object", properties: { files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path","content"] } }, digest: { type: "string" } }, required: ["files"] } },
  { name: "claim_request", description: "Turn an available name into a ready-to-submit claim packet: prefilled GitHub issue URL, PR claim file + branch, ownership-proof snippet, bundle sha256. Same fail-closed gates as claim_bundle. Registers/charges nothing; human review decides.", inputSchema: { type: "object", properties: { name: { type: "string" }, template: { type: "string", enum: registry.templates.map(t=>t.id) }, owner: { type: "string" }, desc: { type: "string" }, capabilities: { type: "array", items: { type: "string" } }, url: { type: "string" } }, required: ["name", "template"] } },
  { name: "dvd_status", description: "DVD library status snapshot from the Chromebook hub (stage, ready-for-next-disc, Jellyfin up/down, movie count). Sanitized: no titles, addresses, or paths. Snapshot with updated_at, not a live claim. Eject stays approval-gated via device_action.", inputSchema: { type: "object", properties: {} } },
  { name: "registry_audit", description: "Audit the public registry: duplicate/reserved names, counts drift, template refs, https-only URLs, private-IP/secret leak scan, stale checks, canonical sha256 digest.", inputSchema: { type: "object", properties: {} } }
];

function callTool(name, args = {}) {
  if (name === "check_name") return checkName(args.name);
  if (name === "check_names") return checkNames(args.names);
  if (name === "check_confusables") return checkConfusables(registry, args.name, checkName(args.name));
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
  if (name === "connector_config") { const c=(registry.connectors||[]).find(x=>x.name.toLowerCase()===String(args.connector||"").toLowerCase()); if(!c) throw new Error("Unknown connector: "+args.connector); const ep=checkEndpoint(args.endpoint); return { connector:c.name, type:c.type, how:c.how.replace("<ENDPOINT>",ep), config:{ mcpServers:{ dotship:{ url:ep } } } }; }
  if (name === "list_devices") return { devices: (registry.devices||[]).map(d=>({name:d.name,handle:d.handle,aliases:d.aliases||[],role:d.role,connector:d.connector,status:d.status,actions:d.actions||[]})) };
  if (name === "device_status") { const r=resolveDevice(registry,args.name); if(!r) throw new Error("Unknown device: "+args.name); const d=r.device; return { name:d.name, handle:d.handle, aliases:d.aliases||[], matched_via:r.via, requested:r.requested, status:d.status, live:"not claimed — heartbeats planned", capabilities:d.capabilities, actions:d.actions||[] }; }
  if (name === "device_action") { const r=resolveDevice(registry,args.name); if(!r) throw new Error("Unknown device: "+args.name); const d=r.device;
    const readOnly=["status","capabilities","queue-depth"]; const stateChanging=["play","pause","eject","sync","restart","power"]; const known=[...readOnly,...stateChanging];
    if (!known.includes(args.action)) throw new Error("Action not allowlisted: "+args.action);
    const declared=Array.isArray(d.actions)?d.actions:[];
    if (!declared.includes(args.action)) throw new Error("Action not declared for "+d.handle+": "+args.action+" (declared: "+(declared.length?declared.join(", "):"none")+")");
    if (readOnly.includes(args.action)) return { name:d.name, handle:d.handle, matched_via:r.via, action:args.action, result:"read-only", status:d.status, actions:d.actions||[] };
    return { name:d.name, handle:d.handle, matched_via:r.via, action:args.action, result:"pending-approval", note:"State-changing actions need human approval; nothing executed.", actions:d.actions||[] }; }
  if (name === "resolve_name") { const q=normName(args.name); const c=registry.claims.find(x=>x.name===q); if(!c) return { name:q, resolved:false, ...checkName(q) }; return { resolved:true, handle:"@"+c.name, template:c.template, status:c.status, trust:c.trust, capabilities:c.capabilities||[], url:c.url||null }; }
  if (name === "verify_name") { const q=normName(args.name); const c=registry.claims.find(x=>x.name===q); if(!c) return { name:q, verified:false, reason:"not in registry" }; return { name:c.name, verified:c.trust==="verified-owner", trust:c.trust, last_checked:c.last_checked }; }
  if (name === "search_capability") { const q=String(args.capability||"").trim().toLowerCase(); if(!q) return { capability:"", matches:[] }; return { capability:q, matches:registry.claims.filter(c=>(c.capabilities||[]).some(x=>x.includes(q))).map(c=>({handle:"@"+c.name,template:c.template,trust:c.trust})) }; }
  if (name === "search_registry") return searchRegistry(registry, args);
  if (name === "claim_bundle") { const r=buildBundle(checkName(args.name), registry, args); if(r.bundle) r.bundle.digest=createHash("sha256").update(JSON.stringify(canon(r.bundle.files))).digest("hex"); return r; }
  if (name === "verify_bundle") { const files=args.files; const claimPath=Array.isArray(files)?files.find(f=>f&&typeof f.path==="string"&&/^registry\/[a-z0-9-]+\.json$/.test(f.path)):null; const nm=claimPath?claimPath.path.slice(9,-5):""; const r=verifyBundle(files,args.digest,registry,checkName(nm)); if(args.digest&&/^[0-9a-f]{64}$/.test(args.digest)&&Array.isArray(files)){ r.digest_matches=createHash("sha256").update(JSON.stringify(canon(files))).digest("hex")===args.digest; if(!r.digest_matches){r.valid=false;r.errors.push("digest mismatch");} } return r; }
  if (name === "claim_request") { const r=buildBundle(checkName(args.name), registry, args); return buildClaimRequest(r, r.bundle?createHash("sha256").update(JSON.stringify(canon(r.bundle.files))).digest("hex"):null); }
  if (name === "dvd_status") { const snap=registry.dvd_snapshot||null; return { snapshot:snap, live:false, note:"Sanitized snapshot from the HomeRelay DVD agent; check updated_at for freshness. Eject: device_action chromebook eject returns pending-approval and never executes without human approval on the hub." }; }
  if (name === "registry_audit") return auditRegistry(registry, createHash("sha256").update(JSON.stringify(canon(registry))).digest("hex"));
  throw new Error(`Unknown tool: ${name}`);
}

// v2.6.0 MCP resources + prompts: clients that browse resources/prompts used to
// get method-not-found; capabilities declared tools only. Resources are read-only
// public registry views (devices mapped like list_devices, no addresses/setup);
// tenant template returns public claim fields only (no owner). Prompts are
// guided workflows over the existing tools; arguments are length-capped and
// control-char stripped, and no prompt registers/charges/approves anything.
const RESOURCES = [
  { uri: "dotship://registry", name: "registry", title: "DotShip registry", description: "Full public registry: claims, reserved names, templates, devices, connectors.", mimeType: "application/json" },
  { uri: "dotship://templates", name: "templates", title: "Claim templates", description: "Site templates a claim can generate.", mimeType: "application/json" },
  { uri: "dotship://devices", name: "devices", title: "Registered devices", description: "Public device names, aliases, roles and declared actions. No addresses.", mimeType: "application/json" },
  { uri: "dotship://dvd", name: "dvd", title: "DVD library status", description: "Sanitized DVD rip/Jellyfin snapshot. No titles, addresses, or paths.", mimeType: "application/json" },
  { uri: "dotship://claim-guide", name: "claim-guide", title: "How to claim a name", description: "Claim flow, name rules, impersonation guard and human-review gate.", mimeType: "text/markdown" },
];
const RESOURCE_TEMPLATES = [
  { uriTemplate: "dotship://tenant/{name}", name: "tenant", title: "Tenant record", description: "Public record for one claimed name, e.g. dotship://tenant/wantprompt.", mimeType: "application/json" },
];
const PROMPTS = [
  { name: "claim_name", title: "Claim a DotShip name", description: "Guided claim: check availability + impersonation guard, preview, build the claim packet for human review.", arguments: [
    { name: "name", description: "Name to claim (3-30 chars, lowercase, starts with a letter)", required: true },
    { name: "template", description: "Template id (see dotship://templates)", required: false } ] },
  { name: "find_builder", title: "Find a builder by capability", description: "Search the registry by capability and report trust labels honestly (seed is not adoption).", arguments: [
    { name: "capability", description: "Capability tag to search for, e.g. mcp", required: true } ] },
  { name: "audit_registry", title: "Audit the DotShip registry", description: "Run registry_audit and explain errors, warnings and the canonical digest.", arguments: [] },
];
function rpcErr(code, message) { const e = new Error(message); e.code = code; return e; }
function readResource(reg, uri) {
  if (typeof uri !== "string" || !uri || uri.length > 200) throw rpcErr(-32602, "resources/read requires a uri string (<=200 chars)");
  const json = (value) => ({ contents: [{ uri, mimeType: "application/json", text: JSON.stringify(value, null, 1) }] });
  if (uri === "dotship://registry") return json(reg);
  if (uri === "dotship://templates") return json({ templates: reg.templates || [] });
  if (uri === "dotship://devices") return json({ devices: (reg.devices || []).map(d => ({ name: d.name, handle: d.handle, aliases: d.aliases || [], role: d.role, connector: d.connector, status: d.status, actions: d.actions || [] })) });
  if (uri === "dotship://dvd") return json({ snapshot: reg.dvd_snapshot || null, live: false });
  if (uri === "dotship://claim-guide") return { contents: [{ uri, mimeType: "text/markdown", text: [
    "# Claim a DotShip name", "",
    "1. `check_name` (or `check_names` for up to 25) — device names/aliases are protected, and `check_confusables` refuses impersonation lookalikes of founder/verified/reserved/device names.",
    "2. `preview_claim` with a template from `dotship://templates`.",
    "3. `claim_request` builds the ready-to-submit packet (GitHub issue URL, PR claim file, ownership-proof snippet, bundle sha256). It registers and charges nothing.",
    "4. A human reviews the claim. The name is yours only once it appears in `dotship://registry` — never report it claimed before then.",
    "Name rules: 3-30 chars, lowercase letters/numbers/single hyphens, start with a letter. Free; paid upgrades stay held until fulfillment is verified.",
  ].join("\n") }] };
  const m = uri.match(/^dotship:\/\/tenant\/([a-z][a-z0-9-]{2,29})$/);
  if (m) { const c = (reg.claims || []).find(x => x.name === m[1]);
    if (!c) throw rpcErr(-32002, "Resource not found: " + uri);
    return json({ name: c.name, handle: "@" + c.name, template: c.template, status: c.status, trust: c.trust,
      capabilities: c.capabilities || [], desc: c.desc || null, url: c.url || null,
      claimed: c.claimed || null, last_checked: c.last_checked || null, project_status: c.project_status || null }); }
  throw rpcErr(-32002, "Resource not found: " + uri);
}
function promptArg(args, key, required) {
  const v = args ? args[key] : undefined;
  if (v === undefined || v === null) { if (required) throw rpcErr(-32602, "Missing required prompt argument: " + key); return ""; }
  if (typeof v !== "string") throw rpcErr(-32602, "Prompt argument must be a string: " + key);
  const clean = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
  if (required && !clean) throw rpcErr(-32602, "Missing required prompt argument: " + key);
  return clean;
}
function getPrompt(reg, name, args) {
  if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args)))
    throw rpcErr(-32602, "prompts/get arguments must be an object");
  const msg = (description, text) => ({ description, messages: [{ role: "user", content: { type: "text", text } }] });
  if (name === "claim_name") {
    const n = promptArg(args, "name", true), t = promptArg(args, "template", false);
    const ids = (reg.templates || []).map(x => x.id);
    if (t && !ids.includes(t)) throw rpcErr(-32602, "Unknown template: " + t + " (valid: " + ids.join(", ") + ")");
    return msg("Claim @" + n + " on DotShip",
      "Claim the DotShip name \"" + n + "\"" + (t ? " with template \"" + t + "\"" : "") + ". " +
      "First call check_name and check_confusables; if the name is taken, reserved, a device name/alias, or confusable with a protected name, stop and report why, offering suggest_names alternatives. " +
      "If available, call preview_claim" + (t ? "" : " (pick a template from dotship://templates with the user)") + ", then claim_request to build the submission packet. " +
      "Give the user the prefilled GitHub issue URL from the packet. State plainly that nothing is registered or charged yet and a human review decides; do not call the name claimed until it appears in dotship://registry.");
  }
  if (name === "find_builder") {
    const cap = promptArg(args, "capability", true);
    return msg("Find builders with capability: " + cap,
      "Find DotShip tenants with the capability \"" + cap + "\". Call search_registry with that capability as the query and types [\"claim\"], then resolve_name/verify_name on the best matches. " +
      "Report each match with template, trust label and URL. Be honest about trust: founder and seed records are not external adoption, and self-reported is not verified-owner. If nothing matches, say so and suggest nearby capability tags from dotship://registry.");
  }
  if (name === "audit_registry")
    return msg("Audit the DotShip registry",
      "Call registry_audit on the DotShip MCP server. Report ok/errors/warnings, claim counts by status, and the canonical sha256 digest. " +
      "If ok is false, name each error and which record caused it; do not soften failures. Note that a clean audit proves registry consistency, not external adoption.");
  throw rpcErr(-32602, "Unknown prompt: " + String(name || ""));
}
// v2.8.0 MCP completions: completion/complete for prompt arguments and the
// tenant resource template, so clients can autocomplete template ids,
// capability tags and tenant names instead of guessing. Values come only
// from public registry fields (template ids, claim names, capability tags);
// claim_name's name argument deliberately completes to nothing — suggesting
// existing (taken) names for a new claim would mislead. Fail-closed:
// unknown ref/argument or malformed params are -32602, echoed input is
// control-stripped and capped, values capped at 100 with honest total/hasMore.
function completeCompletion(reg, params) {
  const bad = (m) => { throw rpcErr(-32602, m); };
  const echo = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80);
  if (!params || typeof params !== "object" || Array.isArray(params)) bad("completion/complete requires params object");
  const { ref, argument, context } = params;
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) bad("completion/complete requires ref object");
  if (!argument || typeof argument !== "object" || Array.isArray(argument)) bad("completion/complete requires argument object");
  if (typeof argument.name !== "string" || !argument.name || argument.name.length > 64) bad("completion argument.name must be a string (<=64 chars)");
  if (typeof argument.value !== "string" || argument.value.length > 120) bad("completion argument.value must be a string (<=120 chars)");
  if (context !== undefined) {
    if (!context || typeof context !== "object" || Array.isArray(context)) bad("completion context must be an object");
    if (context.arguments !== undefined) {
      const ca = context.arguments;
      if (!ca || typeof ca !== "object" || Array.isArray(ca) || Object.keys(ca).length > 16 ||
          Object.values(ca).some(v => typeof v !== "string" || v.length > 120))
        bad("completion context.arguments must be an object of <=16 string values (<=120 chars)");
    }
  }
  const prefix = argument.value.replace(/[\u0000-\u001f\u007f]/g, "").trim().toLowerCase();
  const finish = (all) => {
    const matched = [...new Set(all)].filter(v => typeof v === "string" && v.toLowerCase().startsWith(prefix));
    return { completion: { values: matched.slice(0, 100), total: matched.length, hasMore: matched.length > 100 } };
  };
  if (ref.type === "ref/prompt") {
    const prompt = PROMPTS.find(p => p.name === ref.name);
    if (!prompt) bad("Unknown prompt in completion ref: " + echo(ref.name));
    if (!prompt.arguments.some(a => a.name === argument.name))
      bad("Unknown argument for prompt " + prompt.name + ": " + echo(argument.name));
    if (prompt.name === "claim_name" && argument.name === "template")
      return finish((reg.templates || []).map(t => t.id));
    if (prompt.name === "find_builder" && argument.name === "capability") {
      const counts = new Map();
      for (const c of reg.claims || []) for (const cap of c.capabilities || [])
        if (typeof cap === "string") counts.set(cap, (counts.get(cap) || 0) + 1);
      return finish([...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b)));
    }
    return finish([]); // claim_name name: no honest suggestions (existing names are taken)
  }
  if (ref.type === "ref/resource") {
    if (ref.uri !== "dotship://tenant/{name}") bad("Unknown resource template in completion ref: " + echo(ref.uri));
    if (argument.name !== "name") bad("Unknown argument for resource template dotship://tenant/{name}: " + echo(argument.name));
    return finish((reg.claims || []).map(c => c.name).sort());
  }
  bad("completion ref.type must be ref/prompt or ref/resource: " + echo(ref.type));
}
const SUPPORTED = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
for (const t of tools) t.annotations = { readOnlyHint: t.name !== "device_action", destructiveHint: false, idempotentHint: t.name !== "device_action", openWorldHint: false };
function rpc(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return { jsonrpc: "2.0", id: msg && Object.hasOwn(msg, "id") ? msg.id : null, error: { code: -32600, message: "Invalid Request" } };
  const { id, method, params = {} } = msg;
  if (!params || typeof params !== "object" || Array.isArray(params))
    return { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "Invalid params" } };
  try {
    // MCP 2026-07-28 stateless core: no handshake/session; discovery on demand.
    if (method === "server/discover") return { jsonrpc: "2.0", id, result: { protocolVersions: SUPPORTED, capabilities: { tools: {}, resources: {}, prompts: {}, completions: {} }, serverInfo: { name: "dotship", version: "2.9.0" }, instructions: "Read tools are public. device_action state-changing requests return pending-approval and never execute." } };
    if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25", capabilities: { tools: {}, resources: {}, prompts: {}, completions: {} }, serverInfo: { name: "dotship", version: "2.9.0" } } };
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools } };
    if (method === "resources/list") return { jsonrpc: "2.0", id, result: { resources: RESOURCES } };
    if (method === "resources/templates/list") return { jsonrpc: "2.0", id, result: { resourceTemplates: RESOURCE_TEMPLATES } };
    if (method === "resources/read") return { jsonrpc: "2.0", id, result: readResource(registry, params.uri) };
    if (method === "prompts/list") return { jsonrpc: "2.0", id, result: { prompts: PROMPTS } };
    if (method === "prompts/get") return { jsonrpc: "2.0", id, result: getPrompt(registry, params.name, params.arguments) };
    if (method === "completion/complete") return { jsonrpc: "2.0", id, result: completeCompletion(registry, params) };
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
  } catch (e) { return { jsonrpc: "2.0", id, error: { code: Number.isInteger(e && e.code) ? e.code : -32603, message: String((e && e.message) || e) } }; }
}

const agentCard = { name: "DotShip", description: "Claim a builder namespace name; get a site + MCP layer generated. Pool #2 beside WantPrompt.", version: "2.9.0", mcp: { transport: "streamable-http", path: "/mcp", specVersions: SUPPORTED, tools: tools.map(t => t.name), resources: RESOURCES.map(r => r.uri), prompts: PROMPTS.map(p => p.name) }, templates: registry.templates.map(t => t.id) };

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
