# MCP Server Builder

`McpServerBuilder` wraps `@modelcontextprotocol/sdk` with a fluent, strongly-typed API designed for low-latency, token-efficient MCP servers.

## Built-In Optimizations

- **Lazy Backend Initialization**: Registration happens synchronously without opening databases, keeping `initialize` and `tools/list` handshakes fast.
- **LRU + TTL Response Caching**: Read-only idempotent tools automatically cache identical queries with configurable TTL and max entries; write tools invalidate relevant cache prefixes.
- **In-Flight Request Coalescing**: Concurrent identical calls share one underlying execution instead of duplicating database or embedding work.
- **Adaptive Output Budgeting**: Large tool outputs are capped to a configurable character budget with a continuation hint so agent context windows stay clean.
- **Structured Error Classification**: Empty retrieval results return recoverable guidance (`isError` unset), reserving `isError: true` for genuine failures and access denials.
- **Dual Transports**: Run over `stdio` (`startStdio()`) or Streamable HTTP (`startHttp({ port })`).
- **Tool Annotations**: Full support for `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`.

## Turning Any RAG Engine into an MCP Server

```ts
import { createRagMcpServer, createRagSystem } from "@garr-tt/ai-framework";

const engine = createRagSystem({ backend: { type: "local-vector" } });
const mcp = createRagMcpServer(engine, { maxOutputChars: 12000, cacheTtlMs: 30000 });
await mcp.startStdio();
```
