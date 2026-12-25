import { AsyncLocalStorage } from "node:async_hooks";
import { LocalCodeGraphBackend } from "../backends/local-code-graph.js";
import type { RagEngine } from "../core/rag-engine.js";
import type {
  ChatMessage,
  ModelProvider,
  QueryResult,
  ToolDefinition,
} from "../core/types.js";
import type { AccessControlManager, UserPrincipal } from "../governance/access-control.js";
import type { AuditLogger } from "../governance/audit-log.js";
import { estimateTokens, type CostMeter } from "../governance/cost-meter.js";
import { McpClientManager, type McpServerConfig } from "./mcp-client-manager.js";

export interface AgentHarnessOptions {
  /** Any provider-agnostic model (OpenAI-compatible, Ollama, MockModel, etc.). */
  model: ModelProvider;
  /** Optional primary RAG engine automatically wired as retrieval tools. */
  rag?: RagEngine;
  /** Optional named RAG engines for multi-index deployments. */
  ragSystems?: Record<string, RagEngine>;
  /** Additional local tools available to the model. */
  tools?: ToolDefinition[];
  /** Optional external MCP server configurations to connect. */
  mcpServers?: McpServerConfig[];
  /** Custom system prompt prepended to conversations. */
  systemPrompt?: string;
  /** Automatically retrieve and inject RAG context before calling the model. Default: false. */
  autoRetrieve?: boolean;
  /** Number of chunks to retrieve when autoRetrieve is true. Default: 4. */
  autoRetrieveTopK?: number;
  /** Maximum tool-calling iterations per run. Default: 6. */
  maxIterations?: number;
  /** Optional governance hooks. */
  accessControl?: AccessControlManager;
  auditLogger?: AuditLogger;
  costMeter?: CostMeter;
  collection?: string;
}

export interface HarnessTraceStep {
  iteration: number;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolResultPreview?: string;
  error?: string;
}

export interface HarnessRunResult {
  answer: string;
  citations: QueryResult[];
  messages: ChatMessage[];
  trace: HarnessTraceStep[];
  iterations: number;
}

/**
 * Model-agnostic agent harness that connects any LLM to one or more RAG systems,
 * local tools, and external MCP servers in a bounded tool-calling loop,
 * with optional access control, auditing, and token cost metering.
 */
export class AgentHarness {
  private readonly model: ModelProvider;
  private readonly ragSystems = new Map<string, RagEngine>();
  private readonly localTools = new Map<string, ToolDefinition>();
  private readonly mcpManager: McpClientManager;
  private readonly mcpConfigs: McpServerConfig[];
  private readonly systemPrompt: string;
  private readonly autoRetrieve: boolean;
  private readonly autoRetrieveTopK: number;
  private readonly maxIterations: number;
  private readonly accessControl?: AccessControlManager;
  private readonly auditLogger?: AuditLogger;
  private readonly costMeter?: CostMeter;
  private readonly collection: string;
  private mcpInitialized = false;
  private readonly runPrincipal = new AsyncLocalStorage<UserPrincipal | undefined>();

  constructor(options: AgentHarnessOptions) {
    this.model = options.model;
    this.mcpConfigs = options.mcpServers ?? [];
    this.mcpManager = new McpClientManager({
      dataControl: options.rag?.dataControl,
    });
    this.systemPrompt =
      options.systemPrompt ??
      "You are an AI assistant backed by AI Framework. Use retrieval and connected tools to ground your answers with accurate citations.";
    this.autoRetrieve = options.autoRetrieve ?? false;
    this.autoRetrieveTopK = options.autoRetrieveTopK ?? 4;
    this.maxIterations = options.maxIterations ?? 6;
    this.accessControl = options.accessControl ?? options.rag?.accessControl;
    this.auditLogger = options.auditLogger ?? options.rag?.auditLogger;
    this.costMeter = options.costMeter ?? options.rag?.costMeter;
    this.collection = options.collection ?? options.rag?.collection ?? "default";

    if (options.rag) {
      this.registerRagSystem("default", options.rag);
    }
    if (options.ragSystems) {
      for (const [name, engine] of Object.entries(options.ragSystems)) {
        this.registerRagSystem(name, engine);
      }
    }
    for (const tool of options.tools ?? []) {
      this.registerTool(tool);
    }
  }

  registerTool(tool: ToolDefinition): void {
    this.localTools.set(tool.name, tool);
  }

  registerRagSystem(name: string, engine: RagEngine): void {
    this.ragSystems.set(name, engine);
    const toolName = name === "default" ? "rag_query" : `rag_query_${name}`;
    this.registerTool({
      name: toolName,
      description: `Search the "${name}" RAG knowledge base and return relevant chunks with source citations.`,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Natural language search query or keywords" },
          topK: { type: "number", description: "Maximum number of results to return (default 5)" },
        },
        required: ["query"],
      },
      execute: async (args) => {
        const query = String(args.query ?? "");
        const topK = typeof args.topK === "number" ? args.topK : 5;
        return engine.query({ text: query, topK }, { principal: this.runPrincipal.getStore() });
      },
    });

    if (engine.backend instanceof LocalCodeGraphBackend) {
      const graphBackend = engine.backend;
      const graphToolName = name === "default" ? "code_graph_explore" : `code_graph_explore_${name}`;
      this.registerTool({
        name: graphToolName,
        description: `Explore symbols, call paths, and dependents in the "${name}" local code graph.`,
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Question about code structure or behavior" },
            symbols: {
              type: "array",
              items: { type: "string" },
              description: "Optional symbol names to focus on",
            },
            topK: { type: "number", description: "Maximum code chunks to return" },
          },
          required: ["query"],
        },
        execute: async (args) => {
          if (engine.accessControl?.enabled) {
            engine.accessControl.authorize(this.runPrincipal.getStore(), {
              action: "read",
              collection: engine.collection,
              backend: engine.backend.id,
              resource: "harness:code_graph_explore",
            });
          }
          await engine.initialize();
          return graphBackend.explore(
            String(args.query ?? ""),
            Array.isArray(args.symbols) ? args.symbols.map(String) : undefined,
            typeof args.topK === "number" ? args.topK : 5,
          );
        },
      });
    }
  }

  async initializeMcp(): Promise<void> {
    if (this.mcpInitialized) return;
    for (const cfg of this.mcpConfigs) {
      await this.mcpManager.connect(cfg);
    }
    this.mcpInitialized = true;
  }

  getAllTools(): ToolDefinition[] {
    return [...this.localTools.values(), ...this.mcpManager.getTools()];
  }

  async run(
    userPrompt: string,
    options?: { principal?: UserPrincipal; apiKey?: string },
  ): Promise<HarnessRunResult> {
    const start = Date.now();
    const actor = this.accessControl
      ? this.accessControl.authorize(
          options?.principal ??
            (options?.apiKey ? this.accessControl.authenticate({ apiKey: options.apiKey }) : undefined),
          { action: "read", collection: this.collection },
        )
      : options?.principal;

    return this.runPrincipal.run(actor, async () => {
    await this.initializeMcp();

    const citations: QueryResult[] = [];
    const trace: HarnessTraceStep[] = [];
    const messages: ChatMessage[] = [{ role: "system", content: this.systemPrompt }];

    if (this.autoRetrieve && this.ragSystems.size > 0) {
      const primary = this.ragSystems.get("default") ?? this.ragSystems.values().next().value!;
      const { context, results } = await primary.buildContext(
        { text: userPrompt, topK: this.autoRetrieveTopK },
        { ctx: { principal: actor } },
      );
      citations.push(...results);
      if (context) {
        messages.push({
          role: "system",
          content: `Retrieved context:\n\n${context}`,
        });
      }
    }

    messages.push({ role: "user", content: userPrompt });

    const allTools = this.getAllTools();
    const toolMap = new Map(allTools.map((t) => [t.name, t]));
    const toolDescriptors = allTools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    let iterations = 0;
    let finalAnswer = "";

    while (iterations < this.maxIterations) {
      iterations++;
      const response = await this.model.chat(messages, {
        tools: toolDescriptors.length > 0 ? toolDescriptors : undefined,
      });

      if (this.costMeter) {
        const promptText = messages.map((m) => m.content).join("\n");
        const inputTokens = response.usage?.promptTokens ?? estimateTokens(promptText);
        const outputTokens =
          response.usage?.completionTokens ??
          estimateTokens(response.content + JSON.stringify(response.toolCalls ?? ""));
        this.costMeter.record({
          model: this.model.name,
          operation: "chat",
          actorId: actor?.id ?? "local-user",
          collection: this.collection,
          inputTokens,
          outputTokens,
          estimated: !response.usage?.promptTokens,
        });
      }

      messages.push({
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls,
      });

      if (!response.toolCalls || response.toolCalls.length === 0) {
        finalAnswer = response.content;
        break;
      }

      for (const call of response.toolCalls) {
        const toolStart = Date.now();
        const tool = toolMap.get(call.name);
        if (!tool) {
          const errMsg = `Unknown tool: ${call.name}`;
          trace.push({ iteration: iterations, toolName: call.name, error: errMsg });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify({ error: errMsg }),
          });
          continue;
        }

        try {
          const result = await tool.execute(call.arguments);
          if (Array.isArray(result)) {
            for (const item of result) {
              if (isQueryResult(item)) citations.push(item);
            }
          }
          const serialized =
            typeof result === "string" ? result : JSON.stringify(result, null, 2);
          trace.push({
            iteration: iterations,
            toolName: call.name,
            toolArgs: call.arguments,
            toolResultPreview: serialized.slice(0, 240),
          });
          this.auditLogger?.record({
            eventType: "tool.call",
            actorId: actor?.id ?? "local-user",
            collection: this.collection,
            status: "ok",
            durationMs: Date.now() - toolStart,
            details: { tool: call.name },
          });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: serialized,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          trace.push({
            iteration: iterations,
            toolName: call.name,
            toolArgs: call.arguments,
            error: message,
          });
          this.auditLogger?.record({
            eventType: "tool.call",
            actorId: actor?.id ?? "local-user",
            collection: this.collection,
            status: "error",
            durationMs: Date.now() - toolStart,
            details: { tool: call.name, error: message },
          });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify({ error: message }),
          });
        }
      }
    }

    this.auditLogger?.record({
      eventType: "harness.run",
      actorId: actor?.id ?? "local-user",
      collection: this.collection,
      status: "ok",
      durationMs: Date.now() - start,
      details: { model: this.model.name, iterations, citationCount: citations.length },
    });

    return {
      answer: finalAnswer,
      citations: deduplicateCitations(citations),
      messages,
      trace,
      iterations,
    };
    });
  }

  async close(): Promise<void> {
    await this.mcpManager.closeAll();
    this.mcpInitialized = false;
  }
}

function isQueryResult(val: unknown): val is QueryResult {
  return (
    typeof val === "object" &&
    val !== null &&
    "id" in val &&
    "source" in val &&
    "content" in val &&
    "score" in val
  );
}

function deduplicateCitations(list: QueryResult[]): QueryResult[] {
  const seen = new Set<string>();
  const out: QueryResult[] = [];
  for (const item of list) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}
