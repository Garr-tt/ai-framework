import { describe, expect, it } from "vitest";
import {
  AccessControlManager,
  AccessDeniedError,
  AgentHarness,
  AuditLogger,
  CostMeter,
  LocalVectorBackend,
  MockModel,
  RagEngine,
  SystemReporter,
} from "../src/index.js";

describe("Governance: Access Control, Auditing, Cost Metering & Reporting", () => {
  it("allows all operations when access control is disabled by default", async () => {
    const ac = new AccessControlManager({ enabled: false });
    expect(ac.enabled).toBe(false);
    const actor = ac.authorize(undefined, { action: "admin", collection: "any" });
    expect(actor.id).toBe("local-user");
  });

  it("enforces RBAC roles, API keys, collection/backend scoping, and logs denials", async () => {
    const auditLogger = new AuditLogger({ enabled: true, logPath: ":memory:" });
    const costMeter = new CostMeter({
      enabled: true,
      logPath: ":memory:",
      pricing: {
        mock: { inputPerMillion: 1.0, outputPerMillion: 2.0 },
      },
    });
    const accessControl = new AccessControlManager({
      enabled: true,
      auditLogger,
      users: [
        {
          id: "alice-reader",
          roles: ["reader"],
          apiKey: "key-alice",
          allowedCollections: ["support"],
          allowedBackends: ["local-vector"],
        },
        {
          id: "bob-writer",
          roles: ["writer"],
          apiKey: "key-bob",
          allowedCollections: ["support"],
        },
      ],
    });

    const engine = new RagEngine({
      backend: new LocalVectorBackend({ dbPath: ":memory:" }),
      collection: "support",
      accessControl,
      auditLogger,
      costMeter,
    });

    // Reader cannot write
    await expect(
      engine.ingestText("faq.md", "Reset password in settings.", "markdown", {}, { apiKey: "key-alice" }),
    ).rejects.toThrow(AccessDeniedError);

    // Writer can ingest
    await engine.ingestText("faq.md", "Reset password in settings.", "markdown", {}, { apiKey: "key-bob" });

    // Reader can query
    const results = await engine.query("reset password", { apiKey: "key-alice" });
    expect(results).toHaveLength(1);

    // Harness runs with reader API key and meters tokens/costs
    const harness = new AgentHarness({
      model: new MockModel(),
      rag: engine,
      accessControl,
      auditLogger,
      costMeter,
      collection: "support",
    });
    const run = await harness.run("How do I reset my password?", { apiKey: "key-alice" });
    expect(run.answer).toContain("Reset password");

    // Check audit summary
    const auditSummary = auditLogger.summarize();
    expect(auditSummary.byStatus.denied).toBeGreaterThanOrEqual(1);
    expect(auditSummary.byEventType.ingest).toBe(1);
    expect(auditSummary.byEventType.query).toBeGreaterThanOrEqual(1);
    expect(auditSummary.byEventType["harness.run"]).toBe(1);

    // Check cost report JSON and CSV
    const costReport = costMeter.getReport();
    expect(costReport.totalTokens).toBeGreaterThan(0);
    expect(costReport.totalEstimatedCostUsd).toBeGreaterThan(0);
    expect(costReport.byCollection.support).toBeDefined();
    expect(costMeter.toCsv()).toContain("timestamp,model,operation");

    // Unified SystemReporter
    const reporter = new SystemReporter({ engine, auditLogger, costMeter });
    const md = await reporter.toMarkdown({ apiKey: "key-alice" });
    expect(md).toContain("# AI Framework System Report");
    expect(md).toContain("## Token & Cost Usage");
    expect(md).toContain("## Audit Summary");

    await harness.close();
    await engine.close();
  });
});
