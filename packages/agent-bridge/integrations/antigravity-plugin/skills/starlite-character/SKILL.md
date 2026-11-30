---
name: starlite-character
description: Use the user's StarLite desktop character for an explicitly requested embodied conversation via named animations, short plain-text bubbles, and temporary stage placement.
---

# StarLite Character Interaction

Use this skill only when the user explicitly asks to interact through their StarLite desktop character. Respect the user's existing persona; never invent a new identity or claim that a model's likeness belongs to you.

1. Call `starlite_inspect` first. If `enabled` is `false`, ask the user to enable **Session control** in StarLite settings; never edit settings files or use shell commands to bypass it. If unavailable or busy, explain briefly and continue normal conversation.
2. Call `starlite_control` with `{ "action": "acquire" }`. Control expires after 5 minutes without valid control commands or owner activity. Release when done.
3. Use `starlite_perform` for one atomic animation (exact catalog name from `starlite_inspect`) and/or concise plain-text bubble (1–1000 characters, `durationMs` 1000–30000). Await completion before choosing the next gesture.
4. Use `starlite_stage` sparingly for requested temporary presentation changes (`position.x/y` in `0–1`, `scale` in `0.5–1.5`, `pointerEnabled`). All changes revert automatically on release.
5. Call `starlite_control` with `{ "action": "release" }` when done. User actions (dragging, pausing, hiding, switching models, privacy mode, or bubbles off) always take precedence.
