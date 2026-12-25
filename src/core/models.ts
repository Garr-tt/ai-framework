import {
  assertEgressAllowed,
  type ChatMessage,
  type DataControlPolicy,
  type ModelProvider,
  type ModelResponse,
  type ToolCall,
  type ToolParameterSchema,
} from "./types.js";

export interface OpenAICompatibleModelOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  dataControl?: DataControlPolicy;
  fetchImpl?: typeof fetch;
}

export class OpenAICompatibleModel implements ModelProvider {
  readonly name: string;
  readonly isRemote: boolean;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly dataControl?: DataControlPolicy;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleModelOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.model = options.model ?? "gpt-4o-mini";
    this.name = `openai-compatible:${this.model}`;
    this.dataControl = options.dataControl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.isRemote = !this.baseUrl.includes("localhost") && !this.baseUrl.includes("127.0.0.1");
  }

  async chat(
    messages: ChatMessage[],
    options?: {
      tools?: Array<{ name: string; description: string; parameters: ToolParameterSchema }>;
      temperature?: number;
      maxTokens?: number;
    },
  ): Promise<ModelResponse> {
    const url = `${this.baseUrl}/chat/completions`;
    assertEgressAllowed(this.dataControl, url, "chat completion");

    const payload: Record<string, unknown> = {
      model: this.model,
      messages: messages.map((m) => {
        if (m.role === "tool") {
          return {
            role: "tool",
            tool_call_id: m.toolCallId,
            content: m.content,
          };
        }
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: "assistant",
            content: m.content || null,
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              },
            })),
          };
        }
        return { role: m.role, content: m.content };
      }),
    };

    if (options?.temperature !== undefined) payload.temperature = options.temperature;
    if (options?.maxTokens !== undefined) payload.max_tokens = options.maxTokens;
    if (options?.tools && options.tools.length > 0) {
      payload.tools = options.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const response = await this.fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Chat completion failed (${response.status}): ${text.slice(0, 300)}`);
    }

    const json = (await response.json()) as {
      choices: Array<{
        message: {
          content: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };

    const msg = json.choices[0]?.message;
    const toolCalls: ToolCall[] | undefined = msg?.tool_calls?.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: safeJsonParse(tc.function.arguments),
    }));

    return {
      content: msg?.content ?? "",
      toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
      usage: json.usage
        ? {
            promptTokens: json.usage.prompt_tokens,
            completionTokens: json.usage.completion_tokens,
            totalTokens: json.usage.total_tokens,
          }
        : undefined,
      raw: json,
    };
  }
}

export interface OllamaModelOptions {
  baseUrl?: string;
  model?: string;
  dataControl?: DataControlPolicy;
  fetchImpl?: typeof fetch;
}

export class OllamaModel implements ModelProvider {
  readonly name: string;
  readonly isRemote: boolean;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly dataControl?: DataControlPolicy;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaModelOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://localhost:11434").replace(/\/$/, "");
    this.model = options.model ?? "llama3.2";
    this.name = `ollama:${this.model}`;
    this.dataControl = options.dataControl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.isRemote = !this.baseUrl.includes("localhost") && !this.baseUrl.includes("127.0.0.1");
  }

  async chat(
    messages: ChatMessage[],
    options?: {
      tools?: Array<{ name: string; description: string; parameters: ToolParameterSchema }>;
      temperature?: number;
    },
  ): Promise<ModelResponse> {
    const url = `${this.baseUrl}/api/chat`;
    assertEgressAllowed(this.dataControl, url, "Ollama chat");

    const payload: Record<string, unknown> = {
      model: this.model,
      stream: false,
      messages: messages.map((m) => {
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: "assistant",
            content: m.content,
            tool_calls: m.toolCalls.map((tc) => ({
              function: { name: tc.name, arguments: tc.arguments },
            })),
          };
        }
        if (m.role === "tool") {
          return {
            role: "tool",
            content: m.content,
            ...(m.name ? { tool_name: m.name } : {}),
          };
        }
        return { role: m.role, content: m.content };
      }),
    };

    if (options?.temperature !== undefined) {
      payload.options = { temperature: options.temperature };
    }
    if (options?.tools && options.tools.length > 0) {
      payload.tools = options.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Ollama chat failed (${response.status}): ${text.slice(0, 300)}`);
    }

    const json = (await response.json()) as {
      message?: {
        content?: string;
        tool_calls?: Array<{
          function: { name: string; arguments: Record<string, unknown> };
        }>;
      };
      prompt_eval_count?: number;
      eval_count?: number;
    };

    const toolCalls: ToolCall[] | undefined = json.message?.tool_calls?.map((tc, idx) => ({
      id: `ollama-tc-${idx}`,
      name: tc.function.name,
      arguments: tc.function.arguments ?? {},
    }));

    const promptTokens = json.prompt_eval_count;
    const completionTokens = json.eval_count;
    return {
      content: json.message?.content ?? "",
      toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
      usage:
        promptTokens !== undefined || completionTokens !== undefined
          ? {
              promptTokens,
              completionTokens,
              totalTokens: (promptTokens ?? 0) + (completionTokens ?? 0),
            }
          : undefined,
      raw: json,
    };
  }
}

export type MockModelResponder = (
  messages: ChatMessage[],
  tools?: Array<{ name: string; description: string; parameters: ToolParameterSchema }>,
) => ModelResponse | Promise<ModelResponse>;

/**
 * Deterministic offline model provider for tests and local verification.
 */
export class MockModel implements ModelProvider {
  readonly name = "mock";
  readonly isRemote = false;
  private readonly responder?: MockModelResponder;

  constructor(responder?: MockModelResponder) {
    this.responder = responder;
  }

  async chat(
    messages: ChatMessage[],
    options?: {
      tools?: Array<{ name: string; description: string; parameters: ToolParameterSchema }>;
    },
  ): Promise<ModelResponse> {
    if (this.responder) {
      return this.responder(messages, options?.tools);
    }

    const last = messages[messages.length - 1];
    const hasToolResult = messages.some((m) => m.role === "tool");
    const ragTool = options?.tools?.find((t) => t.name === "rag_query");

    if (!hasToolResult && ragTool && last?.role === "user") {
      return {
        content: "",
        toolCalls: [
          {
            id: "mock-call-1",
            name: ragTool.name,
            arguments: { query: last.content, topK: 3 },
          },
        ],
      };
    }

    const toolOutputs = messages
      .filter((m) => m.role === "tool")
      .map((m) => m.content)
      .join("\n");
    const userPrompt = messages.find((m) => m.role === "user")?.content ?? "";

    return {
      content: toolOutputs
        ? `Based on retrieved context for "${userPrompt}": ${toolOutputs.slice(0, 400)}`
        : `Mock response to: ${userPrompt}`,
    };
  }
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : { value: parsed };
  } catch {
    return {};
  }
}
