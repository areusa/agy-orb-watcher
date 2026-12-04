# Changelog

## [1.0.0] - 2026-12-05

### Added
- Zero-LLM desktop floating orb watcher for Antigravity IDE / CLI sessions.
- Antigravity global hooks integration (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) paired with incremental transcript & pbtxt annotation scanning.
- Hard-evidence anomaly detection (tool error/repeat loops, active-only background task spam, terminal/API errors, scoped UnrealEditor disconnection) and 60-minute silent check-in with auto-restore on read.
- Two-tier (`38px` / `168px`) parallel light-beam overlay with concentric radial arc gradients, tangent-width capping above `180 deg`, and strict circular orb hitbox (`r <= 35px`).
- Built-in Web Audio three-tier terminal notifications (`done`, `waiting`, `alert`) with custom `sounds/` file overrides and system tray mute toggle.
- Safe whitelist-only GitHub self-updater in the system tray menu with integrity validation, backup, and automatic rollback.
