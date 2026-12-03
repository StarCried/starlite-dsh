# StarLite for DSH

[简体中文](https://github.com/StarCried/starlite-dsh/blob/main/packages/dsh-plugin/README.md) · English

A lightweight VRM desktop companion for **DeepSeek Harness (DSH)**, **Codex**, and **Antigravity** (local and Remote SSH). Install one `dsh-starlite` package and the Windows companion plus Weiguang example are prepared automatically on first use—bring your own VRM whenever you like, with zero idle resource usage when all Agents exit.

[Latest release](https://github.com/StarCried/starlite-dsh/releases/latest). Requires Windows 11 x64 and WebView2. Supports **DSH** (official Windows Desktop, native Windows CLI/Web, and WSL2), **Codex** (MCP + Hooks), and **Antigravity** (MCP + Hooks + public-key Remote SSH), individually or side by side.

## Install

### DSH (Windows Desktop / CLI/Web / WSL2)

**Windows Desktop:** open **Plugins → Add plugin**, enter `dsh-starlite`, install, and enable. Fully exit through the DSH tray before restarting when requested.

**CLI/Web, in Windows or WSL:**

```sh
dsh plugin --profile web add dsh-starlite
dsh --profile web
```

Use your actual profile in place of `web`. No separate desktop installer, archive extraction, or EXE-path configuration is required. Existing models and preferences are retained. The program uses system WebView2 rather than bundling a browser.

### Codex / Antigravity (standalone or alongside DSH)

You can also use StarLite without DSH. Install `dsh-starlite` globally on Windows and generate the setup snippet (an existing DSH installation can reuse its bundled `dist/bridge.js`):

```powershell
npm install -g dsh-starlite
starlite-bridge snippet codex
# Or Antigravity (local):
starlite-bridge snippet antigravity
# Antigravity remote Linux SSH hosts (public-key / ssh-agent):
starlite-bridge ssh-install <host>
```

Follow the printed setup prompt and restart your Agent. The bridge prepares the companion and selected example on first use. [Local Agent & SSH setup](https://github.com/StarCried/starlite-dsh/blob/main/docs/agent-integration.en.md)

Using Weiguang means accepting its [separate license](https://github.com/StarCried/starlite-dsh/blob/main/docs/weiguang-license.en.md). Otherwise select **Hide model**. Each model has a View license entry. This version supports VRM only.

## Ask an Agent

```text
Read the matching guide below and install the published dsh-starlite for the Agent I am using:
- For DeepSeek Harness (DSH): https://github.com/StarCried/starlite-dsh/blob/main/docs/user-guide.en.md
  Identify my Desktop, native CLI/Web, or WSL2 installation and actual profile first; do not upgrade DSH or start a second Host.
- For Codex or Antigravity (including Remote SSH): https://github.com/StarCried/starlite-dsh/blob/main/docs/agent-integration.en.md
  Use starlite-bridge snippet / ssh-install to generate and merge the MCP and Hooks configuration.
Keep my models and preferences, verify locally without paid model API calls, then explain startup and settings.
```

To learn first, ask the Agent to explain those guides without installing or changing anything.

## Use and customize

Click the body for an idle gesture and, when DSH is connected, DeepSeek billing (non-DSH Agents play the idle gesture only); double-click opens the Agent window with the newest unread alert or completed turn across DSH, Codex, and Antigravity (including SSH hosts), falling back to the current session or DSH. Drag the body to move it; transparent areas pass clicks through. Right-click opens size, frame-rate, tracking, bubble, and position controls. Ordinary DSH questions can be answered directly in bubbles; tool permission approvals always remain in each Agent's own UI.

Hover near the character to show smaller, larger, bubbles, and hide controls below its feet, plus centered official icons for running Agents overhead (working Agents show a rotating orbit ring compatible with unread completion dots; hovering a working icon previews its bubble, and clicking focuses the matching window). Size changes by 10 percentage points without reloading the model or moving the toolbar. Controls remain available while paused; restore a hidden character from the tray. A body press becomes a drag only after moving more than six CSS pixels.

Optional [session control](https://github.com/StarCried/starlite-dsh/blob/main/docs/session-control.en.md), off by default, lets **DSH** (native tools) as well as **Codex** and **Antigravity** (via MCP) temporarily use the current model's animations, plain-text bubbles, and layout. User controls retain priority; DSH requires no separate MCP server.

Import a standard humanoid `.vrm` through **Add VRM model**. The Import guide explains bones, blink, and lookAt requirements. Changes save automatically. User models and source files are preserved when upgrading; removing a library model does not delete its source.

Release 0.1.0 includes English controls, three optional bundled gestures and the separately licensed BlueFish example. The UI follows Windows display language; user content and model-authored names are preserved.

[Local Agent & SSH guide](https://github.com/StarCried/starlite-dsh/blob/main/docs/agent-integration.en.md) · [Full installation and usage guide](https://github.com/StarCried/starlite-dsh/blob/main/docs/user-guide.en.md) · [Models and motions](https://github.com/StarCried/starlite-dsh/blob/main/docs/model-import.en.md) · [Upgrade and troubleshoot](https://github.com/StarCried/starlite-dsh/blob/main/docs/upgrade.en.md)

## Downloads and privacy

npm installation runs no model-download script. On DSH startup, the selected example is downloaded from a pinned GitHub Release URL only if it has not been imported and has no valid download cache. Imported models are reused after program upgrades. Explicitly choosing **Update example model** queues its verified download for the next DSH start. GitHub redirects to `release-assets.githubusercontent.com` are permitted. URL, length, and SHA-256 are recorded in the packaged `assets/windows-x64/manifest.json`; no cookies, API keys, or session content accompany model downloads.

Program/example cache: `%LOCALAPPDATA%\StarCried\StarLite\companions`. User models/preferences: `%APPDATA%\com.starcried.dsh-inochi2d-pet`. WSL uses the same Windows program and cache. Status and explicit answers travel only over token-authenticated local `127.0.0.1` connections. When the remote StarLite plugin is explicitly installed on a Linux SSH host (`starlite-bridge ssh-install <host>`) and a matching `~/.ssh/config` Antigravity SSH window is open, the companion launches an on-demand public-key OpenSSH stdio relay to a user-private remote Unix socket without opening TCP ports or exposing the local Hub token, disconnecting when the window closes. Raw user prompts, ordinary DSH tool arguments/results, real session IDs, and API keys are not forwarded to the companion. When session control is enabled, StarLite presentation tools send bounded animation, text, and layout instructions over the same local connection; privacy mode still blocks custom text.

Environment lighting is enabled by default and can be disabled in the right-click menu or settings; previously disabled settings are preserved. It samples small nearby color patches locally at a low rate, never saves or uploads images, and stops while hidden, paused, or locked.

Opening billing prefers DSH's official account service, which queries `/api/v0/users/get_user_summary` on DSH's Platform origin for recharge and bonus wallets. When signed out or no account service exists, an official API key queries `https://api.deepseek.com/user/balance`. Balances are cached for 60 seconds; no paid inference is requested and no login token or API key reaches the companion. Account charges belong to DSH's usage page; today's estimate applies only to API-key mode. There is no telemetry or background updater. Hide model or a custom model prevents subsequent default-example downloads; disabling the plugin stops it.

[Full network disclosure and implementation references](https://github.com/StarCried/starlite-dsh/blob/main/docs/network-and-storage.en.md)

Program code uses BSD-2-Clause. Example artwork has separate terms and is not included in the npm package. Windows binaries are unsigned.
