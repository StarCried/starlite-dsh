import { ACTIVITIES, isOpaqueRef, type PetActivity } from "./interaction.js";
import { parseControlPerform, parseControlStage, type ControlPerform, type ControlStage } from "./control.js";

export const HUB_PROTOCOL_VERSION = 1 as const;
export const MAX_HUB_BYTES = 32_768;
export const DEFAULT_TRANSIENT_SOURCE_TTL_MS = 180_000;
export const MAX_TRANSIENT_SOURCE_TTL_MS = 600_000;

export interface PetSourceCapabilities {
  readonly billing?: boolean;
  readonly questions?: boolean;
  readonly navigation?: boolean;
  readonly control?: boolean;
}

export interface PetSource {
  readonly id: string;
  readonly name: string;
  readonly remoteHost?: string;
  readonly capabilities?: PetSourceCapabilities;
}

export interface HubRuntimeDescriptor {
  readonly protocolVersion: typeof HUB_PROTOCOL_VERSION;
  readonly port: number;
  readonly token: string;
  readonly pid: number;
  readonly startedAt: number;
}

export interface HubSourceRegistration {
  readonly protocolVersion: typeof HUB_PROTOCOL_VERSION;
  readonly sourceId: string;
  readonly agent: string;
  readonly name: string;
  readonly persistent: boolean;
  readonly pid?: number;
  readonly windowPid?: number;
  readonly sessionTitle?: string;
  readonly remoteHost?: string;
}

export type HubPetState =
  | "idle"
  | "thinking"
  | "working"
  | "completed"
  | "error"
  | "blocked"
  | "approval";

export type HubBubbleKind = "reasoning" | "response" | "tool" | "notice";

export interface HubEventInput {
  readonly protocolVersion: typeof HUB_PROTOCOL_VERSION;
  readonly sourceId: string;
  readonly agent: string;
  readonly name: string;
  readonly state: HubPetState;
  readonly activity?: PetActivity;
  readonly bubble?: { readonly kind: HubBubbleKind; readonly text: string };
  readonly toolName?: string;
  readonly sessionTitle?: string;
  readonly remoteHost?: string;
  readonly persistent?: boolean;
  readonly pid?: number;
  readonly windowPid?: number;
  readonly ttlMs?: number;
}

export type HubControlCommandRequest = {
  readonly protocolVersion: typeof HUB_PROTOCOL_VERSION;
  readonly sourceId: string;
  readonly sessionTitle?: string;
} & (
  | { readonly action: "acquire" }
  | { readonly action: "renew" }
  | { readonly action: "release" }
  | { readonly action: "perform"; readonly perform: ControlPerform }
  | { readonly action: "stage"; readonly stage: ControlStage }
);

const HUB_STATES = new Set<string>([
  "idle",
  "thinking",
  "working",
  "completed",
  "error",
  "blocked",
  "approval",
]);

const HUB_BUBBLE_KINDS = new Set<string>([
  "reasoning",
  "response",
  "tool",
  "notice",
]);

export function isValidRemoteHost(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value);
}

export function parseRemoteHost(value: unknown): string {
  if (!isValidRemoteHost(value)) {
    throw new Error("invalid remote host identifier");
  }
  return value;
}

export function parsePetSource(value: unknown): PetSource {
  const row = object(value, ["id", "name", "remoteHost", "capabilities"]);
  const id = slug(row.id);
  const name = safeText(row.name, 60);
  const remoteHost = row.remoteHost === undefined ? undefined : parseRemoteHost(row.remoteHost);
  let capabilities: PetSourceCapabilities | undefined;
  if (row.capabilities !== undefined) {
    const cap = object(row.capabilities, ["billing", "questions", "navigation", "control"]);
    capabilities = {
      ...(cap.billing === undefined ? {} : { billing: bool(cap.billing) }),
      ...(cap.questions === undefined ? {} : { questions: bool(cap.questions) }),
      ...(cap.navigation === undefined ? {} : { navigation: bool(cap.navigation) }),
      ...(cap.control === undefined ? {} : { control: bool(cap.control) }),
    };
  }
  return {
    id,
    name,
    ...(remoteHost ? { remoteHost } : {}),
    ...(capabilities ? { capabilities } : {}),
  };
}

export function parseHubRuntimeDescriptor(value: unknown): HubRuntimeDescriptor {
  const row = object(value, ["protocolVersion", "port", "token", "pid", "startedAt"]);
  if (row.protocolVersion !== HUB_PROTOCOL_VERSION) {
    throw new Error("unsupported hub protocol version");
  }
  const port = safeInt(row.port, 1, 65_535);
  const token = row.token;
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,128}$/u.test(token)) {
    throw new Error("invalid hub token");
  }
  const pid = safeInt(row.pid, 1, 2_147_483_647);
  const startedAt = safeInt(row.startedAt, 0, Number.MAX_SAFE_INTEGER);
  return { protocolVersion: HUB_PROTOCOL_VERSION, port, token, pid, startedAt };
}

export function parseHubSourceRegistration(value: unknown): HubSourceRegistration {
  const row = object(value, [
    "protocolVersion",
    "sourceId",
    "agent",
    "name",
    "persistent",
    "pid",
    "windowPid",
    "sessionTitle",
    "remoteHost",
  ]);
  if (row.protocolVersion !== HUB_PROTOCOL_VERSION) {
    throw new Error("unsupported hub protocol version");
  }
  const result: HubSourceRegistration = {
    protocolVersion: HUB_PROTOCOL_VERSION,
    sourceId: ref(row.sourceId),
    agent: slug(row.agent),
    name: safeText(row.name, 60),
    persistent: bool(row.persistent),
    ...(row.pid === undefined ? {} : { pid: safeInt(row.pid, 1, 2_147_483_647) }),
    ...(row.windowPid === undefined ? {} : { windowPid: safeInt(row.windowPid, 1, 2_147_483_647) }),
    ...(row.sessionTitle === undefined ? {} : { sessionTitle: safeText(row.sessionTitle, 120) }),
    ...(row.remoteHost === undefined ? {} : { remoteHost: parseRemoteHost(row.remoteHost) }),
  };
  return bounded(result);
}

export function parseHubEventInput(value: unknown): HubEventInput {
  const row = object(value, [
    "protocolVersion",
    "sourceId",
    "agent",
    "name",
    "state",
    "activity",
    "bubble",
    "toolName",
    "sessionTitle",
    "remoteHost",
    "persistent",
    "pid",
    "windowPid",
    "ttlMs",
  ]);
  if (row.protocolVersion !== HUB_PROTOCOL_VERSION) {
    throw new Error("unsupported hub protocol version");
  }
  if (typeof row.state !== "string" || !HUB_STATES.has(row.state)) {
    throw new Error("invalid hub state");
  }
  if (row.activity !== undefined && !(ACTIVITIES as readonly unknown[]).includes(row.activity)) {
    throw new Error("invalid hub activity");
  }
  let bubble: { readonly kind: HubBubbleKind; readonly text: string } | undefined;
  if (row.bubble !== undefined) {
    const b = object(row.bubble, ["kind", "text"]);
    if (typeof b.kind !== "string" || !HUB_BUBBLE_KINDS.has(b.kind)) {
      throw new Error("invalid hub bubble kind");
    }
    bubble = { kind: b.kind as HubBubbleKind, text: singleLineText(b.text, 120) };
  }
  const result: HubEventInput = {
    protocolVersion: HUB_PROTOCOL_VERSION,
    sourceId: ref(row.sourceId),
    agent: slug(row.agent),
    name: safeText(row.name, 60),
    state: row.state as HubPetState,
    ...(row.activity === undefined ? {} : { activity: row.activity as PetActivity }),
    ...(bubble ? { bubble } : {}),
    ...(row.toolName === undefined ? {} : { toolName: singleLineText(row.toolName, 60) }),
    ...(row.sessionTitle === undefined ? {} : { sessionTitle: singleLineText(row.sessionTitle, 120) }),
    ...(row.remoteHost === undefined ? {} : { remoteHost: parseRemoteHost(row.remoteHost) }),
    ...(row.persistent === undefined ? {} : { persistent: bool(row.persistent) }),
    ...(row.pid === undefined ? {} : { pid: safeInt(row.pid, 1, 2_147_483_647) }),
    ...(row.windowPid === undefined ? {} : { windowPid: safeInt(row.windowPid, 1, 2_147_483_647) }),
    ...(row.ttlMs === undefined ? {} : { ttlMs: safeInt(row.ttlMs, 1_000, MAX_TRANSIENT_SOURCE_TTL_MS) }),
  };
  return bounded(result);
}

export function parseHubControlCommandRequest(value: unknown): HubControlCommandRequest {
  const row = object(value, ["protocolVersion", "sourceId", "sessionTitle", "action", "perform", "stage"]);
  if (row.protocolVersion !== HUB_PROTOCOL_VERSION) {
    throw new Error("unsupported hub protocol version");
  }
  const base = {
    protocolVersion: HUB_PROTOCOL_VERSION,
    sourceId: ref(row.sourceId),
    ...(row.sessionTitle === undefined ? {} : { sessionTitle: safeText(row.sessionTitle, 120) }),
  };
  if (row.action === "acquire" || row.action === "renew" || row.action === "release") {
    if (row.perform !== undefined || row.stage !== undefined) {
      throw new Error("unexpected hub control payload");
    }
    return bounded({ ...base, action: row.action });
  }
  if (row.action === "perform") {
    if (row.stage !== undefined) throw new Error("unexpected stage payload");
    return bounded({ ...base, action: "perform", perform: parseControlPerform(row.perform) });
  }
  if (row.action === "stage") {
    if (row.perform !== undefined) throw new Error("unexpected perform payload");
    return bounded({ ...base, action: "stage", stage: parseControlStage(row.stage) });
  }
  throw new Error("invalid hub control action");
}

function object(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid hub object");
  }
  const row = value as Record<string, unknown>;
  for (const key of Object.keys(row)) {
    if (!allowed.includes(key)) throw new Error("unknown hub field");
  }
  return row;
}

function ref(value: unknown): string {
  if (!isOpaqueRef(value)) throw new Error("invalid hub source reference");
  return value;
}

function slug(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(value)) {
    throw new Error("invalid agent identifier");
  }
  return value;
}

function safeText(value: unknown, max: number): string {
  // oxlint-disable-next-line no-control-regex
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw new Error("invalid hub text");
  }
  return value.trim();
}

function singleLineText(value: unknown, max: number): string {
  if (typeof value !== "string") throw new Error("invalid hub text");
  const normalized = value
    .normalize("NFC")
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!normalized || normalized.length > max) {
    throw new Error("invalid hub text");
  }
  return normalized;
}

function bool(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("invalid hub boolean");
  return value;
}

function safeInt(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("invalid hub integer");
  }
  return value;
}

function bounded<T>(value: T): T {
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_HUB_BYTES) {
    throw new Error("hub payload exceeds wire limit");
  }
  return value;
}
