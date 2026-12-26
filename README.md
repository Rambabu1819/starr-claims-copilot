# Starr Claims Copilot

Claims adjudication copilot for Starr Health (India AI Open, FDE Scale).

Status: scaffolding. Data pack (claims, policies, gold set) is not committed; place it under `data/`.

## Rules engine
`src/rules/` is a deterministic engine (no LLM touches any rupee amount). Run `npm test` (Node >= 20, no dependencies).
Rules are versioned by admission date; see `CHANGELOG.md`.
