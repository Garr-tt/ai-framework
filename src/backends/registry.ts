import {
  LocalHashEmbedder,
  OllamaEmbedder,
  OpenAICompatibleEmbedder,
} from "../core/embedders.js";
import { RagEngine } from "../core/rag-engine.js";
import {
  DataControlError,
  type DataControlPolicy,
  type EmbeddingProvider,
  type RagConfig,
  type StorageBackend,
} from "../core/types.js";
import { AzureAiSearchBackend, type AzureAiSearchBackendOptions } from "./azure-ai-search.js";
import { AzurePgVectorBackend } from "./azure-pgvector.js";
import { LocalCodeGraphBackend, type LocalCodeGraphOptions } from "./local-code-graph.js";
import { LocalVectorBackend, type LocalVectorBackendOptions } from "./local-vector.js";
import type { PgVectorBackendOptions } from "./pgvector-base.js";
import { SpannerCgBackend, type SpannerCgBackendOptions } from "./spannercg.js";
import { VercelBlobBackend, type VercelBlobBackendOptions } from "./vercel-blob.js";
import { VercelPgVectorBackend } from "./vercel-pgvector.js";

export type BackendFactory = (
  options?: Record<string, unknown>,
  dataControl?: DataControlPolicy,
) => StorageBackend;

/**
 * Plug-in registry for StorageBackend implementations.
 * Built-in backends are registered automatically; custom third-party backends
 * can be added at runtime with `register(type, factory)`.
 */
export class BackendRegistry {
  private readonly factories = new Map<string, BackendFactory>();

  constructor() {
    this.register("local-vector", (opts) =>
      new LocalVectorBackend(opts as LocalVectorBackendOptions),
    );
    this.register("local-code-graph", (opts) =>
      new LocalCodeGraphBackend(opts as LocalCodeGraphOptions),
    );
    this.register("spannercg", (opts) =>
      new SpannerCgBackend(opts as SpannerCgBackendOptions),
    );
    this.register("vercel-pgvector", (opts, dataControl) =>
      new VercelPgVectorBackend({ ...(opts as PgVectorBackendOptions), dataControl }),
    );
    this.register("vercel-blob", (opts, dataControl) =>
      new VercelBlobBackend({ ...(opts as VercelBlobBackendOptions), dataControl }),
    );
    this.register("azure-ai-search", (opts, dataControl) =>
      new AzureAiSearchBackend({ ...(opts as AzureAiSearchBackendOptions), dataControl }),
    );
    this.register("azure-pgvector", (opts, dataControl) =>
      new AzurePgVectorBackend({ ...(opts as PgVectorBackendOptions), dataControl }),
    );
  }

  register(type: string, factory: BackendFactory): void {
    this.factories.set(type, factory);
  }

  list(): string[] {
    return Array.from(this.factories.keys());
  }

  create(
    type: string,
    options?: Record<string, unknown>,
    dataControl?: DataControlPolicy,
  ): StorageBackend {
    const factory = this.factories.get(type);
    if (!factory) {
      throw new Error(
        `Unknown storage backend "${type}". Available backends: ${this.list().join(", ")}`,
      );
    }
    const backend = factory(options, dataControl);
    if (dataControl && !dataControl.allowRemoteEgress && !backend.capabilities.localOnly) {
      throw new DataControlError(
        `Backend "${type}" is not local-only and cannot be used when dataControl.allowRemoteEgress is false.`,
      );
    }
    return backend;
  }
}

export const defaultBackendRegistry = new BackendRegistry();

export function createEmbedderFromConfig(
  config: RagConfig["embedder"],
  dataControl?: DataControlPolicy,
): EmbeddingProvider {
  if (!config || config.type === "local-hash") {
    return new LocalHashEmbedder(config?.options as { dimensions?: number });
  }
  if (config.type === "openai-compatible") {
    return new OpenAICompatibleEmbedder({
      ...(config.options as Record<string, unknown>),
      dataControl,
    });
  }
  if (config.type === "ollama") {
    return new OllamaEmbedder({
      ...(config.options as Record<string, unknown>),
      dataControl,
    });
  }
  throw new Error(`Unknown embedder type: "${String((config as { type?: unknown }).type)}"`);
}

export function createRagSystem(
  config: RagConfig,
  registry: BackendRegistry = defaultBackendRegistry,
): RagEngine {
  const backend = registry.create(
    config.backend.type,
    config.backend.options,
    config.dataControl,
  );
  const embedder = createEmbedderFromConfig(config.embedder, config.dataControl);
  return new RagEngine({
    backend,
    embedder,
    chunking: config.chunking,
    dataControl: config.dataControl,
  });
}
