import { codexActivityEvents } from "./hook.js";

export interface SnippetOptions {
  readonly cliPath: string;
  readonly nodePath?: string;
  readonly executablePath?: string;
  readonly remote?: boolean;
}

export function antigravityMcpConfig(options: SnippetOptions): Record<string, unknown> {
  const args = [options.cliPath, "mcp", "--agent", "antigravity"];
  if (options.remote) {
    args.push("--no-launch");
  } else if (options.executablePath) {
    args.push("--exe", options.executablePath);
  }
  return {
    mcpServers: {
      starlite: {
        command: options.nodePath ?? "node",
        args,
      },
    },
  };
}

export function antigravityHooksConfig(options: SnippetOptions): Record<string, unknown> {
  // Windows `cmd /c` strips the first and last quotes if multiple arguments are
  // quoted, breaking paths with spaces like `C:\Program Files\nodejs\node.exe`.
  const quoteIfNeeded = (value: string) =>
    /\s/u.test(value) ? `"${value.replace(/"/gu, '\\"')}"` : value;
  const nodeBin = options.nodePath && !/\s/u.test(options.nodePath) ? options.nodePath : "node";
  const trailingFlag = options.remote
    ? " --no-launch"
    : options.executablePath
      ? ` --exe ${quoteIfNeeded(options.executablePath)}`
      : "";
  const cmd = `${nodeBin} ${quoteIfNeeded(options.cliPath)} hook --agent antigravity${trailingFlag}`;
  // Deliberately omit PreToolUse so StarLite never interferes with Antigravity tool permissions.
  return {
    starlite: {
      SessionStart: [{ type: "command", command: cmd, timeout: 5 }],
      PreInvocation: [{ type: "command", command: cmd, timeout: 5 }],
      PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: cmd, timeout: 5 }] }],
      PostInvocation: [{ type: "command", command: cmd, timeout: 5 }],
      Stop: [{ type: "command", command: cmd, timeout: 5 }],
    },
  };
}

export function codexConfigTomlSnippet(options: SnippetOptions): string {
  const node = escapeTomlString(options.nodePath ?? "node");
  const cli = escapeTomlString(options.cliPath);
  const args = [`"${cli}"`, `"mcp"`, `"--agent"`, `"codex"`];
  if (options.executablePath) {
    args.push(`"--exe"`, `"${escapeTomlString(options.executablePath)}"`);
  }
  return [
    "# Add to ~/.codex/config.toml (preserves existing notify / plugins)",
    "[mcp_servers.starlite]",
    `command = "${node}"`,
    `args = [${args.join(", ")}]`,
  ].join("\n");
}

export function agentSetupPrompt(agent: "antigravity" | "codex", options: SnippetOptions): string {
  if (agent === "antigravity") {
    return [
      "请帮我接入 StarLite 桌面角色插件（仅修改 Antigravity 配置，不覆盖我已有配置）：",
      "1. 在 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 中合并以下 `starlite` 项：",
      "```json",
      JSON.stringify(antigravityMcpConfig(options), null, 2),
      "```",
      "2. 在 `~/.gemini/config/hooks.json` 中合并以下只读状态钩子（不注册 PreToolUse，不影响工具权限审批）：",
      "```json",
      JSON.stringify(antigravityHooksConfig(options), null, 2),
      "```",
    ].join("\n");
  }
  return [
    "请将 StarLite 合并到 Codex 配置中，保留已有设置和其他钩子，避免重复注册。",
    "在 `$CODEX_HOME/config.toml` 配置角色互动：",
    "```toml",
    codexConfigTomlSnippet(options),
    "```",
    "在同目录的 hooks.json 配置自动工作气泡，然后提醒我在 Codex 的 /hooks 中审核 StarLite 钩子：",
    "```json",
    JSON.stringify(codexHooksConfig(), null, 2),
    "```",
  ].join("\n");
}

export function codexHooksConfig() {
  return {
    hooks: Object.fromEntries(codexActivityEvents.map(event => [event, [{
      hooks: [{
        type: "mcp_tool",
        server: "starlite",
        tool: "starlite_activity",
        input: {
          event,
          session: "${session_id}",
          ...(event === "PreToolUse" ? { tool: "${tool_name}" } : {}),
        },
        timeout: 2,
      }],
    }]])),
  };
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
}
