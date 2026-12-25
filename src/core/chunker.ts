import { createHash } from "node:crypto";
import type { Chunk, ChunkingOptions, Document } from "./types.js";

const DEFAULT_MAX_CHUNK_SIZE = 1000;
const DEFAULT_CHUNK_OVERLAP = 150;

export function chunkDocument(doc: Document, options: ChunkingOptions = {}): Chunk[] {
  const maxChunkSize = options.maxChunkSize ?? DEFAULT_MAX_CHUNK_SIZE;
  if (!Number.isFinite(maxChunkSize) || maxChunkSize < 1) {
    throw new RangeError(`maxChunkSize must be a positive number, received ${maxChunkSize}`);
  }
  const chunkOverlap = Math.max(
    0,
    Math.min(
      options.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP,
      Math.floor(maxChunkSize / 2),
    ),
  );

  let segments: Array<{ content: string; meta?: Record<string, unknown> }>;

  if (doc.kind === "markdown") {
    segments = chunkMarkdown(doc.content, maxChunkSize, chunkOverlap);
  } else if (doc.kind === "code") {
    segments = chunkCode(doc.content, maxChunkSize, chunkOverlap);
  } else {
    segments = chunkPlainText(doc.content, maxChunkSize, chunkOverlap).map((content) => ({
      content,
    }));
  }

  return segments
    .filter((s) => s.content.trim().length > 0)
    .map((seg, index) => ({
      id: makeChunkId(doc.id, index, seg.content),
      documentId: doc.id,
      source: doc.source,
      content: seg.content,
      kind: doc.kind,
      index,
      metadata: {
        ...doc.metadata,
        ...(seg.meta ?? {}),
        chunkIndex: index,
      },
    }));
}

function chunkMarkdown(
  text: string,
  maxSize: number,
  overlap: number,
): Array<{ content: string; meta?: Record<string, unknown> }> {
  const lines = text.split(/\r?\n/);
  const sections: Array<{ heading: string; body: string[] }> = [];
  let currentHeading = "";
  let currentBody: string[] = [];

  for (const line of lines) {
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      if (currentBody.length > 0) {
        sections.push({ heading: currentHeading, body: currentBody });
      }
      currentHeading = headingMatch[2].trim();
      currentBody = [line];
    } else {
      currentBody.push(line);
    }
  }
  if (currentBody.length > 0) {
    sections.push({ heading: currentHeading, body: currentBody });
  }

  const results: Array<{ content: string; meta?: Record<string, unknown> }> = [];
  for (const sec of sections) {
    const joined = sec.body.join("\n").trim();
    if (!joined) continue;
    if (joined.length <= maxSize) {
      results.push({
        content: joined,
        meta: sec.heading ? { section: sec.heading } : undefined,
      });
    } else {
      for (const piece of chunkPlainText(joined, maxSize, overlap)) {
        results.push({
          content: piece,
          meta: sec.heading ? { section: sec.heading } : undefined,
        });
      }
    }
  }
  return results;
}

const CODE_BOUNDARY_RE =
  /^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const\s+\w+\s*=\s*(?:async\s*)?\(|def\s+\w+|class\s+\w+|func\s+(?:\([^)]+\)\s*)?\w+|pub\s+(?:async\s+)?(?:fn|struct|enum|trait|impl)|(?:public|private|protected)?\s*(?:static\s+)?(?:class|interface|enum)\s+)/;

function chunkCode(
  text: string,
  maxSize: number,
  overlap: number,
): Array<{ content: string; meta?: Record<string, unknown> }> {
  const lines = text.split(/\r?\n/);
  const blocks: Array<{ startLine: number; endLine: number; text: string }> = [];
  let buf: string[] = [];
  let startLine = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isBoundary = CODE_BOUNDARY_RE.test(line.trim());
    const currentLen = buf.reduce((acc, l) => acc + l.length + 1, 0);

    if (buf.length > 0 && ((isBoundary && currentLen >= maxSize * 0.4) || currentLen + line.length > maxSize)) {
      blocks.push({ startLine, endLine: i, text: buf.join("\n") });
      const overlapLines = overlap > 0 ? buf.slice(-Math.min(4, buf.length)) : [];
      buf = [...overlapLines, line];
      startLine = Math.max(1, i + 1 - overlapLines.length);
    } else {
      buf.push(line);
    }
  }

  if (buf.length > 0) {
    blocks.push({ startLine, endLine: lines.length, text: buf.join("\n") });
  }

  return blocks.map((b) => ({
    content: b.text,
    meta: { startLine: b.startLine, endLine: b.endLine },
  }));
}

function chunkPlainText(text: string, maxSize: number, overlap: number): string[] {
  const normalized = text.trim();
  if (normalized.length <= maxSize) return [normalized];

  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(start + maxSize, normalized.length);
    if (end < normalized.length) {
      const breakIdx = Math.max(
        normalized.lastIndexOf("\n\n", end),
        normalized.lastIndexOf("\n", end),
        normalized.lastIndexOf(". ", end),
        normalized.lastIndexOf(" ", end),
      );
      if (breakIdx > start + maxSize * 0.4) {
        end = breakIdx + 1;
      }
    }
    chunks.push(normalized.slice(start, end).trim());
    if (end >= normalized.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

function makeChunkId(documentId: string, index: number, content: string): string {
  const hash = createHash("sha256")
    .update(`${documentId}:${index}:${content}`)
    .digest("hex")
    .slice(0, 16);
  return `${documentId}#${index}-${hash}`;
}
