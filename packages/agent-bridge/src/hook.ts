import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { basename } from "node:path";
import {
  isValidRemoteHost,
  sanitizeBubbleText,
  type HubPetState,
  type PetActivity,
} from "@starcried/starlite-dsh-protocol";
import type { StarLiteHubClient } from "./hub-client.js";

export interface HookCliFlags {
  readonly agent: string;
  readonly name?: string;
  readonly event?: string;
  readonly state?: string;
  readonly activity?: string;
  readonly tool?: string;
  readonly title?: string;
  readonly remoteHost?: string;
  readonly autoLaunch?: boolean;
  readonly pid?: number;
  readonly ppid?: number;
}

export const codexActivityEvents = ["UserPromptSubmit", "PreModelRequest", "PreToolUse", "Stop", "Interrupt"] as const;

export interface NormalizedHookEvent {
  readonly sourceId: string;
  readonly agent: string;
  readonly name: string;
  readonly state: HubPetState;
  readonly activity: PetActivity;
  readonly toolName?: string;
  readonly sessionTitle?: string;
  readonly shouldLaunch: boolean;
  readonly shouldUnregister: boolean;
}

const KNOWN_AGENT_NAMES: Record<string, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
  "claude-code": "Claude Code",
  opencode: "Opencode",
  workbuddy: "Workbuddy",
  dsh: "DSH",
};

const VALID_STATES = new Set<string>([
  "idle",
  "thinking",
  "working",
  "completed",
  "error",
  "blocked",
  "approval",
]);

const VALID_ACTIVITIES = new Set<string>([
  "thinking",
  "responding",
  "command",
  "editing",
  "reading",
  "searching",
  "compacting",
  "tool",
  "waiting",
  "completed",
  "error",
  "blocked",
  "idle",
]);

export function defaultAgentDisplayName(agent: string): string {
  return KNOWN_AGENT_NAMES[agent] ?? agent;
}

export function deterministicSourceId(seed: string): string {
  const digest = createHash("sha256").update(seed, "utf8").digest();
  // Format first 16 bytes into a valid RFC 4122 v4 opaque reference without leaking raw IDs.
  digest[6] = (digest[6]! & 0x0f) | 0x40;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function toolActivity(name: string): PetActivity {
  const normalized = name.trim().replace(/^(?:default_api:|functions\.|tools\.)/iu, "");
  if (
    /^(?:bash|pwsh|powershell|shell|run_command|execute_command|exec_command|terminal|command_status|send_command_input)$/iu.test(
      normalized,
    )
  ) {
    return "command";
  }
  if (
    /^(?:edit|write|replace_file_content|multi_replace_file_content|notebook_edit)$/iu.test(
      normalized,
    ) ||
    /(?:str_replace|edit_file|write_file|apply_patch|create_file|write_to_file)/iu.test(normalized)
  ) {
    return "editing";
  }
  if (
    /^(?:read|read_image|ls|view_file|view_file_outline|view_code_item|read_resource|list_resources)$/iu.test(
      normalized,
    ) ||
    /(?:read_file|list_files|list_dir|fs_read|fs_list)/iu.test(normalized)
  ) {
    return "reading";
  }
  if (
    /^(?:glob|grep|find_by_name|grep_search|search_web|web_search|read_url_content|web_fetch|fetch_url)$/iu.test(
      normalized,
    ) ||
    /(?:search|grep|find_files)/iu.test(normalized)
  ) {
    return "searching";
  }
  return "tool";
}

export function normalizeHookEvent(
  flags: HookCliFlags,
  rawPayload: unknown,
): NormalizedHookEvent {
  const agent = sanitizeSlug(flags.agent);
  const name = sanitizeBubbleText(flags.name ?? defaultAgentDisplayName(agent), 60) || agent;
  const payload = asRecord(rawPayload);

  const remoteHost =
    flags.remoteHost && isValidRemoteHost(flags.remoteHost.trim())
      ? flags.remoteHost.trim()
      : undefined;
  const rawSessionKey =
    stringField(payload, "conversationId") ??
    stringField(payload, "session_id") ??
    stringField(payload, "thread-id") ??
    stringField(payload, "thread_id") ??
    `${remoteHost ?? (process.platform === "linux" ? hostname() : "")}:${flags.ppid ?? process.ppid ?? 1}`;
  const sourceId = deterministicSourceId(
    `starlite-hook:${agent}:${remoteHost ? `${remoteHost}:` : ""}${rawSessionKey}`,
  );

  const sessionTitle = safeProjectTitle(flags.title, payload);
  const rawEvent =
    flags.event ??
    stringField(payload, "hookEventName") ??
    stringField(payload, "hook_event_name") ??
    stringField(payload, "event") ??
    stringField(payload, "type") ??
    "";

  // Explicit CLI state override always wins for simple custom hooks.
  if (flags.state && VALID_STATES.has(flags.state)) {
    const state = flags.state as HubPetState;
    const safeTool = flags.tool ? sanitizeBubbleText(flags.tool, 60) || undefined : undefined;
    const activity =
      flags.activity && VALID_ACTIVITIES.has(flags.activity)
        ? (flags.activity as PetActivity)
        : safeTool && state === "working"
          ? toolActivity(safeTool)
          : defaultActivityForState(state);
    return {
      sourceId,
      agent,
      name,
      state,
      activity,
      ...(safeTool ? { toolName: safeTool } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      shouldLaunch: flags.autoLaunch ?? (state === "thinking" || state === "working"),
      shouldUnregister: false,
    };
  }

  const mapped = mapLifecycleEvent(rawEvent, payload, flags.tool);
  return {
    sourceId,
    agent,
    name,
    state: mapped.state,
    activity: mapped.activity,
    ...(mapped.toolName ? { toolName: mapped.toolName } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    shouldLaunch: flags.autoLaunch ?? mapped.shouldLaunch,
    shouldUnregister: mapped.shouldUnregister,
  };
}

export async function runHookCommand(
  client: StarLiteHubClient,
  flags: HookCliFlags,
  rawPayload: unknown,
): Promise<NormalizedHookEvent> {
  const normalized = normalizeHookEvent(flags, rawPayload);
  if (normalized.shouldUnregister) {
    await client.unregisterSource(normalized.sourceId).catch(() => undefined);
    return normalized;
  }
  const remoteTransport = client.isRemoteUnixTransport();
  const remoteHost =
    flags.remoteHost && isValidRemoteHost(flags.remoteHost.trim())
      ? flags.remoteHost.trim()
      : undefined;
  const windowPid = remoteTransport ? undefined : validPid(flags.ppid ?? process.ppid);
  await client
    .sendEvent(
      {
        sourceId: normalized.sourceId,
        agent: normalized.agent,
        name: normalized.name,
        state: normalized.state,
        activity: normalized.activity,
        ...(normalized.toolName ? { toolName: normalized.toolName } : {}),
        ...(normalized.sessionTitle ? { sessionTitle: normalized.sessionTitle } : {}),
        ...(remoteHost ? { remoteHost } : {}),
        persistent: false,
        ...(windowPid !== undefined ? { windowPid } : {}),
      },
      { autoLaunch: remoteTransport ? false : normalized.shouldLaunch, waitMs: 3_000 },
    )
    .catch(() => undefined);
  return normalized;
}

function mapLifecycleEvent(
  eventName: string,
  payload: Record<string, unknown> | undefined,
  cliTool?: string,
): {
  state: HubPetState;
  activity: PetActivity;
  toolName?: string;
  shouldLaunch: boolean;
  shouldUnregister: boolean;
} {
  const lower = eventName.trim().toLowerCase();
  const toolCall = asRecord(payload?.toolCall);
  const rawTool =
    cliTool ??
    stringField(toolCall, "name") ??
    stringField(payload, "tool_name") ??
    stringField(payload, "toolName");
  const safeTool = rawTool ? sanitizeBubbleText(rawTool, 60) || undefined : undefined;
  const hasError = Boolean(stringField(payload, "error"));

  switch (lower) {
    case "sessionstart":
    case "session_start":
    case "session-start":
      return { state: "idle", activity: "idle", shouldLaunch: true, shouldUnregister: false };
    case "sessionend":
    case "session_end":
    case "session-end":
      return { state: "idle", activity: "idle", shouldLaunch: false, shouldUnregister: true };
    case "preinvocation":
    case "userpromptsubmit":
    case "premodelrequest":
    case "turn-started":
    case "turn/start":
    case "thinking":
      return { state: "thinking", activity: "thinking", shouldLaunch: true, shouldUnregister: false };
    case "postinvocation":
      return { state: "thinking", activity: "responding", shouldLaunch: false, shouldUnregister: false };
    case "pretooluse":
    case "posttooluse":
    case "tool-start":
    case "tool/call":
      if (hasError) {
        return { state: "error", activity: "error", shouldLaunch: false, shouldUnregister: false };
      }
      return {
        state: "working",
        activity: safeTool ? toolActivity(safeTool) : "tool",
        ...(safeTool ? { toolName: safeTool } : {}),
        shouldLaunch: true,
        shouldUnregister: false,
      };
    case "notification":
    case "approval-requested":
    case "approval":
    case "waiting":
      return {
        state: "approval",
        activity: "waiting",
        ...(safeTool ? { toolName: safeTool } : {}),
        shouldLaunch: false,
        shouldUnregister: false,
      };
    case "stop":
    case "subagentstop":
    case "agent-turn-complete":
    case "turn-ended":
    case "turn/end": {
      const reason = (
        stringField(payload, "terminationReason") ??
        stringField(payload, "reason") ??
        ""
      ).toUpperCase();
      if (hasError || reason === "ERROR") {
        return { state: "error", activity: "error", shouldLaunch: false, shouldUnregister: false };
      }
      if (reason === "USER_CANCELED" || reason === "CANCELLED" || reason === "ABORTED") {
        return { state: "idle", activity: "idle", shouldLaunch: false, shouldUnregister: false };
      }
      if (
        reason === "MAX_INVOCATIONS" ||
        reason === "MAX_FORCED_INVOCATIONS" ||
        reason === "MAX_TOKEN_BUDGET_EXCEEDED" ||
        reason === "BLOCKED"
      ) {
        return { state: "blocked", activity: "blocked", shouldLaunch: false, shouldUnregister: false };
      }
      return { state: "completed", activity: "completed", shouldLaunch: false, shouldUnregister: false };
    }
    case "interrupt":
      return { state: "idle", activity: "idle", shouldLaunch: false, shouldUnregister: true };
    case "error":
    case "turn-failed":
      return { state: "error", activity: "error", shouldLaunch: false, shouldUnregister: false };
    default:
      return { state: "thinking", activity: "thinking", shouldLaunch: false, shouldUnregister: false };
  }
}

function defaultActivityForState(state: HubPetState): PetActivity {
  switch (state) {
    case "thinking":
      return "thinking";
    case "working":
      return "tool";
    case "approval":
      return "waiting";
    case "completed":
      return "completed";
    case "error":
      return "error";
    case "blocked":
      return "blocked";
    default:
      return "idle";
  }
}

function safeProjectTitle(
  explicitTitle: string | undefined,
  payload: Record<string, unknown> | undefined,
): string | undefined {
  if (explicitTitle) {
    const clean = sanitizeBubbleText(explicitTitle, 80);
    if (clean) return clean;
  }
  const cwd = stringField(payload, "cwd");
  if (cwd) {
    const base = safePathBasename(cwd);
    if (base) return base;
  }
  const workspaces = payload?.workspacePaths;
  if (Array.isArray(workspaces) && typeof workspaces[0] === "string") {
    return safePathBasename(workspaces[0]);
  }
  return undefined;
}

function safePathBasename(rawPath: string): string | undefined {
  const normalized = rawPath.replace(/\\+/gu, "/").replace(/\/+$/u, "");
  const name = basename(normalized);
  if (!name || name === "." || name === "..") return undefined;
  return sanitizeBubbleText(name, 80) || undefined;
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32);
  return cleaned || "agent";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(row: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = row?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function validPid(pid: number | undefined): number | undefined {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= 2_147_483_647
    ? pid
    : undefined;
}
