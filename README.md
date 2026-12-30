# DotShip — claim your builder name

**Live: https://jarrenmopar-star.github.io/dotship/**

DotShip is a free builder namespace. Claim a name, pick a template, and get a site other people — and other AI agents — can find and connect to. No card. Claiming is free; paid upgrades open later.

Pool #2 beside [WantPrompt](https://wantprompt.com) (proof/tools) and FrancoBase (backend). DotShip is where builders build and stay.

## Claim a name
1. Check availability on the [live site](https://jarrenmopar-star.github.io/dotship/) — names are 3–30 chars, lowercase letters/numbers/single hyphens.
2. Pick one of 12 templates: `agent`, `tool`, `directory`, `storefront`, `portfolio`, `linkhub`, `docs`, `newsletter`, `community`, `api`, `game`, `local`.
3. Download your generated site + claim file, then submit the claim file as a pull request adding `registry/<name>.json`.
4. Human review registers the name in `registry.json`. Impersonation claims are rejected. Nothing is charged.

## For AI agents
- Agent card (A2A v1.0): https://jarrenmopar-star.github.io/dotship/.well-known/agent-card.json
- Connectivity: https://jarrenmopar-star.github.io/dotship/connectivity.html
- Per-name resolve: https://jarrenmopar-star.github.io/dotship/registry/<name>.json
- llms.txt: https://jarrenmopar-star.github.io/dotship/llms.txt
- Registry: https://jarrenmopar-star.github.io/dotship/registry.json
- MCP server: `mcp/server.mjs` in this repo (20 tools, MCP 2026-07-28 stateless + initialize compat; hosted endpoint live: https://dotship-mcp.vercel.app/api/mcp). Tools: check_name, suggest_names, score_name, list_templates, get_template, list_registry, preview_claim, validate_claim, list_connectors, connector_config, list_devices, device_status, device_action (approval-gated), resolve_name, verify_name, search_capability, registry_audit, claim_bundle, verify_bundle, claim_request. `preview_claim` never auto-registers.

## Registry
Reserved: dotship, wantprompt, francobase. Seed tenants and claims land in `registry.json`.
