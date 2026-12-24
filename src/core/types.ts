export type ContentKind = "markdown" | "code" | "text" | "pdf" | "html" | "json";

export interface Document {
  id: string;
  source: string;
  content: string;
  kind: ContentKind;
  metadata: Record<string, unknown>;
}

export interface Chunk {
  id: string;
  documentId: string;
  source: string;
  content: string;
  kind: ContentKind;
  index: number;
  metadata: Record<string, unknown>;
}

export interface EmbeddedChunk extends Chunk {
  embedding: number[];
}

export interface RetrievalQuery {
  text: string;
  embedding?: number[];
  topK?: number;
  minScore?: number;
  filter?: Record<string, unknown>;
  /** Weight between dense vector similarity (1.0) and lexical/graph score (0.0). */
  hybridAlpha?: number;
  /** Optional symbol hints for code-graph backends. */
  symbols?: string[];
  /** Optional repository identifier for multi-repo backends such as SpannerCG. */
  repo?: string;
}

export interface QueryResult {
  id: string;
  documentId: string;
  source: string;
  content: string;
  score: number;
  metadata: Record<string, unknown>;
}

export interface DeleteFilter {
  documentId?: string;
  source?: string;
  ids?: string[];
  all?: boolean;
}

export interface IndexStats {
  backend: string;
  documentCount: number;
  chunkCount: number;
  dimensions?: number;
  storageLocation: string;
  details?: Record<string, unknown>;
}

export interface BackendCapabilities {
  vectorSearch: boolean;
  lexicalSearch: boolean;
  codeGraph: boolean;
  writable: boolean;
  localOnly: boolean;
}

export interface StorageBackend {
  readonly id: string;
  readonly name: string;
  readonly capabilities: BackendCapabilities;

  initialize(): Promise<void>;
  upsert(chunks: EmbeddedChunk[]): Promise<{ upserted: number }>;
  query(query: RetrievalQuery): Promise<QueryResult[]>;
  delete(filter: DeleteFilter): Promise<{ deleted: number }>;
  stats(): Promise<IndexStats>;
  close(): Promise<void>;
}

export class UnsupportedOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedOperationError";
  }
}

export class DataControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataControlError";
  }
}

export interface DataControlPolicy {
  /**
   * When false, blocks any outbound network call (remote embeddings, remote LLMs,
   * cloud storage backends, or remote web-page ingestion). Localhost / loopback
   * endpoints (e.g., local Ollama) are permitted when allowLoopback is true.
   */
  allowRemoteEgress: boolean;
  /** Allow requests to localhost / 127.0.0.1 / ::1 even when allowRemoteEgress is false. Default: true. */
  allowLoopback?: boolean;
}

export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  readonly isRemote: boolean;
  embed(texts: string[]): Promise<number[][]>;
}

export interface ToolParameterSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolParameterSchema;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export interface ModelResponse {
  content: string;
  toolCalls?: ToolCall[];
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  raw?: unknown;
}

export interface ModelProvider {
  readonly name: string;
  readonly isRemote: boolean;
  chat(
    messages: ChatMessage[],
    options?: {
      tools?: Array<{
        name: string;
        description: string;
        parameters: ToolParameterSchema;
      }>;
      temperature?: number;
      maxTokens?: number;
    },
  ): Promise<ModelResponse>;
}

export interface ChunkingOptions {
  maxChunkSize?: number;
  chunkOverlap?: number;
}

export interface BackendConfig {
  type: string;
  options?: Record<string, unknown>;
}

export interface EmbedderConfig {
  type: "local-hash" | "openai-compatible" | "ollama";
  options?: Record<string, unknown>;
}

export interface RagConfig {
  backend: BackendConfig;
  embedder?: EmbedderConfig;
  chunking?: ChunkingOptions;
  dataControl?: DataControlPolicy;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function assertEgressAllowed(
  policy: DataControlPolicy | undefined,
  target: string,
  reason: string,
): void {
  if (!policy || policy.allowRemoteEgress) return;
  const allowLoopback = policy.allowLoopback ?? true;
  if (allowLoopback && isLoopbackUrl(target)) return;
  throw new DataControlError(
    `Blocked outbound request to "${target}" (${reason}): dataControl.allowRemoteEgress is false.`,
  );
}
