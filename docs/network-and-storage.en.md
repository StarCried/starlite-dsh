# Downloads, network access, and local storage

[简体中文](network-and-storage.md) · English

StarLite does not download example models during npm installation. The npm package includes the Windows program; separately licensed example VRMs are acquired on demand on first startup of DSH or any connected Agent (Codex / Antigravity). Downloads are not inference requests and consume no model tokens.

| Purpose | Trigger | Destination and data |
| --- | --- | --- |
| Selected example model | Startup with a selected example not yet imported, or an explicit queued example update; download cache missing or invalid | HTTPS GET to a pinned GitHub Release URL; redirects to `release-assets.githubusercontent.com` are allowed. No cookies, API keys, or session content |
| Signed-in DeepSeek account balance | Opening the billing card while signed in, with an expired cache | Calls the official Host's `deepseekAccount.getBalance`; DSH queries `/api/v0/users/get_user_summary` on its configured Platform origin for recharge and bonus wallets. DSH handles the login token; StarLite and the companion do not receive it. Cached for 60 seconds |
| DeepSeek API-key balance | Signed out or no account service, a supported official key configured, and the billing card opened with an expired cache | GET `https://api.deepseek.com/user/balance`; the existing API key is sent only to this endpoint, without redirects. Cached for 60 seconds |
| Status and question answers | While the Host and companion run | An ephemeral IPv4 `127.0.0.1` port with an in-memory process token. Sanitized status/content and explicit answers stay on the local connection |
| Generic local Agent Hub (Codex, Antigravity, etc.) | While the companion and `starlite-bridge` run | The companion listens on an ephemeral IPv4 `127.0.0.1` port with a process-level Bearer token and writes a temporary runtime descriptor at `%LOCALAPPDATA%\com.starcried.dsh-inochi2d-pet\hub.json` (removed on exit). Receives activity, tool names, workspace basenames and optional control commands. The Codex bridge can read the current chat title from the local session title index for display — never prompts, tool arguments, or full paths |
| Antigravity SSH remote relay (on demand) | While a local Antigravity SSH window matching an exact `Host` in `~/.ssh/config` is open and the remote host has the StarLite plugin installed | The companion invokes local OpenSSH (`ssh -T -o BatchMode=yes`, public-key / `ssh-agent` only, never edits `~/.ssh/config`) to tunnel bounded Hub frames over SSH stdio to a user-private (`0700`/`0600`) Unix socket at `~/.cache/starlite/hub.sock`. Opens no remote TCP ports, never exposes the local Hub port or master token, rejects `/v1/dsh/connect` from remote relays, and disconnects automatically once matching SSH windows close |
| Optional session control | Enabled by the user and invoked by a DSH or MCP Agent session | The authenticated local connection carries the animation catalog, bounded presentation commands, plain text and acknowledgments; no model files, screen pixels or real session IDs |

This table covers the plugin, not the model/tool requests DSH makes for your tasks. StarLite has no telemetry or background update service. Opening a project link, browser, or DSH window is user-triggered navigation.

Session control creates no model service. Tool calls/results follow DSH's existing conversation storage and provider request behavior. The companion does not separately log custom bubbles or persona content, or connect to chat platforms. Ownership, temporary layout and pending commands stay in memory.

The packaged `assets/windows-x64/manifest.json` pins URL, byte length, and SHA-256. It does not fetch an arbitrary latest model. Size, timeout, and redirect limits apply; temporary downloads are committed only after validation. Failure neither imports a model nor blocks DSH. Acquisition is limited to the selected missing example and explicitly requested updates to installed examples. No background version checks occur.

## Storage and processes

**Environment lighting** is enabled by default. It can be disabled in the right-click menu or settings, and previously saved disabled choices are preserved. The Windows companion samples near the model's visible outline at most four times per second, reading up to eight 12×12-pixel patches per capture. It excludes the character, bubbles, controls and debug UI, instead of sampling around the much larger transparent window. Only the reduced color and patch positions reach the local UI; screen images are never saved, logged, uploaded or sent to DSH. Sampling stops while hidden, paused or locked. Temporary failures retain the last valid lighting until a new color arrives and blends in; disabling, pausing or replacing the model clears it. This approximates nearby colors, does not reveal the layer hidden by the model, and does not exclude the companion from screenshots or recordings. **Show debug info** displays the actual accepted sampling positions when lighting is enabled. Positions are automatic; their debug frames neither intercept clicks nor contribute to the sampled color.

- Program and example cache: `%LOCALAPPDATA%\StarCried\StarLite\companions\<version-hash>\`. Cached bytes are checked before reuse. A new program or source may require restaging the program. Already imported examples load from the user's model directory and are not downloaded again during program upgrades. **Update example model** is a separate user action.
- User models, mappings, and preferences: `%APPDATA%\com.starcried.dsh-inochi2d-pet\`. The legacy identifier preserves user data; it does not enable Inochi2D.
- The plugin starts its verified Windows EXE. WSL2 uses the same Windows runtime and cache through Windows interoperability.
- Removing a model preserves its original source VRM. Do not clear AppData during upgrades.

## Avoiding downloads

No example downloads occur while the plugin is not running. Cancel queued model updates and choose **Hide model** or an imported custom VRM to prevent default-example downloads on later startups. The initial default Weiguang selection downloads automatically. Disable/remove the plugin if unwanted. Valid cached animation and tracking work offline; balance queries require a network connection.

## Review entry points

Inspect [bootstrap.ts](../packages/dsh-plugin/src/bootstrap.ts), [billing.ts](../packages/dsh-plugin/src/billing.ts), and [server.ts](../packages/dsh-plugin/src/server.ts), together with the actual release manifest. A directory's “undeclared behavior” warning may describe differences between its scanner and runtime observations, not a standard DSH permission format. Provide package version, destinations, triggers, and manifest for review. Do not invent `dsh.permissions` fields or hide requests to evade scanning.
