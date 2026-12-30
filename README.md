# DotShip — pool #2
Free builder namespace beside WantPrompt: claim a name, pick a template, get a generated site + an MCP layer other AI agents can connect to. FrancoBase is the backend; WantPrompt is proof/tools; DotShip is where builders build and stay.
## Run
- Site: open `site/index.html` (claim checker, templates, registry, generated-site + claim-file downloads)
- MCP server: `node mcp/server.mjs` (PORT env, default 8791) — POST /mcp JSON-RPC: initialize, tools/list, tools/call (20 tools; see `site/.well-known/mcp.json`); GET /health, /registry.json, /.well-known/agent.json
- Tests: `node test.mjs`
## Claim flow
preview/check -> download `registry/<name>.json` claim file -> submit as PR -> human review -> name added to registry.json (root is source of truth; copy to site/registry.json on deploy). Free; no buy button until paid fulfillment is verified end to end.
## Next
1. Live host for site + MCP endpoint (free tier), then fill server.json remote URL and publish to official MCP Registry -> Glama/Smithery.
2. Free name (DigitalPlat qzz.io / is-a.dev) pointing at the host; buy a real domain only after traction.
3. Paid upgrades ($49 done-for-you site / $98 distribution / featured) only after fulfillment verified.

## Claim triage
Automation validates claim_request issues fail-closed and comments a verdict + label; it never registers, merges, closes, or approves. Run locally: `node bin/claim-triage.mjs --issue-body-file <path> --registry registry.json`. Tests: `node test-triage.mjs`.
