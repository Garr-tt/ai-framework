import {
  assertEgressAllowed,
  type BackendCapabilities,
  type DataControlPolicy,
  type DeleteFilter,
  type EmbeddedChunk,
  type IndexStats,
  type QueryResult,
  type RetrievalQuery,
  type StorageBackend,
} from "../core/types.js";

export interface AzureAiSearchBackendOptions {
  endpoint?: string;
  apiKey?: string;
  indexName?: string;
  dimensions?: number;
  apiVersion?: string;
  autoCreateIndex?: boolean;
  dataControl?: DataControlPolicy;
  fetchImpl?: typeof fetch;
}

/**
 * Azure AI Search storage backend (REST API 2024-07-01).
 * Supports hybrid vector + keyword retrieval, index provisioning, batch upserts, and deletes.
 */
export class AzureAiSearchBackend implements StorageBackend {
  readonly id = "azure-ai-search";
  readonly name = "Azure AI Search (Hybrid Vector + Keyword)";
  readonly capabilities: BackendCapabilities = {
    vectorSearch: true,
    lexicalSearch: true,
    codeGraph: false,
    writable: true,
    localOnly: false,
  };

  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly indexName: string;
  private readonly dimensions: number;
  private readonly apiVersion: string;
  private readonly autoCreateIndex: boolean;
  private readonly dataControl?: DataControlPolicy;
  private readonly fetchImpl: typeof fetch;
  private initialized = false;

  constructor(options: AzureAiSearchBackendOptions = {}) {
    this.endpoint = (options.endpoint ?? process.env.AZURE_SEARCH_ENDPOINT ?? "").replace(/\/$/, "");
    this.apiKey = options.apiKey ?? process.env.AZURE_SEARCH_API_KEY ?? "";
    this.indexName = options.indexName ?? process.env.AZURE_SEARCH_INDEX ?? "ai-framework-chunks";
    this.dimensions = options.dimensions ?? 1536;
    this.apiVersion = options.apiVersion ?? "2024-07-01";
    this.autoCreateIndex = options.autoCreateIndex ?? true;
    this.dataControl = options.dataControl;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (!this.endpoint || !this.apiKey) {
      throw new Error(
        "AzureAiSearchBackend requires endpoint and apiKey (set AZURE_SEARCH_ENDPOINT and AZURE_SEARCH_API_KEY).",
      );
    }

    if (this.autoCreateIndex) {
      const url = `${this.endpoint}/indexes/${encodeURIComponent(this.indexName)}?api-version=${this.apiVersion}`;
      assertEgressAllowed(this.dataControl, url, "Azure AI Search index provisioning");
      const res = await this.fetchImpl(url, {
        method: "PUT",
        headers: this.headers(),
        body: JSON.stringify({
          name: this.indexName,
          fields: [
            { name: "id", type: "Edm.String", key: true, filterable: true },
            { name: "documentId", type: "Edm.String", filterable: true },
            { name: "source", type: "Edm.String", filterable: true, searchable: true },
            { name: "content", type: "Edm.String", searchable: true },
            { name: "kind", type: "Edm.String", filterable: true },
            { name: "metadataJson", type: "Edm.String", searchable: false },
            {
              name: "embedding",
              type: "Collection(Edm.Single)",
              searchable: true,
              dimensions: this.dimensions,
              vectorSearchProfile: "rag-hnsw-profile",
            },
          ],
          vectorSearch: {
            algorithms: [{ name: "rag-hnsw", kind: "hnsw" }],
            profiles: [{ name: "rag-hnsw-profile", algorithm: "rag-hnsw" }],
          },
        }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Azure AI Search index creation failed (${res.status}): ${text.slice(0, 300)}`);
      }
    }

    this.initialized = true;
  }

  async upsert(chunks: EmbeddedChunk[]): Promise<{ upserted: number }> {
    this.requireInit();
    if (chunks.length === 0) return { upserted: 0 };

    const url = `${this.endpoint}/indexes/${encodeURIComponent(this.indexName)}/docs/index?api-version=${this.apiVersion}`;
    assertEgressAllowed(this.dataControl, url, "Azure AI Search document upsert");

    const payload = {
      value: chunks.map((chunk) => ({
        "@search.action": "mergeOrUpload",
        id: encodeAzureKey(chunk.id),
        documentId: chunk.documentId,
        source: chunk.source,
        content: chunk.content,
        kind: chunk.kind,
        metadataJson: JSON.stringify(chunk.metadata),
        embedding: chunk.embedding,
      })),
    };

    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Azure AI Search upsert failed (${res.status}): ${text.slice(0, 300)}`);
    }
    return { upserted: chunks.length };
  }

  async query(query: RetrievalQuery): Promise<QueryResult[]> {
    this.requireInit();
    const topK = query.topK ?? 5;
    const minScore = query.minScore ?? 0;

    const url = `${this.endpoint}/indexes/${encodeURIComponent(this.indexName)}/docs/search?api-version=${this.apiVersion}`;
    assertEgressAllowed(this.dataControl, url, "Azure AI Search query");

    const body: Record<string, unknown> = {
      search: query.text,
      top: topK,
      select: "id,documentId,source,content,kind,metadataJson",
    };

    if (query.embedding && query.embedding.length > 0) {
      body.vectorQueries = [
        {
          kind: "vector",
          vector: query.embedding,
          fields: "embedding",
          k: topK,
        },
      ];
    }

    if (query.filter) {
      const clauses = Object.entries(query.filter)
        .filter(([k]) => k === "documentId" || k === "source" || k === "kind")
        .map(([k, v]) => `${k} eq '${String(v).replace(/'/g, "''")}'`);
      if (clauses.length > 0) body.filter = clauses.join(" and ");
    }

    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Azure AI Search query failed (${res.status}): ${text.slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      value?: Array<{
        id: string;
        documentId: string;
        source: string;
        content: string;
        metadataJson?: string;
        "@search.score"?: number;
      }>;
    };

    return (json.value ?? [])
      .map((item) => ({
        id: item.id,
        documentId: item.documentId,
        source: item.source,
        content: item.content,
        score: item["@search.score"] ?? 0,
        metadata: item.metadataJson ? safeParseMeta(item.metadataJson) : {},
      }))
      .filter((r) => r.score >= minScore);
  }

  async delete(filter: DeleteFilter): Promise<{ deleted: number }> {
    this.requireInit();
    let ids = filter.ids ? filter.ids.map(encodeAzureKey) : [];

    if (ids.length === 0 && (filter.documentId || filter.source || filter.all)) {
      const searchUrl = `${this.endpoint}/indexes/${encodeURIComponent(this.indexName)}/docs/search?api-version=${this.apiVersion}`;
      assertEgressAllowed(this.dataControl, searchUrl, "Azure AI Search delete lookup");
      const odataFilter = filter.documentId
        ? `documentId eq '${filter.documentId.replace(/'/g, "''")}'`
        : filter.source
          ? `source eq '${filter.source.replace(/'/g, "''")}'`
          : undefined;
      const lookupRes = await this.fetchImpl(searchUrl, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          search: "*",
          filter: odataFilter,
          select: "id",
          top: 1000,
        }),
      });
      if (lookupRes.ok) {
        const lookupJson = (await lookupRes.json()) as { value?: Array<{ id: string }> };
        ids = (lookupJson.value ?? []).map((d) => d.id);
      }
    }

    if (ids.length === 0) return { deleted: 0 };

    const indexUrl = `${this.endpoint}/indexes/${encodeURIComponent(this.indexName)}/docs/index?api-version=${this.apiVersion}`;
    assertEgressAllowed(this.dataControl, indexUrl, "Azure AI Search delete");
    const delRes = await this.fetchImpl(indexUrl, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        value: ids.map((id) => ({ "@search.action": "delete", id })),
      }),
    });
    if (!delRes.ok) {
      const text = await delRes.text();
      throw new Error(`Azure AI Search delete failed (${delRes.status}): ${text.slice(0, 300)}`);
    }
    return { deleted: ids.length };
  }

  async stats(): Promise<IndexStats> {
    this.requireInit();
    const url = `${this.endpoint}/indexes/${encodeURIComponent(this.indexName)}/stats?api-version=${this.apiVersion}`;
    assertEgressAllowed(this.dataControl, url, "Azure AI Search stats");
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Azure AI Search stats failed (${res.status}): ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as { documentCount?: number; storageSize?: number };
    return {
      backend: this.id,
      documentCount: json.documentCount ?? 0,
      chunkCount: json.documentCount ?? 0,
      dimensions: this.dimensions,
      storageLocation: `${this.endpoint}/indexes/${this.indexName}`,
      details: { storageSize: json.storageSize },
    };
  }

  async close(): Promise<void> {
    this.initialized = false;
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      "api-key": this.apiKey,
    };
  }

  private requireInit(): void {
    if (!this.initialized) {
      throw new Error("AzureAiSearchBackend is not initialized. Call initialize() first.");
    }
  }
}

function encodeAzureKey(raw: string): string {
  return Buffer.from(raw, "utf8").toString("base64url");
}

function safeParseMeta(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}
