import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnvBool } from "./access-control.js";

export interface ModelPricing {
  /** USD per 1,000,000 input tokens. */
  inputPerMillion: number;
  /** USD per 1,000,000 output tokens. */
  outputPerMillion: number;
}

export interface TokenUsageRecord {
  timestamp: string;
  model: string;
  operation: "chat" | "embed";
  actorId: string;
  collection: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  estimated: boolean;
}

export interface CostMeterOptions {
  enabled?: boolean;
  /** Local JSONL persistence path, or ":memory:" for in-memory only. */
  logPath?: string;
  pricing?: Record<string, ModelPricing>;
}

export interface CostBucket {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface CostReport {
  totalRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  byModel: Record<string, CostBucket>;
  byActor: Record<string, CostBucket>;
  byCollection: Record<string, CostBucket>;
  logPath: string;
}

export const DEFAULT_MODEL_PRICING: Record<string, ModelPricing> = {
  "local-hash": { inputPerMillion: 0, outputPerMillion: 0 },
  mock: { inputPerMillion: 0, outputPerMillion: 0 },
  "ollama:llama3.2": { inputPerMillion: 0, outputPerMillion: 0 },
  "text-embedding-3-small": { inputPerMillion: 0.02, outputPerMillion: 0 },
  "text-embedding-3-large": { inputPerMillion: 0.13, outputPerMillion: 0 },
  "openai-compatible:gpt-4o-mini": { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  "openai-compatible:gpt-4o": { inputPerMillion: 2.5, outputPerMillion: 10.0 },
  "gpt-4o-mini": { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  "gpt-4o": { inputPerMillion: 2.5, outputPerMillion: 10.0 },
};

/**
 * Lightweight deterministic token estimator (~4 characters per token) used when
 * a provider does not return exact usage metadata.
 */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

/**
 * Token usage and cost metering engine.
 * Tracks input/output tokens and estimated USD cost per request, model, user, and collection.
 */
export class CostMeter {
  readonly enabled: boolean;
  readonly logPath: string;
  private readonly pricing: Record<string, ModelPricing>;
  private readonly records: TokenUsageRecord[] = [];

  constructor(options: CostMeterOptions = {}) {
    this.enabled =
      options.enabled ??
      parseEnvBool(process.env.AI_FRAMEWORK_COST_METERING_ENABLED, true);
    this.logPath =
      options.logPath ??
      process.env.AI_FRAMEWORK_COST_LOG_PATH ??
      "./.ai-framework/usage.jsonl";
    this.pricing = {
      ...DEFAULT_MODEL_PRICING,
      ...loadPricingFromEnv(),
      ...(options.pricing ?? {}),
    };
  }

  setModelPricing(model: string, pricing: ModelPricing): void {
    this.pricing[model] = pricing;
  }

  estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
    const rate =
      this.pricing[model] ??
      (model.startsWith("ollama:") ? { inputPerMillion: 0, outputPerMillion: 0 } : undefined) ??
      { inputPerMillion: 0, outputPerMillion: 0 };
    const cost =
      (inputTokens / 1_000_000) * rate.inputPerMillion +
      (outputTokens / 1_000_000) * rate.outputPerMillion;
    return Number(cost.toFixed(8));
  }

  record(input: {
    model: string;
    operation: "chat" | "embed";
    actorId?: string;
    collection?: string;
    inputTokens: number;
    outputTokens?: number;
    estimated?: boolean;
  }): TokenUsageRecord | null {
    if (!this.enabled) return null;
    const inputTokens = Number.isFinite(input.inputTokens) ? Math.max(0, Math.floor(input.inputTokens)) : 0;
    const outputTokens = Number.isFinite(input.outputTokens ?? 0) ? Math.max(0, Math.floor(input.outputTokens ?? 0)) : 0;
    const totalTokens = inputTokens + outputTokens;
    const rec: TokenUsageRecord = {
      timestamp: new Date().toISOString(),
      model: input.model,
      operation: input.operation,
      actorId: input.actorId ?? "local-user",
      collection: input.collection ?? "default",
      inputTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: this.estimateCostUsd(input.model, inputTokens, outputTokens),
      estimated: input.estimated ?? false,
    };

    this.records.push(rec);
    if (this.logPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(this.logPath)), { recursive: true });
      appendFileSync(this.logPath, JSON.stringify(rec) + "\n", "utf8");
    }
    return rec;
  }

  readRecords(): TokenUsageRecord[] {
    if (this.logPath !== ":memory:" && existsSync(this.logPath)) {
      const raw = readFileSync(this.logPath, "utf8");
      const parsedRecords: TokenUsageRecord[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as TokenUsageRecord;
          if (rec && typeof rec === "object" && typeof rec.model === "string") {
            parsedRecords.push(rec);
          }
        } catch {
          // Skip corrupted or truncated JSONL lines cleanly
        }
      }
      return parsedRecords;
    }
    return [...this.records];
  }

  getReport(): CostReport {
    const all = this.readRecords();
    const byModel: Record<string, CostBucket> = {};
    const byActor: Record<string, CostBucket> = {};
    const byCollection: Record<string, CostBucket> = {};

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalEstimatedCostUsd = 0;

    for (const r of all) {
      totalInputTokens += r.inputTokens;
      totalOutputTokens += r.outputTokens;
      totalEstimatedCostUsd += r.estimatedCostUsd;
      addToBucket(byModel, r.model, r);
      addToBucket(byActor, r.actorId, r);
      addToBucket(byCollection, r.collection, r);
    }

    return {
      totalRequests: all.length,
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(8)),
      byModel,
      byActor,
      byCollection,
      logPath: this.logPath,
    };
  }

  toCsv(): string {
    const header =
      "timestamp,model,operation,actorId,collection,inputTokens,outputTokens,totalTokens,estimatedCostUsd,estimated";
    const rows = this.readRecords().map((r) =>
      [
        r.timestamp,
        csvEscape(r.model),
        r.operation,
        csvEscape(r.actorId),
        csvEscape(r.collection),
        r.inputTokens,
        r.outputTokens,
        r.totalTokens,
        r.estimatedCostUsd,
        r.estimated,
      ].join(","),
    );
    return [header, ...rows].join("\n");
  }
}

function addToBucket(map: Record<string, CostBucket>, key: string, r: TokenUsageRecord): void {
  const bucket = map[key] ?? {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  };
  bucket.requests += 1;
  bucket.inputTokens += r.inputTokens;
  bucket.outputTokens += r.outputTokens;
  bucket.totalTokens += r.totalTokens;
  bucket.estimatedCostUsd = Number((bucket.estimatedCostUsd + r.estimatedCostUsd).toFixed(8));
  map[key] = bucket;
}

function csvEscape(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function loadPricingFromEnv(): Record<string, ModelPricing> {
  const raw = process.env.AI_FRAMEWORK_MODEL_PRICING_JSON;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, ModelPricing>;
  } catch {
    return {};
  }
}
