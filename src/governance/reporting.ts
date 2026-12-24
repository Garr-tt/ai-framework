import type { OperationContext, RagEngine } from "../core/rag-engine.js";
import type { IndexStats } from "../core/types.js";
import type { McpBuilderMetrics, McpServerBuilder } from "../mcp/builder.js";
import type { AuditLogger, AuditSummary } from "./audit-log.js";
import type { CostMeter, CostReport } from "./cost-meter.js";

export interface SystemReport {
  generatedAt: string;
  index?: IndexStats;
  audit?: AuditSummary;
  costs?: CostReport;
  mcp?: McpBuilderMetrics;
}

export interface SystemReporterOptions {
  engine?: RagEngine;
  auditLogger?: AuditLogger;
  costMeter?: CostMeter;
  mcpServer?: McpServerBuilder;
}

/**
 * Unified system-wide reporter aggregating index statistics, audit summaries,
 * token/cost metering, and MCP server performance metrics.
 */
export class SystemReporter {
  private readonly engine?: RagEngine;
  private readonly auditLogger?: AuditLogger;
  private readonly costMeter?: CostMeter;
  private readonly mcpServer?: McpServerBuilder;

  constructor(options: SystemReporterOptions) {
    this.engine = options.engine;
    this.auditLogger = options.auditLogger;
    this.costMeter = options.costMeter;
    this.mcpServer = options.mcpServer;
  }

  async generateReport(ctx?: OperationContext): Promise<SystemReport> {
    return {
      generatedAt: new Date().toISOString(),
      index: this.engine ? await this.engine.stats(ctx) : undefined,
      audit: this.auditLogger ? this.auditLogger.summarize() : undefined,
      costs: this.costMeter ? this.costMeter.getReport() : undefined,
      mcp: this.mcpServer ? this.mcpServer.getMetrics() : undefined,
    };
  }

  async toMarkdown(ctx?: OperationContext): Promise<string> {
    const r = await this.generateReport(ctx);
    const lines: string[] = ["# AI Framework System Report", ""];

    if (r.index) {
      lines.push("## Index Statistics");
      lines.push(`- Backend: ${r.index.backend}`);
      lines.push(`- Documents: ${r.index.documentCount}`);
      lines.push(`- Chunks: ${r.index.chunkCount}`);
      lines.push(`- Storage: ${r.index.storageLocation}`);
      lines.push("");
    }

    if (r.costs) {
      lines.push("## Token & Cost Usage");
      lines.push(`- Requests: ${r.costs.totalRequests}`);
      lines.push(`- Input tokens: ${r.costs.totalInputTokens}`);
      lines.push(`- Output tokens: ${r.costs.totalOutputTokens}`);
      lines.push(`- Total tokens: ${r.costs.totalTokens}`);
      lines.push(`- Estimated cost (USD): $${r.costs.totalEstimatedCostUsd.toFixed(6)}`);
      lines.push("");
    }

    if (r.audit) {
      lines.push("## Audit Summary");
      lines.push(`- Total events: ${r.audit.totalEvents}`);
      lines.push(`- Denials: ${r.audit.byStatus.denied ?? 0}`);
      lines.push(`- Errors: ${r.audit.byStatus.error ?? 0}`);
      lines.push(`- Log path: ${r.audit.logPath}`);
      lines.push("");
    }

    if (r.mcp) {
      lines.push("## MCP Server Metrics");
      lines.push(`- Total calls: ${r.mcp.totalCalls}`);
      lines.push(`- Cache hits: ${r.mcp.cacheHits}`);
      lines.push(`- Coalesced calls: ${r.mcp.coalescedCalls}`);
      lines.push(`- Errors: ${r.mcp.errors}`);
      lines.push("");
    }

    return lines.join("\n");
  }
}
