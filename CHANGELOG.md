# Changelog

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
