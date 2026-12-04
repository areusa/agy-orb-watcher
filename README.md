# Antigravity Orb Watcher (`agy-orb-watcher`)

A lightweight, **zero-LLM / offline-only** Electron floating orb desktop monitor for Antigravity IDE / CLI conversations.

It combines Antigravity Lifecycle Hooks with incremental local transcript & annotation scanning to give real-time ambient visual and audio feedback without consuming any LLM tokens.

---

## Core Features

* **Ambient Floating Orb (`80×80` DIP)**:
  * Strict circular hitbox (`r <= 35px` covering orb core + segmented outer ring); corners outside the circle stay OS-level click-through.
  * Segment-proportion ring arcs (`alert` red, `waiting` amber, `running` violet, `done` slate) with curved concentric radial light-beam bursts (`1300ms` independent fade, short `38px` for running vs. long `168px` for terminal states, parallel rectangle geometry capped at tangent width when arc `> 180°`).
  * Real-time unread badge synchronized with both local clicks and Antigravity's native view timestamps (`annotations/*.pbtxt`).
* **Offline Status & Hard-Evidence Anomaly Detection**:
  * **Waiting states**: Instant detection of blocking `ask_question` prompts (`PreToolUse`), plain-text follow-up questions preserved across `Stop`, and `RequestFeedback: true` plan/artifact approvals.
  * **Hard-evidence alerts**: Tool error loops (`>= 3` consecutive errors), repeated identical tool calls (`>= 4` same-arg loops), active background `task-*.log` spam loops, `Stop(terminationReason: "ERROR" / "MAX_*")`, terminal `ERROR_MESSAGE`, and `UnrealEditor` disconnection (only when a session actually invoked UE tools).
  * **60-minute silent long-run check-in**: Flags long silent runs (`>= 3600s` without callbacks or user views) as `waiting`, then immediately restores to `running` once marked read or viewed in Antigravity.
* **Three-Tier Terminal Sound Feedback (`done` / `waiting` / `alert`)**:
  * Built-in Web Audio synthesis (`done` shimmer chord, `waiting` gentle chime, `alert` crisp lowpass double-pulse) with zero external audio dependencies.
  * Supports custom audio override via `sounds/done.(wav|mp3|ogg)`, `waiting.*`, and `alert.*`, plus one-click mute in the system tray menu.
* **Safe GitHub Self-Updater**:
  * Built-in **"检查更新"** action in the system tray right-click menu with user confirmation, HTTPS allowlist verification, whitelist-only atomic replacement, automatic backup, and boot-failure rollback.

---

## Quick Start

1. **Install dependencies (includes Electron)**:
   ```bash
   npm install
   ```
2. **Register Antigravity global hooks** (writes `agy-orb-watcher` entry into `~/.gemini/config/hooks.json` with `.bak` backup):
   ```bash
   npm run hooks:install
   ```
3. **Launch on Windows**:
   * Double-click `start_orb_watcher.bat` (interactive menu if already running: show / stop / restart), or
   * Create a shortcut on Desktop or a custom launcher folder:
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts\install_shortcut.ps1 -TargetDir "$env:USERPROFILE\Desktop"
     ```

---

## Customization & Local Persistence

* **Colors (`palette.json`)**: Adjust hex colors for `running`, `runningRing`, `waiting`, `alert`, `done`, and `unread`.
* **Custom Sounds (`sounds/`)**: Place `done.wav`, `waiting.wav`, or `alert.wav` (also supports `.mp3` / `.ogg`) in `sounds/` to override built-in synthesized sounds.
* **Settings (`state/settings.json`, gitignored)**:
  * Auto-resolves `brainDir` and `annotationsDir` under `~/.gemini/antigravity` via `os.homedir()` by default.
  * `stallThresholdSec` (default `3600`), `lookbackHours` (default `2`), `soundMuted`, `soundVolume` (`0.75`), `updateRepo` (`areusa/agy-orb-watcher`), and optional read-only `githubToken` for private GitHub repos.

---

## Verification Commands

```bash
npm run test:sanitize   # Zero-leak path/ID/secret audit
npm run test:unit       # Core business logic, hooks, & updater tests
npm run test:ui         # Playwright orb, panel, FX & SFX E2E tests
npm run test:motion     # Motion regression checks
```

---

## Capability Boundaries

* **Offline & Non-Intrusive**: Never calls LLMs, never attaches debuggers/CPU profilers, and never kills or hijacks Antigravity IDE windows. Focus navigation copies the session title/short ID and raises the desktop window.
* **Silent Infinite Loops / Orphan Processes**: Background scripts that produce zero log output and never emit `Stop` (or processes detached from Antigravity's managed task tree) cannot be distinguished from slow work instantaneously and are covered via the 60-minute silent check-in boundary.
