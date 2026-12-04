import fs from "fs";
import path from "path";

/**
 * Unescape pbtxt double-quoted string literals including UTF-8 octal byte escapes (\346\266\246 etc.).
 */
export function unescapePbtxtString(raw = "") {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      const code = raw.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else {
        // Multi-byte UTF-16 code unit / surrogate pair: flush via Buffer
        let sliceEnd = i + 1;
        while (sliceEnd < raw.length && raw[sliceEnd] !== "\\" && raw.charCodeAt(sliceEnd) >= 0x80) {
          sliceEnd++;
        }
        const utf8 = Buffer.from(raw.slice(i, sliceEnd), "utf8");
        for (const b of utf8) bytes.push(b);
        i = sliceEnd - 1;
      }
      continue;
    }

    const next = raw[++i];
    if (next >= "0" && next <= "7") {
      let oct = next;
      if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      bytes.push(parseInt(oct, 8) & 0xff);
    } else if (next === "n") {
      bytes.push(10);
    } else if (next === "r") {
      bytes.push(13);
    } else if (next === "t") {
      bytes.push(9);
    } else if (next === "\\" || next === '"' || next === "'") {
      bytes.push(next.charCodeAt(0));
    } else {
      const utf8 = Buffer.from(next, "utf8");
      for (const b of utf8) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

export function parsePbtxt(text = "") {
  const viewMatch = text.match(/last_user_view_time:\s*\{\s*seconds:\s*(\d+)(?:\s+nanos:\s*(\d+))?\s*\}/);
  const lastUserViewMs = viewMatch
    ? Number(viewMatch[1]) * 1000 + Math.floor(Number(viewMatch[2] || 0) / 1e6)
    : 0;

  const titleMatch = text.match(/title:\s*"((?:\\.|[^"\\])*)"/);
  const title = titleMatch ? unescapePbtxtString(titleMatch[1]).trim() : "";

  const archived = /\barchived:\s*true\b/.test(text);
  return { title, lastUserViewMs, archived };
}

/**
 * Cached read-only reader for Antigravity per-conversation annotations (`annotations/<id>.pbtxt`).
 */
export class AnnotationStore {
  constructor() {
    this.cache = new Map();
  }

  get(annotationsDir, sessionId) {
    if (!annotationsDir || !sessionId) return null;
    const filePath = path.join(annotationsDir, `${sessionId}.pbtxt`);
    try {
      const stat = fs.statSync(filePath);
      const cached = this.cache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.data;
      }
      const text = fs.readFileSync(filePath, "utf8");
      const data = parsePbtxt(text);
      this.cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
      return data;
    } catch {
      this.cache.delete(filePath);
      return null;
    }
  }
}
