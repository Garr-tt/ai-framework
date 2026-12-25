#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";
import { createRagSystem, defaultBackendRegistry } from "../backends/registry.js";
import { loadEnvFile } from "../core/env.js";
import { MockModel, OllamaModel, OpenAICompatibleModel } from "../core/models.js";

loadEnvFile();
import { RagEngine } from "../core/rag-engine.js";
import type { ModelProvider, RagConfig } from "../core/types.js";
import { AccessControlManager, parseEnvBool } from "../governance/access-control.js";
import { AuditLogger } from "../governance/audit-log.js";
import { CostMeter } from "../governance/cost-meter.js";
import { SystemReporter } from "../governance/reporting.js";
import { AgentHarness } from "../harness/agent-harness.js";
import { createRagMcpServer } from "../mcp/rag-mcp-server.js";

const DEFAULT_CONFIG_FILE = process.env.AI_FRAMEWORK_CONFIG ?? "ai-framework.config.json";

function buildDefaultConfig(): RagConfig {
  const backendType = process.env.AI_FRAMEWORK_BACKEND ?? "local-vector";
  const embedderType = (process.env.AI_FRAMEWORK_EMBEDDER ?? "local-hash") as
    | "local-hash"
    | "openai-compatible"
    | "ollama";
  const allowEgress = parseEnvBool(process.env.AI_FRAMEWORK_ALLOW_REMOTE_EGRESS, false);
  const allowLoopback = parseEnvBool(process.env.AI_FRAMEWORK_ALLOW_LOOPBACK, true);

  return {
    backend: {
      type: backendType,
      options:
        backendType === "local-code-graph"
          ? { dbPath: process.env.AI_FRAMEWORK_LOCAL_CODE_GRAPH_DB ?? "./.ai-framework/code-graph.sqlite" }
          : { dbPath: process.env.AI_FRAMEWORK_LOCAL_VECTOR_DB ?? "./.ai-framework/vectors.sqlite" },
    },
    embedder: {
      type: embedderType,
      options: embedderType === "local-hash" ? { dimensions: 256 } : {},
    },
    chunking: {
      maxChunkSize: Number(process.env.AI_FRAMEWORK_CHUNK_SIZE ?? 1000),
      chunkOverlap: Number(process.env.AI_FRAMEWORK_CHUNK_OVERLAP ?? 150),
    },
    dataControl: {
      allowRemoteEgress: allowEgress,
      allowLoopback,
    },
  };
}

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function loadConfig(configPath?: string, backendOverride?: string): Promise<RagConfig> {
  const file = path.resolve(configPath ?? DEFAULT_CONFIG_FILE);
  let config: RagConfig = buildDefaultConfig();
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<RagConfig>;
    if (!parsed || typeof parsed !== "object" || !parsed.backend || typeof parsed.backend.type !== "string") {
      throw new Error(`Invalid config file "${file}": missing "backend.type".`);
    }
    config = parsed as RagConfig;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new Error(`Failed to load config "${file}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (backendOverride) {
    config = {
      ...config,
      backend: { type: backendOverride, options: config.backend.options },
    };
  }
  return config;
}

function buildModel(flags: Record<string, string | boolean>, config: RagConfig): ModelProvider {
  const provider = String(flags.model ?? process.env.AI_FRAMEWORK_MODEL_PROVIDER ?? "mock");
  const modelName =
    typeof flags["model-name"] === "string"
      ? flags["model-name"]
      : process.env.AI_FRAMEWORK_MODEL_NAME;
  if (provider === "openai") {
    return new OpenAICompatibleModel({ model: modelName, dataControl: config.dataControl });
  }
  if (provider === "ollama") {
    return new OllamaModel({ model: modelName, dataControl: config.dataControl });
  }
  return new MockModel();
}

function printHelp(): void {
  console.log(`AI Framework CLI — Interconnected RAG, Model Harness, MCP Builder & Governance

Usage:
  ai-framework init [--config <path>] [--backend <type>]
  ai-framework ingest <path-or-url> [--config <path>] [--backend <type>] [--api-key <key>]
  ai-framework query <question> [--top-k <n>] [--config <path>] [--backend <type>] [--api-key <key>]
  ai-framework ask <question> [--model mock|ollama|openai] [--config <path>] [--api-key <key>]
  ai-framework stats [--config <path>] [--backend <type>] [--api-key <key>]
  ai-framework report [--format json|markdown] [--config <path>] [--api-key <key>]
  ai-framework costs [--format json|csv] [--api-key <key>]
  ai-framework audit [--limit <n>] [--api-key <key>]
  ai-framework mcp [--transport stdio|http] [--port <n>] [--read-only] [--config <path>]
  ai-framework backends
`);
}

async function main(): Promise<void> {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const command = positional[0];
  const configPath = typeof flags.config === "string" ? flags.config : undefined;
  const backendOverride = typeof flags.backend === "string" ? flags.backend : undefined;
  const apiKey = typeof flags["api-key"] === "string" ? flags["api-key"] : process.env.AI_FRAMEWORK_API_KEY;

  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  if (command === "backends") {
    console.log("Registered storage backends:");
    for (const id of defaultBackendRegistry.list()) {
      console.log(`  - ${id}`);
    }
    return;
  }

  const auditLogger = new AuditLogger();
  const costMeter = new CostMeter();
  const accessControl = new AccessControlManager({ auditLogger });

  if (command === "init") {
    const outPath = path.resolve(configPath ?? DEFAULT_CONFIG_FILE);
    const cfg = buildDefaultConfig();
    if (backendOverride) {
      cfg.backend.type = backendOverride;
      if (backendOverride === "local-code-graph") {
        cfg.backend.options = { dbPath: "./.ai-framework/code-graph.sqlite" };
      }
    }
    await fs.writeFile(outPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    auditLogger.record({
      eventType: "config.change",
      actorId: "local-user",
      status: "ok",
      details: { action: "init", path: outPath, backend: cfg.backend.type },
    });
    console.log(`Created ${outPath}`);
    return;
  }

  if (command === "costs") {
    accessControl.authorize(
      accessControl.enabled ? accessControl.authenticate({ apiKey }) : undefined,
      { action: "read", resource: "cli:costs" },
    );
    const format = String(flags.format ?? "json");
    if (format === "csv") {
      console.log(costMeter.toCsv());
    } else {
      console.log(JSON.stringify(costMeter.getReport(), null, 2));
    }
    return;
  }

  if (command === "audit") {
    accessControl.authorize(
      accessControl.enabled ? accessControl.authenticate({ apiKey }) : undefined,
      { action: "admin", resource: "cli:audit" },
    );
    const limit = typeof flags.limit === "string" ? Number(flags.limit) : 50;
    console.log(JSON.stringify({ summary: auditLogger.summarize(), events: auditLogger.readEvents({ limit }) }, null, 2));
    return;
  }

  const config = await loadConfig(configPath, backendOverride);
  const baseEngine = createRagSystem(config);
  const engine = new RagEngine({
    backend: baseEngine.backend,
    embedder: baseEngine.embedder,
    chunking: baseEngine.chunking,
    dataControl: baseEngine.dataControl,
    accessControl,
    auditLogger,
    costMeter,
  });

  try {
    if (command === "ingest") {
      const target = positional[1];
      if (!target) throw new Error("Usage: ai-framework ingest <path-or-url>");
      const summary = /^https?:\/\//i.test(target)
        ? await engine.ingestUrl(target, {}, { apiKey })
        : await engine.ingestPath(target, {}, { apiKey });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    if (command === "query") {
      const question = positional.slice(1).join(" ").trim();
      if (!question) throw new Error("Usage: ai-framework query <question>");
      const topK = typeof flags["top-k"] === "string" ? Number(flags["top-k"]) : 5;
      const results = await engine.query({ text: question, topK }, { apiKey });
      console.log(JSON.stringify(results, null, 2));
      return;
    }

    if (command === "stats") {
      const stats = await engine.stats({ apiKey });
      console.log(JSON.stringify(stats, null, 2));
      return;
    }

    if (command === "report") {
      accessControl.authorize(
        accessControl.enabled ? accessControl.authenticate({ apiKey }) : undefined,
        { action: "read", resource: "cli:report" },
      );
      const reporter = new SystemReporter({ engine, auditLogger, costMeter });
      const format = String(flags.format ?? "json");
      if (format === "markdown") {
        console.log(await reporter.toMarkdown({ apiKey }));
      } else {
        console.log(JSON.stringify(await reporter.generateReport({ apiKey }), null, 2));
      }
      return;
    }

    if (command === "ask") {
      const question = positional.slice(1).join(" ").trim();
      if (!question) throw new Error("Usage: ai-framework ask <question>");
      const harness = new AgentHarness({
        model: buildModel(flags, config),
        rag: engine,
        autoRetrieve: Boolean(flags["auto-retrieve"]),
        accessControl,
        auditLogger,
        costMeter,
      });
      const result = await harness.run(question, { apiKey });
      console.log(result.answer);
      if (result.citations.length > 0) {
        console.log("\nSources:");
        for (const c of result.citations) {
          console.log(`  - ${c.source} (score: ${c.score.toFixed(3)})`);
        }
      }
      await harness.close();
      return;
    }

    if (command === "mcp") {
      const transport = String(flags.transport ?? process.env.AI_FRAMEWORK_MCP_TRANSPORT ?? "stdio");
      const mcp = createRagMcpServer(engine, {
        allowWrites: !flags["read-only"],
        accessControl,
        auditLogger,
      });
      if (transport === "http") {
        const port =
          typeof flags.port === "string"
            ? Number(flags.port)
            : Number(process.env.AI_FRAMEWORK_MCP_PORT ?? 3333);
        const { url } = await mcp.startHttp({ port });
        console.error(`AI Framework MCP server listening at ${url}`);
        await new Promise(() => {});
      } else {
        await mcp.startStdio();
        return;
      }
    }

    throw new Error(`Unknown command: "${command}". Run "ai-framework help" for usage.`);
  } finally {
    if (command !== "mcp") {
      await engine.close();
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
