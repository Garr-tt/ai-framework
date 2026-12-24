import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalVectorBackend, RagEngine } from "../../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataPath = path.join(__dirname, "data/classic-recipes.md");

export async function runRecipesExample(query = "How long do baking powder biscuits bake and at what temperature?") {
  const engine = new RagEngine({
    backend: new LocalVectorBackend({ dbPath: ":memory:" }),
    collection: "culinary-recipes",
    dataControl: { allowRemoteEgress: false },
  });
  const summary = await engine.ingestPath(dataPath);
  const results = await engine.query({ text: query, topK: 3 });
  await engine.close();
  return { summary, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const q = process.argv.slice(2).join(" ") || undefined;
  const out = await runRecipesExample(q);
  console.log("=== Classic Culinary Recipe Assistant (Public Domain) ===");
  for (const r of out.results) {
    console.log(`[${r.score.toFixed(3)}] ${r.metadata.section ?? r.source}: ${r.content.slice(0, 180)}...`);
  }
}
