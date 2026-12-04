# Upgrading and troubleshooting

[简体中文](upgrade.md) · English · [User guide](user-guide.en.md)

Installing `dsh-starlite` selects `latest`. Check [npm](https://www.npmjs.com/package/dsh-starlite), the [changelog](../packages/dsh-plugin/CHANGELOG.md), and [releases](https://github.com/StarCried/starlite-dsh/releases) for exact versions and sources. Historical checks remain in the [compatibility record](dsh-compatibility.md).

## Upgrade safely

1. Fully exit the DSH Host. For Desktop, use the tray; × only hides its window.
2. Quit StarLite, update `dsh-starlite` in the same profile, then start DSH again.
3. Confirm your selected model, motion mappings, privacy settings, size, and bubbles are preserved.

The plugin prepares its matching Windows program automatically. User data is separate from the program cache. No installer, administrator permission, Rust toolchain, or manual EXE path is needed. Existing Inochi2D data is preserved but disabled in this release.

## Updating example models

Plugin upgrades do not replace imported models. Select **Update example model** when an example card offers it; restart DSH if a download is needed, or cancel to keep the current model. Validation and compatibility with existing motion mappings are checked before replacement. Names, mappings and saved adjustments are preserved. Tail defaults are added only where never configured; explicitly disabled or cleared tails stay disabled. Original VRM files are unchanged.

## The companion does not appear

Check that the active Host/profile has the plugin installed and enabled, Windows has WebView2, and WSL has Windows interoperability if used. Open StarLite settings from the tray. A connected Host will not be displaced: normal shutdown immediately hands over to the first queued Host, or exits StarLite if none is queued. Only unexpected disconnections keep a reconnect period.

An example marked **Pending download** needs a DSH restart. Check access to the pinned HTTPS source if downloading fails. Existing user models remain unchanged.

For a damaged program cache, fully exit DSH and StarLite, open `%LOCALAPPDATA%\StarCried\StarLite\companions` in Explorer, and remove only the affected version/hash subdirectory. Restart DSH to restage it. Do not remove `%APPDATA%\com.starcried.dsh-inochi2d-pet`, which contains user models and preferences.

## Model, pose, or tracking problems

Head sensitivity ranges from 0% to 200%, with a 100% default. The old 200% response is now labeled 150%; the new maximum is equivalent to the old 267%. Explicit saved values retain their response. Eye following and angular limits are unchanged.

Open **Model information** for capabilities and resource counts. Triangle color is a single reference threshold, not an overall quality rank or measured FPS.

Check actual VRM humanoid, blink, and lookAt bindings. Correct filenames or bone names alone are insufficient. Missing optional eyes/blinks disable only those behaviors. **Pose and tracking** calibrates the bundled idle for a model's proportions. The three built-in gestures (`StarLiteCuriousPeek`, `StarLiteHappyWave`, `StarLiteSleepyStartle`) start and end from the selected Idle pose, including its calibration when using the bundled idle. The active wave retains its authored elbow and finger motion. Embedded and imported motions remain unchanged. Reset controls individually when needed.

Only idle loops. Other gestures return to idle after one play; state changes can interrupt them. Click and ambient gestures are suppressed while working. Check mappings and Pause animation if a click shows billing but no motion.

- **Model mesh is completely frozen (no breathing, tail sway, gaze tracking, or drag inertia), while middle-drag camera orbit, bubbles, and menus still work:** Check Windows **Settings → Accessibility → Visual effects → Animation effects**. When Windows client-area animations are disabled (`SPI_GETCLIENTAREAANIMATION = 0`), WebView2 matches `prefers-reduced-motion: reduce` and the shared VRM runtime pauses its animation loop (while still redrawing static frames during middle-drag inspection). Note that **remote desktop tools (such as ToDesk or RDP)** can temporarily disable Windows UI/client-area animations in memory during an active remote session without changing registry settings. Re-enabling **Animation effects** (or disconnecting the remote session) resumes animation immediately without restarting StarLite.

## Bubbles, navigation, and billing

Show bubbles off hides all bubbles while preserving animation. Hide session content suppresses private text, questions, and billing. Questions can always be answered in DSH. A failed handoff keeps the bubble draft.

Double-click should open the existing official Desktop app or the CLI/Web interface, not launch another Host. Report the exact DSH installation/version, profile, and error if it does not.

Billing prefers the signed-in DeepSeek account through DSH’s official account service. Without account access, a supported official DeepSeek API key can query API balance. Account spending remains on DSH’s usage page; the daily estimate applies only to API-key mode. No paid inference request is needed for these checks.

## Show debug info

Enable **Show debug info** under **Settings → Display** or the character's right-click **Display** menu. It is off by default, saves automatically, and takes effect without reloading the model.

The corner display shows rendered FPS, frame-interval p95, CPU-side frame-time p95, draw calls, and triangles. It updates at most twice per second using the latest 240 rendered frames. Pause, hide, and resume reset the measurements. CPU time includes model update and WebGL submission work, including driver waits; it is not GPU execution time, CPU utilization, or DSH inference performance.

With **Environment lighting** also enabled, outlines show the actual sample regions around the character. These regions are laid out automatically and cannot be dragged or edited. Turning either option off, pausing, or hiding the character hides the outlines. Debug information stays local and is not uploaded.

## Reporting a problem

Include StarLite and DSH versions, Windows version, Desktop/CLI/Web/WSL mode, display scaling, reproducible steps, and whether the issue also affects a fresh example. Keep API keys, prompts, session logs, and private models out of public issues. English and Chinese reports are welcome.

