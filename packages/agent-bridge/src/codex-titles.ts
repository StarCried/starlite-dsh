import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { sanitizeBubbleText } from "@starcried/starlite-dsh-protocol";

const MAX_TAIL_BYTES = 512 * 1024;
const MAX_ROLLOUT_HEADER_BYTES = 4_096;
const MAX_SESSION_CACHE_ENTRIES = 256;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

interface CachedIndex {
  path: string;
  mtimeMs: number;
  size: number;
  titles: Map<string, string>;
}

interface CachedRolloutSession {
  kind: "user" | "subagent";
  workspaceTitle?: string | undefined;
}

export interface CodexSessionInspection {
  readonly reportable: boolean;
  readonly title?: string | undefined;
}

/**
 * Reads only `{ id, thread_name }` from `$CODEX_HOME/session_index.jsonl` and
 * minimal `session_meta` header fields (never user messages or prompts) from
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` to:
 * 1. Resolve human-readable Codex conversation titles.
 * 2. Ignore hidden ephemeral background Codex threads (e.g. ambient_suggestions,
 *    ambient_suggestion_safety, title generation) and subagent threads that do
 *    not correspond to an active user conversation.
 */
export class CodexTitleIndex {
  readonly #codexHome: string | undefined;
  #cache: CachedIndex | undefined;
  readonly #rolloutCache = new Map<string, CachedRolloutSession>();

  constructor(codexHome?: string) {
    this.#codexHome = codexHome;
  }

  async lookup(sessionId: string): Promise<string | undefined> {
    if (!sessionId || sessionId.length > 128) return undefined;
    const base = this.#resolveCodexHome();
    if (!base) return undefined;
    const titles = await this.#loadTitleMap(join(base, "session_index.jsonl"));
    return titles?.get(sessionId);
  }

  async inspect(sessionId: string): Promise<CodexSessionInspection> {
    if (!sessionId || sessionId.length > 128) return { reportable: false };
    const base = this.#resolveCodexHome();
    if (!base) return { reportable: true };

    // 1. Named persisted user sessions in session_index.jsonl are always reportable.
    const titles = await this.#loadTitleMap(join(base, "session_index.jsonl"));
    const indexedTitle = titles?.get(sessionId);
    if (indexedTitle) {
      return { reportable: true, title: indexedTitle };
    }

    // 2. Non-UUID synthetic IDs (e.g. tests or custom adapters) or environments without
    //    Codex's persisted `sessions/` directory fail open.
    if (!UUID_RE.test(sessionId)) {
      return { reportable: true };
    }
    const sessionsDir = join(base, "sessions");
    const hasSessionsDir = await stat(sessionsDir)
      .then(info => info.isDirectory())
      .catch(() => false);
    if (!hasSessionsDir) {
      return { reportable: true };
    }

    // 3. Reuse confirmed persisted user/subagent classifications without re-reading disk.
    const cached = this.#rolloutCache.get(sessionId);
    if (cached) {
      return cached.kind === "user"
        ? { reportable: true, ...(cached.workspaceTitle ? { title: cached.workspaceTitle } : {}) }
        : { reportable: false };
    }

    // 4. Locate the session's rollout file using its UUIDv7 creation date (±1 day) + today.
    //    Ephemeral Codex background tasks (ambient_suggestions, safety checks, title-gen)
    //    never create rollout files and are cleanly filtered out here.
    const rolloutPath = await findRolloutFile(sessionsDir, sessionId);
    if (!rolloutPath) {
      // Do not cache negative results so a brand-new user chat whose rollout file appears
      // moments later is picked up on the very next hook event.
      return { reportable: false };
    }

    const header = await readRolloutHeader(rolloutPath);
    this.#rememberRollout(sessionId, header);
    return header.kind === "user"
      ? { reportable: true, ...(header.workspaceTitle ? { title: header.workspaceTitle } : {}) }
      : { reportable: false };
  }

  #rememberRollout(sessionId: string, entry: CachedRolloutSession): void {
    if (this.#rolloutCache.size >= MAX_SESSION_CACHE_ENTRIES) {
      const oldest = this.#rolloutCache.keys().next().value;
      if (oldest !== undefined) this.#rolloutCache.delete(oldest);
    }
    this.#rolloutCache.set(sessionId, entry);
  }

  async #loadTitleMap(indexPath: string): Promise<Map<string, string> | undefined> {
    try {
      const info = await stat(indexPath);
      if (!info.isFile() || info.size <= 0) return undefined;
      if (
        this.#cache &&
        this.#cache.path === indexPath &&
        this.#cache.mtimeMs === info.mtimeMs &&
        this.#cache.size === info.size
      ) {
        return this.#cache.titles;
      }
      const titles = await readBoundedTitles(indexPath, info.size);
      this.#cache = { path: indexPath, mtimeMs: info.mtimeMs, size: info.size, titles };
      return titles;
    } catch {
      return undefined;
    }
  }

  #resolveCodexHome(): string | undefined {
    const base = this.#codexHome?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    return base || undefined;
  }
}

export function decodeUuidV7TimestampMs(uuid: string): number | undefined {
  if (!UUID_RE.test(uuid) || uuid[14] !== "7") return undefined;
  const hex = `${uuid.slice(0, 8)}${uuid.slice(9, 13)}`;
  const ms = Number.parseInt(hex, 16);
  // Sanity-check timestamp lies in a plausible modern range (2020..2100).
  return Number.isSafeInteger(ms) && ms >= 1_577_836_800_000 && ms <= 4_102_444_800_000
    ? ms
    : undefined;
}

function candidateDateFolders(sessionId: string, nowMs = Date.now()): string[][] {
  const seen = new Set<string>();
  const folders: string[][] = [];
  const addDate = (ms: number) => {
    const d = new Date(ms);
    for (const [year, month, day] of [
      [d.getFullYear(), d.getMonth() + 1, d.getDate()],
      [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()],
    ] as const) {
      const y = String(year).padStart(4, "0");
      const m = String(month).padStart(2, "0");
      const dd = String(day).padStart(2, "0");
      const key = `${y}/${m}/${dd}`;
      if (!seen.has(key)) {
        seen.add(key);
        folders.push([y, m, dd]);
      }
    }
  };

  const dayMs = 86_400_000;
  const createdMs = decodeUuidV7TimestampMs(sessionId);
  if (createdMs !== undefined) {
    addDate(createdMs);
    addDate(createdMs - dayMs);
    addDate(createdMs + dayMs);
  }
  addDate(nowMs);
  addDate(nowMs - dayMs);
  return folders;
}

async function findRolloutFile(sessionsDir: string, sessionId: string): Promise<string | undefined> {
  const lowerId = sessionId.toLowerCase();
  for (const parts of candidateDateFolders(sessionId)) {
    const dir = join(sessionsDir, ...parts);
    const entries = await readdir(dir).catch(() => undefined);
    if (!entries) continue;
    for (const entry of entries) {
      const lower = entry.toLowerCase();
      if (lower.endsWith(".jsonl") && lower.includes(lowerId)) {
        return join(dir, entry);
      }
    }
  }
  return undefined;
}

async function readRolloutHeader(filePath: string): Promise<CachedRolloutSession> {
  let handle;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.alloc(MAX_ROLLOUT_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return { kind: "user" };
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = head.indexOf("\n");
    const firstLine = newline >= 0 ? head.slice(0, newline) : head;
    return parseRolloutMetaHeader(firstLine);
  } catch {
    return { kind: "user" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function parseRolloutMetaHeader(linePrefix: string): CachedRolloutSession {
  // Never inspect base_instructions or subsequent turn contents; keep only the
  // leading session_meta header fields.
  const cutoff = linePrefix.indexOf('"base_instructions"');
  const headerSlice = cutoff >= 0 ? linePrefix.slice(0, cutoff) : linePrefix;

  // Fast structured parse when the whole line fit inside the bounded header read.
  if (cutoff < 0) {
    try {
      const parsed: unknown = JSON.parse(headerSlice);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const payload = (parsed as Record<string, unknown>).payload;
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          const row = payload as Record<string, unknown>;
          if (isSubagentPayload(row)) return { kind: "subagent" };
          const workspaceTitle =
            typeof row.cwd === "string" ? safeWorkspaceBasename(row.cwd) : undefined;
          return { kind: "user", ...(workspaceTitle ? { workspaceTitle } : {}) };
        }
      }
    } catch {
      // Fall through to bounded prefix field inspection when line was truncated.
    }
  }

  if (
    /"thread_source"\s*:\s*"subagent"/iu.test(headerSlice) ||
    /"source"\s*:\s*\{\s*"subagent"\s*:/iu.test(headerSlice)
  ) {
    return { kind: "subagent" };
  }
  const cwdMatch = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/u.exec(headerSlice);
  if (cwdMatch?.[1]) {
    try {
      const rawCwd: unknown = JSON.parse(cwdMatch[1]);
      if (typeof rawCwd === "string") {
        const workspaceTitle = safeWorkspaceBasename(rawCwd);
        if (workspaceTitle) return { kind: "user", workspaceTitle };
      }
    } catch {
      // Ignore malformed cwd literal.
    }
  }
  return { kind: "user" };
}

function isSubagentPayload(row: Record<string, unknown>): boolean {
  if (row.thread_source === "subagent") return true;
  const source = row.source;
  return Boolean(source && typeof source === "object" && !Array.isArray(source) && "subagent" in source);
}

function safeWorkspaceBasename(rawPath: string): string | undefined {
  const normalized = rawPath.replace(/\\+/gu, "/").replace(/\/+$/u, "");
  const name = basename(normalized);
  if (!name || name === "." || name === "..") return undefined;
  return sanitizeBubbleText(name, 80) || undefined;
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
