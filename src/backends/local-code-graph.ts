import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tokenize } from "../core/embedders.js";
import type {
  BackendCapabilities,
  DeleteFilter,
  EmbeddedChunk,
  IndexStats,
  QueryResult,
  RetrievalQuery,
  StorageBackend,
} from "../core/types.js";

export interface LocalCodeGraphOptions {
  /** Path to local SQLite graph database, or ":memory:" for ephemeral runs. */
  dbPath?: string;
}

export interface CodeSymbolNode {
  id: string;
  name: string;
  kind: "file" | "function" | "class" | "interface" | "type" | "method";
  source: string;
  line: number;
  signature: string;
}

export interface CodeGraphEdge {
  fromSymbol: string;
  toSymbol: string;
  kind: "defines" | "calls" | "imports" | "extends";
  source: string;
}

export interface CodeGraphExploration {
  matchedSymbols: CodeSymbolNode[];
  callPaths: Array<{ caller: string; callee: string; source: string }>;
  dependents: Array<{ dependent: string; target: string; kind: string; source: string }>;
  chunks: QueryResult[];
}

/**
 * Local SQLite-backed code intelligence graph — a self-hosted, zero-egress
 * alternative to Google Cloud Spanner Code Graph (SpannerCG).
 *
 * Indexes code chunks alongside extracted symbols (functions, classes,
 * interfaces, types), imports, and call edges into a local SQLite database.
 */
export class LocalCodeGraphBackend implements StorageBackend {
  readonly id = "local-code-graph";
  readonly name = "Local SQLite Code Graph (SpannerCG Local Alternative)";
  readonly capabilities: BackendCapabilities = {
    vectorSearch: false,
    lexicalSearch: true,
    codeGraph: true,
    writable: true,
    localOnly: true,
  };

  private readonly dbPath: string;
  private db: DatabaseSync | null = null;

  constructor(options: LocalCodeGraphOptions = {}) {
    this.dbPath =
      options.dbPath ??
      process.env.AI_FRAMEWORK_LOCAL_CODE_GRAPH_DB ??
      "./.ai-framework/code-graph.sqlite";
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
      CREATE TABLE IF NOT EXISTS code_chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        source TEXT NOT NULL,
        content TEXT NOT NULL,
        kind TEXT NOT NULL,
        metadata_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS symbols (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        line INTEGER NOT NULL,
        signature TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_id TEXT NOT NULL,
        from_symbol TEXT NOT NULL,
        to_symbol TEXT NOT NULL,
        kind TEXT NOT NULL,
        source TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
      CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_symbol);
      CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_symbol);
    `);
  }

  async upsert(chunks: EmbeddedChunk[]): Promise<{ upserted: number }> {
    const db = this.requireDb();
    if (chunks.length === 0) return { upserted: 0 };

    const upsertChunk = db.prepare(`
      INSERT INTO code_chunks (id, document_id, source, content, kind, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        document_id = excluded.document_id,
        source = excluded.source,
        content = excluded.content,
        kind = excluded.kind,
        metadata_json = excluded.metadata_json
    `);
    const deleteDocSymbols = db.prepare("DELETE FROM symbols WHERE document_id = ?");
    const deleteDocEdges = db.prepare("DELETE FROM edges WHERE document_id = ?");
    const insertSymbol = db.prepare(`
      INSERT OR REPLACE INTO symbols (id, document_id, name, kind, source, line, signature)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEdge = db.prepare(`
      INSERT INTO edges (document_id, from_symbol, to_symbol, kind, source)
      VALUES (?, ?, ?, ?, ?)
    `);

    // Group chunks by document to rebuild file-level graph cleanly
    const byDoc = new Map<string, EmbeddedChunk[]>();
    for (const chunk of chunks) {
      const list = byDoc.get(chunk.documentId) ?? [];
      list.push(chunk);
      byDoc.set(chunk.documentId, list);
    }

    db.exec("BEGIN");
    try {
      for (const chunk of chunks) {
        upsertChunk.run(
          chunk.id,
          chunk.documentId,
          chunk.source,
          chunk.content,
          chunk.kind,
          JSON.stringify(chunk.metadata),
        );
      }

      for (const [docId, docChunks] of byDoc.entries()) {
        deleteDocSymbols.run(docId);
        deleteDocEdges.run(docId);
        const fullSource = docChunks
          .sort((a, b) => a.index - b.index)
          .map((c) => c.content)
          .join("\n");
        const source = docChunks[0].source;
        const { symbols, edges } = extractCodeGraph(source, fullSource);
        for (const sym of symbols) {
          insertSymbol.run(sym.id, docId, sym.name, sym.kind, sym.source, sym.line, sym.signature);
        }
        for (const edge of edges) {
          insertEdge.run(docId, edge.fromSymbol, edge.toSymbol, edge.kind, edge.source);
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    return { upserted: chunks.length };
  }

  async query(query: RetrievalQuery): Promise<QueryResult[]> {
    const exploration = await this.explore(query.text, query.symbols, query.topK ?? 5);
    return exploration.chunks;
  }

  async explore(
    question: string,
    explicitSymbols?: string[],
    topK = 5,
  ): Promise<CodeGraphExploration> {
    const db = this.requireDb();
    const queryTokens = new Set([
      ...tokenize(question),
      ...(explicitSymbols ?? []).map((s) => s.toLowerCase()),
    ]);

    const allSymbols = db
      .prepare("SELECT id, name, kind, source, line, signature FROM symbols")
      .all() as unknown as CodeSymbolNode[];

    const matchedSymbols = allSymbols.filter((sym) => {
      const lower = sym.name.toLowerCase();
      if (explicitSymbols?.some((s) => s.toLowerCase() === lower)) return true;
      for (const tok of queryTokens) {
        if (lower === tok || lower.includes(tok)) return true;
      }
      return false;
    });

    const symbolNames = new Set(matchedSymbols.map((s) => s.name));
    const callPaths: Array<{ caller: string; callee: string; source: string }> = [];
    const dependents: Array<{ dependent: string; target: string; kind: string; source: string }> = [];

    if (symbolNames.size > 0) {
      const edges = db
        .prepare("SELECT from_symbol, to_symbol, kind, source FROM edges")
        .all() as unknown as Array<{
        from_symbol: string;
        to_symbol: string;
        kind: string;
        source: string;
      }>;

      for (const e of edges) {
        if (e.kind === "calls" && (symbolNames.has(e.from_symbol) || symbolNames.has(e.to_symbol))) {
          callPaths.push({ caller: e.from_symbol, callee: e.to_symbol, source: e.source });
        }
        if (symbolNames.has(e.to_symbol)) {
          dependents.push({
            dependent: e.from_symbol,
            target: e.to_symbol,
            kind: e.kind,
            source: e.source,
          });
        }
      }
    }

    const relevantSources = new Set([
      ...matchedSymbols.map((s) => s.source),
      ...dependents.map((d) => d.source),
    ]);

    const allChunks = db
      .prepare("SELECT id, document_id, source, content, kind, metadata_json FROM code_chunks")
      .all() as unknown as Array<{
      id: string;
      document_id: string;
      source: string;
      content: string;
      kind: string;
      metadata_json: string;
    }>;

    const scored: QueryResult[] = [];
    for (const c of allChunks) {
      const chunkTokens = tokenize(c.content);
      let lexicalHits = 0;
      for (const qt of queryTokens) {
        if (chunkTokens.includes(qt)) lexicalHits++;
      }
      const graphBoost = relevantSources.has(c.source) ? 0.5 : 0;
      const lexScore = queryTokens.size > 0 ? lexicalHits / queryTokens.size : 0;
      const score = Math.min(1, lexScore * 0.6 + graphBoost);
      if (score > 0) {
        const meta = JSON.parse(c.metadata_json) as Record<string, unknown>;
        const fileSymbols = matchedSymbols
          .filter((s) => s.source === c.source)
          .map((s) => `${s.name}(${s.kind}:${s.line})`);
        scored.push({
          id: c.id,
          documentId: c.document_id,
          source: c.source,
          content: c.content,
          score,
          metadata: {
            ...meta,
            matchedSymbols: fileSymbols,
            callPaths: callPaths.filter((p) => p.source === c.source).slice(0, 10),
            dependents: dependents
              .filter((d) => fileSymbols.some((fs) => fs.startsWith(`${d.target}(`)))
              .slice(0, 10),
          },
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return {
      matchedSymbols: matchedSymbols.slice(0, 25),
      callPaths: callPaths.slice(0, 30),
      dependents: dependents.slice(0, 30),
      chunks: scored.slice(0, topK),
    };
  }

  async delete(filter: DeleteFilter): Promise<{ deleted: number }> {
    const db = this.requireDb();
    if (filter.all) {
      const r = db.prepare("DELETE FROM code_chunks").run();
      db.prepare("DELETE FROM symbols").run();
      db.prepare("DELETE FROM edges").run();
      return { deleted: Number(r.changes) };
    }
    if (filter.documentId) {
      const r = db.prepare("DELETE FROM code_chunks WHERE document_id = ?").run(filter.documentId);
      db.prepare("DELETE FROM symbols WHERE document_id = ?").run(filter.documentId);
      db.prepare("DELETE FROM edges WHERE document_id = ?").run(filter.documentId);
      return { deleted: Number(r.changes) };
    }
    if (filter.source) {
      const r = db.prepare("DELETE FROM code_chunks WHERE source = ?").run(filter.source);
      db.prepare("DELETE FROM symbols WHERE source = ?").run(filter.source);
      db.prepare("DELETE FROM edges WHERE source = ?").run(filter.source);
      return { deleted: Number(r.changes) };
    }
    return { deleted: 0 };
  }

  async stats(): Promise<IndexStats> {
    const db = this.requireDb();
    const chunkStats = db
      .prepare(
        "SELECT COUNT(*) AS chunkCount, COUNT(DISTINCT document_id) AS docCount FROM code_chunks",
      )
      .get() as { chunkCount: number; docCount: number };
    const symCount = (db.prepare("SELECT COUNT(*) AS c FROM symbols").get() as { c: number }).c;
    const edgeCount = (db.prepare("SELECT COUNT(*) AS c FROM edges").get() as { c: number }).c;

    return {
      backend: this.id,
      documentCount: Number(chunkStats.docCount),
      chunkCount: Number(chunkStats.chunkCount),
      storageLocation: this.dbPath,
      details: {
        symbolCount: Number(symCount),
        edgeCount: Number(edgeCount),
      },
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
      throw new Error("LocalCodeGraphBackend is not initialized. Call initialize() first.");
    }
    return this.db;
  }
}

const IGNORED_CALLS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "new",
  "typeof",
  "super",
  "require",
  "import",
  "console",
  "Math",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
]);

/**
 * Lightweight multi-language static extractor for TypeScript/JavaScript, Python, and Go.
 * Extracts top-level declarations, imports, extends clauses, and function call edges.
 */
export function extractCodeGraph(
  source: string,
  code: string,
): { symbols: CodeSymbolNode[]; edges: CodeGraphEdge[] } {
  const symbols: CodeSymbolNode[] = [
    {
      id: `${source}#file`,
      name: path.basename(source),
      kind: "file",
      source,
      line: 1,
      signature: source,
    },
  ];
  const edges: CodeGraphEdge[] = [];
  const lines = code.split(/\r?\n/);
  let currentScope = path.basename(source);

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.length > 2000 || trimmed.startsWith("//") || trimmed.startsWith("#")) continue;
    if (edges.length >= 5000) break;

    // Imports (TS/JS/Python)
    const tsImport = /^import\s+.*from\s+["']([^"']+)["']/.exec(trimmed);
    if (tsImport) {
      edges.push({ fromSymbol: path.basename(source), toSymbol: tsImport[1], kind: "imports", source });
      continue;
    }
    const pyImport = /^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/.exec(trimmed);
    if (pyImport) {
      edges.push({
        fromSymbol: path.basename(source),
        toSymbol: pyImport[1] ?? pyImport[2],
        kind: "imports",
        source,
      });
      continue;
    }

    // Function declarations (TS/JS/Python/Go)
    const fnMatch =
      /^(?:export\s+)?(?:async\s+)?function\s+(\w+)/.exec(trimmed) ??
      /^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/.exec(trimmed) ??
      /^(?:async\s+)?def\s+(\w+)\s*\(/.exec(trimmed) ??
      /^func\s+(?:\([^)]+\)\s*)?(\w+)\s*\(/.exec(trimmed);
    if (fnMatch) {
      const name = fnMatch[1];
      currentScope = name;
      symbols.push({
        id: `${source}#fn:${name}:${lineNum}`,
        name,
        kind: "function",
        source,
        line: lineNum,
        signature: trimmed.slice(0, 140),
      });
      edges.push({ fromSymbol: path.basename(source), toSymbol: name, kind: "defines", source });
      continue;
    }

    // Class / Interface / Type declarations
    const classMatch =
      /^(?:export\s+)?(?:abstract\s+)?class\s+(\w+)(?:\s+extends\s+(\w+))?/.exec(trimmed) ??
      /^class\s+(\w+)(?:\((\w+)\))?:/.exec(trimmed);
    if (classMatch) {
      const name = classMatch[1];
      currentScope = name;
      symbols.push({
        id: `${source}#class:${name}:${lineNum}`,
        name,
        kind: "class",
        source,
        line: lineNum,
        signature: trimmed.slice(0, 140),
      });
      edges.push({ fromSymbol: path.basename(source), toSymbol: name, kind: "defines", source });
      if (classMatch[2]) {
        edges.push({ fromSymbol: name, toSymbol: classMatch[2], kind: "extends", source });
      }
      continue;
    }

    const ifaceMatch = /^(?:export\s+)?(interface|type)\s+(\w+)/.exec(trimmed);
    if (ifaceMatch) {
      const kind = ifaceMatch[1] === "interface" ? "interface" : "type";
      const name = ifaceMatch[2];
      symbols.push({
        id: `${source}#${kind}:${name}:${lineNum}`,
        name,
        kind,
        source,
        line: lineNum,
        signature: trimmed.slice(0, 140),
      });
      edges.push({ fromSymbol: path.basename(source), toSymbol: name, kind: "defines", source });
      continue;
    }

    // Call expressions inside current scope
    const callRegex = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
    let callMatch: RegExpExecArray | null;
    while ((callMatch = callRegex.exec(trimmed)) !== null) {
      const callee = callMatch[1];
      if (!IGNORED_CALLS.has(callee) && callee !== currentScope) {
        edges.push({ fromSymbol: currentScope, toSymbol: callee, kind: "calls", source });
      }
    }
  }

  return { symbols, edges };
}
