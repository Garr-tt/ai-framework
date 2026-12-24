import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalCodeGraphBackend, RagEngine } from "../../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoSrc = path.resolve(__dirname, "../../src");

export async function runCodebaseExample(query = "How does RagEngine interact with StorageBackend and AgentHarness?") {
  const backend = new LocalCodeGraphBackend({ dbPath: ":memory:" });
  const engine = new RagEngine({
    backend,
    collection: "codebase-intelligence",
    dataControl: { allowRemoteEgress: false },
  });

  const summary = await engine.ingestPath(repoSrc, { includeExtensions: [".ts"] });
  const exploration = await backend.explore(query, ["RagEngine", "AgentHarness"], 5);
  const stats = await engine.stats();
  await engine.close();
  return { summary, exploration, stats };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const q = process.argv.slice(2).join(" ") || undefined;
  const out = await runCodebaseExample(q);
  console.log("=== Codebase Intelligence (local-code-graph) ===");
  console.log("Indexed:", out.summary, "Graph stats:", out.stats.details);
  console.log("Matched symbols:", out.exploration.matchedSymbols.slice(0, 8).map((s) => `${s.name} (${s.kind} @ ${s.source}:${s.line})`));
  console.log("Top chunks:", out.exploration.chunks.map((c) => ({ source: c.source, score: Number(c.score.toFixed(3)) })));
}
