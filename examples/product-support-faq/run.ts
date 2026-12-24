import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalVectorBackend, RagEngine } from "../../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataPath = path.join(__dirname, "data/support-faq.md");

export async function runSupportExample(query = "How do I verify webhook signatures and handle HTTP 429 rate limits?") {
  const engine = new RagEngine({
    backend: new LocalVectorBackend({ dbPath: ":memory:" }),
    collection: "product-support-faq",
    dataControl: { allowRemoteEgress: false },
  });
  const summary = await engine.ingestPath(dataPath);
  const results = await engine.query({ text: query, topK: 3 });
  await engine.close();
  return { summary, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const q = process.argv.slice(2).join(" ") || undefined;
  const out = await runSupportExample(q);
  console.log("=== Enterprise Product & Support FAQ (MIT) ===");
  for (const r of out.results) {
    console.log(`[${r.score.toFixed(3)}] ${r.metadata.section ?? r.source}: ${r.content.slice(0, 180)}...`);
  }
}
