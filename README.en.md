# StarLite for DSH

[简体中文](README.md) · English

Bring your own VRM character to DeepSeek Harness. StarLite quietly shows task progress through motions and bubbles, and lets you answer ordinary session questions from your desktop.

**[Try a model in your browser](https://starcried.github.io/)** before installing. The blog demo uses Weiguang; DSH task updates and question bubbles require the plugin below.

[Latest release](https://github.com/StarCried/starlite-dsh/releases/latest). Requires **Windows 11 x64 and WebView2**. Supports the official Windows desktop app, native Windows CLI/Web, and WSL2 DSH.

## Install and try Weiguang

**Official Windows desktop app:** open **Plugins → Add plugin**, enter `dsh-starlite`, install, and enable it. If DSH requests a restart, fully exit from its tray before reopening.

**CLI/Web, on Windows or WSL2:** install into the profile you actually use, then start DSH:

```sh
dsh plugin --profile web add dsh-starlite
dsh --profile web
```

Replace `web` with your profile. This is the only plugin you need. It prepares the Windows companion and downloads the separately licensed Weiguang example when its verified cache is missing. Model, motions, and mappings are configured automatically; existing VRM models and preferences are retained. No separate desktop installer or EXE path is needed.

Using Weiguang means accepting its [separate license](docs/weiguang-license.en.md). Otherwise choose **Hide model** in settings. Each model has its own **View license** entry. This version enables VRM only; Inochi2D import/display is disabled.

For Codex or Antigravity on Windows, run `npm install -g dsh-starlite`, then `starlite-bridge snippet codex` or `starlite-bridge snippet antigravity`. Follow the printed setup prompt. The bridge prepares the companion and selected example at first use. An existing DSH installation can reuse its copy. [Local agent setup](https://github.com/StarCried/starlite-dsh/blob/main/docs/agent-integration.en.md)

## Ask an Agent

Give an Agent with local computer access this prompt:

```text
Read https://github.com/StarCried/starlite-dsh/blob/main/docs/user-guide.en.md
and install the published npm package dsh-starlite into my existing DeepSeek Harness.
Identify my Windows Desktop, native CLI/Web, or WSL2 installation and actual profile first.
Preserve my models and preferences; do not upgrade DSH or start a second Host.
Verify locally without a paid model API call, then explain how to start it and open settings.
```

To understand the project first, ask the Agent to read that guide and explain installation, model import, upgrades, and bubbles without changing anything.

## Everyday use

- **Click the body:** play an idle interaction and show DeepSeek balance through account login or an API key; API mode also shows estimated usage.
- **Double-click:** open the Agent window with the newest unread alert or completed turn (matching the active workspace window when multiple windows of the same Agent are open), falling back to the active session or DSH. Desktop sessions open in the official app; CLI/Web sessions open in your browser.
- **Drag the body:** move the character. Transparent areas let clicks reach the application behind it.
- **Hover near the character:** show compact − / + / bubbles / hide controls below its feet, plus centered official icons for running Agents overhead (with an unread dot when a background turn finishes; click an icon to focus its window). Their foot position stays fixed while resizing; hiding bubbles keeps animations active. Restore a hidden character from the tray.
- **Right-click:** change size, frame rate, tracking, and bubbles; restore position or open full settings.
- **Middle-drag the body:** orbit the camera, release to keep the view, and middle-click to return. The entry hint hides after three seconds. Pointer gaze pauses; animation, bubbles and Agent control continue. Returning restores the current tracking preference.
- **Answer a question:** choose options or type in the bubble. Tool permission approvals remain in DSH.

The interface follows the Windows display language: Chinese for Chinese Windows, English otherwise. Model names, session content, and third-party license text stay unchanged.

## Customize

Optional [session control](docs/session-control.en.md), off by default, lets DSH use the character's animations and bubbles.

Shared hover controls keep the character's foot point fixed while resizing. English controls, three optional bundled gestures and the separately licensed BlueFish example are available.

[Install, use, and uninstall](docs/user-guide.en.md) · [Models and motions](docs/model-import.en.md) · [Downloads and local storage](docs/network-and-storage.en.md) · [Upgrade and troubleshoot](docs/upgrade.en.md)

Import a standard humanoid VRM through **Add VRM model**. Models without animations receive a default idle and optional bundled gestures; embedded motions are listed for mapping. Blinking and eye tracking depend on model capabilities. Adjust the default pose per model without modifying the source.

One companion connects to one DSH Host at a time. When switching, stop the original Host; the waiting Host connects after the reconnect period.

Program code: [BSD-2-Clause](LICENSE). Example artwork is separately licensed and downloaded separately. Windows binaries are unsigned and use the system WebView2 runtime. Read the [network disclosure](docs/network-and-storage.en.md) before use.
