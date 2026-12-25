import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  assertEgressAllowed,
  type ContentKind,
  type DataControlPolicy,
  type Document,
} from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_EXCLUDES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".ai-framework",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target",
]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".sql",
]);

export interface IngestOptions {
  excludeDirs?: string[];
  includeExtensions?: string[];
  maxFileBytes?: number;
  pdfExtractor?: (filePath: string) => Promise<string>;
  dataControl?: DataControlPolicy;
  fetchImpl?: typeof fetch;
}

export function detectContentKind(filePath: string): ContentKind {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".md" || ext === ".mdx") return "markdown";
  if (ext === ".pdf") return "pdf";
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".json") return "json";
  if (CODE_EXTENSIONS.has(ext)) return "code";
  return "text";
}

export async function ingestPath(targetPath: string, options: IngestOptions = {}): Promise<Document[]> {
  const absPath = path.resolve(targetPath);
  const stat = await fs.stat(absPath);
  if (stat.isFile()) {
    const doc = await ingestFile(absPath, path.dirname(absPath), options);
    return doc ? [doc] : [];
  }
  if (stat.isDirectory()) {
    return ingestDirectory(absPath, options);
  }
  return [];
}

export async function ingestDirectory(
  rootDir: string,
  options: IngestOptions = {},
): Promise<Document[]> {
  const excludes = new Set([...DEFAULT_EXCLUDES, ...(options.excludeDirs ?? [])]);
  const includeExts = options.includeExtensions
    ? new Set(options.includeExtensions.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)))
    : null;
  const docs: Document[] = [];
  const visitedDirs = new Set<string>();
  const MAX_DEPTH = 32;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return;
    let realDir: string;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (excludes.has(entry.name) || entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (includeExts && !includeExts.has(path.extname(entry.name).toLowerCase())) {
          continue;
        }
        const doc = await ingestFile(fullPath, rootDir, options);
        if (doc) docs.push(doc);
      }
    }
  }

  await walk(path.resolve(rootDir), 0);
  return docs;
}

export async function ingestFile(
  filePath: string,
  baseDir: string,
  options: IngestOptions = {},
): Promise<Document | null> {
  const maxBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
  const stat = await fs.stat(filePath);
  if (stat.size === 0 || stat.size > maxBytes) return null;

  const kind = detectContentKind(filePath);
  let content: string;

  if (kind === "pdf") {
    content = await extractPdfText(filePath, options.pdfExtractor);
  } else {
    const buf = await fs.readFile(filePath);
    if (looksBinary(buf)) return null;
    content = buf.toString("utf8");
    if (kind === "html") {
      content = stripHtml(content);
    }
  }

  if (!content.trim()) return null;

  const relPath = path.relative(baseDir, filePath).split(path.sep).join("/");
  const contentHash = createHash("sha256").update(content).digest("hex").slice(0, 16);

  return {
    id: makeDocumentId(relPath),
    source: relPath,
    content,
    kind,
    metadata: {
      filePath,
      relativePath: relPath,
      extension: path.extname(filePath).toLowerCase(),
      sizeBytes: stat.size,
      contentHash,
      modifiedAt: stat.mtime.toISOString(),
    },
  };
}

export async function ingestUrl(url: string, options: IngestOptions = {}): Promise<Document> {
  assertEgressAllowed(options.dataControl, url, "web page ingestion");
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(url, {
    headers: { "User-Agent": "ai-framework/0.1" },
  });
  if (res.url && res.url !== url) {
    assertEgressAllowed(options.dataControl, res.url, "web page ingestion redirect");
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }
  const contentType = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  const isHtml = contentType.includes("html") || /<html[\s>]/i.test(raw);
  const titleMatch = isHtml ? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw) : null;
  const content = isHtml ? stripHtml(raw) : raw;

  return {
    id: makeDocumentId(url),
    source: url,
    content,
    kind: isHtml ? "html" : "text",
    metadata: {
      url,
      contentType,
      title: titleMatch ? titleMatch[1].trim() : undefined,
      fetchedAt: new Date().toISOString(),
    },
  };
}

export function createTextDocument(
  source: string,
  content: string,
  kind: ContentKind = "text",
  metadata: Record<string, unknown> = {},
): Document {
  return {
    id: makeDocumentId(source),
    source,
    content,
    kind,
    metadata: {
      ...metadata,
      contentHash: createHash("sha256").update(content).digest("hex").slice(0, 16),
    },
  };
}

async function extractPdfText(
  filePath: string,
  customExtractor?: (filePath: string) => Promise<string>,
): Promise<string> {
  if (customExtractor) return customExtractor(filePath);
  try {
    const { stdout } = await execFileAsync("pdftotext", [filePath, "-"], {
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch {
    // Fallback: best-effort printable ASCII extraction for simple PDFs when pdftotext is absent
    const buf = await fs.readFile(filePath);
    const matches = buf.toString("latin1").match(/\(([^()]{3,})\)/g) ?? [];
    return matches.map((m) => m.slice(1, -1)).join(" ");
  }
}

export function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/?(p|div|br|li|h[1-6]|tr|section|article|header|footer)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function makeDocumentId(source: string): string {
  return createHash("sha256").update(source).digest("hex").slice(0, 16);
}
