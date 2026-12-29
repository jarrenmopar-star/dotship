# HANDOFF — DotShip

Improvement cycle completed 2026-12-29.

## Shipped features

- **Live registry stats:** `site/stats.html` loads `site/registry.json` and the published agent card at runtime. It displays the actual claim total, counts by status and trust, devices, templates, connectors, the eight newest dated claim records, and the advertised MCP tool list. The page labels these as registry data; it does not imply live device heartbeats.
- **MCP client config generator:** `site/mcp-config.html` generates copyable configurations for Claude Code, Cursor, VS Code, and Codex, all using `https://dotship-mcp.vercel.app/api/mcp`. Copy failures show manual-copy guidance.
- Linked both features from `site/index.html` and `site/connectivity.html`. Stats and config rendering helpers live in `site/features.mjs`.

## Other changes

- Extended `test.mjs` with checks for stats counts and data, empty and malformed inputs, invalid limits, unsupported clients, fixed endpoint use, HTML escaping, and feature links.
- Extended `consistency-test.mjs` to confirm stats and tool data use the registry and MCP source of truth, the site registry matches the root registry, and all client configs use the hosted endpoint.
- Existing claim validation and the 16-tool parity checks remain covered by the test suite. No registry records or dependencies were added.

## Verification

- `node test.mjs` — PASS, 29 assertion groups.
- `node consistency-test.mjs` — PASS, 4 groups, including hosted Worker and Vercel adapter initialize, tool listing, name resolution, approval response, and all-tool result parity.
- Total: 2 test commands passed, 0 failed; 33 assertion groups passed.
- Registry source of truth: 45 claims (12 founder, 25 seed, 8 registered; 0 external), 8 devices, 12 templates, and 27 connectors. Trust counts are 20 `verified-owner` and 25 `self-reported`.

## Files changed

- `HANDOFF.md`
- `consistency-test.mjs`
- `test.mjs`
- `site/features.mjs`
- `site/stats.html`
- `site/mcp-config.html`
- `site/index.html`
- `site/connectivity.html`
