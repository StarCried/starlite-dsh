# 通用本地 Agent 接入指南（Codex / Antigravity / MCP）

StarLite 桌宠内置了轻量本机 Loopback Hub，可与 **DSH**、**Codex**、**Antigravity** 以及任何支持 **MCP (stdio)** 或 **Lifecycle Hooks** 的本地 Agent 同时协作。

## 核心特点

- **空闲零资源占用**：任意已接入的 Agent 启动时自动按需唤起桌宠；所有 Agent 全部退出后，桌宠自动终止进程并清理运行态文件，平时 0 内存 / 0 CPU / 0 GPU 占用。
- **多 Agent 并行调度**：多个 Agent 同时工作时，按统一优先级自动切换展示（`出错 > 等待确认 > 受阻 > 工作中 > 思考中 > 已完成 > 待机`），双击角色或右键菜单可快速切回当前活跃的 Agent 窗口。
- **DSH 完整保留**：DSH 的余额查询、气泡内选择题回答与会话跳转完全保留；非 DSH 来源自动优雅降级，不误触发余额查询。
- **克制边界与隐私**：不内置 LLM 推理、不保存人格或聊天记录、不读取或拦截工具权限审批。Hook 仅上报抽象工作状态、安全工具名和工作区目录名，绝不发送提示词、工具参数或完整文件路径。

## 快速生成配置片段

构建 `agent-bridge` 后，可直接生成带本机绝对路径的配置与可复制提示词：

```powershell
pnpm --dir packages/agent-bridge build
node packages/agent-bridge/dist/cli.js doctor
node packages/agent-bridge/dist/cli.js snippet codex
node packages/agent-bridge/dist/cli.js snippet antigravity
```

---

## 1. 接入 Codex

在 `~/.codex/config.toml` 末尾追加 MCP 配置（保留原有的 `notify`、插件和其他 MCP 服务器）：

```toml
[mcp_servers.starlite]
command = "node"
args = ["E:\\StarCried\\starlite-dsh\\packages\\agent-bridge\\dist\\cli.js", "mcp", "--agent", "codex"]
```

- 启动 Codex 时，`starlite-bridge` 会自动按需唤起 StarLite 桌宠；关闭 Codex 后，MCP 子进程退出并通知桌宠自动释放。
- 在 StarLite 设置中开启「允许会话控制角色」后，即可在 Codex 中直接对它说：
  > 使用 StarLite 与我互动，先查看可用动作，再临时接管角色跟我打个招呼。

要让微光在你发消息时自动显示「思考中」和工具状态，运行上面的 `snippet codex`，把输出的 `hooks.json` 合并到 Codex 用户目录（默认 `~/.codex`）。在 Codex CLI 输入 `/hooks`，审核并信任调用 `starlite_activity` 的条目。重新打开本地 Codex 会话，开启桌宠的「显示气泡」，发一条普通消息即可测试。若刚升级过桥接程序，也请重启 Codex 以加载新版 MCP。

工作气泡使用本机 Codex 的生命周期事件，只显示状态和工具名。它们按会话区分，无需开启角色接管，也不需要更改已有的 `notify` 配置。接管期间角色仍优先展示接管会话的内容。[Codex Hooks 文档](https://developers.openai.com/codex/hooks)

---

## 2. 接入 Antigravity

Antigravity 同时支持 **MCP（主动控制）** 与 **只读生命周期 Hooks（被动状态反馈）**。

1. **MCP 配置**（合并至 `~/.gemini/config/mcp_config.json` 的 `mcpServers`）：
   ```json
   {
     "mcpServers": {
       "starlite": {
         "command": "node",
         "args": [
           "E:\\StarCried\\starlite-dsh\\packages\\agent-bridge\\dist\\cli.js",
           "mcp",
           "--agent",
           "antigravity"
         ]
       }
     }
   }
   ```
2. **被动状态钩子**（合并至 `~/.gemini/config/hooks.json`；刻意不注册 `PreToolUse`，绝不影响 Antigravity 工具权限审批）：
   ```json
   {
     "starlite": {
       "SessionStart": [{ "type": "command", "command": "node \"E:\\StarCried\\starlite-dsh\\packages\\agent-bridge\\dist\\cli.js\" hook --agent antigravity", "timeout": 5 }],
       "PreInvocation": [{ "type": "command", "command": "node \"E:\\StarCried\\starlite-dsh\\packages\\agent-bridge\\dist\\cli.js\" hook --agent antigravity", "timeout": 5 }],
       "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node \"E:\\StarCried\\starlite-dsh\\packages\\agent-bridge\\dist\\cli.js\" hook --agent antigravity", "timeout": 5 }] }],
       "PostInvocation": [{ "type": "command", "command": "node \"E:\\StarCried\\starlite-dsh\\packages\\agent-bridge\\dist\\cli.js\" hook --agent antigravity", "timeout": 5 }],
       "Stop": [{ "type": "command", "command": "node \"E:\\StarCried\\starlite-dsh\\packages\\agent-bridge\\dist\\cli.js\" hook --agent antigravity", "timeout": 5 }]
     }
   }
   ```
3. 也可直接使用随仓提供的 Antigravity 插件模板：`packages/agent-bridge/integrations/antigravity-plugin/`（包含 `plugin.json` 与 `skills/starlite-character/SKILL.md`）。

---

## 3. 可选环境变量（隔离测试 / 自定义路径）

- `STARLITE_EXE`：指定自定义桌宠 `.exe` 路径（用于测试本地未发布的隔离构建，不干扰日常 DSH 环境）。
- `STARLITE_HUB_FILE`：指定隔离的运行态描述文件路径（需与桌宠端一致）。
