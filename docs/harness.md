# Model & MCP Harness

`AgentHarness` connects **any model provider** to:
1. One or more `RagEngine` instances (automatically wired as `rag_query` and `code_graph_explore` tools, plus optional `autoRetrieve` context injection)
2. Arbitrary local TypeScript tools (`ToolDefinition`)
3. External MCP servers over **stdio** or **Streamable HTTP** (`McpClientManager`)

## Supported Model Providers

- `OpenAICompatibleModel` — Works with OpenAI, Azure OpenAI, vLLM, Groq, xAI, and Ollama's `/v1` endpoint.
- `OllamaModel` — Native local `/api/chat` for on-device models.
- `MockModel` — Deterministic offline model with tool-calling support for tests and CI.
- Custom providers — Implement the two-member `ModelProvider` interface (`name`, `isRemote`, `chat()`).

## Example

```ts
import { AgentHarness, LocalVectorBackend, OllamaModel, RagEngine } from "@garr-tt/ai-framework";

const rag = new RagEngine({ backend: new LocalVectorBackend({ dbPath: "./.ai-framework/vectors.sqlite" }) });
await rag.ingestPath("./docs");

const harness = new AgentHarness({
  model: new OllamaModel({ model: "llama3.2" }),
  rag,
  mcpServers: [
    { name: "spannercg", transport: "stdio", command: "npx", args: ["-y", "@google-cloud/spannercg", "serve", "--mcp"] },
  ],
});

const result = await harness.run("How does our authentication flow work?");
console.log(result.answer);
console.log(result.citations);
await harness.close();
```
