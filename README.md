# AI Framework

An interconnected set of **RAG**, **MCP**, **Model Harness**, and **Governance** systems built in TypeScript so forward deployed engineers can rapidly scaffold, customize, and deploy production AI integrations for businesses.

- **Automated Data Indexing & Hybrid Retrieval**: Ingest files, folders, Markdown, code, PDFs, and web pages with content-aware chunking and hybrid vector + lexical/graph retrieval.
- **Plug-and-Play Storage Backends**: Swap between local SQLite vector search, a local SQLite code-graph alternative to SpannerCG, Google Spanner Code Graph (SpannerCG via MCP), Vercel Postgres/Blob, and Azure AI Search/PostgreSQL with a single config field.
- **Model-Agnostic Harness**: Connect any LLM (OpenAI-compatible endpoints, local Ollama, or deterministic mock models) to one or more RAG indexes, local tools, and external MCP servers.
- **Optimized MCP Server Builder**: Turn any RAG system into a typed MCP server over stdio or Streamable HTTP with LRU/TTL caching, in-flight request coalescing, output budgeting, and tool annotations.
- **Enterprise Governance**: Env-toggleable RBAC & API-key access controls (off by default for local use), append-only local auditing, token & USD cost metering, and unified JSON/CSV/Markdown reporting.
- **Strict Local Data Control**: Optional runtime zero-egress guard (`allowRemoteEgress: false`) that blocks outbound network calls to non-loopback hosts.

## Architecture

```
Files / Code / PDFs / URLs
          │
          ▼
   ┌──────────────┐     ┌───────────────────────┐     ┌────────────────────┐
   │  RagEngine   │◄───►│     AgentHarness      │◄───►│  McpServerBuilder  │
   │  Chunk/Embed │     │ Any Model + MCP Tools │     │ stdio / HTTP MCP   │
   └──────┬───────┘     └───────────────────────┘     └────────────────────┘
          │
          ▼
   ┌──────────────────────────────────────────────────────────────────────┐
   │                    Plug-in StorageBackend Registry                   │
   │ local-vector │ local-code-graph │ spannercg │ vercel-* │ azure-*     │
   └──────────────────────────────────────────────────────────────────────┘
          │
          ▼
   ┌──────────────────────────────────────────────────────────────────────┐
   │        Access Control (RBAC) │ Audit Log (JSONL) │ Cost Meter        │
   └──────────────────────────────────────────────────────────────────────┘
```

Detailed documentation lives in `docs/`:
- [Architecture](docs/architecture.md)
- [Storage Backends](docs/backends.md)
- [Model & MCP Harness](docs/harness.md)
- [MCP Server Builder](docs/mcp-builder.md)
- [Data Control & Local Storage](docs/data-control.md)
- [Governance, Auditing & Cost Reporting](docs/governance.md)

## Quickstart

Requires **Node.js >= 22.5** (uses built-in `node:sqlite` with zero native compilation).

```bash
git clone https://github.com/Garr-tt/ai-framework.git
cd ai-framework
npm install
npm run build
npm test
```

### CLI Quickstart (100% Offline)

```bash
# 1. Create a local-only config file
npx ai-framework init

# 2. Index a folder (files, Markdown, code, PDFs)
npx ai-framework ingest ./docs

# 3. Query the local SQLite hybrid vector + BM25 index
npx ai-framework query "How does local data control work?"

# 4. Ask the model harness (uses offline MockModel by default, or --model ollama / openai)
npx ai-framework ask "Summarize how storage backends are configured"

# 5. Generate a unified index, audit, and token-cost report
npx ai-framework report --format markdown

# 6. Serve your RAG system as an MCP server over stdio or Streamable HTTP
npx ai-framework mcp --transport stdio
npx ai-framework mcp --transport http --port 3333
```

## Storage Backends

| Backend | Status | Offline | Description |
|---|---|---|---|
| `local-vector` | Implemented | Yes | SQLite (`node:sqlite`) hybrid cosine vector + BM25 lexical store |
| `local-code-graph` | Implemented | Yes | Local SQLite symbol, call-path, and dependency graph (local alternative to SpannerCG) |
| `spannercg` | Implemented (MCP adapter) | Via Spanner Omni | Connects to Google Cloud `@google-cloud/spannercg` (`spannercg serve --mcp`) |
| `vercel-pgvector` | Implemented (requires `POSTGRES_URL`) | Mock-tested | PostgreSQL + `pgvector` cosine & full-text search |
| `vercel-blob` | Implemented (requires `BLOB_READ_WRITE_TOKEN`) | Mock-tested | Versioned JSON vector index on Vercel Blob |
| `azure-ai-search` | Implemented (requires `AZURE_SEARCH_*`) | Mock-tested | Azure AI Search REST API hybrid vector + keyword |
| `azure-pgvector` | Implemented (requires `AZURE_POSTGRES_URL`) | Mock-tested | Azure Database for PostgreSQL Flexible Server + `pgvector` |

## Local Data Control

When using `local-vector` or `local-code-graph`:
- **Where data lives**: Local SQLite files under `./.ai-framework/` (configurable via `dbPath` or env vars) or `:memory:`.
- **What stays local**: All ingested documents, chunks, symbol graphs, call edges, embeddings (with `local-hash` or local Ollama), audit logs, and usage logs.
- **What could leave**: Only text explicitly sent to a configured remote embedding/model API, cloud storage backend, remote URL ingestion, or remote HTTP MCP server.
- **Runtime enforcement**: Setting `dataControl.allowRemoteEgress = false` (or `AI_FRAMEWORK_ALLOW_REMOTE_EGRESS=false`) blocks non-loopback outbound requests and non-local backends at runtime.

See [docs/data-control.md](docs/data-control.md) for the complete breakdown.

## Real-World Examples (Free Local Storage, Openly Licensed Data)

Six runnable offline examples live under `examples/` (see [examples/README.md](examples/README.md) for full details):

| Example | Backend | Data Source & License | Command |
|---|---|---|---|
| Codebase Intelligence | `local-code-graph` | AI Framework `src/` codebase (MIT) | `npm run example:codebase` |
| Legal & Constitutional Q&A | `local-vector` | U.S. Constitution & Bill of Rights (Public Domain) | `npm run example:legal` |
| Enterprise Product & Support FAQ | `local-vector` | Self-authored FDE support KB (MIT) | `npm run example:support` |
| Research Paper Discovery | `local-vector` | arXiv bibliographic metadata & summaries (CC0 1.0) | `npm run example:research` |
| SRE & DevOps Runbook Assistant | `local-vector` + Harness | Self-authored incident runbooks (MIT) | `npm run example:runbooks` |
| Culinary Recipe Assistant | `local-vector` | *The Boston Cooking-School Cook Book*, 1896 (Public Domain) | `npm run example:recipes` |

## Governance & Environment Configuration

Copy `.env.example` to `.env` (never commit `.env`) to configure backends, model providers, access control, auditing, and cost metering:
- **Access Control**: Off by default (`AI_FRAMEWORK_ACCESS_CONTROL_ENABLED=false`). Enable for RBAC (`reader`, `writer`, `admin`), API-key authentication, and per-collection/per-backend allowlists.
- **Auditing**: Append-only JSONL log at `./.ai-framework/audit.jsonl` (`AI_FRAMEWORK_AUDIT_ENABLED=true`).
- **Token & Cost Metering**: Per-request, per-model, per-user, and per-collection token counts and USD estimates exported as JSON or CSV (`ai-framework costs --format csv`).

## TODO / Roadmap

- [ ] Add optional native vector index adapters for LanceDB, Chroma, and Qdrant.
- [ ] Add tree-sitter WASM parser option to `local-code-graph` for compiler-grade cross-file resolution.
- [ ] Add streaming response support (`chatStream`) to `ModelProvider` and `AgentHarness`.
- [ ] Add incremental file-watcher mode (`ai-framework watch <dir>`) for live re-indexing.
- [ ] Add built-in evaluation harness (precision@k, recall@k, MRR) for retrieval benchmarking.
- [ ] Add GitHub Actions CI workflow for automated typecheck, build, and test verification on push/PR.

## License

MIT — see [LICENSE](LICENSE).
