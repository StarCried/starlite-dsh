# Local Agent Integration Guide (Codex / Antigravity / MCP)

[简体中文](agent-integration.md) · English

StarLite includes a lightweight local loopback Hub that works alongside **DSH**, **Codex**, **Antigravity**, and any local Agent supporting **MCP (stdio)** or **Lifecycle Hooks**.

## Highlights

- **Zero idle resource usage:** Any integrated Agent launches StarLite on demand; once all integrated Agents exit, StarLite terminates automatically and removes its runtime descriptor (`0` idle memory / CPU / GPU).
- **Multi-Agent scheduling & precise window focus:** When multiple Agents run simultaneously, bubbles and animations follow one priority order (`error > approval > blocked > working > thinking > completed > idle`). Hovering near the character reveals centered official icons overhead for every running Agent (with an unread dot for completed background turns that clears automatically once focused). Clicking an icon or double-clicking the character focuses the matching Agent window—disambiguating workspace/session windows when multiple windows of the same Agent are open.
- **Full DSH compatibility & automatic reconnect:** DSH billing, in-bubble question forms, and session navigation remain intact. If StarLite restarts while DSH is already open, DSH reconnects silently over the authenticated local Hub without hijacking another live DSH Host. Non-DSH sources degrade gracefully and never trigger DSH billing queries.
- **Restrained privacy boundary:** No built-in LLM inference, no persistent persona/chat history, and no interception of tool permission approvals. Hooks report only abstract state, semantic tool activity, workspace directory name, or local Codex thread title—never prompts, tool arguments, or full file paths.

## Generate configuration snippets

On Windows 11 x64 with Node.js 24 and WebView2 installed, run in PowerShell:

```powershell
npm install -g dsh-starlite
starlite-bridge snippet codex
```

For Antigravity, replace `codex` with `antigravity`. Send the printed prompt to your Agent, or merge the printed configuration manually. Codex users should also review and trust the hook in `/hooks`. After restarting the Agent, the first connection prepares the Windows companion and downloads the default Weiguang model from GitHub under its [separate license](https://github.com/StarCried/starlite/blob/main/docs/weiguang-license.en.md).

If you already installed the DSH plugin, you can run its bundled bridge directly from your DSH profile directory:

```powershell
node node_modules/dsh-starlite/dist/bridge.js snippet codex
```

For local source development inside this repository:

```powershell
pnpm --dir packages/agent-bridge build
node packages/agent-bridge/dist/cli.js doctor
node packages/agent-bridge/dist/cli.js snippet codex
node packages/agent-bridge/dist/cli.js snippet antigravity
```

---

## 1. Connect Codex

Append the MCP server block to `~/.codex/config.toml` (keeping existing `notify`, plugins, and other MCP servers):

```toml
[mcp_servers.starlite]
command = "node"
args = ["<path-to-starlite-bridge-cli.js>", "mcp", "--agent", "codex"]
```

- When **Allow session control** is enabled in StarLite settings, you can ask Codex to interact through your character directly.
- For automatic work bubbles when Codex thinks, runs tools, or finishes a turn, run `starlite-bridge snippet codex`, merge the printed `hooks.json` into `$CODEX_HOME` (default `~/.codex`), and approve `starlite_activity` in `/hooks`.

---

## 2. Connect Antigravity

Antigravity supports both **MCP (active session control)** and **read-only Lifecycle Hooks (passive work status)**.

1. Merge the printed `mcp_config.json` into `~/.gemini/config/mcp_config.json`.
2. Merge the printed `hooks.json` into `~/.gemini/config/hooks.json` (`PreToolUse` is deliberately omitted so StarLite never interferes with tool permission prompts).
3. You can also inspect the bundled plugin template under `packages/agent-bridge/integrations/antigravity-plugin/`.

### Antigravity Remote SSH (public-key / `ssh-agent`)

When using Antigravity over SSH against Linux hosts listed in your `~/.ssh/config`:

1. **Install the remote StarLite plugin once per host** (uses public-key / `ssh-agent` auth and never edits `~/.ssh/config`):
   ```powershell
   starlite-bridge ssh-install <host>
   ```
   (From a local source checkout, run `node packages/agent-bridge/dist/cli.js ssh-install <host>`, or inside an SSH window run `starlite-bridge snippet antigravity --remote`.)
2. **Automatic on-demand relay:** Whenever an Antigravity SSH window matching a concrete `Host` in `~/.ssh/config` is open, StarLite launches an invisible OpenSSH stdio relay backed by a user-private Unix socket (`~/.cache/starlite/hub.sock`, `0700`/`0600`)—no remote TCP ports opened and no local Hub port/token exposed. When all matching SSH windows close, the relay disconnects cleanly.
3. **Local + multi-SSH coexistence:**
   - The overhead switcher keeps a single Antigravity icon aggregating local and SSH sessions with working orbit animations, unread red dots, and hover bubble previews;
   - Bubbles show project and host context (e.g. `StarCried · gpu-1`), automatically hidden in privacy mode;
   - Focusing and foreground unread clearing are host-scoped, so working in one SSH window never clears unread completion dots from your local window or another SSH host, and clicking/double-clicking jumps to the exact matching window.

---

## 3. Optional environment variables (isolated testing / custom paths)

- `STARLITE_EXE`: Override the companion `.exe` path (useful for isolated local builds without disturbing your daily DSH companion).
- `STARLITE_HUB_FILE`: Override the runtime Hub descriptor file path (must match the desktop build).
