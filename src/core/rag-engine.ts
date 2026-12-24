import {
  AccessControlManager,
  type UserPrincipal,
} from "../governance/access-control.js";
import type { AuditLogger } from "../governance/audit-log.js";
import { estimateTokens, type CostMeter } from "../governance/cost-meter.js";
import { chunkDocument } from "./chunker.js";
import { LocalHashEmbedder } from "./embedders.js";
import {
  createTextDocument,
  ingestPath,
  ingestUrl,
  type IngestOptions,
} from "./ingestor.js";
import type {
  ChunkingOptions,
  ContentKind,
  DataControlPolicy,
  DeleteFilter,
  Document,
  EmbeddedChunk,
  EmbeddingProvider,
  IndexStats,
  QueryResult,
  RetrievalQuery,
  StorageBackend,
} from "./types.js";

export interface RagEngineOptions {
  backend: StorageBackend;
  embedder?: EmbeddingProvider;
  chunking?: ChunkingOptions;
  dataControl?: DataControlPolicy;
  /** Logical collection name used for RBAC scoping, auditing, and cost attribution. Default: "default". */
  collection?: string;
  accessControl?: AccessControlManager;
  auditLogger?: AuditLogger;
  costMeter?: CostMeter;
}

export interface IngestSummary {
  documents: number;
  chunks: number;
  upserted: number;
}

export interface OperationContext {
  principal?: UserPrincipal;
  apiKey?: string;
}

/**
 * Core RAG orchestrator combining ingestion, content-aware chunking,
 * embedding, plug-in storage backends, access control, auditing, and token metering.
 */
export class RagEngine {
  readonly backend: StorageBackend;
  readonly embedder: EmbeddingProvider;
  readonly chunking: ChunkingOptions;
  readonly dataControl?: DataControlPolicy;
  readonly collection: string;
  readonly accessControl?: AccessControlManager;
  readonly auditLogger?: AuditLogger;
  readonly costMeter?: CostMeter;
  private initialized = false;

  constructor(options: RagEngineOptions) {
    this.backend = options.backend;
    this.embedder = options.embedder ?? new LocalHashEmbedder();
    this.chunking = options.chunking ?? {};
    this.dataControl = options.dataControl;
    this.collection = options.collection ?? process.env.AI_FRAMEWORK_COLLECTION ?? "default";
    this.accessControl = options.accessControl;
    this.auditLogger = options.auditLogger;
    this.costMeter = options.costMeter;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.backend.initialize();
    this.initialized = true;
  }

  private checkAccess(action: "read" | "write" | "admin", ctx?: OperationContext): UserPrincipal | undefined {
    if (!this.accessControl) return ctx?.principal;
    const principal =
      ctx?.principal ??
      (ctx?.apiKey ? this.accessControl.authenticate({ apiKey: ctx.apiKey }) : undefined);
    return this.accessControl.authorize(principal, {
      action,
      collection: this.collection,
      backend: this.backend.id,
    });
  }

  async ingestDocuments(documents: Document[], ctx?: OperationContext): Promise<IngestSummary> {
    const start = Date.now();
    const actor = this.checkAccess("write", ctx);
    await this.initialize();

    const allChunks = documents.flatMap((doc) => chunkDocument(doc, this.chunking));
    if (allChunks.length === 0) {
      return { documents: documents.length, chunks: 0, upserted: 0 };
    }

    const embeddings = this.backend.capabilities.vectorSearch
      ? await this.embedder.embed(allChunks.map((c) => c.content))
      : allChunks.map(() => []);

    if (this.backend.capabilities.vectorSearch && this.costMeter) {
      const inputTokens = allChunks.reduce((sum, c) => sum + estimateTokens(c.content), 0);
      this.costMeter.record({
        model: this.embedder.name,
        operation: "embed",
        actorId: actor?.id,
        collection: this.collection,
        inputTokens,
        estimated: true,
      });
    }

    const embedded: EmbeddedChunk[] = allChunks.map((chunk, i) => ({
      ...chunk,
      embedding: embeddings[i] ?? [],
    }));

    const { upserted } = await this.backend.upsert(embedded);
    this.auditLogger?.record({
      eventType: "ingest",
      actorId: actor?.id ?? "local-user",
      backend: this.backend.id,
      collection: this.collection,
      status: "ok",
      durationMs: Date.now() - start,
      details: { documents: documents.length, chunks: allChunks.length, upserted },
    });
    return {
      documents: documents.length,
      chunks: allChunks.length,
      upserted,
    };
  }

  async ingestPath(
    targetPath: string,
    options: IngestOptions = {},
    ctx?: OperationContext,
  ): Promise<IngestSummary> {
    this.checkAccess("write", ctx);
    const docs = await ingestPath(targetPath, {
      ...options,
      dataControl: options.dataControl ?? this.dataControl,
    });
    return this.ingestDocuments(docs, ctx);
  }

  async ingestUrl(
    url: string,
    options: IngestOptions = {},
    ctx?: OperationContext,
  ): Promise<IngestSummary> {
    this.checkAccess("write", ctx);
    const doc = await ingestUrl(url, {
      ...options,
      dataControl: options.dataControl ?? this.dataControl,
    });
    return this.ingestDocuments([doc], ctx);
  }

  async ingestText(
    source: string,
    content: string,
    kind: ContentKind = "text",
    metadata: Record<string, unknown> = {},
    ctx?: OperationContext,
  ): Promise<IngestSummary> {
    const doc = createTextDocument(source, content, kind, metadata);
    return this.ingestDocuments([doc], ctx);
  }

  async query(input: string | RetrievalQuery, ctx?: OperationContext): Promise<QueryResult[]> {
    const start = Date.now();
    const actor = this.checkAccess("read", ctx);
    await this.initialize();
    const q: RetrievalQuery = typeof input === "string" ? { text: input } : { ...input };

    if (!q.embedding && this.backend.capabilities.vectorSearch) {
      const [vec] = await this.embedder.embed([q.text]);
      q.embedding = vec;
      this.costMeter?.record({
        model: this.embedder.name,
        operation: "embed",
        actorId: actor?.id,
        collection: this.collection,
        inputTokens: estimateTokens(q.text),
        estimated: true,
      });
    }

    const results = await this.backend.query(q);
    this.auditLogger?.record({
      eventType: "query",
      actorId: actor?.id ?? "local-user",
      backend: this.backend.id,
      collection: this.collection,
      status: "ok",
      durationMs: Date.now() - start,
      details: { queryLength: q.text.length, topK: q.topK ?? 5, resultCount: results.length },
    });
    return results;
  }

  async buildContext(
    query: string | RetrievalQuery,
    options?: { maxChars?: number; ctx?: OperationContext },
  ): Promise<{ context: string; results: QueryResult[] }> {
    const results = await this.query(query, options?.ctx);
    const maxChars = options?.maxChars ?? 8000;
    const parts: string[] = [];
    let used = 0;

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const block = `[${i + 1}] source: ${r.source} (score: ${r.score.toFixed(3)})\n${r.content}`;
      if (used + block.length > maxChars && parts.length > 0) break;
      parts.push(block);
      used += block.length + 2;
    }

    return {
      context: parts.join("\n\n---\n\n"),
      results,
    };
  }

  async delete(filter: DeleteFilter, ctx?: OperationContext): Promise<{ deleted: number }> {
    const start = Date.now();
    const actor = this.checkAccess("write", ctx);
    await this.initialize();
    const res = await this.backend.delete(filter);
    this.auditLogger?.record({
      eventType: "delete",
      actorId: actor?.id ?? "local-user",
      backend: this.backend.id,
      collection: this.collection,
      status: "ok",
      durationMs: Date.now() - start,
      details: { filter, deleted: res.deleted },
    });
    return res;
  }

  async stats(ctx?: OperationContext): Promise<IndexStats> {
    this.checkAccess("read", ctx);
    await this.initialize();
    return this.backend.stats();
  }

  async close(): Promise<void> {
    if (!this.initialized) return;
    await this.backend.close();
    this.initialized = false;
  }
}
