# 通用本地 Agent 接入指南（Codex / Antigravity / MCP）

简体中文 · [English](agent-integration.en.md)

StarLite 桌宠内置了轻量本机 Loopback Hub，可与 **DSH**、**Codex**、**Antigravity** 以及任何支持 **MCP (stdio)** 或 **Lifecycle Hooks** 的本地 Agent 同时协作。

## 核心特点

- **空闲零资源占用**：任意已接入的 Agent 启动时自动按需唤起桌宠；所有已接入 Agent 全部退出后，桌宠自动终止进程并清理运行态文件，平时 0 内存 / 0 CPU / 0 GPU 占用。
- **多 Agent 并行调度与精准切窗**：多个 Agent 同时工作时，按统一优先级自动切换气泡与动作（`出错 > 等待确认 > 受阻 > 工作中 > 思考中 > 已完成 > 待机`）；鼠标靠近角色时头顶居中显示所有在线 Agent 的官方图标（后台有任务完成或待确认时显示未读红点，切到对应窗口后自动消除），点击图标或双击角色可直达对应窗口，并支持同 Agent 多工作区窗口的精准匹配。
- **DSH 完整保留与无感重连**：DSH 的余额查询、气泡内选择题回答与会话跳转完全保留；桌宠重启或升级后，已开启的 DSH 会在不抢占其他 DSH Host 的前提下通过鉴权本机 Hub 自动重连；非 DSH 来源自动优雅降级，不误触发余额查询。
- **克制边界与隐私**：不内置 LLM 推理、不保存人格或聊天记录、不读取或拦截工具权限审批。Hook 仅上报抽象工作状态、语义化工具类别、工作区目录名或本机 Codex 会话标题，绝不发送提示词、工具参数或完整文件路径。

## 快速生成配置片段

在 Windows 11 x64 上安装 Node.js 24 和 WebView2，然后在 PowerShell 运行：

```powershell
npm install -g dsh-starlite
starlite-bridge snippet codex
```

Antigravity 用户将末尾的 `codex` 换成 `antigravity`。将输出中的 Prompt 发给对应 Agent，或按输出合并配置。Codex 用户还需在 `/hooks` 中审核钩子。重新启动 Agent 后，首次连接会准备 Windows 桌宠，并从 GitHub 获取默认微光，适用[模型专属许可](https://github.com/StarCried/starlite/blob/main/docs/weiguang-license.md)。

如果已经安装 DSH 插件，也可以直接在 DSH profile 目录运行：

```powershell
node node_modules/dsh-starlite/dist/bridge.js snippet codex
```

将 `codex` 改为 `antigravity` 可生成对应配置。输出包含本机路径。源码开发时可以从仓库运行：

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

### Antigravity Remote SSH 支持（公钥免密 / `ssh-agent`）

当你在 Windows 上用 Antigravity 通过 SSH 连接 `~/.ssh/config` 中的远程 Linux 服务器时：

1. **一键为目标主机安装远端插件**（仅需对每台服务器执行一次，使用本机公钥免密连接，不修改 `~/.ssh/config`）：
   ```powershell
   starlite-bridge ssh-install <host>
   ```
   （源码开发时运行 `node packages/agent-bridge/dist/cli.js ssh-install <host>`；也可以在远端 SSH 窗口安装 `dsh-starlite` 后运行 `starlite-bridge snippet antigravity --remote`。）
2. **全自动按需连接**：之后只要打开该主机的 Antigravity SSH 窗口，本机 StarLite 会自动通过 OpenSSH stdio 建立远端私有 Unix Socket 中继（不开 TCP 端口，不外泄本机 Token）；所有对应 SSH 窗口关闭后自动断开清理。
3. **本机与多台 SSH 窗口并行**：
   - 头顶栏仍保持单个 Antigravity 图标聚合所有本机与 SSH 会话，支持工作动效与后台完成红点共存、悬停预览气泡；
   - 气泡会显示项目名与主机标识（如 `StarCried · gpu-1`，隐私模式下自动全部隐藏）；
   - 点击图标或双击角色会按主机标识与项目名精准切回对应的本机窗口或指定 SSH 窗口；切换到一个 SSH 窗口时不会误消本机或其他 SSH 主机的后台完成红点。

---

## 3. 可选环境变量（隔离测试 / 自定义路径）

- `STARLITE_EXE`：指定自定义桌宠 `.exe` 路径（用于测试本地未发布的隔离构建，不干扰日常 DSH 环境）。
- `STARLITE_HUB_FILE`：指定隔离的运行态描述文件路径（需与桌宠端一致）。
