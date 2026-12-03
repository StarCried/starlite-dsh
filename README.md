# StarLite for DSH

简体中文 · [English](README.en.md)

把自己的 VRM 桌面角色带到 **DeepSeek Harness (DSH)**、**Codex** 与 **Antigravity**（含本机与 Remote SSH）：安静待机，用动作和气泡同步多 Agent 工作状态，支持头顶切换器悬停预览与精准切窗，也能直接在气泡里回答 DSH 会话的选择题。

**[先看模型效果](https://starcried.github.io/)**：无需安装，用桌面浏览器体验博客中的微光；DSH、Codex 与 Antigravity 的工作状态同步、多窗口切窗与问答气泡需按下方方式安装。

[最新正式版](https://github.com/StarCried/starlite-dsh/releases/latest)，需要 **Windows 11 x64 + WebView2**。原生支持 **DSH**（官方 Windows 桌面版、Windows 原生 CLI/Web、WSL2）、**Codex**（MCP + Hooks）与 **Antigravity**（MCP + Hooks + 公钥免密 Remote SSH），可单独安装，也可多 Agent 并行协作。[版本变化](packages/dsh-plugin/CHANGELOG.md) · [本地 Agent 与 SSH 接入指南](docs/agent-integration.md)

**快速开始**：[自己安装](#安装并体验微光) · [让 Agent 安装](#让-agent-帮你)

## 安装并体验微光

### DSH（官方 Windows 桌面版 / CLI/Web / WSL2）

**官方 Windows 桌面版**：打开侧栏「插件 → 添加插件」，填入 `dsh-starlite`，安装后启用；如 DSH 提示需要重启，请从托盘退出后重新打开。

**CLI/Web（Windows 或 WSL2）**：给平时使用的 DSH profile 安装插件，然后启动：

```sh
dsh plugin --profile web add dsh-starlite
dsh --profile web
```

把 `web` 换成自己的 profile。**只安装这一个插件**：启动 DSH 后自动准备 Windows 桌宠，并默认使用微光。资源尚未缓存时自动下载，模型、动作和状态映射一起配置；已有 VRM 模型和偏好保留。

### Codex / Antigravity（可独立使用，也可与 DSH 并行）

不安装 DSH 也能直接使用。在 Windows 终端全局安装 `dsh-starlite`，然后按所用 Agent 生成接入配置（已有 DSH 插件可直接复用其中的 `dist/bridge.js`）：

```powershell
npm install -g dsh-starlite
starlite-bridge snippet codex
# 或 Antigravity（本机）：
starlite-bridge snippet antigravity
# Antigravity 远端 Linux SSH 主机（公钥免密 / ssh-agent）：
starlite-bridge ssh-install <host>
```

按输出提示完成配置并重启对应 Agent 后，首次连接会自动准备 Windows 桌宠与默认微光；任意已接入的 Agent 启动时按需唤起桌宠，所有 Agent 全部退出后自动退出释放资源（空闲零占用）。详细步骤见 [本地 Agent 与 SSH 接入指南](docs/agent-integration.md)。

以后只需正常启动你的 DSH、Codex 或 Antigravity，桌宠随之出现。无需另装桌宠软件、手动解压模型或填写 EXE 路径。程序使用系统 WebView2，不打包浏览器。

**使用微光即表示同意其独立许可；不同意请在模型列表选择「不显示模型」。** 每个模型都可查看自己的许可。当前仅启用 VRM，不提供 Inochi2D 导入和显示。

## 让 Agent 帮你

把下面这段发给正在使用的 **DSH**、**Codex** 或 **Antigravity**，它会按文档识别你的环境并完成安装：

```text
请先阅读以下对应文档，为我正在使用的 Agent 安装 npm 已发布的 dsh-starlite：
- 若为 DeepSeek Harness (DSH)：阅读 https://github.com/StarCried/starlite-dsh/blob/main/docs/user-guide.md
  识别 Windows 桌面版、Windows CLI/Web 或 WSL2 及实际 profile，使用对应插件入口安装，不升级 DSH、不另开第二个 Host。
- 若为 Codex 或 Antigravity（含 Remote SSH）：阅读 https://github.com/StarCried/starlite-dsh/blob/main/docs/agent-integration.md
  使用 starlite-bridge snippet / ssh-install 生成并合并对应 MCP 与 Hooks 配置。
保留已有模型和偏好，完成不调用付费模型 API 的本地检查，最后告诉我如何启动和打开设置。
```

<details>
<summary>只想先了解用法？复制这个提示词</summary>

```text
请阅读 https://github.com/StarCried/starlite-dsh/blob/main/docs/user-guide.md 和 https://github.com/StarCried/starlite-dsh/blob/main/docs/agent-integration.md
结合我正在使用的 DSH / Codex / Antigravity 环境，简要说明如何安装、启动、升级、换模型和设置气泡。
这次只解释，不安装或修改配置。
```

</details>

## 日常操作

- **单击**：互动并在已连接 DSH 时显示 DeepSeek 余额（支持账号登录和 API Key，API 模式另显示今日用量估算）；仅运行 Codex / Antigravity 时只触发角色互动，不误查余额。
- **双击**：优先打开有未读提醒或最新完成对话的 Agent 窗口（支持 DSH / Codex / Antigravity 多工作区及 SSH 主机精准切窗）；没有完成记录时打开当前活跃会话或 DSH。DSH 桌面版在应用内打开，CLI/Web 在浏览器中打开。
- **拖动身体**：移动桌宠，透明背景允许点击后面的程序。
- **悬停工具条**：靠近模型时，脚下显示缩小／放大、开关气泡或暂时隐藏按钮（从托盘恢复显示）；头顶居中显示所有在线 Agent 官方图标——**工作中带星轨流光动效，后台有对话完成时带未读红点且二者可共存；悬停工作中的图标可即时切换气泡预览该 Agent 状态**，点击直达对应窗口（Antigravity 本机与 Remote SSH 会话聚合在同一图标下，气泡标注项目与主机名）。
- **右键身体**：调整大小、帧率、跟随和气泡，或恢复默认位置；「更多设置」和托盘可打开完整设置，切换或导入模型。
- **中键拖动身体**：环绕检视模型，松开保留视角，短按中键返回。提示 3 秒后收起；头眼光标跟随暂时关闭，动画、气泡及 Agent 接管照常，退出后恢复原有跟随设置。
- **等待回答时**：DSH 普通问题可直接在气泡中选择或输入；工具权限审批始终保留在各自 Agent 原界面中处理。

## 进阶使用

[本地 Agent 与 SSH 接入](docs/agent-integration.md) · [安装、升级与卸载](docs/user-guide.md) · [自定义模型与动作](docs/model-import.md) · [气泡与互动](docs/companion-interactions.md) · [下载与联网说明](docs/network-and-storage.md) · [开发说明](docs/development.md)

提供可选的[会话控制](docs/session-control.md)（默认关闭）：允许 **DSH**（内置原生工具）以及 **Codex / Antigravity**（通过 MCP）在经你授权后临时用角色的动作和气泡与你互动。

添加自己的标准人形 VRM：无动作时使用自带的基础待机，有动作时自动列出供映射。眨眼和眼球跟随按模型能力启用，缺少对应配置仍可使用；不再需要的模型可在卡片上移除，源文件保留。

DSH 一次连接一个 Host（切换时停止原 Host，桌面版从 DSH 托盘退出），同时可与本机 Codex、本机及多台 Remote SSH Antigravity 并行连接到同一个桌宠本机 Hub；所有 Agent 正常退出后自动释放连接。

程序采用 [BSD-2-Clause](LICENSE)。微光与蓝色大肥鱼均为独立授权、单独下载的 VRM，不包含在 npm 程序包内。
