import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Parses .env file content into key-value pairs.
 * Supports comments (#), empty lines, optional "export " prefixes,
 * single-quoted strings, and double-quoted strings with \n/\r/\t escapes.
 */
export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const cleaned = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = cleaned.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let val = withoutExport.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\t/g, "\t")
          .replace(/\\"/g, '"');
      }
    } else {
      // Strip inline comment preceded by whitespace
      const commentIdx = val.search(/\s+#/);
      if (commentIdx >= 0) {
        val = val.slice(0, commentIdx).trim();
      }
    }

    result[key] = val;
  }
  return result;
}

/**
 * Loads environment variables from a local .env file into process.env.
 * Existing process.env values are preserved unless override is true.
 */
export function loadEnvFile(options?: {
  filePath?: string;
  override?: boolean;
}): { loaded: boolean; keys: string[] } {
  const target = path.resolve(options?.filePath ?? ".env");
  if (!existsSync(target)) {
    return { loaded: false, keys: [] };
  }
  const parsed = parseEnvContent(readFileSync(target, "utf8"));
  const applied: string[] = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (options?.override || process.env[k] === undefined) {
      process.env[k] = v;
      applied.push(k);
    }
  }
  return { loaded: true, keys: applied };
}
