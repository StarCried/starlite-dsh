import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STARLITE_MCP_TOOLS,
  StarLiteHubClient,
  StarLiteMcpHandler,
  codexHooksConfig,
  runMcpStdio,
  sanitizedLaunchEnv,
} from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startMockHub() {
  const token = "a".repeat(43);
  const requests: Array<{ method: string; path: string; body: Record<string, unknown> | undefined }> = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401);
      res.end();
      return;
    }
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && path === "/v1/health") {
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
        : undefined;
      requests.push({ method: req.method ?? "", path, body });
      if (path === "/v1/control/inspect") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            enabled: true,
            available: true,
            controlledBySelf: false,
            busy: false,
            leaseMs: 300_000,
            model: { title: "Weiguang", animations: [{ name: "HappyWave", durationMs: 1500 }] },
            preferences: { bubblesVisible: true, pointerEnabled: true, scale: 1 },
          }),
        );
        return;
      }
      if (path === "/v1/control/command") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "completed" }));
        return;
      }
      res.writeHead(204);
      res.end();
    });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock hub failed to listen");
  const dir = await mkdtemp(join(tmpdir(), "starlite-bridge-test-"));
  const hubFile = join(dir, "hub.json");

  cleanups.push(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  const writeDescriptor = async () => {
    await writeFile(
      hubFile,
      JSON.stringify({
        protocolVersion: 1,
        port: address.port,
        token,
        pid: process.pid,
        startedAt: Date.now(),
      }),
    );
  };

  return { port: address.port, token, hubFile, requests, writeDescriptor };
}

describe("agent-bridge MCP stdio and lazy launch", () => {
  it("lazy-spawns desktop on startup, serves MCP tools over stdio, and unregisters on EOF", async () => {
    const hub = await startMockHub();
    const fakeExe = join(hub.hubFile, "..", "starlite.exe");
    await writeFile(fakeExe, "stub");

    const spawnDesktop = vi.fn(async () => {
      await hub.writeDescriptor();
    });
    const client = new StarLiteHubClient({
      hubFile: hub.hubFile,
      executable: fakeExe,
      spawnDesktop,
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Array<Record<string, unknown>> = [];
    let buffer = "";
    output.on("data", chunk => {
      buffer += chunk.toString("utf8");
      while (buffer.includes("\n")) {
        const idx = buffer.indexOf("\n");
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const runPromise = runMcpStdio(client, { agent: "codex", sessionTitle: "starlite-dsh" }, input, output);

    const send = (msg: Record<string, unknown>) => input.write(`${JSON.stringify(msg)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "starlite_inspect", arguments: {} } });
    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "starlite_control", arguments: { action: "acquire" } },
    });
    send({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "starlite_perform", arguments: { animation: "HappyWave", text: "Hi!", durationMs: 3000 } },
    });
    send({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "starlite_stage", arguments: { scale: 1.2, position: { x: 0.4, y: 0.6 } } },
    });
    send({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "starlite_perform", arguments: { durationMs: 5000 } },
    });

    await vi.waitFor(() => expect(lines).toHaveLength(7));
    input.end();
    await runPromise;

    expect(spawnDesktop).toHaveBeenCalledTimes(1);
    expect((lines[0]!.result as Record<string, unknown>).protocolVersion).toBe("2025-03-26");
    const names = (lines[1]!.result as { tools: { name: string }[] }).tools.map(tool => tool.name);
    expect(names).toEqual([...STARLITE_MCP_TOOLS.map(tool => tool.name), "starlite_activity"]);

    const inspectText = ((lines[2]!.result as { content: Array<{ text: string }> }).content[0]!).text;
    expect(JSON.parse(inspectText)).toMatchObject({ enabled: true, available: true });

    const invalidResult = lines[6]!.result as { isError?: boolean };
    expect(invalidResult.isError).toBe(true);

    const paths = hub.requests.map(r => r.path);
    expect(paths[0]).toBe("/v1/source/register");
    expect(paths).toContain("/v1/control/inspect");
    expect(paths).toContain("/v1/control/command");
    expect(paths.at(-1)).toBe("/v1/source/unregister");
  });

  it("routes Codex hooks through the ordinary Hub activity channel, independently per chat", async () => {
    const hub = await startMockHub();
    await hub.writeDescriptor();
    const handler = new StarLiteMcpHandler(new StarLiteHubClient({ hubFile: hub.hubFile }), { agent: "codex" });
    const { hooks } = codexHooksConfig();
    const fire = async (event: string, session: string) => {
      const callback = hooks[event]![0]!.hooks[0]!;
      expect(callback).toMatchObject({ type: "mcp_tool", server: "starlite" });
      const fields: Record<string, string> = { "${session_id}": session, "${tool_name}": "Bash" };
      const args = Object.fromEntries(Object.entries(callback.input).map(([key, value]) => [key, fields[value] ?? value]));
      const response = await handler.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: callback.tool, arguments: args } });
      expect(response?.result).toEqual({ content: [{ type: "text", text: "{}" }] });
    };
    await fire("UserPromptSubmit", "chat-one");
    await fire("UserPromptSubmit", "chat-two");
    await fire("PreToolUse", "chat-one");
    await fire("PreModelRequest", "chat-one");
    await fire("Stop", "chat-one");
    await fire("Interrupt", "chat-two");
    const first = hub.requests[0]!.body!.sourceId;
    const second = hub.requests[1]!.body!.sourceId;
    expect(first).not.toBe(second);
    expect(hub.requests.map(r => [r.path, r.body?.sourceId, r.body?.activity])).toEqual([
      ["/v1/event", first, "thinking"], ["/v1/event", second, "thinking"],
      ["/v1/event", first, "command"], ["/v1/event", first, "thinking"],
      ["/v1/event", first, "completed"], ["/v1/source/unregister", second, undefined],
    ]);
    expect(JSON.stringify(hub.requests)).not.toContain("chat-one");
  });

  it("resolves Codex thread_name from session_index.jsonl and tolerates malformed lines", async () => {
    const hub = await startMockHub();
    await hub.writeDescriptor();
    const codexHome = join(hub.hubFile, "..", "codex-home");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(codexHome, { recursive: true });
    await writeFile(
      join(codexHome, "session_index.jsonl"),
      [
        '{"id":"chat-one","thread_name":"修复窗口聚焦问题","updated_at":"2026-11-30T10:00:00Z"}',
        "{corrupted-partial-line",
        '{"id":"chat-two","thread_name":"   "}',
      ].join("\n"),
    );

    const client = new StarLiteHubClient({ hubFile: hub.hubFile });
    const { StarLiteMcpHandler } = await import("../src/index.js");
    const handler = new StarLiteMcpHandler(client, { agent: "codex", codexHome, autoLaunch: false });
    await handler.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "starlite_activity", arguments: { event: "UserPromptSubmit", session: "chat-one" } },
    });
    await handler.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "starlite_activity", arguments: { event: "UserPromptSubmit", session: "chat-two" } },
    });
    expect(hub.requests[0]?.body?.sessionTitle).toBe("修复窗口聚焦问题");
    expect(hub.requests[1]?.body?.sessionTitle).toBeUndefined();
    await handler.stop();
  });

  it("ignores Codex ephemeral background threads and subagents while reporting persisted user chats", async () => {
    const hub = await startMockHub();
    await hub.writeDescriptor();
    const codexHome = join(hub.hubFile, "..", "codex-sessions-home");
    const { mkdir } = await import("node:fs/promises");
    // 2026-12-01T13:01:31.840Z encoded in UUIDv7 prefix 01a231b2-3340-7...
    const userId = "01a231b2-3340-7193-95f1-c2198cb8e586";
    const subagentId = "01a231b2-3340-7193-95f1-c2198cb8e587";
    const ephemeralId = "01a231ae-70c4-7303-9f30-c39374b1284c";
    const dayDir = join(codexHome, "sessions", "2026", "12", "01");
    await mkdir(dayDir, { recursive: true });
    await writeFile(
      join(dayDir, `rollout-2026-12-01T21-01-31-${userId}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: userId,
          cwd: "E:\\StarCried",
          source: "vscode",
          thread_source: "user",
          base_instructions: "x".repeat(6000),
        },
      }) + "\n",
    );
    await writeFile(
      join(dayDir, `rollout-2026-12-01T21-01-32-${subagentId}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: subagentId,
          cwd: "E:\\StarCried",
          source: { subagent: { other: "guardian" } },
          thread_source: "subagent",
        },
      }) + "\n",
    );

    const client = new StarLiteHubClient({ hubFile: hub.hubFile });
    const handler = new StarLiteMcpHandler(client, { agent: "codex", codexHome, autoLaunch: false });

    // Background ambient_suggestions ephemeral thread has no rollout file -> silently ignored.
    const ephRes = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "starlite_activity", arguments: { event: "PreModelRequest", session: ephemeralId } },
    });
    expect(ephRes?.result).toEqual({ content: [{ type: "text", text: "{}" }] });
    expect(hub.requests).toHaveLength(0);

    // Subagent thread -> silently ignored.
    await handler.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "starlite_activity", arguments: { event: "PreModelRequest", session: subagentId } },
    });
    expect(hub.requests).toHaveLength(0);

    // Real persisted user chat -> reported with workspace fallback title from session_meta.cwd!
    await handler.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "starlite_activity", arguments: { event: "PreModelRequest", session: userId } },
    });
    expect(hub.requests).toHaveLength(1);
    expect(hub.requests[0]?.body).toMatchObject({
      agent: "codex",
      state: "thinking",
      sessionTitle: "StarCried",
    });
    await handler.stop();
  });

  it("fails open cleanly when StarLite desktop is unavailable and strips secret env vars on spawn", async () => {
    const env = sanitizedLaunchEnv({
      PATH: "C:\\Windows\\System32",
      OPENAI_API_KEY: "sk-secret",
      DEEPSEEK_API_KEY: "sk-secret-2",
      LOCALAPPDATA: "C:\\Users\\PC\\AppData\\Local",
      ProgramData: "C:\\ProgramData",
      SystemDrive: "C:",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      USERNAME: "PC",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\PC",
      SSH_AUTH_SOCK: "\\\\.\\pipe\\openssh-ssh-agent",
      windir: "C:\\Windows",
      NODE_OPTIONS: "--require evil.js",
    });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.LOCALAPPDATA).toBe("C:\\Users\\PC\\AppData\\Local");
    expect(env.ProgramData).toBe("C:\\ProgramData");
    expect(env.SystemDrive).toBe("C:");
    expect(env.ComSpec).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(env.USERNAME).toBe("PC");
    expect(env.HOMEDRIVE).toBe("C:");
    expect(env.HOMEPATH).toBe("\\Users\\PC");
    expect(env.SSH_AUTH_SOCK).toBe("\\\\.\\pipe\\openssh-ssh-agent");
    expect(env.windir).toBe("C:\\Windows");

    const client = new StarLiteHubClient({ hubFile: "Z:\\nonexistent\\hub.json" });
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Array<Record<string, unknown>> = [];
    output.on("data", chunk => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const runPromise = runMcpStdio(client, { agent: "antigravity", autoLaunch: false }, input, output);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "starlite_inspect", arguments: {} } })}\n`);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    input.end();
    await runPromise;

    const payload = JSON.parse(
      ((lines[0]!.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({ enabled: false, available: false, reason: "unavailable" });
  });
});
