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
4. **Pre-Swap Validation**:
   Extracted archives are verified before touching the live workspace:
   - `package.json` matches `name: "agy-orb-watcher"` and valid SemVer `version`
   - Critical entry scripts exist (`src/main/main.js`, `hooks/hook-handler.mjs`, `scripts/launcher.mjs`, `scripts/apply-update.mjs`)
   - Zero symlinks or path-traversal entries
5. **Backup & Automatic Boot-Failure Rollback**:
   - Before modifying any file, `scripts/apply-update.mjs` shuts down the running watcher gracefully via `POST /api/shutdown`, backs up existing whitelisted files to `state/.update-backup/v<prev>-<ts>`, and performs atomic directory swaps.
   - It then re-registers Antigravity hooks and runs `scripts/launcher.mjs --start` which verifies `/api/health` within 10s.
   - If dependency sync fails or the updated build fails to pass `/api/health`, `apply-update.mjs` immediately restores `state/.update-backup/...`, re-registers hooks, and restarts the previous version. Only the newest 3 backups are retained.

---

## Publishing New Versions on GitHub

1. Bump `"version"` in `package.json` (e.g. `1.0.1`) and update `CHANGELOG.md`.
2. Run `npm run test:sanitize && npm run test:unit && npm run test:ui && npm run test:motion`.
3. Tag and push (`git tag v1.0.1 && git push origin main --tags`), then publish a GitHub Release for `v1.0.1`.
   - Public repositories require zero configuration.
   - For private repositories, add your read-only GitHub PAT to `state/settings.json` under `"githubToken"`.
