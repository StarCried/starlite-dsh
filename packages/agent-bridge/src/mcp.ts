import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import {
  isValidRemoteHost,
  parseControlPerform,
  parseControlStage,
  sanitizeBubbleText,
} from "@starcried/starlite-dsh-protocol";
import { CodexTitleIndex } from "./codex-titles.js";
import { codexActivityEvents, defaultAgentDisplayName, normalizeHookEvent } from "./hook.js";
import type { StarLiteHubClient } from "./hub-client.js";

declare const __STARLITE_BRIDGE_VERSION__: string | undefined;

function resolveServerVersion(): string {
  try {
    const pkg = createRequire(import.meta.url)("../package.json") as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // Standalone remote bridge.mjs runs outside the workspace/package directory.
  }
  if (typeof __STARLITE_BRIDGE_VERSION__ === "string" && __STARLITE_BRIDGE_VERSION__.trim()) {
    return __STARLITE_BRIDGE_VERSION__.trim();
  }
  return "0.0.0";
}

const SERVER_VERSION: string = resolveServerVersion();
const HEARTBEAT_INTERVAL_MS = 15_000;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);

const MCP_INSTRUCTIONS = `Use StarLite tools only when the user asks to interact through their StarLite desktop character.
1. Call starlite_inspect first. If disabled, ask the user to enable Session control in StarLite settings; never edit settings files to bypass it.
2. Call starlite_control with action "acquire". Ownership expires after 5 minutes of inactivity. Release when done.
3. Use starlite_perform for one atomic animation (exact name from inspect) and/or concise plain-text bubble (1–1000 chars, durationMs 1000–30000).
4. Use starlite_stage sparingly for temporary current-monitor position (0–1), scale (0.5–1.5), or pointerEnabled. Changes revert on release.
User preferences (privacy mode, bubbles hidden, drag, pause, hide) always win.`;

export const STARLITE_MCP_TOOLS = [
  {
    name: "starlite_inspect",
    description:
      "Inspect StarLite availability, the current model's exact animation names, preferences and session ownership. Read before acquiring or choosing animations.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "starlite_control",
    description:
      "Acquire, renew or release temporary exclusive control of StarLite for this Agent session. Only use for user-requested character interaction. Release when done.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["acquire", "renew", "release"] },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "starlite_perform",
    description:
      "During ownership, play one named animation and/or show short plain-text speech atomically. Await actual completion. A new performance replaces the old one. stop:true stops it. Does not override user bubble/privacy settings.",
    inputSchema: {
      type: "object",
      properties: {
        animation: { type: "string", description: "Exact catalog name (1–160 characters)." },
        text: { type: "string", description: "Plain text (1–1000 characters)." },
        durationMs: {
          type: "number",
          description: "Bubble lifetime: 1000–30000 milliseconds; only with text.",
        },
        stop: { type: "boolean", const: true },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "starlite_stage",
    description:
      "During ownership, temporarily position or resize the character on its current monitor, or adjust cursor following. All changes revert on release; no OS control.",
    inputSchema: {
      type: "object",
      properties: {
        position: {
          type: "object",
          description: "Normalized current-monitor position; both axes must be between 0 and 1.",
          properties: { x: { type: "number" }, y: { type: "number" } },
          required: ["x", "y"],
          additionalProperties: false,
        },
        scale: { type: "number", description: "Temporary model scale: 0.5–1.5." },
        pointerEnabled: { type: "boolean" },
      },
      required: [],
      additionalProperties: false,
    },
  },
] as const;

const CODEX_ACTIVITY_TOOL = {
  name: "starlite_activity",
  description: "Lifecycle hook callback for automatic Codex work bubbles. Invoked by the host; omit from conversational tool calls.",
  inputSchema: {
    type: "object",
    properties: {
      event: { type: "string", enum: codexActivityEvents },
      session: { type: "string", minLength: 1, maxLength: 128 },
      tool: { type: "string", maxLength: 256 },
    },
    required: ["event", "session"],
    additionalProperties: false,
  },
} as const;

export interface McpBridgeOptions {
  readonly agent: string;
  readonly name?: string;
  readonly sessionTitle?: string;
  readonly remoteHost?: string;
  readonly sourceId?: string;
  readonly autoLaunch?: boolean;
  readonly pid?: number;
  readonly windowPid?: number;
  readonly codexHome?: string;
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

export class StarLiteMcpHandler {
  readonly sourceId: string;
  readonly #client: StarLiteHubClient;
  readonly #agent: string;
  readonly #name: string;
  readonly #sessionTitle: string;
  readonly #remoteHost: string | undefined;
  readonly #autoLaunch: boolean;
  readonly #pid: number | undefined;
  readonly #windowPid: number | undefined;
  readonly #codexTitles: CodexTitleIndex | undefined;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #registering: Promise<void> | undefined;
  #registered = false;
  #closed = false;

  constructor(client: StarLiteHubClient, options: McpBridgeOptions) {
    this.#client = client;
    this.sourceId = options.sourceId ?? randomUUID();
    this.#agent = sanitizeSlug(options.agent);
    this.#name =
      sanitizeBubbleText(options.name ?? defaultAgentDisplayName(this.#agent), 60) || this.#agent;
    this.#sessionTitle =
      sanitizeBubbleText(options.sessionTitle ?? this.#name, 120) || this.#name;
    this.#remoteHost =
      options.remoteHost && isValidRemoteHost(options.remoteHost.trim())
        ? options.remoteHost.trim()
        : undefined;
    const remoteTransport = client.isRemoteUnixTransport();
    this.#autoLaunch = remoteTransport ? false : (options.autoLaunch ?? true);
    this.#pid = remoteTransport ? undefined : validPid(options.pid ?? process.pid);
    this.#windowPid = remoteTransport ? undefined : validPid(options.windowPid ?? process.ppid);
    this.#codexTitles = this.#agent === "codex" ? new CodexTitleIndex(options.codexHome) : undefined;
  }

  async start(): Promise<void> {
    if (this.#closed) return;
    await this.#register(this.#autoLaunch);
    if (this.#closed || this.#heartbeatTimer) return;
    this.#heartbeatTimer = setInterval(() => {
      void this.#tickHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    this.#heartbeatTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    if (this.#registered) {
      this.#registered = false;
      await this.#client.unregisterSource(this.sourceId).catch(() => undefined);
    }
  }

  async handleMessage(raw: unknown): Promise<Record<string, unknown> | undefined> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }
    const request = raw as JsonRpcRequest;
    const hasId = request.id !== undefined && request.id !== null;
    const id = hasId ? request.id : null;
    if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return hasId ? jsonRpcError(id, -32600, "Invalid Request") : undefined;
    }

    switch (request.method) {
      case "initialize": {
        const params = asRecord(request.params);
        const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : "2024-11-05";
        return jsonRpcResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "starlite", version: SERVER_VERSION },
          instructions: MCP_INSTRUCTIONS,
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return undefined;
      case "ping":
        return jsonRpcResult(id, {});
      case "tools/list": {
        const tools = this.#agent === "codex" ? [...STARLITE_MCP_TOOLS, CODEX_ACTIVITY_TOOL] : STARLITE_MCP_TOOLS;
        return jsonRpcResult(id, { tools });
      }
      case "tools/call": {
        const params = asRecord(request.params);
        const name = typeof params?.name === "string" ? params.name : "";
        const args = asRecord(params?.arguments) ?? {};
        const outcome = await this.#callTool(name, args);
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(outcome.payload) }],
          ...(outcome.isError ? { isError: true } : {}),
        });
      }
      default:
        return hasId ? jsonRpcError(id, -32601, `Method not found: ${request.method}`) : undefined;
    }
  }

  async #callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ payload: Record<string, unknown>; isError?: boolean }> {
    if (name === CODEX_ACTIVITY_TOOL.name && this.#agent === "codex") {
      return this.#reportCodexActivity(args);
    }
    if (!this.#registered) {
      await this.#register(this.#autoLaunch);
    }

    if (name === "starlite_inspect") {
      if (Object.keys(args).length > 0) {
        return { payload: { status: "rejected", reason: "invalid-arguments" }, isError: true };
      }
      const result = await this.#client.controlInspect(this.sourceId);
      if (!result) {
        return {
          payload: {
            enabled: false,
            available: false,
            controlledBySelf: false,
            busy: false,
            reason: "unavailable",
          },
        };
      }
      return { payload: result };
    }

    if (name === "starlite_control") {
      const action = args.action;
      if (
        Object.keys(args).some(k => k !== "action") ||
        (action !== "acquire" && action !== "renew" && action !== "release")
      ) {
        return { payload: { status: "rejected", reason: "invalid-arguments" }, isError: true };
      }
      const result = await this.#client.controlCommand({
        sourceId: this.sourceId,
        sessionTitle: this.#sessionTitle,
        action,
      });
      return { payload: result ?? { status: "rejected", reason: "unavailable" } };
    }

    if (name === "starlite_perform") {
      let perform;
      try {
        perform = parseControlPerform(args);
      } catch {
        return { payload: { status: "rejected", reason: "invalid-arguments" }, isError: true };
      }
      const result = await this.#client.controlCommand({
        sourceId: this.sourceId,
        sessionTitle: this.#sessionTitle,
        action: "perform",
        perform,
      });
      return { payload: result ?? { status: "rejected", reason: "unavailable" } };
    }

    if (name === "starlite_stage") {
      let stage;
      try {
        stage = parseControlStage(args);
      } catch {
        return { payload: { status: "rejected", reason: "invalid-arguments" }, isError: true };
      }
      const result = await this.#client.controlCommand({
        sourceId: this.sourceId,
        sessionTitle: this.#sessionTitle,
        action: "stage",
        stage,
      });
      return { payload: result ?? { status: "rejected", reason: "unavailable" } };
    }

    return { payload: { status: "rejected", reason: "unknown-tool" }, isError: true };
  }

  async #reportCodexActivity(args: Record<string, unknown>) {
    const event = codexActivityEvents.find(value => value === args.event);
    if (
      !event || typeof args.session !== "string" || !/^[\w.-]{1,128}$/u.test(args.session) ||
      Object.keys(args).some(key => !["event", "session", "tool"].includes(key)) ||
      (args.tool !== undefined && (event !== "PreToolUse" || typeof args.tool !== "string" || args.tool.length > 256))
    ) {
      return { payload: { status: "rejected", reason: "invalid-arguments" }, isError: true };
    }
    const inspection = await this.#codexTitles?.inspect(args.session);
    if (inspection && !inspection.reportable) {
      return { payload: {} };
    }
    const threadTitle = inspection?.title;
    const update = normalizeHookEvent(
      {
        agent: this.#agent,
        name: this.#name,
        event,
        ...(threadTitle ? { title: threadTitle } : {}),
      },
      { session_id: args.session, tool_name: args.tool },
    );
    // Each chat reports transient activity independently of the MCP control lease.
    if (update.shouldUnregister) {
      await this.#client.unregisterSource(update.sourceId);
    } else {
      await this.#client.sendEvent({
        sourceId: update.sourceId,
        agent: update.agent,
        name: update.name,
        state: update.state,
        activity: update.activity,
        persistent: false,
        ...(update.toolName ? { toolName: update.toolName } : {}),
        ...(update.sessionTitle ? { sessionTitle: update.sessionTitle } : {}),
        ...(this.#pid ? { pid: this.#pid } : {}),
        ...(this.#windowPid ? { windowPid: this.#windowPid } : {}),
      });
    }
    return { payload: {} };
  }

  async #register(autoLaunch: boolean): Promise<void> {
    if (this.#registered || this.#closed) return;
    if (this.#registering) return this.#registering;
    const task = this.#client
      .registerSource(
        {
          sourceId: this.sourceId,
          agent: this.#agent,
          name: this.#name,
          persistent: true,
          ...(this.#pid !== undefined ? { pid: this.#pid } : {}),
          ...(this.#windowPid !== undefined ? { windowPid: this.#windowPid } : {}),
          ...(this.#remoteHost ? { remoteHost: this.#remoteHost } : {}),
          sessionTitle: this.#sessionTitle,
        },
        { autoLaunch, waitMs: 8_000 },
      )
      .then(ok => {
        if (ok) this.#registered = true;
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.#registering === task) this.#registering = undefined;
      });
    this.#registering = task;
    return task;
  }

  async #tickHeartbeat(): Promise<void> {
    if (this.#closed) return;
    if (!this.#registered) {
      await this.#register(false);
      return;
    }
    const ok = await this.#client.heartbeat(this.sourceId).catch(() => false);
    if (!ok) {
      this.#registered = false;
      await this.#register(false);
    }
  }
}

export async function runMcpStdio(
  client: StarLiteHubClient,
  options: McpBridgeOptions,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const handler = new StarLiteMcpHandler(client, options);
  // Kick off companion launch/registration without blocking the MCP initialize handshake.
  const startup = handler.start().catch(() => undefined);

  const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  let chain = Promise.resolve();
  const write = (message: Record<string, unknown>) => {
    output.write(`${JSON.stringify(message)}\n`);
  };

  const closePromise = new Promise<void>(resolve => {
    const onDone = () => resolve();
    rl.once("close", onDone);
    process.once("SIGINT", onDone);
    process.once("SIGTERM", onDone);
  });

  rl.on("line", line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        write(jsonRpcError(null, -32700, "Parse error"));
        return;
      }
      const response = await handler.handleMessage(parsed);
      if (response) write(response);
    });
  });

  await closePromise;
  rl.close();
  await Promise.allSettled([startup, chain]);
  await handler.stop();
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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

function validPid(pid: number | undefined): number | undefined {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= 2_147_483_647
    ? pid
    : undefined;
}
