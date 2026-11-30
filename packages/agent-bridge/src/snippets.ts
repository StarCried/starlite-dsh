export interface SnippetOptions {
  readonly cliPath: string;
  readonly nodePath?: string;
  readonly executablePath?: string;
}

export function antigravityMcpConfig(options: SnippetOptions): Record<string, unknown> {
  const args = [options.cliPath, "mcp", "--agent", "antigravity"];
  if (options.executablePath) args.push("--exe", options.executablePath);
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
  const exeFlag = options.executablePath ? ` --exe ${quoteIfNeeded(options.executablePath)}` : "";
  const cmd = `${nodeBin} ${quoteIfNeeded(options.cliPath)} hook --agent antigravity${exeFlag}`;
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
    "请帮我在 Codex 中接入 StarLite 桌面角色 MCP（保留我现有的 notify、plugins 和其他 mcp_servers 配置）：",
    "在 `~/.codex/config.toml` 末尾追加：",
    "```toml",
    codexConfigTomlSnippet(options),
    "```",
  ].join("\n");
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
}
