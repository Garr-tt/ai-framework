import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnvBool } from "./access-control.js";

export type AuditEventType =
  | "query"
  | "ingest"
  | "delete"
  | "access.denied"
  | "config.change"
  | "tool.call"
  | "mcp.call"
  | "harness.run";

export interface AuditEvent {
  timestamp: string;
  eventType: AuditEventType;
  actorId: string;
  status: "ok" | "denied" | "error";
  backend?: string;
  collection?: string;
  durationMs?: number;
  details?: Record<string, unknown>;
}

export interface AuditLoggerOptions {
  /** Enable/disable audit logging. Defaults to env AI_FRAMEWORK_AUDIT_ENABLED (true by default). */
  enabled?: boolean;
  /** Local JSONL file path for append-only persistence, or ":memory:" for in-memory only. */
  logPath?: string;
}

export interface AuditSummary {
  totalEvents: number;
  byEventType: Record<string, number>;
  byStatus: Record<string, number>;
  byActor: Record<string, number>;
  recentDenials: AuditEvent[];
  logPath: string;
}

/**
 * Append-only local audit logger (JSON Lines format).
 * Records queries, indexing, deletes, access denials, config changes, and tool/MCP calls.
 */
export class AuditLogger {
  readonly enabled: boolean;
  readonly logPath: string;
  private readonly memoryBuffer: AuditEvent[] = [];

  constructor(options: AuditLoggerOptions = {}) {
    this.enabled =
      options.enabled ??
      parseEnvBool(process.env.AI_FRAMEWORK_AUDIT_ENABLED, true);
    this.logPath =
      options.logPath ??
      process.env.AI_FRAMEWORK_AUDIT_LOG_PATH ??
      "./.ai-framework/audit.jsonl";
  }

  record(event: Omit<AuditEvent, "timestamp"> & { timestamp?: string }): AuditEvent | null {
    if (!this.enabled) return null;
    const full: AuditEvent = {
      timestamp: event.timestamp ?? new Date().toISOString(),
      eventType: event.eventType,
      actorId: event.actorId,
      status: event.status,
      backend: event.backend,
      collection: event.collection,
      durationMs: event.durationMs,
      details: event.details,
    };

    this.memoryBuffer.push(full);
    if (this.logPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(this.logPath)), { recursive: true });
      appendFileSync(this.logPath, JSON.stringify(full) + "\n", "utf8");
    }
    return full;
  }

  readEvents(filter?: {
    eventType?: AuditEventType;
    actorId?: string;
    status?: "ok" | "denied" | "error";
    limit?: number;
  }): AuditEvent[] {
    let events: AuditEvent[];
    if (this.logPath !== ":memory:" && existsSync(this.logPath)) {
      const raw = readFileSync(this.logPath, "utf8");
      events = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as AuditEvent;
          if (parsed && typeof parsed === "object" && typeof parsed.eventType === "string") {
            events.push(parsed);
          }
        } catch {
          // Skip corrupted or truncated JSONL lines cleanly
        }
      }
    } else {
      events = [...this.memoryBuffer];
    }

    if (filter?.eventType) {
      events = events.filter((e) => e.eventType === filter.eventType);
    }
    if (filter?.actorId) {
      events = events.filter((e) => e.actorId === filter.actorId);
    }
    if (filter?.status) {
      events = events.filter((e) => e.status === filter.status);
    }
    if (filter?.limit && filter.limit > 0) {
      events = events.slice(-filter.limit);
    }
    return events;
  }

  summarize(): AuditSummary {
    const events = this.readEvents();
    const byEventType: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    const byActor: Record<string, number> = {};

    for (const e of events) {
      byEventType[e.eventType] = (byEventType[e.eventType] ?? 0) + 1;
      byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
      byActor[e.actorId] = (byActor[e.actorId] ?? 0) + 1;
    }

    return {
      totalEvents: events.length,
      byEventType,
      byStatus,
      byActor,
      recentDenials: events.filter((e) => e.status === "denied").slice(-10),
      logPath: this.logPath,
    };
  }
}
