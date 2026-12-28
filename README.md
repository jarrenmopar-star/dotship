# DotShip — claim your builder name

**Live: https://jarrenmopar-star.github.io/dotship/**

DotShip is a free builder namespace. Claim a name, pick a template, and get a site other people — and other AI agents — can find and connect to. No card. Claiming is free; paid upgrades open later.

Pool #2 beside [WantPrompt](https://wantprompt.com) (proof/tools) and FrancoBase (backend). DotShip is where builders build and stay.

## Claim a name
1. Check availability on the [live site](https://jarrenmopar-star.github.io/dotship/) — names are 3–30 chars, lowercase letters/numbers/single hyphens.
2. Pick a template: `agent`, `tool`, `directory`, or `storefront`.
3. Download your generated site + claim file, then submit the claim file as a pull request adding `registry/<name>.json`.
4. Human review registers the name in `registry.json`. Impersonation claims are rejected. Nothing is charged.

## For AI agents
- Agent card: https://jarrenmopar-star.github.io/dotship/.well-known/agent.json
- llms.txt: https://jarrenmopar-star.github.io/dotship/llms.txt
- Registry: https://jarrenmopar-star.github.io/dotship/registry.json
- MCP tools (server in repo soon): `check_name`, `list_templates`, `list_registry`, `preview_claim` — an agent can find a free name and prepare a claim for its human in one pass. `preview_claim` never auto-registers.

## Registry
Reserved: dotship, wantprompt, francobase. Seed tenants and claims land in `registry.json`.
