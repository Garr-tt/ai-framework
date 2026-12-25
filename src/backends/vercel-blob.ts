import { cosineSimilarity, tokenize } from "../core/embedders.js";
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

export interface VercelBlobBackendOptions {
  token?: string;
  /** Logical blob pathname prefix for the index snapshot. Default: "ai-framework/index.json". */
  blobPathname?: string;
  apiBaseUrl?: string;
  dataControl?: DataControlPolicy;
  fetchImpl?: typeof fetch;
}

interface BlobIndexPayload {
  version: 1;
  chunks: EmbeddedChunk[];
}

/**
 * Vercel Blob storage backend.
 * Persists a versioned JSON vector index in Vercel Blob via its HTTP API and
 * serves hybrid cosine + lexical queries in memory after loading.
 */
export class VercelBlobBackend implements StorageBackend {
  readonly id = "vercel-blob";
  readonly name = "Vercel Blob Index Store";
  readonly capabilities: BackendCapabilities = {
    vectorSearch: true,
    lexicalSearch: true,
    codeGraph: false,
    writable: true,
    localOnly: false,
  };

  private readonly token: string;
  private readonly blobPathname: string;
  private readonly apiBaseUrl: string;
  private readonly dataControl?: DataControlPolicy;
  private readonly fetchImpl: typeof fetch;
  private chunks = new Map<string, EmbeddedChunk>();
  private initialized = false;

  constructor(options: VercelBlobBackendOptions = {}) {
    this.token = options.token ?? process.env.BLOB_READ_WRITE_TOKEN ?? "";
    this.blobPathname = options.blobPathname ?? "ai-framework/index.json";
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://blob.vercel-storage.com").replace(/\/$/, "");
    this.dataControl = options.dataControl;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (!this.token) {
      throw new Error(
        "VercelBlobBackend requires BLOB_READ_WRITE_TOKEN (pass options.token or set BLOB_READ_WRITE_TOKEN).",
      );
    }
    const listUrl = `${this.apiBaseUrl}?prefix=${encodeURIComponent(this.blobPathname)}&limit=1`;
    assertEgressAllowed(this.dataControl, listUrl, "Vercel Blob list");

    const listRes = await this.fetchImpl(listUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "x-api-version": "7",
      },
    });
    if (!listRes.ok) {
      const text = await listRes.text();
      throw new Error(`Vercel Blob list failed (${listRes.status}): ${text.slice(0, 300)}`);
    }

    const listJson = (await listRes.json()) as {
      blobs?: Array<{ url: string; pathname: string }>;
    };
    const match = listJson.blobs?.find((b) => b.pathname === this.blobPathname);
    if (match) {
      assertEgressAllowed(this.dataControl, match.url, "Vercel Blob download");
      const dlRes = await this.fetchImpl(match.url, { method: "GET" });
      if (dlRes.ok) {
        const payload = (await dlRes.json()) as BlobIndexPayload;
        for (const chunk of payload.chunks ?? []) {
          this.chunks.set(chunk.id, chunk);
        }
      }
    }
    this.initialized = true;
  }

  async upsert(chunks: EmbeddedChunk[]): Promise<{ upserted: number }> {
    this.requireInit();
    for (const chunk of chunks) {
      this.chunks.set(chunk.id, chunk);
    }
    await this.persist();
    return { upserted: chunks.length };
  }

  async query(query: RetrievalQuery): Promise<QueryResult[]> {
    this.requireInit();
    const topK = query.topK ?? 5;
    const minScore = query.minScore ?? 0;
    const alpha = query.hybridAlpha ?? 0.7;
    const qTokens = new Set(tokenize(query.text));

    const results: QueryResult[] = [];
    for (const chunk of this.chunks.values()) {
      if (query.filter) {
        const matches = Object.entries(query.filter).every(([k, v]) =>
          k === "source"
            ? chunk.source === v
            : k === "documentId"
              ? chunk.documentId === v
              : chunk.metadata[k] === v,
        );
        if (!matches) continue;
      }

      const vecScore =
        query.embedding && query.embedding.length > 0 && chunk.embedding.length > 0
          ? Math.max(0, cosineSimilarity(query.embedding, chunk.embedding))
          : 0;
      const cTokens = tokenize(chunk.content);
      let overlap = 0;
      for (const qt of qTokens) {
        if (cTokens.includes(qt)) overlap++;
      }
      const lexScore = qTokens.size > 0 ? overlap / qTokens.size : 0;
      const score = query.embedding?.length ? alpha * vecScore + (1 - alpha) * lexScore : lexScore;

      if (score >= minScore) {
        results.push({
          id: chunk.id,
          documentId: chunk.documentId,
          source: chunk.source,
          content: chunk.content,
          score,
          metadata: chunk.metadata,
        });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, topK);
  }

  async delete(filter: DeleteFilter): Promise<{ deleted: number }> {
    this.requireInit();
    let deleted = 0;
    for (const [id, chunk] of this.chunks.entries()) {
      const shouldDelete =
        filter.all ||
        (filter.ids && filter.ids.includes(id)) ||
        (filter.documentId && chunk.documentId === filter.documentId) ||
        (filter.source && chunk.source === filter.source);
      if (shouldDelete) {
        this.chunks.delete(id);
        deleted++;
      }
    }
    if (deleted > 0) await this.persist();
    return { deleted };
  }

  async stats(): Promise<IndexStats> {
    this.requireInit();
    const docs = new Set<string>();
    let dims: number | undefined;
    for (const c of this.chunks.values()) {
      docs.add(c.documentId);
      if (!dims && c.embedding.length > 0) dims = c.embedding.length;
    }
    return {
      backend: this.id,
      documentCount: docs.size,
      chunkCount: this.chunks.size,
      dimensions: dims,
      storageLocation: `vercel-blob://${this.blobPathname}`,
    };
  }

  async close(): Promise<void> {
    this.initialized = false;
  }

  private async persist(): Promise<void> {
    const putUrl = `${this.apiBaseUrl}/${this.blobPathname}`;
    assertEgressAllowed(this.dataControl, putUrl, "Vercel Blob upload");
    const payload: BlobIndexPayload = {
      version: 1,
      chunks: Array.from(this.chunks.values()),
    };
    const res = await this.fetchImpl(putUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        "x-api-version": "7",
        "x-add-random-suffix": "0",
        "x-allow-overwrite": "1",
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Vercel Blob upload failed (${res.status}): ${text.slice(0, 300)}`);
    }
  }

  private requireInit(): void {
    if (!this.initialized) {
      throw new Error("VercelBlobBackend is not initialized. Call initialize() first.");
    }
  }
}
