import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import {
  AgentHarness,
  LocalVectorBackend,
  McpServerBuilder,
  MockModel,
  RagEngine,
  applyOutputBudget,
} from "../src/index.js";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

describe("AgentHarness & MCP Server Builder", () => {
  it("AgentHarness executes tool-calling loop with RAG retrieval and custom tools", async () => {
    const engine = new RagEngine({
      backend: new LocalVectorBackend({ dbPath: ":memory:" }),
    });
    await engine.ingestText(
      "policies/sla.md",
      "Severity 1 incidents have a 15-minute response SLA and 99.95% uptime target.",
      "markdown",
    );

    const harness = new AgentHarness({
      model: new MockModel(),
      rag: engine,
      tools: [
        {
          name: "ping",
          description: "Health check tool",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ status: "ok" }),
        },
      ],
    });

    const result = await harness.run("What is our Severity 1 response SLA?");
    expect(result.iterations).toBe(2);
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.citations[0].source).toBe("policies/sla.md");
    expect(result.answer).toContain("15-minute");

    await harness.close();
    await engine.close();
  });

  it("McpServerBuilder applies output budgets and supports tool registration", () => {
    const longText = "a".repeat(500);
    const truncated = applyOutputBudget(longText, 120);
    expect(truncated.length).toBeLessThanOrEqual(120);
    expect(truncated).toContain("Output truncated");

    const builder = new McpServerBuilder({ name: "unit-test-mcp", version: "0.1.0" });
    builder.tool({
      name: "echo",
      description: "Echo input",
      inputSchema: { message: z.string() },
      annotations: { readOnlyHint: true, idempotentHint: true },
      handler: async ({ message }) => ({ text: message }),
    });
    expect(builder.getMetrics().totalCalls).toBe(0);
  });

  it("completes a real MCP stdio client-server handshake against compiled CLI", async () => {
    const cliPath = path.join(repoRoot, "dist/cli/cli.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, "mcp", "--transport", "stdio"],
      env: {
        ...process.env,
        AI_FRAMEWORK_LOCAL_VECTOR_DB: ":memory:",
        AI_FRAMEWORK_AUDIT_LOG_PATH: ":memory:",
        AI_FRAMEWORK_COST_LOG_PATH: ":memory:",
        AI_FRAMEWORK_ACCESS_CONTROL_ENABLED: "false",
      },
    });

    const client = new Client(
      { name: "vitest-mcp-client", version: "0.1.0" },
      { capabilities: {} },
    );

    await client.connect(transport);
    try {
      const tools = await client.listTools();
      const toolNames = tools.tools.map((t) => t.name);
      expect(toolNames).toContain("rag_query");
      expect(toolNames).toContain("rag_ingest_text");
      expect(toolNames).toContain("rag_stats");

      const resources = await client.listResources();
      expect(resources.resources.some((r) => r.uri === "rag://stats")).toBe(true);

      const prompts = await client.listPrompts();
      expect(prompts.prompts.some((p) => p.name === "rag-grounded-answer")).toBe(true);

      const ingestRes = await client.callTool({
        name: "rag_ingest_text",
        arguments: {
          source: "handbook/onboarding.md",
          content: "Forward deployed engineers scaffold customer integrations with AI Framework.",
          kind: "markdown",
        },
      });
      expect(ingestRes.isError).toBeFalsy();

      const queryRes = await client.callTool({
        name: "rag_query",
        arguments: {
          query: "How do forward deployed engineers scaffold integrations?",
          topK: 3,
        },
      });
      expect(queryRes.isError).toBeFalsy();
      const text = (queryRes.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");
      expect(text).toContain("handbook/onboarding.md");

      const statsRes = await client.callTool({ name: "rag_stats", arguments: {} });
      const statsText = (statsRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(JSON.parse(statsText).documentCount).toBe(1);
    } finally {
      await client.close();
    }
  });
});
