# Data Control & Local Storage

When running the local backends (`local-vector` and `local-code-graph`, our local SQLite alternative to SpannerCG), AI Framework gives you explicit control over where data lives and whether anything can leave the machine.

## Where Data and Indexes Live

| Artifact | Default Local Path | Env Override |
|---|---|---|
| Local vector & BM25 SQLite index | `./.ai-framework/vectors.sqlite` | `AI_FRAMEWORK_LOCAL_VECTOR_DB` |
| Local code-graph SQLite index | `./.ai-framework/code-graph.sqlite` | `AI_FRAMEWORK_LOCAL_CODE_GRAPH_DB` |
| Append-only audit log (JSONL) | `./.ai-framework/audit.jsonl` | `AI_FRAMEWORK_AUDIT_LOG_PATH` |
| Token & cost usage log (JSONL) | `./.ai-framework/usage.jsonl` | `AI_FRAMEWORK_COST_LOG_PATH` |

Passing `dbPath: ":memory:"` or `logPath: ":memory:"` keeps everything strictly in RAM with zero disk writes.

## What Stays on the Machine

When configured with `local-vector` or `local-code-graph`, `local-hash` (or loopback `ollama`), and a local model (`OllamaModel` or `MockModel`):
- All source files, documents, extracted symbols, call edges, and vector embeddings remain strictly inside your local SQLite files on disk.
- No telemetry, crash reports, or index data are sent to external servers.

## What Could Leave the Machine

Data can only leave the machine if you explicitly configure one of the following:
1. **Remote embedding provider** (e.g., `OpenAICompatibleEmbedder` pointing to a non-localhost URL) — sends chunk text and query strings to that API.
2. **Remote model provider** (e.g., `OpenAICompatibleModel` pointing to a non-localhost URL) — sends prompts and retrieved context chunks to that API.
3. **Cloud storage backend** (`vercel-pgvector`, `vercel-blob`, `azure-ai-search`, `azure-pgvector`, or remote `spannercg`) — stores or queries indexed chunks on that cloud service.
4. **Remote URL ingestion** (`engine.ingestUrl("https://...")`) or **remote HTTP MCP server** — performs outbound HTTP requests.

## Enforcing Zero Remote Egress at Runtime

Set `dataControl.allowRemoteEgress = false` (or `AI_FRAMEWORK_ALLOW_REMOTE_EGRESS=false`). When disabled:
- `BackendRegistry` refuses to instantiate any non-local backend (`DataControlError`).
- `OpenAICompatibleEmbedder`, `OpenAICompatibleModel`, `OllamaEmbedder`, `OllamaModel`, `ingestUrl()`, cloud backends, and HTTP MCP clients all pass through `assertEgressAllowed()` and throw `DataControlError` before opening any network socket to a non-loopback host.
- Loopback URLs (`localhost`, `127.0.0.1`, `::1`) remain allowed when `allowLoopback: true` (default) so local Ollama instances work cleanly in air-gapped mode.
