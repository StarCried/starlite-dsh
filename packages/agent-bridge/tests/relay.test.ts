import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import {
  StarLiteHubClient,
  StarLiteMcpHandler,
  antigravityHooksConfig,
  antigravityMcpConfig,
  buildRemoteInstallShellCommand,
  buildRemoteNodeInstallerSource,
  defaultRemoteSocketPath,
  runHookCommand,
  runSshInstall,
  startRemoteRelay,
  STARLITE_CHARACTER_SKILL_MD,
  STARLITE_PLUGIN_MANIFEST,
} from "../src/index.js";

async function createTempSocketTarget(): Promise<{
  socketPath: string;
  cleanup: () => Promise<void>;
}> {
  const id = randomUUID().slice(0, 12);
  if (process.platform === "win32") {
    return {
      socketPath: `\\\\.\\pipe\\starlite-relay-test-${id}`,
      cleanup: async () => undefined,
    };
  }
  const dir = await mkdtemp(join(tmpdir(), "starlite-relay-test-"));
  return {
    socketPath: join(dir, "hub.sock"),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function rawSocketRequest(
  socketPath: string,
  method: string,
  path: string,
  body?: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(body, "utf8");
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: payload
          ? {
              "Content-Type": "application/json",
              "Content-Length": String(payload.byteLength),
            }
          : {},
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.once("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.once("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("remote Unix socket relay & SSH installer", () => {
  it("resolves non-WSL Linux remote socket paths from XDG_CACHE_HOME or HOME", () => {
    expect(
      defaultRemoteSocketPath({ HOME: "/home/alice", XDG_CACHE_HOME: "/home/alice/.xdg-cache" }),
    ).toBe("/home/alice/.xdg-cache/starlite/hub.sock");
    expect(defaultRemoteSocketPath({ HOME: "/home/alice" })).toBe(
      "/home/alice/.cache/starlite/hub.sock",
    );

    const linuxClient = new StarLiteHubClient({
      platform: "linux",
      env: { HOME: "/home/alice" },
    });
    expect(linuxClient.isRemoteUnixTransport()).toBe(true);
    expect(linuxClient.resolveHubSocket()).toBe("/home/alice/.cache/starlite/hub.sock");

    const wslClient = new StarLiteHubClient({
      platform: "linux",
      env: { HOME: "/home/alice", WSL_DISTRO_NAME: "Ubuntu" },
    });
    expect(wslClient.isRemoteUnixTransport()).toBe(false);
    expect(wslClient.resolveHubSocket()).toBeUndefined();
  });

  it("tunnels hooks and MCP control requests over stdio NDJSON while blocking /v1/dsh/connect and oversized bodies", async () => {
    const { socketPath, cleanup } = await createTempSocketTarget();
    const toRelay = new PassThrough();
    const fromRelay = new PassThrough();
    const receivedFrames: Array<Record<string, unknown>> = [];

    const rl = createInterface({ input: fromRelay });
    rl.on("line", line => {
      const frame = JSON.parse(line) as Record<string, unknown>;
      receivedFrames.push(frame);
      if (frame.type !== "req") return;
      const id = frame.id as number;
      const path = frame.path as string;
      if (path === "/v1/health") {
        toRelay.write(`${JSON.stringify({ type: "res", id, status: 204 })}\n`);
      } else if (path === "/v1/control/inspect") {
        toRelay.write(
          `${JSON.stringify({
            type: "res",
            id,
            status: 200,
            body: { enabled: true, available: true, controlledBySelf: false, busy: false },
          })}\n`,
        );
      } else {
        toRelay.write(`${JSON.stringify({ type: "res", id, status: 204 })}\n`);
      }
    });

    const relay = await startRemoteRelay({
      socketPath,
      input: toRelay,
      output: fromRelay,
    });

    try {
      expect(receivedFrames.some(f => f.type === "ready" && f.protocolVersion === 1)).toBe(true);

      const client = new StarLiteHubClient({ socketPath });
      expect(client.isRemoteUnixTransport()).toBe(true);
      const transport = await client.discoverTransport();
      expect(transport).toEqual({ kind: "unix", socketPath });

      // Hook event forwards cleanly without Linux PIDs.
      await runHookCommand(
        client,
        { agent: "antigravity", event: "PostToolUse", tool: "edit_file" },
        { conversationId: "remote-conv-1", workspacePaths: ["/srv/ml-lab"] },
      );
      const eventFrame = receivedFrames.find(f => f.type === "req" && f.path === "/v1/event");
      expect(eventFrame).toBeDefined();
      const eventBody = eventFrame?.body as Record<string, unknown>;
      expect(eventBody.agent).toBe("antigravity");
      expect(eventBody.sessionTitle).toBe("ml-lab");
      expect(eventBody.activity).toBe("editing");
      expect(eventBody.pid).toBeUndefined();
      expect(eventBody.windowPid).toBeUndefined();

      // MCP handler registers without PIDs and completes inspect tool call over relay.
      const mcp = new StarLiteMcpHandler(client, { agent: "antigravity" });
      await mcp.start();
      const regFrame = receivedFrames.find(
        f => f.type === "req" && f.path === "/v1/source/register",
      );
      expect(regFrame).toBeDefined();
      const regBody = regFrame?.body as Record<string, unknown>;
      expect(regBody.pid).toBeUndefined();
      expect(regBody.windowPid).toBeUndefined();

      const inspectRes = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "starlite_inspect", arguments: {} },
      });
      const resultObj = inspectRes?.result as { content?: Array<{ text: string }> } | undefined;
      const text = resultObj?.content?.[0]?.text ?? "";
      expect(JSON.parse(text)).toMatchObject({ enabled: true, available: true });
      await mcp.stop();

      // Security: /v1/dsh/connect is rejected with 403 at relay boundary (never forwarded).
      const beforeCount = receivedFrames.length;
      const dshBlock = await rawSocketRequest(
        socketPath,
        "POST",
        "/v1/dsh/connect",
        JSON.stringify({ protocolVersion: 1, url: "starlite://connect?port=1&token=a&instance=b" }),
      );
      expect(dshBlock.status).toBe(403);
      expect(receivedFrames.length).toBe(beforeCount);

      // Security: oversized request body > 32KB rejected with 413.
      const huge = await rawSocketRequest(
        socketPath,
        "POST",
        "/v1/event",
        "x".repeat(40_000),
      );
      expect(huge.status).toBe(413);
    } finally {
      rl.close();
      await relay.close();
      await cleanup();
    }
  });

  it("validates ssh-install hostnames strictly and runs the remote Node installer cleanly", async () => {
    await expect(
      runSshInstall("-oProxyCommand=evil", { bridgePath: "ignored" }),
    ).rejects.toThrow("invalid remote host");
    await expect(runSshInstall("*.example.com", { bridgePath: "ignored" })).rejects.toThrow(
      "invalid remote host",
    );

    const shellCmd = buildRemoteInstallShellCommand();
    expect(shellCmd).toContain("sh -lc");
    expect(shellCmd).toContain(".antigravity-hub-server");

    // Execute the exact generated remote Node installer against a temp HOME directory.
    const fakeHome = await mkdtemp(join(tmpdir(), "starlite-ssh-install-"));
    try {
      const payload = JSON.stringify({
        pluginManifest: STARLITE_PLUGIN_MANIFEST,
        skillMarkdown: STARLITE_CHARACTER_SKILL_MD,
        bridgeJs: "// bundled starlite bridge\n",
      });
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          ["--input-type=commonjs", "-e", buildRemoteNodeInstallerSource()],
          {
            env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
          },
          (error, out) => {
            if (error) reject(error);
            else resolve(out.trim());
          },
        );
        child.stdin?.end(payload, "utf8");
      });

      const result = JSON.parse(stdout) as { installed: boolean; pluginDir: string; nodePath: string };
      expect(result.installed).toBe(true);
      const pluginRoot = join(fakeHome, ".gemini", "config", "plugins", "starlite");
      const hooks = JSON.parse(await readFile(join(pluginRoot, "hooks.json"), "utf8")) as {
        starlite: Record<string, unknown>;
      };
      expect(hooks.starlite.SessionStart).toBeDefined();
      expect(hooks.starlite.PreToolUse).toBeUndefined();
      const mcp = JSON.parse(await readFile(join(pluginRoot, "mcp_config.json"), "utf8")) as {
        mcpServers: { starlite: { args: string[] } };
      };
      expect(mcp.mcpServers.starlite.args[0]).toContain("bridge.mjs");
      expect(mcp.mcpServers.starlite.args).toContain("--no-launch");
      expect(await readFile(join(pluginRoot, "bridge.mjs"), "utf8")).toBe(
        "// bundled starlite bridge\n",
      );
      expect(
        await readFile(join(pluginRoot, "skills", "starlite-character", "SKILL.md"), "utf8"),
      ).toContain("starlite_inspect");
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }

    // Remote snippet helper passes --no-launch and omits Windows --exe.
    const remoteMcp = antigravityMcpConfig({
      cliPath: "/home/alice/.gemini/config/plugins/starlite/bridge.mjs",
      nodePath: "/usr/bin/node",
      executablePath: "C:\\ignored.exe",
      remote: true,
    }) as { mcpServers: { starlite: { args: string[] } } };
    expect(remoteMcp.mcpServers.starlite.args).toContain("--no-launch");
    expect(remoteMcp.mcpServers.starlite.args).not.toContain("--exe");

    const remoteHooks = antigravityHooksConfig({
      cliPath: "/home/alice/.gemini/config/plugins/starlite/bridge.mjs",
      nodePath: "/usr/bin/node",
      remote: true,
    }) as { starlite: { Stop: Array<{ command: string }> } };
    expect(remoteHooks.starlite.Stop[0]?.command).toContain("--no-launch");
  });
});
