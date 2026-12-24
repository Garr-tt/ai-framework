import pg from "pg";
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

export interface SqlQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface SqlExecutor {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<SqlQueryResult<T>>;
  end(): Promise<void>;
}

export interface PgVectorBackendOptions {
  connectionString?: string;
  tableName?: string;
  dimensions?: number;
  ssl?: boolean;
  dataControl?: DataControlPolicy;
  /** Injectable SQL executor for offline tests or custom connection pooling. */
  executor?: SqlExecutor;
}

const VALID_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Shared PostgreSQL + pgvector backend used by Vercel Postgres and
 * Azure Database for PostgreSQL Flexible Server.
 */
export class PgVectorBackendBase implements StorageBackend {
  readonly id: string;
  readonly name: string;
  readonly capabilities: BackendCapabilities = {
    vectorSearch: true,
    lexicalSearch: true,
    codeGraph: false,
    writable: true,
    localOnly: false,
  };

  protected readonly connectionString: string;
  protected readonly tableName: string;
  protected readonly dimensions: number;
  protected readonly ssl: boolean;
  protected readonly dataControl?: DataControlPolicy;
  private executor: SqlExecutor | null;
  private ownsExecutor = false;

  constructor(
    id: string,
    name: string,
    options: PgVectorBackendOptions,
  ) {
    this.id = id;
    this.name = name;
    this.connectionString = options.connectionString ?? "";
    this.tableName = options.tableName ?? "rag_chunks";
    if (!VALID_IDENTIFIER.test(this.tableName)) {
      throw new Error(`Invalid SQL table name: "${this.tableName}"`);
    }
    this.dimensions = options.dimensions ?? 1536;
    this.ssl = options.ssl ?? true;
    this.dataControl = options.dataControl;
    this.executor = options.executor ?? null;
  }

  async initialize(): Promise<void> {
    if (!this.executor) {
      if (!this.connectionString) {
        throw new Error(
          `${this.name} requires a PostgreSQL connection string (set via options.connectionString or environment variable).`,
        );
      }
      assertEgressAllowed(this.dataControl, this.connectionString, `${this.name} connection`);
      const pool = new pg.Pool({
        connectionString: this.connectionString,
        ssl: this.ssl ? { rejectUnauthorized: false } : undefined,
      });
      this.executor = {
        query: async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
          const r = await pool.query(text, params);
          return { rows: r.rows as T[], rowCount: r.rowCount };
        },
        end: () => pool.end(),
      };
      this.ownsExecutor = true;
    }

    const exec = this.requireExecutor();
    await exec.query("CREATE EXTENSION IF NOT EXISTS vector");
    await exec.query(`
      CREATE TABLE IF NOT EXISTS ${this.tableName} (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        source TEXT NOT NULL,
        content TEXT NOT NULL,
        kind TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        embedding vector(${this.dimensions}),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await exec.query(
      `CREATE INDEX IF NOT EXISTS idx_${this.tableName}_doc ON ${this.tableName} (document_id)`,
    );
  }

  async upsert(chunks: EmbeddedChunk[]): Promise<{ upserted: number }> {
    const exec = this.requireExecutor();
    if (chunks.length === 0) return { upserted: 0 };

    for (const chunk of chunks) {
      const vecLiteral = `[${chunk.embedding.join(",")}]`;
      await exec.query(
        `
        INSERT INTO ${this.tableName}
          (id, document_id, source, content, kind, chunk_index, metadata, embedding, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::vector, NOW())
        ON CONFLICT (id) DO UPDATE SET
          document_id = EXCLUDED.document_id,
          source = EXCLUDED.source,
          content = EXCLUDED.content,
          kind = EXCLUDED.kind,
          chunk_index = EXCLUDED.chunk_index,
          metadata = EXCLUDED.metadata,
          embedding = EXCLUDED.embedding,
          updated_at = NOW()
        `,
        [
          chunk.id,
          chunk.documentId,
          chunk.source,
          chunk.content,
          chunk.kind,
          chunk.index,
          JSON.stringify(chunk.metadata),
          vecLiteral,
        ],
      );
    }
    return { upserted: chunks.length };
  }

  async query(query: RetrievalQuery): Promise<QueryResult[]> {
    const exec = this.requireExecutor();
    const topK = query.topK ?? 5;
    const minScore = query.minScore ?? 0;

    if (!query.embedding || query.embedding.length === 0) {
      const res = await exec.query<{
        id: string;
        document_id: string;
        source: string;
        content: string;
        metadata: Record<string, unknown>;
        score: number;
      }>(
        `
        SELECT id, document_id, source, content, metadata,
               ts_rank_cd(to_tsvector('english', content), plainto_tsquery('english', $1)) AS score
        FROM ${this.tableName}
        WHERE to_tsvector('english', content) @@ plainto_tsquery('english', $1)
        ORDER BY score DESC
        LIMIT $2
        `,
        [query.text, topK],
      );
      return res.rows.map((r) => ({
        id: r.id,
        documentId: r.document_id,
        source: r.source,
        content: r.content,
        score: Number(r.score),
        metadata: r.metadata ?? {},
      }));
    }

    const vecLiteral = `[${query.embedding.join(",")}]`;
    const params: unknown[] = [vecLiteral, topK];
    let whereClause = "";
    if (query.filter && Object.keys(query.filter).length > 0) {
      params.push(JSON.stringify(query.filter));
      whereClause = `WHERE metadata @> $${params.length}::jsonb`;
    }

    const res = await exec.query<{
      id: string;
      document_id: string;
      source: string;
      content: string;
      metadata: Record<string, unknown>;
      score: number;
    }>(
      `
      SELECT id, document_id, source, content, metadata,
             1 - (embedding <=> $1::vector) AS score
      FROM ${this.tableName}
      ${whereClause}
      ORDER BY embedding <=> $1::vector ASC
      LIMIT $2
      `,
      params,
    );

    return res.rows
      .map((r) => ({
        id: r.id,
        documentId: r.document_id,
        source: r.source,
        content: r.content,
        score: Number(r.score),
        metadata: r.metadata ?? {},
      }))
      .filter((r) => r.score >= minScore);
  }

  async delete(filter: DeleteFilter): Promise<{ deleted: number }> {
    const exec = this.requireExecutor();
    if (filter.all) {
      const res = await exec.query(`DELETE FROM ${this.tableName}`);
      return { deleted: res.rowCount ?? 0 };
    }
    if (filter.ids && filter.ids.length > 0) {
      const res = await exec.query(
        `DELETE FROM ${this.tableName} WHERE id = ANY($1::text[])`,
        [filter.ids],
      );
      return { deleted: res.rowCount ?? 0 };
    }
    if (filter.documentId) {
      const res = await exec.query(
        `DELETE FROM ${this.tableName} WHERE document_id = $1`,
        [filter.documentId],
      );
      return { deleted: res.rowCount ?? 0 };
    }
    if (filter.source) {
      const res = await exec.query(
        `DELETE FROM ${this.tableName} WHERE source = $1`,
        [filter.source],
      );
      return { deleted: res.rowCount ?? 0 };
    }
    return { deleted: 0 };
  }

  async stats(): Promise<IndexStats> {
    const exec = this.requireExecutor();
    const res = await exec.query<{ chunk_count: string; doc_count: string }>(
      `SELECT COUNT(*)::text AS chunk_count, COUNT(DISTINCT document_id)::text AS doc_count FROM ${this.tableName}`,
    );
    const row = res.rows[0] ?? { chunk_count: "0", doc_count: "0" };
    return {
      backend: this.id,
      documentCount: Number(row.doc_count),
      chunkCount: Number(row.chunk_count),
      dimensions: this.dimensions,
      storageLocation: `postgresql://${this.tableName}`,
    };
  }

  async close(): Promise<void> {
    if (this.executor && this.ownsExecutor) {
      await this.executor.end();
      this.executor = null;
      this.ownsExecutor = false;
    }
  }

  private requireExecutor(): SqlExecutor {
    if (!this.executor) {
      throw new Error(`${this.name} is not initialized. Call initialize() first.`);
    }
    return this.executor;
  }
}
