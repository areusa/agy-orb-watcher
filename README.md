# Antigravity Orb Watcher (`agy-orb-watcher`)

A lightweight, **zero-LLM / offline-only** Electron floating orb desktop monitor for Antigravity IDE / CLI conversations.

It combines Antigravity Lifecycle Hooks with incremental local transcript & annotation scanning to give real-time ambient visual and audio feedback without consuming any LLM tokens.

---

## Core Features

* **Ambient Floating Orb (`80×80` DIP)**:
  * Strict circular hitbox (`r <= 35px` covering orb core + segmented outer ring); corners outside the circle stay OS-level click-through.
  * Segment-proportion ring arcs (`alert` red, `waiting` amber, `running` violet, `done` slate) with curved concentric radial light-beam bursts (`1300ms` independent fade, short `38px` for running vs. long `168px` for terminal states, parallel rectangle geometry capped at tangent width when arc `> 180°`).
  * **Synchronized card hover highlight**: Hovering any session card in the panel springs its corresponding ring segment outward with velocity-preserving elastic physics supporting rapid sweeps and repeated interruptions.
  * Real-time unread badge synchronized with both local clicks and Antigravity's native view timestamps (`annotations/*.pbtxt`).
* **Offline Status & Hard-Evidence Anomaly Detection**:
  * **Waiting states**: Instant detection of blocking `ask_question` prompts (`PreToolUse`), plain-text follow-up questions preserved across `Stop`, and `RequestFeedback: true` plan/artifact approvals; `Stop(terminationReason: "USER_CANCELED" / "TERMINAL_*")` and `status: "CANCELED"` transcript steps immediately settle canceled turns to `done`.
  * **Hard-evidence alerts**: Tool error loops (`>= 3` consecutive errors), repeated identical tool calls (`>= 4` same-arg loops), active background `task-*.log` spam loops, `Stop(terminationReason: "ERROR" / "MAX_*")`, terminal `ERROR_MESSAGE`, and `UnrealEditor` disconnection (only when a session actually invoked UE tools).
  * **3-minute background-script silent-hang detection**: Detects active non-daemon background command tasks (`task-*.log`, including buffered/unflushed logs) whose logs stop producing output for `>= 180s` (`taskHangThresholdSec`, configurable) without getting reset by glancing at the chat before the deadline; restores cleanly on read and skips `IsDaemon` / `Timer` / `Cron` tasks.
  * **10-minute bare-input pending-reply check-in**: Flags a trailing `USER_INPUT` that receives no model response or tool calls within `600s` (`pendingReplyThresholdSec`, configurable) as `waiting`, settling cleanly to `done` once acknowledged (catches reverted or stalled first turns without looping back to `running`).
  * **60-minute silent long-run check-in**: Flags long silent runs (`>= 3600s` without callbacks or user views) as `waiting`, then immediately restores to `running` once marked read or viewed in Antigravity.
* **Three-Tier Terminal Sound Feedback (`done` / `waiting` / `alert`)**:
  * Built-in Web Audio synthesis (`done` shimmer chord, `waiting` gentle chime, `alert` crisp lowpass double-pulse) with zero external audio dependencies.
  * Supports custom audio override via `sounds/done.(wav|mp3|ogg)`, `waiting.*`, and `alert.*`, plus one-click mute in the system tray menu.
* **Safe Cancelable 5-Step GitHub Self-Updater**:
  * Built-in **"检查更新"** action in the system tray right-click menu with a compact live 5-step modal (`check` -> `preflight` -> `download` -> `verify` -> `apply`), instant cancellation with `.tmp` cleanup, permission preflight, mutex lock, retries/timeouts, **local `.zip` offline install**, boot-failure automatic rollback notification, and CLI `--rollback` backup recovery.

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
  * `stallThresholdSec` (default `3600`), `taskHangThresholdSec` (default `180`, `0` disables), `pendingReplyThresholdSec` (default `600`, `0` disables), `lookbackHours` (default `2`), `soundMuted`, `soundVolume` (`0.75`), `updateRepo` (`areusa/agy-orb-watcher`), and optional read-only `githubToken` for private GitHub repos.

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
* **Silent Infinite Loops / Orphan Processes**: Processes completely detached from Antigravity's managed task tree or CPU-bound with zero active background task handle are covered via the `taskHangThresholdSec` (for managed `task-*.log` stalls) and 60-minute `stallThresholdSec` check-in boundaries.
