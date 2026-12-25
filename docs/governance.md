# Governance: Access Control, Auditing, Token Metering & Reporting

AI Framework ships with enterprise-ready governance controls that stay unobtrusive for local development and scale cleanly into multi-user forward-deployed engagements.

## 1. Access Control (RBAC & API Keys)

- **Off by default** (`AI_FRAMEWORK_ACCESS_CONTROL_ENABLED=false`) so local development works with zero ceremony.
- **Turn on via env**: set `AI_FRAMEWORK_ACCESS_CONTROL_ENABLED=true` and supply users via `AI_FRAMEWORK_ACCESS_POLICY_JSON` or `AI_FRAMEWORK_ACCESS_POLICY_FILE`.
- **Roles**:
  - `reader` — `query`, `stats`, `code_graph_explore`, `ask`, `report`, `costs`
  - `writer` — all `reader` actions + `ingest`, `delete`
  - `admin` — all `writer` actions + `audit` and configuration management
- **Fine-grained scoping**: each user can optionally specify `allowedCollections` and `allowedBackends`.
- Enforced consistently across `RagEngine`, `AgentHarness`, the CLI (`--api-key`), and MCP tools (`apiKey` argument). Every denial is written to the audit log.

## 2. Append-Only Auditing

- Enabled by default (`AI_FRAMEWORK_AUDIT_ENABLED=true`), writing newline-delimited JSON events to `./.ai-framework/audit.jsonl` (override with `AI_FRAMEWORK_AUDIT_LOG_PATH`).
- Captures: `query`, `ingest`, `delete`, `access.denied`, `config.change`, `tool.call`, `mcp.call`, and `harness.run`.

## 3. Token & Cost Metering

- Enabled by default (`AI_FRAMEWORK_COST_METERING_ENABLED=true`), writing usage records to `./.ai-framework/usage.jsonl` (override with `AI_FRAMEWORK_COST_LOG_PATH`).
- Tracks input tokens, output tokens, total tokens, and estimated USD cost broken down by **model**, **actor/user**, and **collection**.
- Uses exact provider usage counts when returned and falls back to deterministic token estimation otherwise.
- Override per-model pricing via `AI_FRAMEWORK_MODEL_PRICING_JSON`.
- Export reports in JSON or CSV (`ai-framework costs --format csv`).

## 4. System Reporting

Run `ai-framework report --format markdown` (or `json`) or use `SystemReporter` programmatically to produce a unified snapshot covering index statistics, token/cost totals, audit summary, and MCP cache metrics.

## Environment Variables Reference

The CLI automatically loads a local `.env` file from the working directory at startup (without overwriting variables already present in `process.env`). When `AI_FRAMEWORK_ACCESS_CONTROL_ENABLED=true` with no configured policy, access control fails closed and denies all requests.

See `.env.example` for the complete list of supported environment variables and placeholder values.
