# 下载、联网与本地存储

简体中文 · [English](network-and-storage.en.md)

StarLite 不在 npm 安装阶段运行模型下载脚本。npm 包携带 Windows 程序；示例 VRM 独立授权，在首次启动 DSH 或任意已接入 Agent（Codex / Antigravity）后按需获取。下载不是模型推理，不发送提示词，也不消耗模型 token。

## 插件发起的请求

| 用途 | 何时发生 | 目标与数据 |
| --- | --- | --- |
| 示例模型 | 启动时选中的示例尚未导入，或用户已请求更新该示例；且下载缓存缺失或校验失败 | 对程序清单中固定的 GitHub Release VRM 地址发送 HTTPS GET；允许跳转至 `release-assets.githubusercontent.com`。不携带 Cookie、API Key 或会话内容 |
| DeepSeek 登录账号余额 | 用户打开费用卡，DSH 账号已登录，且余额缓存过期 | 调用官方 Host 的 `deepseekAccount.getBalance`；由 DSH 向其配置的 Platform origin 的 `/api/v0/users/get_user_summary` 查询充值与赠金。登录令牌由 DSH 处理，不交给 StarLite 或桌宠。余额缓存 60 秒 |
| DeepSeek API Key 余额 | 未登录／无账号服务，已配置支持的官方 API Key，用户打开费用卡且缓存过期 | GET `https://api.deepseek.com/user/balance`；仅向该官方端点发送 DSH 中已有的 API Key，不允许重定向。余额缓存 60 秒 |
| 桌宠状态与答题 | DSH 与桌宠运行期间 | 本机 `127.0.0.1` 随机端口，进程级临时令牌认证；状态、受限文字及用户主动提交的回答留在本机链路 |
| 通用 Agent 本机 Hub（Codex、Antigravity 等） | 桌宠与外部 Agent 桥接（`starlite-bridge`）运行期间 | 桌宠监听本机 `127.0.0.1` 随机端口并要求进程级 Bearer Token，在运行期间于 `%LOCALAPPDATA%\com.starcried.dsh-inochi2d-pet\hub.json` 写入端口、令牌与 PID，退出时删除。接收工作状态、工具名、项目目录名和可选控制指令。Codex 桥接可从本机会话标题索引读取当前标题，交给本机桌宠显示，不传输提示词、工具参数或完整路径 |
| Antigravity SSH 远端中继（按需） | 本机打开了对应 `~/.ssh/config` 中精确 `Host` 的 Antigravity SSH 窗口，且远端已显式安装 StarLite 插件 | 桌宠按需调用本机 OpenSSH（`ssh -T -o BatchMode=yes`，仅公钥免密 / `ssh-agent`，不修改 `~/.ssh/config`），通过 SSH stdio 通道在远端用户私有目录 `~/.cache/starlite/`（`0700`）建立 `0600` Unix Socket 中继；不在远端开放 TCP 端口，不向远端传递本机 Hub 端口或主令牌，且禁止远端访问 `/v1/dsh/connect`。对应 SSH 窗口全部关闭后自动断开并清理 |
| 可选会话控制 | 用户开启且 DSH 或 MCP Agent 会话调用 StarLite 工具时 | 使用认证本机连接，传递模型动作目录、受限展示指令、纯文字气泡和完成回执；不传模型文件、屏幕像素或真实会话 ID |

这些是插件自身的行为，不涵盖 DSH 执行用户任务时产生的模型或工具请求。StarLite 没有遥测或后台检查更新服务。打开项目链接、外部浏览器或 DSH 界面属于用户触发的导航。

会话控制不创建新模型服务；LLM 使用这些工具的调用与结果会遵循 DSH 原有的会话保存和服务商请求规则。StarLite 桌宠不另外记录自定义气泡或人格内容，也不连接 QQ、B 站等平台。控制权、临时布局和未完成指令仅保留在内存中。

下载 URL、文件长度与 SHA-256 在随包发布的 `assets/windows-x64/manifest.json` 中固定，模型不是从任意“最新版本”地址获取。程序限制大小、超时和跳转，校验通过后才提交临时文件；下载失败不导入模型、不阻止 DSH 启动。只获取尚未导入的已选示例，以及用户明确请求更新的已安装示例；不会后台查找新版本。

## 存储与进程

「环境光」默认开启，可在右键菜单或设置中关闭，已有明确关闭的设置会保留。开启时，Windows 桌宠每秒最多四次读取角色可视轮廓附近的小块屏幕颜色，每次最多八块 12×12 像素；避开角色、气泡、按钮和调试信息，不以整块透明窗口作为取色范围。仅将平均颜色和采样位置传给本机界面；不保存、记录或上传屏幕图像，也不发送给 DSH。隐藏、暂停、锁屏时停止取色。运行期间短暂取色失败会保留最近一次有效环境光，新颜色到达后平滑更新；关闭、暂停或切换模型时清除保留颜色。它近似周边环境，不能读取被模型遮住的下一层画面，也不改变桌宠的截图／录屏可见性。启用「显示调试信息」可查看实际参与取色的位置；位置由程序自动安排，调试框不拦截点击，也不参与颜色计算。

- Windows 程序与示例下载缓存：`%LOCALAPPDATA%\StarCried\StarLite\companions\<版本号-哈希>\`。缓存经过长度与 SHA-256 校验后复用；程序版本或来源变化可能需要重新准备程序。已经导入的示例直接从用户模型目录加载，升级程序不会重新下载它；模型卡片的「更新示例模型」是独立的主动操作。
- 用户导入模型、映射和偏好：`%APPDATA%\com.starcried.dsh-inochi2d-pet\`。标识沿用旧版以保留用户数据，不表示当前启用 Inochi2D。
- 插件会启动随包提供并校验的 Windows 桌宠 EXE。WSL2 使用 Windows 桌宠和 Windows 缓存，需要 WSL／Windows 互操作；无需第二套渲染程序。
- 用户删除模型不会删除源 VRM。勿为升级清空 AppData；清理步骤见[升级与排错](upgrade.md)。

## 如何不下载

DSH 未启动插件时不会下载示例。取消模型卡片中待处理的更新，并选择「不显示模型」或已导入的自定义 VRM 后，后续启动不会获取默认示例；首次使用默认微光会自动下载。完全不需要插件时，在 DSH 中停用或移除它。缓存有效时，动画和跟随可离线运行；余额查询需要联网。

## 给审阅者的核对入口

下载与重定向：[`bootstrap.ts`](../packages/dsh-plugin/src/bootstrap.ts)；余额请求：[`billing.ts`](../packages/dsh-plugin/src/billing.ts)；本机接口：[`server.ts`](../packages/dsh-plugin/src/server.ts)。发布件中的实际清单与源码应一起核对，不能只从压缩后的调用名称推断联网能力。

第三方目录的“未声明行为”可能指其静态扫描结果与运行时观察不一致，并非 DSH 的统一权限声明格式。应提供包版本、上述清单、访问域名及触发条件申请复核；这份说明本身不保证其自动扫描通过。不要添加目录未规定的 `dsh.permissions` 字段，也不要通过改名、延迟请求或隐藏下载来规避检测。
