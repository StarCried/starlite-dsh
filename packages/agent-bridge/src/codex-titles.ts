import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeBubbleText } from "@starcried/starlite-dsh-protocol";

const MAX_TAIL_BYTES = 512 * 1024;

interface CachedIndex {
  path: string;
  mtimeMs: number;
  size: number;
  titles: Map<string, string>;
}

/**
 * Reads only `{ id, thread_name }` from `$CODEX_HOME/session_index.jsonl` with
 * mtime+size memoization and bounded tail reading. Never reads message logs or
 * throws on missing, concurrent, or partially written lines.
 */
export class CodexTitleIndex {
  readonly #codexHome: string | undefined;
  #cache: CachedIndex | undefined;

  constructor(codexHome?: string) {
    this.#codexHome = codexHome;
  }

  async lookup(sessionId: string): Promise<string | undefined> {
    if (!sessionId || sessionId.length > 128) return undefined;
    const indexPath = this.#resolveIndexPath();
    if (!indexPath) return undefined;
    try {
      const info = await stat(indexPath);
      if (!info.isFile() || info.size <= 0) return undefined;
      if (
        this.#cache &&
        this.#cache.path === indexPath &&
        this.#cache.mtimeMs === info.mtimeMs &&
        this.#cache.size === info.size
      ) {
        return this.#cache.titles.get(sessionId);
      }
      const titles = await readBoundedTitles(indexPath, info.size);
      this.#cache = { path: indexPath, mtimeMs: info.mtimeMs, size: info.size, titles };
      return titles.get(sessionId);
    } catch {
      return undefined;
    }
  }

  #resolveIndexPath(): string | undefined {
    const base = this.#codexHome?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    return base ? join(base, "session_index.jsonl") : undefined;
  }
}

async function readBoundedTitles(path: string, size: number): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const readLength = Math.min(size, MAX_TAIL_BYTES);
  const offset = Math.max(0, size - readLength);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(readLength);
    const { bytesRead } = await handle.read(buffer, 0, readLength, offset);
    if (bytesRead <= 0) return titles;
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    // If we sliced into the middle of the file, drop the potentially partial first line.
    if (offset > 0) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline < 0) return titles;
      text = text.slice(firstNewline + 1);
    }
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const row = parsed as Record<string, unknown>;
        if (typeof row.id !== "string" || typeof row.thread_name !== "string") continue;
        const cleanTitle = sanitizeBubbleText(row.thread_name, 80);
        if (row.id && cleanTitle) {
          titles.set(row.id, cleanTitle);
        }
      } catch {
        // Ignore truncated or malformed lines during concurrent appends.
      }
    }
  } finally {
    await handle.close();
  }
  return titles;
}
