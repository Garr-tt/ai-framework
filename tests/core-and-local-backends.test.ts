import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BackendRegistry,
  DataControlError,
  LocalCodeGraphBackend,
  LocalHashEmbedder,
  LocalVectorBackend,
  OpenAICompatibleEmbedder,
  RagEngine,
  chunkDocument,
  createRagSystem,
  createTextDocument,
  ingestPath,
  ingestUrl,
  stripHtml,
} from "../src/index.js";

describe("Core chunking, ingestion & local backends", () => {
  it("chunks markdown by heading sections and preserves section metadata", () => {
    const doc = createTextDocument(
      "guide.md",
      "# Intro\nWelcome to AI Framework.\n\n## Storage\nUse SQLite locally or cloud backends.",
      "markdown",
    );
    const chunks = chunkDocument(doc, { maxChunkSize: 200, chunkOverlap: 20 });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c) => c.metadata.section === "Storage")).toBe(true);
  });

  it("ingests files from a directory, skips binary files, and enforces dataControl on URLs", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "aifw-ingest-"));
    try {
      writeFileSync(path.join(tmp, "notes.md"), "# Ops\nAlways rotate keys before expiry.");
      writeFileSync(path.join(tmp, "bin.dat"), Buffer.from([0, 1, 2, 0, 255]));

      const docs = await ingestPath(tmp);
      expect(docs).toHaveLength(1);
      expect(docs[0].kind).toBe("markdown");

      await expect(
        ingestUrl("https://example.com/page", {
          dataControl: { allowRemoteEgress: false },
        }),
      ).rejects.toThrow(DataControlError);

      expect(stripHtml("<html><script>bad()</script><body><h1>Hello</h1><p>World</p></body></html>")).toContain("Hello");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs hybrid vector + BM25 search on LocalVectorBackend offline", async () => {
    const backend = new LocalVectorBackend({ dbPath: ":memory:" });
    const engine = new RagEngine({
      backend,
      embedder: new LocalHashEmbedder({ dimensions: 128 }),
    });

    await engine.ingestText(
      "docs/auth.md",
      "# Authentication\nConfigure SAML 2.0 SSO with Okta and rotate certificates every 14 days.",
      "markdown",
      { team: "security" },
    );
    await engine.ingestText(
      "docs/billing.md",
      "# Billing\nInvoices are generated monthly and exported to CSV.",
      "markdown",
      { team: "finance" },
    );

    const results = await engine.query({ text: "How do I configure SAML SSO with Okta?", topK: 2 });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].source).toBe("docs/auth.md");

    const filtered = await engine.query({
      text: "invoices",
      filter: { team: "finance" },
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].source).toBe("docs/billing.md");

    const stats = await engine.stats();
    expect(stats.documentCount).toBe(2);
    expect(stats.dimensions).toBe(128);

    const deleted = await engine.delete({ source: "docs/billing.md" });
    expect(deleted.deleted).toBeGreaterThan(0);
    await engine.close();
  });

  it("indexes symbols, imports, call paths, and dependents in LocalCodeGraphBackend", async () => {
    const backend = new LocalCodeGraphBackend({ dbPath: ":memory:" });
    const engine = new RagEngine({ backend });

    await engine.ingestText(
      "src/service.ts",
      `import { validateToken } from "./auth";
export class AuthService {
  verify(token: string) {
    return validateToken(token);
  }
}
export function handleRequest(token: string) {
  return validateToken(token);
}`,
      "code",
    );
    await engine.ingestText(
      "src/auth.ts",
      `export function validateToken(token: string): boolean {
  return token.startsWith("tok_");
}`,
      "code",
    );

    const exploration = await backend.explore("Who calls validateToken?", ["validateToken"], 5);
    expect(exploration.matchedSymbols.some((s) => s.name === "validateToken")).toBe(true);
    expect(exploration.callPaths.some((p) => p.callee === "validateToken")).toBe(true);
    expect(exploration.dependents.some((d) => d.target === "validateToken")).toBe(true);

    const stats = await engine.stats();
    expect(Number(stats.details?.symbolCount)).toBeGreaterThanOrEqual(4);
    await engine.close();
  });

  it("enforces dataControl.allowRemoteEgress across registry and remote embedders", async () => {
    const registry = new BackendRegistry();
    expect(() =>
      registry.create("azure-ai-search", {}, { allowRemoteEgress: false }),
    ).toThrow(DataControlError);

    const localEngine = createRagSystem({
      backend: { type: "local-vector", options: { dbPath: ":memory:" } },
      dataControl: { allowRemoteEgress: false },
    });
    await localEngine.initialize();
    await localEngine.close();

    const remoteEmbedder = new OpenAICompatibleEmbedder({
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
      dataControl: { allowRemoteEgress: false },
    });
    await expect(remoteEmbedder.embed(["hello"])).rejects.toThrow(DataControlError);
  });
});
