// Fails when README, llms.txt, agent card, registry counts disagree.
import {readFileSync} from "node:fs";
const reg=JSON.parse(readFileSync("registry.json","utf8"));
const llms=readFileSync("llms.txt","utf8"), readme=readFileSync("README.md","utf8");
const card=JSON.parse(readFileSync(".well-known/agent-card.json","utf8"));
const tools=card["x-dotship"].mcp.tools.length;
const checks=[
 ["llms honest count", llms.includes(`${reg.claims.length} records`)],
 ["readme 16 tools", readme.includes(`${tools} tools`)],
 ["readme agent-card", readme.includes("agent-card.json")],
 ["templates 12", reg.templates.length===12 && readme.includes("12 templates")],
 ["connectors match", card["x-dotship"].connectors===reg.connectors.length],
];
let fail=0; for(const [n,ok] of checks){console.log(ok?"PASS":"FAIL",n); if(!ok)fail++;}
process.exit(fail?1:0);
