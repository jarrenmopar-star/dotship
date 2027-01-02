// DotShip hosted MCP endpoint — Cloudflare Worker, zero deps.
// Read-only registry tools; device_action state-changing = pending-approval, never executes.
const REG = "https://jarrenmopar-star.github.io/dotship/registry.json";
let cache = null, cacheAt = 0;
async function registry() {
  if (cache && Date.now() - cacheAt < 300000) return cache;
  const r = await fetch(REG); cache = await r.json(); cacheAt = Date.now(); return cache;
}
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
function checkName(reg, raw) {
  const name = String(raw || "").trim().toLowerCase();
  if (!NAME_RE.test(name) || name.includes("--") || name.endsWith("-"))
    return { name, available: false, reason: "Use 3-30 chars: lowercase letters, numbers, single hyphens; start with a letter." };
  if ((reg.devices || []).some(d => d.name === name || (Array.isArray(d.aliases) && d.aliases.includes(name))))
    return { name, available: false, reason: "Reserved for a registered device." };
  if ((reg.reserved || []).includes(name)) return { name, available: false, reason: "Reserved by DotShip." };
  if (reg.claims.some(c => c.name === name)) return { name, available: false, reason: "Already claimed." };
  const conf = confusableMatch(reg, name);
  if (conf) return { name, available: false, confusable_with: conf, reason: "Too close to protected name @" + conf.name + " (" + conf.via + "); impersonation guard." };
  return { name, available: true, handle: "@" + name, reason: "Available to claim." };
}
// check_names: batch availability (<=25), deduped after normalization.
function checkNames(reg, names){
  if(!Array.isArray(names)||names.length===0) throw new Error("check_names requires a non-empty names array");
  if(names.length>25) throw new Error("check_names accepts at most 25 names");
  if(names.some(n=>typeof n!=="string")) throw new Error("check_names names must all be strings");
  const seen=new Set(), results=[];
  for(const raw of names){ const key=raw.trim().toLowerCase(); if(seen.has(key)) continue; seen.add(key); results.push(checkName(reg, raw)); }
  const available=results.filter(r=>r.available).map(r=>r.name);
  return { results, available, summary:{ requested:names.length, unique:results.length, available:available.length, unavailable:results.length-available.length } };
}
const normName=raw=>String(raw||"").trim().toLowerCase().replace(/^@/,"").replace(/\.dotship$/,"");
function checkEndpoint(ep){ if(ep===undefined||ep==="") return "<ENDPOINT>"; let u; try{ u=new URL(String(ep)); }catch{ throw new Error("endpoint must be a valid https URL"); }
  if(u.protocol!=="https:"||u.username||u.password) throw new Error("endpoint must be https with no credentials");
  if(/^(localhost|.*\.local)$/i.test(u.hostname)||/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|0\.)/.test(u.hostname)) throw new Error("endpoint host is private/local");
  return u.toString(); }
const S=(p,r=[])=>({type:"object",properties:p,required:r,additionalProperties:false});
const str=d=>({type:"string",description:d});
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
const TOOLS=[
{name:"check_name",description:"Check whether a DotShip namespace name is available to claim. Device names/aliases are protected. Use before preview_claim.",inputSchema:S({name:str("3-30 chars, lowercase, starts with letter")},["name"])},
{name:"check_names",description:"Check up to 25 DotShip names in one call: deduped results, available list, summary counts. Device names/aliases are protected.",inputSchema:S({names:{type:"array",items:{type:"string"},minItems:1,maxItems:25,description:"candidate names"}},["names"])},
{name:"check_confusables",description:"Impersonation guard: is a name confusable with a protected founder/verified/reserved/device name (leet/homoglyph skeleton, founder-name containment, edit-distance-1)? check_name enforces the same guard.",inputSchema:S({name:str("candidate name")},["name"])},
{name:"suggest_names",description:"Suggest available DotShip names derived from a keyword.",inputSchema:S({keyword:str("seed word")},["keyword"])},
{name:"score_name",description:"Score a candidate name 0-100 for length, clarity, claimability.",inputSchema:S({name:str("candidate name")},["name"])},
{name:"list_templates",description:"List site templates a claim can generate, with ids.",inputSchema:S({})},
{name:"get_template",description:"Get one template by id with generated-site outline.",inputSchema:S({id:str("template id from list_templates")},["id"])},
{name:"list_registry",description:"List reserved and claimed DotShip names (45 claims, 0 external).",inputSchema:S({})},
{name:"preview_claim",description:"Preview a claim and exact claim file. Does not register name.",inputSchema:S({name:str("available name"),template:{type:"string",enum:["agent","tool","directory","storefront","portfolio","linkhub","docs","newsletter","community","api","game","local"]},owner:str("owner label")},["name","template"])},
{name:"validate_claim",description:"Validate a claim object before submitting via form/PR.",inputSchema:S({name:str("name"),template:str("template id"),owner:str("owner label")},["name","template"])},
{name:"list_connectors",description:"List 27 connector targets DotShip generates configs for.",inputSchema:S({})},
{name:"connector_config",description:"Generate connection config snippet for a named connector.",inputSchema:S({connector:str("connector name"),endpoint:str("MCP endpoint URL")},["connector"])},
{name:"list_devices",description:"List registered devices, public names/capabilities only.",inputSchema:S({})},
{name:"device_status",description:"Registration status for one device. Read-only, not live claim.",inputSchema:S({name:str("device name")},["name"])},
{name:"device_action",description:"Request a device action. Only actions declared for that device in the registry are accepted; declared read actions run, declared state-changing actions return pending-approval and never execute, undeclared actions are refused.",inputSchema:S({name:str("device name"),action:{type:"string",enum:["status","capabilities","queue-depth","play","pause","eject","sync","restart","power"]}},["name","action"])},
{name:"resolve_name",description:"Resolve a DotShip name to tenant record: template, capabilities, trust, url.",inputSchema:S({name:str("claimed name without @")},["name"])},
{name:"verify_name",description:"Verify a name trust label and last-checked date.",inputSchema:S({name:str("claimed name")},["name"])},
{name:"search_capability",description:"Search registry tenants by capability tag.",inputSchema:S({capability:str("capability tag")},["capability"])},
{name:"search_registry",description:"Ranked search across the whole registry (claims, devices, templates, connectors) in one query: deterministic score, matched terms/fields, trust only breaks ties. Public fields only; owner/device setup/connector how are never indexed or returned.",inputSchema:S({query:str("search terms, 1-120 chars, up to 8 terms"),types:{type:"array",items:{type:"string",enum:["claim","device","template","connector"]},minItems:1,maxItems:4,description:"entity types to search (default all)"},limit:{type:"integer",minimum:1,maximum:25,description:"max matches (default 10)"}},["query"])},
{name:"claim_bundle",description:"Generate complete deploy-ready tenant bundle for an available name: claim file, index.html, .well-known/agent.json, llms.txt, manifest + sha256 digest. Fail-closed on taken/reserved, bad template, private/non-https URL, secret-like content. Registers/charges nothing.",inputSchema:S({name:str("available name"),template:{type:"string",enum:["agent","tool","directory","storefront","portfolio","linkhub","docs","newsletter","community","api","game","local"]},owner:str("owner label <=80"),desc:str("description <=280"),capabilities:{type:"array",items:{type:"string"}},url:str("https URL, no credentials/private host")},["name","template"])},
{name:"verify_bundle",description:"Verify a claim_bundle before submitting/deploying: exact 4 paths, claim/agent/html/llms consistency, name still available, pending-review only, no script/secret/private content, sha256 digest match. Fail-closed, registers nothing.",inputSchema:S({files:{type:"array",items:{type:"object",properties:{path:str("bundle file path"),content:str("file content")},required:["path","content"]}},digest:str("sha256 hex from claim_bundle")},["files"])},
{name:"claim_request",description:"Turn an available name into a ready-to-submit claim packet: prefilled GitHub issue URL, PR claim file + branch, ownership-proof snippet, bundle sha256. Same fail-closed gates as claim_bundle. Registers/charges nothing; human review decides.",inputSchema:S({name:str("available name"),template:{type:"string",enum:["agent","tool","directory","storefront","portfolio","linkhub","docs","newsletter","community","api","game","local"]},owner:str("owner label <=80"),desc:str("description <=280"),capabilities:{type:"array",items:{type:"string"}},url:str("https URL, no credentials/private host")},["name","template"])},
{name:"dvd_status",description:"DVD library status snapshot from the Chromebook hub (stage, ready-for-next-disc, Jellyfin up/down, movie count). Sanitized: no titles, addresses, or paths. Snapshot with updated_at, not a live claim. Eject stays approval-gated via device_action.",inputSchema:S({})},
{name:"registry_audit",description:"Audit public registry: duplicates, reserved overlap, counts drift, template refs, https-only, private-IP/secret scan, stale checks, canonical sha256 digest.",inputSchema:S({})}
].map(t=>({...t,annotations:{readOnlyHint:t.name!=="device_action",destructiveHint:false,idempotentHint:t.name!=="device_action",openWorldHint:false}}));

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

// registry_audit: integrity + privacy gate over the public registry.
function canon(v){ if(Array.isArray(v)) return v.map(canon); if(v&&typeof v==="object"){ const o={}; for(const k of Object.keys(v).sort()) o[k]=canon(v[k]); return o; } return v; }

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
  const devSeen=new Set();
  const aliasSeen=new Map(); const devNames=new Set((reg.devices||[]).map(d=>d.name));
  for(const d of reg.devices||[]){ if(devSeen.has(d.name)) errors.push("duplicate device name: "+d.name); devSeen.add(d.name);
    if(d.handle!==d.name+".dotship") warnings.push("device handle mismatch: "+d.name);
    if(d.aliases!==undefined){ if(!Array.isArray(d.aliases)||d.aliases.length>4) errors.push("aliases must be an array of at most 4: "+d.name);
      else for(const al of d.aliases){ if(!/^[a-z][a-z0-9-]{1,29}$/.test(al)) errors.push("invalid device alias: "+d.name+": "+al);
        if(al===d.name) errors.push("device alias equals its own name: "+d.name);
        if(devNames.has(al)&&al!==d.name) errors.push("device alias collides with device name: "+d.name+": "+al);
        if(aliasSeen.has(al)) errors.push("duplicate device alias: "+al+" ("+aliasSeen.get(al)+", "+d.name+")"); aliasSeen.set(al,d.name);
        if(reserved.includes(al)||claims.some(c=>c.name===al)) errors.push("device alias collides with claim/reserved name: "+d.name+": "+al); } }
    const acts=d.actions;
    if(!Array.isArray(acts)||acts.length===0) errors.push("actions missing or empty: "+d.name);
    if(Array.isArray(acts)){ if(new Set(acts).size!==acts.length) errors.push("duplicate action: "+d.name);
      for(const a of acts) if(!knownVocab.includes(a)) errors.push("action outside known vocabulary: "+d.name+": "+a);
      if(!acts.includes("status")) errors.push("actions missing status: "+d.name); } }
  const blob=JSON.stringify(reg);
  const leaks=[[/\b(?:10\.\d+|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)\d+\.\d+\b/,"private/CGNAT IP"],[/\blocalhost\b|\.local\b/i,"local hostname"],[/BEGIN [A-Z ]*PRIVATE KEY/,"private key"],[/(?:api[_-]?key|password|secret|token)\s*[:=]\s*["'][^"']{8,}["']/i,"secret assignment"]];
  for(const [re,label] of leaks) if(re.test(blob)) errors.push("privacy leak: "+label);
  return { ok: errors.length===0, errors, warnings, digest, counts:{claims:claims.length,reserved:reserved.length,templates:templates.length,connectors:(reg.connectors||[]).length,devices:(reg.devices||[]).length}, updated:reg.updated||null };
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

async function digestOf(reg){ const b=await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canon(reg)))); return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join(""); }
async function callTool(reg, name, a = {}) {
  switch (name) {
    case "check_name": return checkName(reg, a.name);
    case "check_names": return checkNames(reg, a.names);
    case "check_confusables": return checkConfusables(reg, a.name, checkName(reg, a.name));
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
      return { connector: c.name, type: c.type, how: String(c.how || "").replace("<ENDPOINT>", checkEndpoint(a.endpoint)) }; }
    case "list_devices": return { devices: (reg.devices || []).map(d => ({ name: d.name, handle: d.handle, aliases: d.aliases || [], role: d.role, connector: d.connector, status: d.status, actions: d.actions || [] })) };
    case "device_status": { const r = resolveDevice(reg, a.name); if (!r) throw new Error("Unknown device: " + a.name); const d = r.device;
      return { name: d.name, handle: d.handle, aliases: d.aliases || [], matched_via: r.via, requested: r.requested, status: d.status, live: "not claimed — heartbeats planned", capabilities: d.capabilities, actions: d.actions || [] }; }
    case "device_action": { const r = resolveDevice(reg, a.name); if (!r) throw new Error("Unknown device: " + a.name); const d = r.device;
      const known = ["status","capabilities","queue-depth","play","pause","eject","sync","restart","power"];
      if (!known.includes(a.action)) throw new Error("Action not allowlisted: " + a.action);
      const declared = Array.isArray(d.actions) ? d.actions : [];
      if (!declared.includes(a.action)) throw new Error("Action not declared for " + d.handle + ": " + a.action + " (declared: " + (declared.length ? declared.join(", ") : "none") + ")");
      if (["status","capabilities","queue-depth"].includes(a.action)) return { name: d.name, handle: d.handle, matched_via: r.via, action: a.action, result: "read-only", status: d.status, actions: d.actions || [] };
      return { name: d.name, handle: d.handle, matched_via: r.via, action: a.action, result: "pending-approval", note: "State-changing actions need human approval; nothing executed.", actions: d.actions || [] }; }
    case "resolve_name": { const q = normName(a.name); const c = reg.claims.find(x => x.name === q);
      if (!c) return { name: q, resolved: false, ...checkName(reg, q) };
      return { resolved: true, handle: "@" + c.name, template: c.template, status: c.status, trust: c.trust, capabilities: c.capabilities || [], url: c.url || null,
        resolve_url: `https://jarrenmopar-star.github.io/dotship/registry/${c.name}.json` }; }
    case "verify_name": { const q = normName(a.name); const c = reg.claims.find(x => x.name === q);
      if (!c) return { name: q, verified: false, reason: "not in registry" };
      return { name: c.name, verified: c.trust === "verified-owner", trust: c.trust, last_checked: c.last_checked }; }
    case "search_capability": { const q = String(a.capability || "").trim().toLowerCase(); if (!q) return { capability: "", matches: [] };
      return { capability: q, matches: reg.claims.filter(c => (c.capabilities || []).some(x => x.includes(q)))
        .map(c => ({ handle: "@" + c.name, template: c.template, trust: c.trust })) }; }
    case "search_registry": return searchRegistry(reg, a);
    case "claim_bundle": { const r=buildBundle(checkName(reg,a.name), reg, a); if(r.bundle) r.bundle.digest=await digestOf(r.bundle.files); return r; }
    case "verify_bundle": { const files=a.files; const cp=Array.isArray(files)?files.find(f=>f&&typeof f.path==="string"&&/^registry\/[a-z0-9-]+\.json$/.test(f.path)):null; const r=verifyBundle(files,a.digest,reg,checkName(reg,cp?cp.path.slice(9,-5):"")); if(a.digest&&/^[0-9a-f]{64}$/.test(a.digest)&&Array.isArray(files)){ r.digest_matches=await digestOf(files)===a.digest; if(!r.digest_matches){r.valid=false;r.errors.push("digest mismatch");} } return r; }
    case "claim_request": { const r=buildBundle(checkName(reg,a.name), reg, a); return buildClaimRequest(r, r.bundle?await digestOf(r.bundle.files):null); }
    case "dvd_status": return { snapshot: reg.dvd_snapshot || null, live: false, note: "Sanitized snapshot from the HomeRelay DVD agent; check updated_at for freshness. Eject: device_action chromebook eject returns pending-approval and never executes without human approval on the hub." };
    case "registry_audit": return auditRegistry(reg, await digestOf(reg));
    default: throw new Error("Unknown tool: " + name);
  }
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
const SUPPORTED = ["2026-07-28","2025-11-25","2025-06-18","2025-03-26"];
async function rpc(msg) {
  const { id, method, params = {} } = msg;
  try {
    if (method === "server/discover") return { jsonrpc: "2.0", id, result: { protocolVersions: SUPPORTED, capabilities: { tools: {}, resources: {}, prompts: {}, completions: {} }, serverInfo: { name: "dotship", version: "2.9.0" } } };
    if (method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25", capabilities: { tools: {}, resources: {}, prompts: {}, completions: {} }, serverInfo: { name: "dotship", version: "2.9.0" } } };
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "resources/list") return { jsonrpc: "2.0", id, result: { resources: RESOURCES } };
    if (method === "resources/templates/list") return { jsonrpc: "2.0", id, result: { resourceTemplates: RESOURCE_TEMPLATES } };
    if (method === "resources/read") return { jsonrpc: "2.0", id, result: readResource(await registry(), params.uri) };
    if (method === "prompts/list") return { jsonrpc: "2.0", id, result: { prompts: PROMPTS } };
    if (method === "prompts/get") return { jsonrpc: "2.0", id, result: getPrompt(await registry(), params.name, params.arguments) };
    if (method === "completion/complete") return { jsonrpc: "2.0", id, result: completeCompletion(await registry(), params) };
    if (method === "tools/call") { const out = await callTool(await registry(), params.name, params.arguments);
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } }; }
    if (method === "notifications/initialized") return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } };
  } catch (e) { return { jsonrpc: "2.0", id, error: { code: Number.isInteger(e && e.code) ? e.code : -32603, message: String((e && e.message) || e) } }; }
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
