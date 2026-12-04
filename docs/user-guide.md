# StarLite 安装与使用指南（DSH / Codex / Antigravity）

简体中文 · [English](user-guide.en.md)

需要 Windows 11 x64、WebView2，并搭配以下任一种（或多种并行）Agent：**DeepSeek Harness (DSH)**（官方 Windows 桌面版、Windows 原生 CLI/Web、WSL2 CLI/Web）、**Codex** 或 **Antigravity**（本机与公钥免密 Remote SSH）。只安装一个 `dsh-starlite` 包：桌宠由插件或桥接按需准备和启动，不需要独立安装器、管理员权限或手动设置 EXE 路径。

安装 `dsh-starlite` 默认使用 `latest`；需要固定版本时，使用 `dsh-starlite@版本号`，版本号见[正式发行](https://github.com/StarCried/starlite-dsh/releases)。[本地 Agent 与 SSH 接入](agent-integration.md) · [版本变化](../packages/dsh-plugin/CHANGELOG.md) · [兼容性与验收](dsh-compatibility.md) · [升级与排错](upgrade.md)

## 安装

### Codex / Antigravity（含 Remote SSH，可独立使用或与 DSH 并行）

不安装 DSH 也能直接使用。在 PowerShell 全局安装 `dsh-starlite`，按所用 Agent 生成并合并 MCP / Hooks 配置（已有 DSH 插件时可直接复用其中的 `dist/bridge.js`）：

```powershell
npm install -g dsh-starlite
starlite-bridge snippet codex
# 或 Antigravity（本机）：
starlite-bridge snippet antigravity
# Antigravity 远端 Linux SSH 主机（公钥免密 / ssh-agent）：
starlite-bridge ssh-install <host>
```

重启对应 Agent 后，首次连接会自动准备 Windows 桌宠并按需获取微光；所有已接入 Agent 全部退出后桌宠自动退出，空闲零占用。完整步骤与排错见 [本地 Agent 与 SSH 接入指南](agent-integration.md)。

### DSH：官方 Windows 桌面版

在侧栏打开「插件 → 添加插件」，输入 `dsh-starlite`，点击安装并启用。若提示需要重启，从 DSH 托盘完全退出后重新启动。桌面版自带运行时和包管理器，不要求另外安装 Node.js 或 pnpm。

桌面版使用独立的 `desktop` profile。CLI/Web 或 WSL 中已安装的插件不会自动出现在桌面版，需要在桌面版再安装一次；两边沿用同一 Windows 用户的 StarLite 模型与偏好。Windows 与 WSL 的 DSH 主目录通常也不同，不会自动同步会话或凭据。

若通过命令行管理桌面插件，先启动一次 Desktop 初始化 profile，再完全退出 Desktop。使用 Desktop「管理 dsh 命令」注册的内置命令：

```powershell
dsh plugin --profile desktop add dsh-starlite
```

安装后重新打开 Desktop。独立 npm 安装的 `dsh` 不能管理受管 `desktop` profile，也不能用 `dsh --profile desktop` 启动桌面应用。

### Windows 原生 CLI/Web

在 PowerShell 为日常 profile 安装插件，再启动：

```powershell
dsh plugin --profile web add dsh-starlite
dsh --profile web
```

### WSL2 CLI/Web

在 WSL 终端安装并启动：

```bash
dsh plugin --profile web add dsh-starlite
dsh --profile web
```

将 `web` 换成自己使用的 profile。WSL 需要启用 Windows 互操作。

如果同一 profile 曾安装旧名桥接，先移除旧包，避免同时运行两份：

```bash
dsh plugin --profile web remove dsh-inochi2d-pet
```

此操作不删除 Windows 用户模型与设置。在 DSH 侧栏「插件」查找 `dsh-starlite`；旧版 DSH 在设置的插件列表中查看。桌宠设置位于 Windows 托盘中的 StarLite。

## 启动与模型许可

插件验证随包提供的 Windows 程序，将其准备到 Windows 用户缓存，再下载独立授权的微光 VRM。下载地址、长度及 SHA-256 固定在程序清单中；检查失败不会导入或替换模型，也不会阻止 DSH 启动。

具体访问域名、触发条件、缓存路径及停用方式见[下载与联网说明](network-and-storage.md)。npm 安装本身不会运行模型下载脚本。

**默认使用微光，使用即表示同意其独立许可；不同意请在模型列表选择「不显示模型」。** 无需首次确认，模型、动作、角色配置与状态映射自动配置。模型卡片可查看许可；不显示这一选择会保存，之后启动不下载默认资源、不显示或渲染模型。DSH 继续正常运行。

已经配置的 VRM 模型、映射、显示、隐私和气泡偏好保留。DSH 不启用 Inochi2D 导入与显示；旧模型文件和偏好保留，微光准备成功后可使用默认微光。

程序和微光独立授权、独立传输；npm 插件不包含微光角色外观。程序自带基础待机和三个可选通用动作，蓝色大肥鱼可在模型列表中选择获取。Windows 程序使用系统 WebView2，不打包浏览器。目前程序未签名；单独下载 Windows 程序时请核对项目 Release 来源与 SHA-256，不关闭系统防护。

日常只需：

```bash
dsh --profile web
```

桌面版以后直接打开应用即可；CLI/Web 继续使用上面的命令。桌宠连接 DSH 后显示。单独打开缓存中的 Windows 程序可以调整设置，但不会启动 DSH。程序更新随插件版本更新，不在后台自动更新。

一次连接一个 Host。桌面版的 × 只隐藏主窗口，Host 和桌宠继续运行；请从 DSH 托盘选择退出。正常退出时，桌宠立即退出；若已有另一个 Host 排队，则立即移交连接。另一个仍在运行的 Host 不会被抢占，只保留第一个等待连接。异常断线才隐藏、暂停并保留 60 秒重连期，到期后连接等待者或退出；原 Host 恢复则继续原连接。停滞连接的检测最多另需 45 秒。

## DSH 版本

已有 DSH 无需重装或自动升级。WSL 验收基线为 `0.1.5-rc.1`；该版本的插件管理器需要环境中可用的 `pnpm`，按 DSH 自己的安装要求准备即可。StarLite 使用者不需要 Rust 或 Blender。

桌面安装包与 npm/source 版本不一定同步。实际验收版本、已通过范围与剩余项见 [兼容性记录](dsh-compatibility.md)；后续升级 DSH 应核对对应版本。

## 日常操作

可在右键菜单「显示 → 环境光」调整周边颜色与明暗适配，功能默认开启，默认强度为 100%，可调整到 0%–200%。已有个人强度和明确关闭的设置会保留。100% 沿用此前的完整效果，超过 100% 会进一步增强染色和明暗变化：100% 时光照倍率范围为 80%–110%，200% 时可扩展至 60%–120%，不代表屏幕像素亮度按同一比例变化。强度为 0 或关闭时恢复原灯光。调整立即生效，不重新加载模型；完整设置页也有相同开关。只在本机低频取色，详见[本地数据说明](network-and-storage.md#存储与进程)。

- **拖动／设置**：拖动模型身体；周围透明区域允许点击后面的程序。右键身体打开快捷菜单，可恢复默认位置、调整大小与开关；「更多设置」或托盘打开完整设置。开启全窗口穿透后可用托盘恢复。
- **找回角色**：托盘「复位模型」将角色移回主屏工作区右下角、恢复默认镜头并显示角色。不会清空模型、大小、姿态调节或暂停设置。右键菜单「恢复默认位置」则放回角色所在屏幕的右下角。
- **悬停工具条与头顶 Agent 切换器**：靠近模型时，脚下显示缩小／放大、气泡开关与暂时隐藏按钮；头顶居中显示所有在线 Agent（DSH / Codex / Antigravity）官方图标，工作中带星轨流光动效，后台任务完成时带未读红点且二者可共存，鼠标悬停在工作中的图标上可即时预览该 Agent 气泡，点击直达对应窗口（Antigravity 本机与 Remote SSH 会话聚合在同一图标下，气泡显示项目与主机标识）。
- **单击**：待机时随机回应；已连接 DSH 时同步显示官方 DeepSeek 余额与今日 DSH 用量估算（工作时只查费用，等待答题时费用不会覆盖表单）；仅使用 Codex / Antigravity 时只触发角色回应，不误查 DSH 余额。
- **双击**：优先打开有未读提醒或最新完成对话的 Agent 窗口（支持 DSH / Codex / Antigravity 多工作区及 SSH 主机精准切窗）；没有完成记录时打开气泡所指会话或 DSH 主界面。DSH 官方桌面版在应用内导航，CLI/Web 打开浏览器。断线、目标失效或桌面客户端未就绪时显示不可用，不跳到其他会话或另一个浏览器界面。
- **气泡**：默认精简模式为标题＋状态（Remote SSH 额外展示主机名）；详细模式额外显示经过限制的思考／输出。DSH 普通用户问题可以直接单选、多选或输入；工具权限审批始终保留在各自 Agent 原界面中处理。
- **动作**：只有待机循环。其他状态动作各播放一次再回待机；任务忙碌时不会触发点击或偶发动作。思考和输出共用工作动作，新状态可以打断旧动作。待机时，单击可以打断偶发动作或上一次点击回应，两次有效点击至少间隔 0.5 秒；尚未结束的状态动作仍优先播放，偶发动作不会打断点击回应或状态动作。
- **隐藏会话内容**：隐藏标题、SSH 主机名、思考／输出、输入题目和费用，只显示固定状态；需要回答时转到 DSH。原始用户提示、普通工具参数／结果、真实会话 ID 和 API Key 都不会转发给桌宠。单独开启[会话控制](session-control.md)后，StarLite 展示工具会传递受限动作、文字及临时布局指令；隐藏会话内容时仍禁止自定义文字。

DSH 桥接随 Host 销毁或插件停用。正常关闭后，无排队 Host 且无其他活跃 Agent（Codex / Antigravity）时桌宠立即退出，有排队 Host 时移交连接。异常断线保留原 Host 的 60 秒重连期；失去心跳时先经过最多 45 秒检测。关闭桌面主窗口不会销毁 Host。桌宠界面仅运行在 Windows 11 x64（暂不支持 macOS/Linux 本地桌宠或远程 DSH Host）；Antigravity 远端 Linux SSH 主机已通过本机公钥 OpenSSH stdio 中继支持，见[本地 Agent 与 SSH 接入指南](agent-integration.md)。

支持官方限时问题：气泡显示 DSH 剩余的秒数，到时交由 DSH 继续；仍允许补答的问题显示「DSH 已继续处理，仍可补答」，工作状态和动画不因此暂停。新的前台问题优先显示。「转到 DSH 回答」成功打开会话后才交还目标问题；失败保留选择和草稿，可重试或继续回答，不影响其他会话的新题。开启隐私或断线也会释放答题权，旧表单不能重复提交。旧 DSH 没有这些接口时仍可回答原有普通问题。

## 换模型和动作

从托盘打开设置，点击模型卡片即可切换；各模型保留自己的动作映射。点击列表末尾的「添加 VRM 模型」，直接选择一个 `.vrm`，检查通过后自动加入并切换，无需额外确认或保存。失败保留原模型。需要了解骨骼、眨眼和动作要求时，点击「查看导入说明」；各模型都有独立的许可入口。显示偏好和动作映射修改后自动保存。

卡片的「移除」会在确认后移除该模型和动作映射，清理程序管理的导入副本，保留原始 VRM 文件；正在使用的模型被移除时切为「不显示模型」，不会自动选用其他模型。微光同样可以移除，重启后不会自动重新添加或下载。之后需要时，可再次选择示例卡片并重启 DSH 获取，或通过「添加 VRM 模型」导入自有文件。示例的更新方法见[升级与支持](upgrade.md#更新示例模型)。

没有动作的标准人形 VRM 自动使用程序自带的基础待机，提供放松站姿、轻呼吸和限角头部跟随。眨眼和眼球跟随是可选功能，分别依赖有效的 blink 表达和 lookAt 映射；缺少时仍可使用模型，只停用对应行为。模型内的标准 glTF 动作会自动列出，可按需映射到应用状态、点击和偶发互动。另提供好奇探头、开心招手、困倦惊醒三个通用动作供选择，不自动修改已保存的事件映射。详见 [模型导入](model-import.md)。

不同身材的模型可在设置中展开「姿态与跟随」，微调双臂、对称掌心、手腕抬高、手部张合与独立头眼灵敏度。调节按模型自动保存，用于程序默认站姿；三个内置互动动作也以当前选用的 Idle 姿态开始和结束，沿用默认站姿的调节结果。原始 VRM、模型自带和外部导入动作不被修改；每项都可还原。更多参数与适用范围见[升级说明](upgrade.md#模型姿态与跟随alpha2-起)。

## 费用信息

在支持账号服务的 DSH 中登录 DeepSeek，单击模型即可查询账号余额，无需配置 API Key。卡片标明来源，分别显示充值余额与赠金；不同币种不会相加。余额缓存 60 秒，不发起付费模型请求。

已登录账号优先；未登录或旧版 DSH 没有账号服务时，继续使用已配置的官方 API Key。支持默认 `deepseek-official` 和可选 `deepseek` 路由，两者都有凭据时使用默认路由。账号查询失败时不会改查可能属于另一个账户的 API Key。登录、退出与更换凭据会清除缓存；失败或缺失的钱包不会显示为零。账号查询可能需要约 30 秒。

账号模式的消费金额以 DSH 的用量页为准；StarLite 不将 API Key 价格套用到账号扣费。账号登录令牌由官方 Host 服务处理，StarLite 只取得余额；登录令牌、API Key 和账号个人资料均不传给桌宠。

API Key 模式保留「今日 API 用量估算」和北京时间高峰／空闲徽标。估算包含当前 profile 中可用的官方 API 请求，不能视作单个账户账单，也不能将更换 Key 前的历史可靠归属到新账户。未知模型、网关或不完整用量会显示限制；未完成请求、账号登录请求和其他应用不包含在内。

## 升级与卸载

停止 DSH 和桌宠后，更新同一 profile 中的 `dsh-starlite` 插件，再启动 DSH。桌面版也可从插件页按 DSH 提示更新／重新安装并重启。插件自动准备对应版本的 Windows 程序，用户模型、映射与偏好继续沿用。不要同时安装新旧桥接。

卸载插件：

```bash
dsh plugin --profile web remove dsh-starlite
```

退出 Windows 托盘中的 StarLite 后即可停止桌宠。插件准备的程序缓存与 AppData 用户模型／设置彼此独立；卸载插件不会主动删除用户模型和设置。如需清理用户数据，应另行确认后删除。

桌面版从侧栏「插件」停用或卸载；也可完全退出 Desktop 后使用其内置 `dsh plugin --profile desktop remove dsh-starlite`。

## 常见情况

- **没有自动出现**：确认当前 Host/profile 已安装并启用插件、系统已有 WebView2；WSL 还需 Windows 互操作。检查 DSH 的插件提示或从托盘打开设置；有另一 Host 正连接时先退出它。
- **首次下载失败**：检查能否访问清单中固定的 HTTPS 模型地址，稍后重启 DSH 可重试。检查失败不会导入或替换模型，DSH 可以继续使用。
- **微光显示「待下载」**：选择微光后重启 DSH，插件会自动下载资源。选择「不显示模型」时不会下载。
- **模型完全不动（无呼吸、摆尾、视线跟随和拖动惯性，但中键仍可旋转视角且气泡正常）**：通常是因为 Windows 系统的「动画效果」处于关闭状态（除了手动在系统设置关闭外，使用 **ToDesk / RDP 等远程控制软件**时，远控程序也可能为了节省带宽而在内存中临时关闭 `ClientAreaAnimation`／视觉效果），导致 WebView2 命中 `prefers-reduced-motion: reduce`，StarLite 遵循系统无障碍偏好自动暂停模型动画。打开 Windows **设置 → 辅助功能 → 视觉效果 → 开启「动画效果」**（或断开远控／关闭远控软件的“禁用视觉效果”选项）后即可立即恢复，无需重启桌宠。
- **动作、眼球或眨眼不正确**：检查 VRM humanoid、lookAt 和 blink 映射及导出结果。只有文件或骨骼名字正确并不足够，VRM 内必须实际配置对应映射。
- **程序缓存损坏、重装后仍不出现**：先完全退出所有 DSH 和 StarLite。在 Windows 文件资源管理器打开 `%LOCALAPPDATA%\StarCried\StarLite\companions`，只删除出错的「版本号－哈希」子目录，再启动 DSH，插件会重新准备程序；默认模型尚未缓存时需要重新下载。不要删除 `%APPDATA%\com.starcried.dsh-inochi2d-pet`，那里保存导入模型、映射和偏好。WSL 也使用同一个 Windows 程序缓存，无需重配模型。
- **余额未配置／不可用**：先确认卡片来源。账号模式检查 DSH 登录状态与网络；API 模式检查官方 API Key 与端点。查询失败后可稍后再次单击；旧版 DSH 未提供账号服务时需升级 DSH，或继续使用 API Key。

开发者构建、本地 tarball 验收与本机资源服务见 [开发说明](development.md)。
