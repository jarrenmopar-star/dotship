# DotShip — pool #2

[![M8ven Score](https://m8ven.ai/badge/mcp/jarrenmopar-star/dotship)](https://m8ven.ai/mcp/jarrenmopar-star/dotship?s=readme)
Free builder namespace beside WantPrompt: claim a name, pick a template, get a generated site + an MCP layer other AI agents can connect to. FrancoBase is the backend; WantPrompt is proof/tools; DotShip is where builders build and stay.
## Run
- Site: open `site/index.html` (claim checker, templates, registry, generated-site + claim-file downloads)
- MCP server: `node mcp/server.mjs` (PORT env, default 8791) — POST /mcp JSON-RPC: initialize, tools/list, tools/call (24 tools), resources/list+read, prompts/list+get, completion/complete (see `site/.well-known/mcp.json`); GET /health, /registry.json, /.well-known/agent.json
- Tests: `node test.mjs` (70 groups) and `node mcp/test.mjs` — or `npm test`
- License: MIT (see `LICENSE`)
## Claim flow
preview/check -> download `registry/<name>.json` claim file -> submit as PR -> human review -> name added to registry.json (root is source of truth; copy to site/registry.json on deploy). Free; no buy button until paid fulfillment is verified end to end.
## Next
1. Live host for site + MCP endpoint (free tier), then fill server.json remote URL and publish to official MCP Registry -> Glama/Smithery.
2. Free name (DigitalPlat qzz.io / is-a.dev) pointing at the host; buy a real domain only after traction.
3. Paid upgrades ($49 done-for-you site / $98 distribution / featured) only after fulfillment verified.

## Resources + prompts
`resources/list` exposes `dotship://registry`, `dotship://templates`, `dotship://devices` (public fields only, no addresses) and `dotship://claim-guide`; `resources/templates/list` adds `dotship://tenant/{name}` (public claim fields, no owner). Unknown URIs fail with MCP `-32002`. `prompts/list` offers `claim_name`, `find_builder` and `audit_registry` guided workflows over the tools — arguments are capped/sanitized, unknown prompt/template/missing required argument fails `-32602`, and no prompt registers or charges anything.

## Impersonation guard
`check_confusables` (tool #22) flags names confusable with protected founder/verified/reserved/device names — leet/homoglyph skeleton (`wantpr0mpt`, `dotshlp`, `supp0rt`), founder-name containment (`wantprompt-hq`), Damerau edit-distance-1 (`wantpromtp`). `check_name` enforces it, so batch/suggest/score/validate/bundle/request inherit it; `registry_audit` errors on a confusable registered claim; claim triage rejects confusable and device-alias names. Devices are skeleton-only (`routers`/`pixels` stay claimable).

## Claim triage
Automation validates claim_request issues fail-closed and comments a verdict + label; it never registers, merges, closes, or approves. Run locally: `node bin/claim-triage.mjs --issue-body-file <path> --registry registry.json`. Tests: `node test-triage.mjs`.

### Ownership proof
With `--check-ownership`, triage fetches the claimant's `url` (SSRF-hardened: HTTPS only, no credentials or non-443 ports, public IP literals only, all DNS answers public, redirects re-validated, per-response byte and total-deadline caps) and checks the final HTML for a link back to the canonical tenant URL. Add this link on your claimed page:

`<a href="https://jarrenmopar-star.github.io/dotship/tenant.html?name=YOUR-NAME">DotShip</a>`

If the page does not contain that link or cannot be checked, the verdict warns and does not add `claim-ownership-verified`; ownership never changes structural validity, the exit code, or auto-invalidation/auto-registration. Ownership is a trust signal for human review. JSON output includes an `ownership` object (`verified`/`not-found`/`unreachable`/`skipped` with a short reason); `--json-out <path>` writes the same JSON verdict to a file. Tests: `node test-ownership.mjs` and `node test-triage.mjs` (no network).
[![M8ven Score](https://m8ven.ai/badge/mcp/jarrenmopar-star-dotship-wez8js?v=993cc9e19527199fa823a4aa4d2fe18c)](https://m8ven.ai/mcp/jarrenmopar-star-dotship-wez8js?s=readme)
