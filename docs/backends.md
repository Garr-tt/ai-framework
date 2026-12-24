# Storage Backends

Every storage backend implements one interface (`StorageBackend`) and registers in `BackendRegistry`, making storage a one-line config swap.

## Backend Matrix

| Backend ID | Implementation Status | Runs Offline? | Write / Ingest | Primary Use Case |
|---|---|---|---|---|
| `local-vector` | Fully implemented (`node:sqlite`) | Yes | Yes | Hybrid cosine vector + BM25 lexical search on local hardware |
| `local-code-graph` | Fully implemented (`node:sqlite`) | Yes | Yes | Local alternative to SpannerCG: symbols, imports, call paths, dependents |
| `spannercg` | Real MCP adapter (`spannercg serve --mcp`) | With local Spanner Omni | Read-only via MCP | Enterprise shared code graph on Google Cloud Spanner / Spanner Omni |
| `vercel-pgvector` | Real implementation (`pg` + `pgvector`) | Mockable in tests | Yes | Vercel Postgres / Neon vector + full-text storage |
| `vercel-blob` | Real implementation (Vercel Blob HTTP API) | Mockable in tests | Yes | Serverless JSON index snapshots in Vercel Blob |
| `azure-ai-search` | Real implementation (REST API `2024-07-01`) | Mockable in tests | Yes | Enterprise hybrid vector + keyword search on Azure AI Search |
| `azure-pgvector` | Real implementation (`pg` + `pgvector`) | Mockable in tests | Yes | Azure Database for PostgreSQL Flexible Server |

## Swapping Backends via Config

```ts
import { createRagSystem } from "@garr-tt/ai-framework";

const engine = createRagSystem({
  backend: {
    type: "local-vector", // Swap to "local-code-graph", "vercel-pgvector", "azure-ai-search", etc.
    options: { dbPath: "./.ai-framework/vectors.sqlite" },
  },
  embedder: { type: "local-hash", options: { dimensions: 256 } },
  dataControl: { allowRemoteEgress: false },
});
```

## Google Spanner Code Graph (SpannerCG)

`SpannerCgBackend` connects over stdio MCP to `@google-cloud/spannercg` (`spannercg serve --mcp`) and delegates retrieval to `spannercg_explore` and repository listing to `spannercg_list_repos`. Because SpannerCG indexes repositories through its own platform CLI (`spannercg index` / `sync`), `upsert()` and `delete()` throw `UnsupportedOperationError` with clear guidance.

When you need zero-setup local code indexing without running Cloud Spanner or Spanner Omni, use `local-code-graph`.

## Writing a Custom Backend

Implement `StorageBackend` and register it on `defaultBackendRegistry`:

```ts
import { defaultBackendRegistry } from "@garr-tt/ai-framework";

defaultBackendRegistry.register("my-custom-store", (options) => new MyCustomBackend(options));
```
