import {
  assertEgressAllowed,
  type DataControlPolicy,
  type EmbeddingProvider,
} from "./types.js";

/**
 * Deterministic, zero-network local embedder using signed feature hashing over
 * word unigrams, bigrams, and character trigrams. Ideal for offline execution,
 * air-gapped environments, and deterministic testing.
 */
export class LocalHashEmbedder implements EmbeddingProvider {
  readonly name = "local-hash";
  readonly dimensions: number;
  readonly isRemote = false;

  constructor(options?: { dimensions?: number }) {
    this.dimensions = options?.dimensions ?? 256;
    if (this.dimensions < 16 || !Number.isInteger(this.dimensions)) {
      throw new Error("LocalHashEmbedder dimensions must be an integer >= 16");
    }
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.embedOne(text));
  }

  private embedOne(text: string): number[] {
    const vec = new Float64Array(this.dimensions);
    const tokens = tokenize(text);
    if (tokens.length === 0) {
      return Array.from(vec);
    }

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      this.addFeature(vec, tok, 1.0);
      if (i + 1 < tokens.length) {
        this.addFeature(vec, `${tok}_${tokens[i + 1]}`, 0.65);
      }
      if (tok.length >= 4) {
        for (let j = 0; j <= tok.length - 3; j++) {
          this.addFeature(vec, `#${tok.slice(j, j + 3)}`, 0.25);
        }
      }
    }

    // L2 normalize
    let norm = 0;
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let i = 0; i < vec.length; i++) vec[i] /= norm;
    }
    return Array.from(vec);
  }

  private addFeature(vec: Float64Array, feature: string, weight: number): void {
    const h = fnv1a32(feature);
    const bucket = h % this.dimensions;
    const sign = (h & 1) === 0 ? 1 : -1;
    vec[bucket] += sign * weight;
  }
}

export interface OpenAICompatibleEmbedderOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  dimensions?: number;
  dataControl?: DataControlPolicy;
  fetchImpl?: typeof fetch;
}

export class OpenAICompatibleEmbedder implements EmbeddingProvider {
  readonly name = "openai-compatible";
  readonly dimensions: number;
  readonly isRemote: boolean;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly dataControl?: DataControlPolicy;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleEmbedderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.model = options.model ?? "text-embedding-3-small";
    this.dimensions = options.dimensions ?? 1536;
    this.dataControl = options.dataControl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.isRemote = !this.baseUrl.includes("localhost") && !this.baseUrl.includes("127.0.0.1");
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const url = `${this.baseUrl}/embeddings`;
    assertEgressAllowed(this.dataControl, url, "embedding generation");

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const response = await this.fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.model,
        input: texts,
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Embedding request failed (${response.status}): ${body.slice(0, 300)}`);
    }

    const json = (await response.json()) as {
      data: Array<{ index: number; embedding: number[] }>;
    };
    return json.data
      .sort((a, b) => a.index - b.index)
      .map((item) => item.embedding);
  }
}

export interface OllamaEmbedderOptions {
  baseUrl?: string;
  model?: string;
  dimensions?: number;
  dataControl?: DataControlPolicy;
  fetchImpl?: typeof fetch;
}

export class OllamaEmbedder implements EmbeddingProvider {
  readonly name = "ollama";
  readonly dimensions: number;
  readonly isRemote: boolean;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly dataControl?: DataControlPolicy;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaEmbedderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://localhost:11434").replace(/\/$/, "");
    this.model = options.model ?? "nomic-embed-text";
    this.dimensions = options.dimensions ?? 768;
    this.dataControl = options.dataControl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.isRemote = !this.baseUrl.includes("localhost") && !this.baseUrl.includes("127.0.0.1");
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const url = `${this.baseUrl}/api/embed`;
    assertEgressAllowed(this.dataControl, url, "Ollama embedding generation");

    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        input: texts,
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Ollama embed request failed (${response.status}): ${body.slice(0, 300)}`);
    }

    const json = (await response.json()) as { embeddings: number[][] };
    return json.embeddings;
  }
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
