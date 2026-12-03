# StarLite for DSH

[简体中文](README.md) · English

Bring your own VRM desktop companion to **DeepSeek Harness (DSH)**, **Codex**, and **Antigravity** (local and Remote SSH). StarLite quietly mirrors multi-agent progress through motions and bubbles, provides an overhead Agent switcher with hover previews and precise window focusing, and lets you answer ordinary DSH session questions directly from your desktop.

**[Try a model in your browser](https://starcried.github.io/)** before installing. The blog demo uses Weiguang; live task updates, multi-agent window switching, and question bubbles require installing `dsh-starlite` below.

[Latest release](https://github.com/StarCried/starlite-dsh/releases/latest). Requires **Windows 11 x64 and WebView2**. Supports **DSH** (official Windows desktop app, native Windows CLI/Web, and WSL2), **Codex** (MCP + Hooks), and **Antigravity** (MCP + Hooks + public-key Remote SSH)—individually or running side by side. [Changelog](packages/dsh-plugin/CHANGELOG.md) · [Local Agent & SSH setup](docs/agent-integration.en.md)

## Install and try Weiguang

### DSH (Official Windows Desktop / CLI/Web / WSL2)

**Official Windows desktop app:** open **Plugins → Add plugin**, enter `dsh-starlite`, install, and enable it. If DSH requests a restart, fully exit from its tray before reopening.

**CLI/Web, on Windows or WSL2:** install into the profile you actually use, then start DSH:

```sh
dsh plugin --profile web add dsh-starlite
dsh --profile web
```

Replace `web` with your profile. This is the only plugin you need. It prepares the Windows companion and downloads the separately licensed Weiguang example when its verified cache is missing. Model, motions, and mappings are configured automatically; existing VRM models and preferences are retained.

### Codex / Antigravity (standalone or alongside DSH)

You can also use StarLite without DSH. Install `dsh-starlite` globally on Windows and generate the setup snippet for your Agent (an existing DSH installation can reuse its bundled `dist/bridge.js`):

```powershell
npm install -g dsh-starlite
starlite-bridge snippet codex
# Or Antigravity (local):
starlite-bridge snippet antigravity
# Antigravity remote Linux SSH hosts (public-key / ssh-agent):
starlite-bridge ssh-install <host>
```

Follow the printed setup prompt and restart your Agent. The first connection prepares the Windows companion and default Weiguang model automatically; any connected Agent launches StarLite on demand and StarLite exits automatically once all Agents close (`0` idle resource usage). See the [Local Agent & SSH guide](docs/agent-integration.en.md).

No separate desktop installer or EXE path is needed. The program uses system WebView2 rather than bundling a browser.

Using Weiguang means accepting its [separate license](docs/weiguang-license.en.md). Otherwise choose **Hide model** in settings. Each model has its own **View license** entry. This version enables VRM only; Inochi2D import/display is disabled.

## Ask an Agent

Give **DSH**, **Codex**, or **Antigravity** (with local computer access) this prompt:

```text
Read the matching guide below and install the published npm package dsh-starlite for the Agent I am using:
- For DeepSeek Harness (DSH): https://github.com/StarCried/starlite-dsh/blob/main/docs/user-guide.en.md
  Identify my Windows Desktop, native CLI/Web, or WSL2 installation and actual profile first; do not upgrade DSH or start a second Host.
- For Codex or Antigravity (including Remote SSH): https://github.com/StarCried/starlite-dsh/blob/main/docs/agent-integration.en.md
  Use starlite-bridge snippet / ssh-install to generate and merge the MCP and Hooks configuration.
Preserve my models and preferences, verify locally without a paid model API call, then explain how to start it and open settings.
```

To understand the project first, ask the Agent to read those guides and explain installation, model import, upgrades, and bubbles without changing anything.

## Everyday use

- **Click the body:** play an idle interaction and, when DSH is connected, show DeepSeek balance through account login or an API key (API mode also shows estimated usage). Non-DSH Agents play the idle gesture without triggering DSH billing.
- **Double-click:** open the Agent window with the newest unread alert or completed turn (matching the exact workspace or SSH host window across DSH, Codex, and Antigravity), falling back to the active session or DSH. Desktop sessions open in the official app; CLI/Web sessions open in your browser.
- **Drag the body:** move the character. Transparent areas let clicks reach the application behind it.
- **Hover near the character:** show compact − / + / bubbles / hide controls below its feet, plus centered official icons for all running Agents overhead (**working Agents show a rotating orbit ring that coexists with unread completion dots; hovering a working icon previews its bubble immediately**, and clicking focuses the matching window; Antigravity local and SSH sessions aggregate under one icon with project and host labels). Their foot position stays fixed while resizing; hiding bubbles keeps animations active. Restore a hidden character from the tray.
- **Right-click:** change size, frame rate, tracking, and bubbles; restore position or open full settings.
- **Middle-drag the body:** orbit the camera, release to keep the view, and middle-click to return. The entry hint hides after three seconds. Pointer gaze pauses; animation, bubbles and Agent control continue. Returning restores the current tracking preference.
- **Answer a question:** choose options or type in the bubble for ordinary DSH questions. Tool permission approvals always remain in each Agent's own UI.

The interface follows the Windows display language: Chinese for Chinese Windows, English otherwise. Model names, session content, and third-party license text stay unchanged.

## Customize

Optional [session control](docs/session-control.en.md), off by default, lets **DSH** (native tools) as well as **Codex** and **Antigravity** (via MCP) temporarily use the character's animations, bubbles, and layout.

Shared hover controls keep the character's foot point fixed while resizing. English controls, three optional bundled gestures and the separately licensed BlueFish example are available.

[Local Agent & SSH guide](docs/agent-integration.en.md) · [Install, use, and uninstall](docs/user-guide.en.md) · [Models and motions](docs/model-import.en.md) · [Downloads and local storage](docs/network-and-storage.en.md) · [Upgrade and troubleshoot](docs/upgrade.en.md)

Import a standard humanoid VRM through **Add VRM model**. Models without animations receive a default idle and optional bundled gestures; embedded motions are listed for mapping. Blinking and eye tracking depend on model capabilities. Adjust the default pose per model without modifying the source.

One companion connects to one DSH Host at a time (stop the original Host when switching), while simultaneously sharing its local loopback Hub with Codex and local or Remote SSH Antigravity sessions.

Program code: [BSD-2-Clause](LICENSE). Example artwork is separately licensed and downloaded separately. Windows binaries are unsigned and use the system WebView2 runtime. Read the [network disclosure](docs/network-and-storage.en.md) before use.
