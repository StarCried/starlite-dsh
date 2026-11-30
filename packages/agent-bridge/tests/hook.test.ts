import { describe, expect, it } from "vitest";
import { isOpaqueRef } from "@starcried/starlite-dsh-protocol";
import {
  antigravityHooksConfig,
  antigravityMcpConfig,
  codexConfigTomlSnippet,
  deterministicSourceId,
  normalizeHookEvent,
  toolActivity,
} from "../src/index.js";

describe("agent-bridge hook normalization", () => {
  it("maps Antigravity lifecycle hooks without leaking prompts, arguments, or full paths", () => {
    const base = {
      conversationId: "conv-secret-123",
      cwd: "E:\\StarCried\\starlite-dsh",
      lastUserInput: "MY SECRET USER PROMPT",
      transcriptPath: "C:\\Users\\PC\\.gemini\\antigravity\\transcript.jsonl",
    };

    const start = normalizeHookEvent(
      { agent: "antigravity" },
      { ...base, hookEventName: "SessionStart" },
    );
    expect(isOpaqueRef(start.sourceId)).toBe(true);
    expect(start.sourceId).not.toContain("conv-secret-123");
    expect(start.state).toBe("idle");
    expect(start.sessionTitle).toBe("starlite-dsh");
    expect(start.shouldLaunch).toBe(true);

    const thinking = normalizeHookEvent(
      { agent: "antigravity" },
      { ...base, hookEventName: "PreInvocation" },
    );
    expect(thinking.sourceId).toBe(start.sourceId);
    expect(thinking.state).toBe("thinking");
    expect(thinking.activity).toBe("thinking");

    const tool = normalizeHookEvent(
      { agent: "antigravity" },
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: {
          id: "toolu_1",
          name: "edit_file",
          args: { Target: "secret code", Path: "C:\\secret\\file.ts" },
        },
      },
    );
    expect(tool.state).toBe("working");
    expect(tool.activity).toBe("editing");
    expect(tool.toolName).toBe("edit_file");
    expect(JSON.stringify(tool)).not.toContain("SECRET");
    expect(JSON.stringify(tool)).not.toContain("C:\\");

    const toolError = normalizeHookEvent(
      { agent: "antigravity" },
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { name: "run_command" },
        error: "exit status 1 with stack trace",
      },
    );
    expect(toolError.state).toBe("error");
    expect(JSON.stringify(toolError)).not.toContain("stack trace");

    const done = normalizeHookEvent(
      { agent: "antigravity" },
      { ...base, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
    );
    expect(done.state).toBe("completed");
    expect(done.shouldLaunch).toBe(false);

    const canceled = normalizeHookEvent(
      { agent: "antigravity" },
      { ...base, hookEventName: "Stop", terminationReason: "USER_CANCELED" },
    );
    expect(canceled.state).toBe("idle");

    const blocked = normalizeHookEvent(
      { agent: "antigravity" },
      { ...base, hookEventName: "Stop", terminationReason: "MAX_INVOCATIONS" },
    );
    expect(blocked.state).toBe("blocked");
  });

  it("maps Codex notify and explicit CLI state overrides", () => {
    const turnDone = normalizeHookEvent(
      { agent: "codex" },
      { type: "agent-turn-complete", "thread-id": "thr_1", cwd: "E:\\StarCried\\app" },
    );
    expect(turnDone.name).toBe("Codex");
    expect(turnDone.state).toBe("completed");
    expect(turnDone.sessionTitle).toBe("app");
    expect(turnDone.shouldLaunch).toBe(false);

    const explicit = normalizeHookEvent(
      { agent: "codex", state: "working", tool: "run_command", title: "build" },
      undefined,
    );
    expect(explicit.state).toBe("working");
    expect(explicit.activity).toBe("command");
    expect(explicit.toolName).toBe("run_command");
    expect(explicit.sessionTitle).toBe("build");
  });

  it("produces deterministic RFC 4122 v4 opaque references and classifies tools", () => {
    const a = deterministicSourceId("seed-a");
    const b = deterministicSourceId("seed-a");
    const c = deterministicSourceId("seed-b");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(isOpaqueRef(a)).toBe(true);

    expect(toolActivity("run_command")).toBe("command");
    expect(toolActivity("default_api:exec_command")).toBe("command");
    expect(toolActivity("apply_patch")).toBe("editing");
    expect(toolActivity("functions.edit_file")).toBe("editing");
    expect(toolActivity("read_file")).toBe("reading");
    expect(toolActivity("grep_search")).toBe("searching");
    expect(toolActivity("web_search")).toBe("searching");
    expect(toolActivity("custom_tool")).toBe("tool");
  });

  it("generates Antigravity snippets without PreToolUse and Codex TOML snippets", () => {
    const opts = { cliPath: "E:\\StarCried\\cli.js", nodePath: "node" };
    const hooks = antigravityHooksConfig(opts);
    const starliteHook = hooks.starlite as Record<string, unknown>;
    expect(starliteHook.PreToolUse).toBeUndefined();
    expect(starliteHook.SessionStart).toBeDefined();
    expect(starliteHook.PostToolUse).toBeDefined();
    expect(starliteHook.Stop).toBeDefined();

    const mcp = antigravityMcpConfig(opts);
    expect((mcp.mcpServers as Record<string, unknown>).starlite).toBeDefined();

    const toml = codexConfigTomlSnippet(opts);
    expect(toml).toContain("[mcp_servers.starlite]");
    expect(toml).toContain('"codex"');
  });
});
