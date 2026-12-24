# Architecture

AI Framework is an interconnected set of four subsystems designed so forward deployed engineers can scaffold, customize, and ship production AI integrations quickly:

```
                        +----------------------------------+
                        |        CLI / SDK / MCP API       |
                        +----------------+-----------------+
                                         |
            +----------------------------+----------------------------+
            |                            |                            |
            v                            v                            v
+-----------------------+   +------------------------+   +-------------------------+
|    RAG Core Engine    |   |     Agent Harness      |   |    MCP Server Builder   |
| - Automated Ingestor  |<->| - Any Model Provider   |<->| - Typed Zod Tools       |
| - Content Chunkers    |   | - Local & RAG Tools    |   | - LRU/TTL Cache         |
| - Local/Remote Embed  |   | - External MCP Clients |   | - In-Flight Coalescing  |
+-----------+-----------+   +------------------------+   | - Output Budgeting      |
            |                                            +-------------------------+
            v
+-------------------------------------------------------------------+
|               Plug-in StorageBackend Registry                     |
| local-vector | local-code-graph | spannercg | vercel-* | azure-*  |
+-------------------------------------------------------------------+
            |
            v
+-------------------------------------------------------------------+
|               Governance & Observability Layer                    |
|  RBAC Access Control | Append-Only Audit Log | Token Cost Meter   |
+-------------------------------------------------------------------+
```

## Directory Layout

- `src/core/` — Shared types, content-aware chunkers (Markdown, code, text), multi-source ingestor (files, folders, PDFs, HTML/web pages), local & remote embedders, model providers, and `RagEngine`.
- `src/backends/` — Swappable `StorageBackend` plug-ins and `BackendRegistry` + `createRagSystem()` factory.
- `src/harness/` — `AgentHarness` and `McpClientManager` connecting any model to RAG systems, local tools, and external MCP servers.
- `src/mcp/` — `McpServerBuilder` and `createRagMcpServer()` built on `@modelcontextprotocol/sdk` (stdio and Streamable HTTP).
- `src/governance/` — Env-toggleable RBAC/API-key access control, append-only JSONL audit log, token & USD cost meter, and unified `SystemReporter`.
- `src/cli/` — `ai-framework` command-line interface.
- `examples/` — Six offline, openly licensed real-world RAG systems running on local SQLite.
