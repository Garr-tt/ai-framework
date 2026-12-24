import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentHarness, LocalVectorBackend, MockModel, RagEngine } from "../../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataPath = path.join(__dirname, "data/sre-runbooks.md");

export async function runDevopsExample(query = "How do I triage a Kubernetes CrashLoopBackOff with exit code 137?") {
  const engine = new RagEngine({
    backend: new LocalVectorBackend({ dbPath: ":memory:" }),
    collection: "devops-runbooks",
    dataControl: { allowRemoteEgress: false },
  });
  const summary = await engine.ingestPath(dataPath);
  const harness = new AgentHarness({
    model: new MockModel(),
    rag: engine,
  });
  const runResult = await harness.run(query);
  await harness.close();
  await engine.close();
  return { summary, runResult };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const q = process.argv.slice(2).join(" ") || undefined;
  const out = await runDevopsExample(q);
  console.log("=== DevOps & SRE Runbook Assistant (MIT + AgentHarness) ===");
  console.log("Answer:", out.runResult.answer);
  console.log("Citations:", out.runResult.citations.map((c) => ({ source: c.source, section: c.metadata.section, score: Number(c.score.toFixed(3)) })));
}
