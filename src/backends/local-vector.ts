import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cosineSimilarity, tokenize } from "../core/embedders.js";
import type {
  BackendCapabilities,
  DeleteFilter,
  EmbeddedChunk,
  IndexStats,
  QueryResult,
  RetrievalQuery,
  StorageBackend,
} from "../core/types.js";

export interface LocalVectorBackendOptions {
  /** Path to SQLite database file, or ":memory:" for ephemeral storage. */
  dbPath?: string;
}

interface ChunkRow {
  id: string;
  document_id: string;
  source: string;
  content: string;
  kind: string;
  chunk_index: number;
  metadata_json: string;
  embedding: Uint8Array | null;
  tokens_json: string;
}

/**
 * Local hardware vector + lexical hybrid database backed by SQLite (node:sqlite).
 * Works 100% offline with zero external services or network calls.
 */
export class LocalVectorBackend implements StorageBackend {
  readonly id = "local-vector";
  readonly name = "Local SQLite Vector & Hybrid Store";
  readonly capabilities: BackendCapabilities = {
    vectorSearch: true,
    lexicalSearch: true,
    codeGraph: false,
    writable: true,
    localOnly: true,
  };

  private readonly dbPath: string;
  private db: DatabaseSync | null = null;

  constructor(options: LocalVectorBackendOptions = {}) {
    this.dbPath =
      options.dbPath ??
      process.env.AI_FRAMEWORK_LOCAL_VECTOR_DB ??
      "./.ai-framework/vectors.sqlite";
  }

  async initialize(): Promise<void> {
    if (this.db) return;
    if (this.dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        source TEXT NOT NULL,
        content TEXT NOT NULL,
        kind TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        metadata_json TEXT NOT NULL,
        embedding BLOB,
        tokens_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON chunks(document_id);
      CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks(source);
    `);
  }

  async upsert(chunks: EmbeddedChunk[]): Promise<{ upserted: number }> {
    const db = this.requireDb();
    if (chunks.length === 0) return { upserted: 0 };

    const stmt = db.prepare(`
      INSERT INTO chunks (
        id, document_id, source, content, kind, chunk_index,
        metadata_json, embedding, tokens_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        document_id = excluded.document_id,
        source = excluded.source,
        content = excluded.content,
        kind = excluded.kind,
        chunk_index = excluded.chunk_index,
        metadata_json = excluded.metadata_json,
        embedding = excluded.embedding,
        tokens_json = excluded.tokens_json,
        updated_at = excluded.updated_at
    `);

    const now = new Date().toISOString();
    db.exec("BEGIN");
    try {
      for (const chunk of chunks) {
        const vecBlob =
          chunk.embedding.length > 0 ? encodeFloat32(chunk.embedding) : null;
        const tokens = tokenize(chunk.content);
        stmt.run(
          chunk.id,
          chunk.documentId,
          chunk.source,
          chunk.content,
          chunk.kind,
          chunk.index,
          JSON.stringify(chunk.metadata),
          vecBlob,
          JSON.stringify(tokens),
          now,
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    return { upserted: chunks.length };
  }

  async query(query: RetrievalQuery): Promise<QueryResult[]> {
    const db = this.requireDb();
    const topK = query.topK ?? 5;
    const minScore = query.minScore ?? 0;
    const alpha = query.hybridAlpha ?? 0.7;

    const rows = db.prepare("SELECT * FROM chunks").all() as unknown as ChunkRow[];
    if (rows.length === 0) return [];

    const queryTokens = tokenize(query.text);
    const queryVec = query.embedding;

    // Precompute document frequencies for BM25-style lexical scoring
    const df = new Map<string, number>();
    const parsedRows = rows.map((row) => {
      const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
      const tokens = JSON.parse(row.tokens_json) as string[];
      const unique = new Set(tokens);
      for (const t of unique) {
        df.set(t, (df.get(t) ?? 0) + 1);
      }
      return { row, metadata, tokens };
    });

    const filtered = query.filter
      ? parsedRows.filter(({ metadata, row }) => matchesFilter(metadata, row, query.filter!))
      : parsedRows;

    const totalDocs = parsedRows.length;
    const avgDocLen =
      parsedRows.reduce((acc, r) => acc + r.tokens.length, 0) / Math.max(1, totalDocs);

    const scored: QueryResult[] = [];
    for (const { row, metadata, tokens } of filtered) {
      let vecScore = 0;
      if (queryVec && queryVec.length > 0 && row.embedding) {
        const chunkVec = decodeFloat32(row.embedding);
        vecScore = Math.max(0, cosineSimilarity(queryVec, chunkVec));
      }

      const lexRaw = bm25Score(queryTokens, tokens, df, totalDocs, avgDocLen);
      const lexScore = lexRaw > 0 ? lexRaw / (lexRaw + 1.5) : 0;

      const combined =
        queryVec && queryVec.length > 0
          ? alpha * vecScore + (1 - alpha) * lexScore
          : lexScore;

      if (combined >= minScore) {
        scored.push({
          id: row.id,
          documentId: row.document_id,
          source: row.source,
          content: row.content,
          score: combined,
          metadata: {
            ...metadata,
            vectorScore: Number(vecScore.toFixed(4)),
            lexicalScore: Number(lexScore.toFixed(4)),
          },
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  async delete(filter: DeleteFilter): Promise<{ deleted: number }> {
    const db = this.requireDb();
    if (filter.all) {
      const res = db.prepare("DELETE FROM chunks").run();
      return { deleted: Number(res.changes) };
    }
    if (filter.ids && filter.ids.length > 0) {
      const placeholders = filter.ids.map(() => "?").join(",");
      const res = db
        .prepare(`DELETE FROM chunks WHERE id IN (${placeholders})`)
        .run(...filter.ids);
      return { deleted: Number(res.changes) };
    }
    if (filter.documentId) {
      const res = db
        .prepare("DELETE FROM chunks WHERE document_id = ?")
        .run(filter.documentId);
      return { deleted: Number(res.changes) };
    }
    if (filter.source) {
      const res = db
        .prepare("DELETE FROM chunks WHERE source = ?")
        .run(filter.source);
      return { deleted: Number(res.changes) };
    }
    return { deleted: 0 };
  }

  async stats(): Promise<IndexStats> {
    const db = this.requireDb();
    const row = db
      .prepare(
        "SELECT COUNT(*) AS chunkCount, COUNT(DISTINCT document_id) AS docCount FROM chunks",
      )
      .get() as { chunkCount: number; docCount: number };
    const sample = db
      .prepare("SELECT embedding FROM chunks WHERE embedding IS NOT NULL LIMIT 1")
      .get() as { embedding: Uint8Array } | undefined;

    return {
      backend: this.id,
      documentCount: Number(row.docCount),
      chunkCount: Number(row.chunkCount),
      dimensions: sample?.embedding ? sample.embedding.byteLength / 4 : undefined,
      storageLocation: this.dbPath,
    };
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new Error("LocalVectorBackend is not initialized. Call initialize() first.");
    }
    return this.db;
  }
}

function encodeFloat32(vec: number[]): Uint8Array {
  const f32 = new Float32Array(vec);
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

function decodeFloat32(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

function bm25Score(
  queryTokens: string[],
  docTokens: string[],
  df: Map<string, number>,
  totalDocs: number,
  avgDocLen: number,
): number {
  if (queryTokens.length === 0 || docTokens.length === 0) return 0;
  const k1 = 1.5;
  const b = 0.75;
  const tf = new Map<string, number>();
  for (const t of docTokens) tf.set(t, (tf.get(t) ?? 0) + 1);

  let score = 0;
  for (const qt of new Set(queryTokens)) {
    const freq = tf.get(qt) ?? 0;
    if (freq === 0) continue;
    const docFreq = df.get(qt) ?? 0;
    const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
    const denom = freq + k1 * (1 - b + (b * docTokens.length) / Math.max(1, avgDocLen));
    score += idf * ((freq * (k1 + 1)) / denom);
  }
  return score;
}

function matchesFilter(
  metadata: Record<string, unknown>,
  row: ChunkRow,
  filter: Record<string, unknown>,
): boolean {
  for (const [k, v] of Object.entries(filter)) {
    if (k === "source" && row.source !== v) return false;
    else if (k === "documentId" && row.document_id !== v) return false;
    else if (k === "kind" && row.kind !== v) return false;
    else if (k !== "source" && k !== "documentId" && k !== "kind" && metadata[k] !== v) {
      return false;
    }
  }
  return true;
}
