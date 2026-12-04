# Architecture Overview

`agy-orb-watcher` separates pure business logic, Electron OS integration, and hardware-accelerated renderers into three decoupled layers:

## 1. Pure Business Core (`src/core/`)
Zero Electron or DOM imports — all modules run standalone under Node `node:test`:
- `config-store.js`: Atomic JSON persistence for `palette.json` and `state/` (`settings.json`, `read-state.json`, `dismissed.json`, `window-state.json`, `runtime.json`). Resolves Antigravity data paths dynamically via `os.homedir()`.
- `hook-state-store.js`: Reads per-session live hook snapshots from `state/hooks/<conversationId>.json`.
- `transcript-scanner.js`: Incremental mtime/size-cached backward tail scanner (`<= 2MB` chunk scan for large turns), `ask_question` & `RequestFeedback` inspection, active-only `task-*.log` scanning, and `source: "SYSTEM"` subagent filtering.
- `annotation-store.js`: Reads `~/.gemini/antigravity/annotations/<id>.pbtxt` for authoritative user view timestamps (`last_user_view_time`), official titles, and `archived` flags.
- `loop-detector.js`: Hard-evidence anomaly rules (`TOOL_ERROR_LOOP`, `TOOL_REPEAT_LOOP`, `TASK_SPAM_LOOP`, `UE_DISCONNECTED`, `TERMINAL_ERROR`, termination reasons) and 60-minute silent check-in (`evaluateLongRunCheckIn`).
- `session-schema.js`: Orb summary calculation, segment sorting, and weighted ring arc geometry (`<= 12` sessions).
- `display-layout.js`: Multi-monitor & mixed-DPI safe DIP bounds clamping and relative display anchor serialization.
- `sound-policy.js`: Terminal status sound selector (`alert > waiting > done`, silent baseline suppression).
- `updater.js`: Safe GitHub updater primitives (SemVer comparison, HTTPS host allowlist, archive validation, whitelist-only swap, backup & rollback).

## 2. Main Process & OS Integration (`src/main/`, `hooks/`, `scripts/`)
- `src/main/main.js`: Single-instance lock, loopback HTTP health/control server (`127.0.0.1:18775`), IPC handlers, snapshot/audio/notification dispatch, and tray update dialog coordinator.
- `src/main/window-manager.js`: Manages three transparent frameless windows (`fxWindow` permanently click-through at lowest Z-order, `panelWindow` with work-area bounds clamping and `focus` Z-order preservation, and `orbWindow` with `r <= 35px` circular hit-testing and `backgroundThrottling: false`).
- `src/main/tray-manager.js`: Pure Node RGBA PNG tray icon + context menu (pin toggle, mute toggle, check update, reset position, quit).
- `src/main/os-actions.js`: Clipboard/window raise helper and native OS notifications.
- `hooks/hook-handler.mjs` & `hooks/register-hooks.mjs`: Antigravity hook consumer (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) and global `hooks.json` installer.
- `scripts/launcher.mjs` & `scripts/apply-update.mjs`: Detached health-verified process launcher and offline update applier.

## 3. Renderers (`src/renderer/`)
- `orb/`: `80×80` SVG ring arcs, inner radial glow, spring hover/click deformation, and Web Audio synthesizer (`shared/sfx-engine.js`).
- `fx/`: `440×440` click-through overlay rendering concentric-radial-gradient parallel light beams masked cleanly outside `r = 32.5`.
- `panel/`: Morph-opening `402×612` filterable session list panel.
