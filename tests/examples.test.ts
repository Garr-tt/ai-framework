import { describe, expect, it } from "vitest";
import { runCodebaseExample } from "../examples/codebase-intelligence/run.js";
import { runRecipesExample } from "../examples/culinary-recipes/run.js";
import { runDevopsExample } from "../examples/devops-runbooks/run.js";
import { runLegalExample } from "../examples/legal-constitution/run.js";
import { runResearchExample } from "../examples/research-papers/run.js";
import { runSupportExample } from "../examples/product-support-faq/run.js";

describe("Real-world offline examples (local SQLite, openly licensed data)", () => {
  it("codebase-intelligence indexes AI Framework src/ into local-code-graph", async () => {
    const out = await runCodebaseExample();
    expect(out.summary.documents).toBeGreaterThanOrEqual(10);
    expect(out.exploration.matchedSymbols.length).toBeGreaterThan(0);
    expect(out.exploration.chunks.length).toBeGreaterThan(0);
  });

  it("legal-constitution retrieves Fourth Amendment warrant requirements", async () => {
    const out = await runLegalExample();
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results[0].content).toContain("probable cause");
  });

  it("product-support-faq retrieves webhook signature & HTTP 429 guidance", async () => {
    const out = await runSupportExample();
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results.some((r) => r.content.includes("HMAC-SHA256") || r.content.includes("429"))).toBe(true);
  });

  it("research-papers retrieves ReAct paper for reasoning + tool actions", async () => {
    const out = await runResearchExample();
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results[0].content).toContain("ReAct");
  });

  it("devops-runbooks runs AgentHarness and retrieves CrashLoopBackOff exit 137", async () => {
    const out = await runDevopsExample();
    expect(out.runResult.citations.length).toBeGreaterThan(0);
    expect(out.runResult.answer).toContain("OOMKilled");
  });

  it("culinary-recipes retrieves baking powder biscuit temperature and time", async () => {
    const out = await runRecipesExample();
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results[0].content).toContain("425 F");
  });
});
