/**
 * Lightweight, zero-dependency YAML frontmatter parser and serializer
 * covering the subset used by `workstream/v1` documents:
 *   - top-level scalars (string, number, boolean)
 *   - top-level inline & block string arrays (`repos: [...]`)
 *   - 1-level nested maps (`tracker:`)
 *   - lists of flat maps (`links:`)
 */

export type FrontmatterValue =
  | string
  | number
  | boolean
  | string[]
  | Record<string, string | number | boolean>
  | Array<Record<string, string | number | boolean>>;

export type FrontmatterData = Record<string, FrontmatterValue>;

export interface ParsedFrontmatter {
  data: FrontmatterData;
  body: string;
  hasFrontmatter: boolean;
  rawFrontmatter?: string;
}

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\")
      : inner.replace(/''/g, "'");
  }
  return trimmed;
}

function parseScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return unquote(trimmed);
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote && inner[i - 1] !== "\\") {
        quote = null;
      }
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      const val = unquote(current);
      if (val.length > 0) items.push(val);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = unquote(current);
  if (tail.length > 0) items.push(tail);
  return items;
}

function splitKeyValue(line: string): [string, string] | null {
  const idx = line.indexOf(":");
  if (idx <= 0) return null;
  const key = line.slice(0, idx).trim();
  if (!/^[A-Za-z0-9_-]+$/.test(key)) return null;
  const rest = line.slice(idx + 1).trim();
  return [key, rest];
}

export function parseFrontmatter(content: string): ParsedFrontmatter {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }
  const closeIdx = normalized.indexOf("\n---", 4);
  if (closeIdx === -1) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }
  const afterClose = normalized.slice(closeIdx + 4);
  if (afterClose.length > 0 && !afterClose.startsWith("\n")) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }

  const rawFrontmatter = normalized.slice(4, closeIdx);
  const body = afterClose.startsWith("\n") ? afterClose.slice(1) : afterClose;
  const data: FrontmatterData = {};
  const lines = rawFrontmatter.split("\n");

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    if (/^\s/.test(rawLine)) {
      i++;
      continue;
    }
    const kv = splitKeyValue(trimmed);
    if (!kv) {
      i++;
      continue;
    }
    const [key, value] = kv;
    if (value.startsWith("[") && value.endsWith("]")) {
      data[key] = parseInlineArray(value);
      i++;
      continue;
    }
    if (value.length > 0) {
      data[key] = parseScalar(value);
      i++;
      continue;
    }

    // Block value (indented map or sequence)
    const blockLines: string[] = [];
    i++;
    while (i < lines.length) {
      const nextLine = lines[i]!;
      if (nextLine.trim() === "" || nextLine.trim().startsWith("#")) {
        i++;
        continue;
      }
      if (!/^\s+/.test(nextLine)) break;
      blockLines.push(nextLine);
      i++;
    }

    if (blockLines.length === 0) {
      data[key] = "";
      continue;
    }

    const firstTrimmed = blockLines[0]!.trim();
    if (firstTrimmed.startsWith("- ")) {
      // Sequence of scalars or objects
      const isObjSeq = splitKeyValue(firstTrimmed.slice(2).trim()) !== null;
      if (isObjSeq) {
        const objects: Array<Record<string, string | number | boolean>> = [];
        let currentObj: Record<string, string | number | boolean> | null = null;
        for (const bl of blockLines) {
          const t = bl.trim();
          if (t.startsWith("- ")) {
            currentObj = {};
            objects.push(currentObj);
            const entry = splitKeyValue(t.slice(2).trim());
            if (entry) currentObj[entry[0]] = parseScalar(entry[1]);
          } else if (currentObj) {
            const entry = splitKeyValue(t);
            if (entry) currentObj[entry[0]] = parseScalar(entry[1]);
          }
        }
        data[key] = objects;
      } else {
        const list: string[] = [];
        for (const bl of blockLines) {
          const t = bl.trim();
          if (t.startsWith("- ")) list.push(unquote(t.slice(2)));
        }
        data[key] = list;
      }
    } else {
      // Nested map
      const map: Record<string, string | number | boolean> = {};
      for (const bl of blockLines) {
        const entry = splitKeyValue(bl.trim());
        if (entry) map[entry[0]] = parseScalar(entry[1]);
      }
      data[key] = map;
    }
  }

  return { data, body, hasFrontmatter: true, rawFrontmatter };
}

function formatScalar(value: string | number | boolean): string {
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (
    value === "" ||
    /[:#[\]{}&*!|>'"%@`\n]/.test(value) ||
    value.startsWith(" ") ||
    value.endsWith(" ") ||
    value === "true" ||
    value === "false" ||
    /^-?\d+(?:\.\d+)?$/.test(value)
  ) {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return value;
}

export function serializeFrontmatter(data: FrontmatterData): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else if (typeof value[0] === "string") {
        const items = (value as string[]).map((v) => formatScalar(v));
        lines.push(`${key}: [${items.join(", ")}]`);
      } else {
        lines.push(`${key}:`);
        for (const obj of value as Array<Record<string, string | number | boolean>>) {
          const entries = Object.entries(obj).filter(([, v]) => v !== undefined && v !== "");
          if (entries.length === 0) continue;
          const [firstK, firstV] = entries[0]!;
          lines.push(`  - ${firstK}: ${formatScalar(firstV)}`);
          for (const [k, v] of entries.slice(1)) {
            lines.push(`    ${k}: ${formatScalar(v)}`);
          }
        }
      }
    } else if (typeof value === "object" && value !== null) {
      const entries = Object.entries(value).filter(([, v]) => v !== undefined && v !== "");
      if (entries.length === 0) continue;
      lines.push(`${key}:`);
      for (const [k, v] of entries) {
        lines.push(`  ${k}: ${formatScalar(v)}`);
      }
    } else {
      lines.push(`${key}: ${formatScalar(value)}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

export function upsertFrontmatter(content: string, patch: FrontmatterData): string {
  const parsed = parseFrontmatter(content);
  const merged: FrontmatterData = { ...parsed.data };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    merged[k] = v;
  }
  const fm = serializeFrontmatter(merged);
  const body = parsed.body.startsWith("\n") ? parsed.body : `\n${parsed.body}`;
  return `${fm}${body}`;
}
