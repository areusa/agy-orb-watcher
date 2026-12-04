# Safe GitHub Self-Update Workflow

`agy-orb-watcher` provides an opt-in **"检查更新"** menu item inside the system tray context menu, engineered so that failed downloads, corrupted archives, or broken boots never damage your local configuration or lock out your monitor.

---

## Guarantees & Boundaries

1. **Whitelist-Only File Replacement (`UPDATE_WHITELIST`)**:
   Only application code and documentation entries are eligible for replacement:
   `src/`, `hooks/`, `scripts/`, `docs/`, `tests/`, `package.json`, `package-lock.json`, `start_orb_watcher.bat`, `README.md`, `CHANGELOG.md`, `LICENSE`.
2. **Protected User Data (`PROTECTED_USER_PATHS`, Never Overwritten)**:
   `state/`, `palette.json`, `sounds/`, `.git/`, and `node_modules/` are never overwritten or deleted during code updates (dependencies only update via `npm ci` when `package.json` `dependencies`/`devDependencies` change).
3. **Strict HTTPS Host Allowlist**:
   Update metadata and zip downloads only permit HTTPS URLs on official GitHub hosts (`api.github.com`, `github.com`, `codeload.github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`), re-verified on every HTTP redirect hop. Maximum archive size is capped at `50 MB`.
4. **Live 5-Step UI, Cancelability & Resilience**:
   - Tray updates open a compact 5-step progress window (`检查远端版本` -> `权限与环境预检` -> `下载更新包` -> `解压与安全校验` -> `备份并切换重启`) where steps 1–4 can be canceled cleanly at any moment (removing `.tmp` and `.update-staging/`).
   - Network checks enforce a `12s` timeout; archive downloads enforce a `20s` socket-idle timeout, `90s` total timeout, and up to 2 automatic retries, plus a **local `.zip` offline install** button for weak/restricted networks.
   - `preflightUpdateCheck` verifies write access before stopping the running app, `state/.update.lock` prevents concurrent updates (with stale dead-PID recovery), transient Windows `EBUSY`/`EPERM` file swap errors retry automatically, and locked directory renames seamlessly fall back to in-place recursive file sync without aborting updates or rollbacks.
5. **Pre-Swap Validation**:
   Extracted archives are verified before touching the live workspace:
   - `package.json` matches `name: "agy-orb-watcher"` and valid SemVer `version`
   - Critical entry scripts exist (`src/main/main.js`, `hooks/hook-handler.mjs`, `scripts/launcher.mjs`, `scripts/apply-update.mjs`)
   - Zero symlinks or path-traversal entries
6. **Backup, Verified Shutdown & Automatic / CLI Rollback**:
   - Before modifying any file, `scripts/apply-update.mjs` shuts down the running watcher gracefully via `POST /api/shutdown` (polling both `/api/health` and `--prev-pid` exit before fallback termination on that verified PID only), backs up existing whitelisted files to `state/.update-backup/v<prev>-<ts>`, and performs atomic directory swaps.
   - It then re-registers Antigravity hooks and runs `scripts/launcher.mjs --start` which verifies `/api/health`.
   - If dependency sync fails or the updated build fails `/api/health`, `apply-update.mjs` immediately restores `state/.update-backup/...`, writes `state/last-update-result.json` (which prompts a concise rollback alert on next startup), re-registers hooks, and restarts the previous version. Only the newest 3 backups are retained.
   - Manual emergency rollback is always available via `node scripts/launcher.mjs --rollback` or interactive menu `[4]` in `start_orb_watcher.bat`.

---

## Publishing New Versions on GitHub

1. Bump `"version"` in `package.json` (e.g. `1.0.1`) and update `CHANGELOG.md`.
2. Run `npm run test:sanitize && npm run test:unit && npm run test:ui && npm run test:motion`.
3. Tag and push (`git tag v1.0.1 && git push origin main --tags`), then publish a GitHub Release for `v1.0.1`.
   - Public repositories require zero configuration.
   - For private repositories, add your read-only GitHub PAT to `state/settings.json` under `"githubToken"`.
