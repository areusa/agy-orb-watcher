# Changelog

## [1.0.8] - 2026-12-06

### Fixed
- **Scoped UE Tool Detection (`isUeToolCall`)**: Replaced the broad substring check across all `run_command` and MCP arguments in [transcript-scanner.js](src/core/transcript-scanner.js) and [hook-handler.mjs](hooks/hook-handler.mjs) with structured checks. `run_command` now matches explicit UE runtime tokens (such as `UnrealEditor`, `unreal.Editor*`, `EditorAssetLibrary`, `MaterialEditingLibrary`, `ue_mcp`) rather than directory/file words like `Material`, `blueprint`, or `niagara`; `call_mcp_tool` inspects server/tool names and `/Game/...` asset paths.

## [1.0.7] - 2026-12-05

### Fixed
- **Ignore Transient Single-Tool `GENERIC` Errors in Terminal Alert Check**: Narrowed the terminal error branch in [transcript-scanner.js](src/core/transcript-scanner.js) so a single failed `GENERIC` tool result (e.g. a failed search call while the model keeps running) stays `running` instead of flashing `alert`, leaving consecutive tool failures to `TOOL_ERROR_LOOP` (`>= 3`) and session-level failures to `ERROR_MESSAGE` / `PLANNER_RESPONSE ERROR` / `Stop(ERROR)`.

## [1.0.6] - 2026-12-05

### Fixed
- **Tightened Plain-Text Waiting Detection (`isWaitingUserText`)**: Replaced the broad substring check in [transcript-scanner.js](src/core/transcript-scanner.js) with a tail-only (`-280` chars / last 4 lines), code-stripped heuristic that filters negated or past-tense phrasing (such as completed summaries mentioning `"确认后"`) while still promoting genuine trailing confirmation prompts and interactive questions to `waiting`.

## [1.0.5] - 2026-12-05

### Fixed
- **Windows Directory-Handle `EPERM` Fallback & Guaranteed Restart**: Added automatic in-place directory sync fallback (`syncDirectoryInPlace`) to both `applyWhitelistedUpdate` and `restoreBackup` when Windows raises `EPERM` / `EBUSY` / `EACCES` on folder renames (e.g., open Explorer/indexer handles inside `tests/`). Also ensured `apply-update.mjs` unconditionally rolls back, cleans `.update-staging`, re-registers hooks, and restarts the watcher on any failure path so the orb never vanishes silently.

## [1.0.4] - 2026-12-05

### Added
- **Synchronized Card-to-Ring Hover Bulge & Highlight**: Hovering a session card in the expanded panel smoothly pops its matching outer ring segment outward with an underdamped spring (`stiffness: 460, damping: 24`), widens stroke & highlight glow, preserves velocity across rapid sweeps (`card A -> card B -> card C`) and repeated same-card interruptions (`leave -> re-enter`), and snaps cleanly under `prefers-reduced-motion`.

## [1.0.3] - 2026-12-05

### Added
- **Cancelable 5-step Live Updater Modal (`src/renderer/updater/`)**: Replaces fragmented alert dialogs with a dedicated compact dark modal displaying exact real-time step progress (`检查远端版本` -> `权限与环境预检` -> `下载更新包` -> `解压与安全校验` -> `备份并切换重启`), live download percentage/MB bar, immediate cancellation with `.tmp` cleanup, retry, and **local `.zip` offline install** fallback.
- **Hardened Update Resilience**: Added `12s` check timeout, `20s` socket-idle + `90s` total download timeout with 2 automatic retries, `preflightUpdateCheck` before stopping the running app, `state/.update.lock` mutex with stale dead-PID recovery, verified-PID shutdown wait + `EBUSY`/`EPERM` filesystem swap retries, startup rollback notification via `state/last-update-result.json`, and `scripts/launcher.mjs --rollback` / interactive `[4]` backup restore.
- **Complete 6-Hook & Synthesized Unflushed Task Log Coverage**: Registers official `PostInvocation` hook in `hooks/register-hooks.mjs`, handles `TERMINAL_STEP_TYPE` / `TERMINAL_CUSTOM_HOOK` / `INJECTED_RESPONSE` Stop reasons, and synthesizes 0-byte active command task trackers when Antigravity has not yet flushed stdout to `task-*.log`.

### Fixed
- **Transcript `status: "CANCELED"` Immediate Stop Detection**: Recognizes `CANCELED` / `CANCELLED` / `ABORTED` terminal steps directly in [transcript-scanner.js](src/core/transcript-scanner.js) and [watcher-service.js](src/core/watcher-service.js) even when Antigravity cancels step 1 before emitting a `Stop` hook.
- **Glancing-Safe Check-In Countdowns (`computeDueAnchor`)**: Viewing a conversation *before* a 3m / 10m / 60m check-in expires no longer silently resets the countdown timer.
- **Bare `USER_INPUT` Settles to `done` Once Acknowledged**: After a 10-minute `PENDING_REPLY_STALL` check-in fires and is marked read or viewed, the session settles cleanly to `done` instead of snapping back to fake `running` until a new model response or user turn begins.

## [1.0.2] - 2026-12-05

### Added
- **Bare `USER_INPUT` pending-reply check-in (`PENDING_REPLY_STALL`)**: When the transcript ends on a bare user message with zero model responses or tool calls for `>= 600s` (`pendingReplyThresholdSec`, default `600` in `state/settings.json`), promotes the session to `waiting` so reverted/stalled turns surface for confirmation within 10 minutes instead of remaining silently `running` for 60 minutes. Restores cleanly to `running` on read.

### Fixed
- **Immediate `USER_CANCELED` stop handling**: Raised `Stop(terminationReason: "USER_CANCELED")` priority in both [hook-handler.mjs](hooks/hook-handler.mjs) and [watcher-service.js](src/core/watcher-service.js) so manually canceled turns immediately settle to `done` (clearing pending errors/feedback) instead of being overridden by `fullyIdle === false` or a trailing `USER_INPUT`.

## [1.0.1] - 2026-12-05

### Added
- **Active background-script silent-hang detection (`TASK_SILENT_HANG`)**: Detects non-daemon `run_command` background `task-*.log` entries that stop producing output for `>= 180s` (`taskHangThresholdSec`, default `180` in `state/settings.json`), promotes the session to `waiting` with the stuck task ID and last log line, and automatically restores `running` once marked read or viewed.
- Explicitly excludes `IsDaemon: true` server/watch tasks and `Timer:` / `Cron:` scheduled waits to avoid false positives, and deduplicates check-in notification signatures so sound/beam alerts fire once per check-in rather than repeating every minute.

## [1.0.0] - 2026-12-05

### Added
- Zero-LLM desktop floating orb watcher for Antigravity IDE / CLI sessions.
- Antigravity global hooks integration (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) paired with incremental transcript & pbtxt annotation scanning.
- Hard-evidence anomaly detection (tool error/repeat loops, active-only background task spam, terminal/API errors, scoped UnrealEditor disconnection) and 60-minute silent check-in with auto-restore on read.
- Two-tier (`38px` / `168px`) parallel light-beam overlay with concentric radial arc gradients, tangent-width capping above `180 deg`, and strict circular orb hitbox (`r <= 35px`).
- Built-in Web Audio three-tier terminal notifications (`done`, `waiting`, `alert`) with custom `sounds/` file overrides and system tray mute toggle.
- Safe whitelist-only GitHub self-updater in the system tray menu with integrity validation, backup, and automatic rollback.
