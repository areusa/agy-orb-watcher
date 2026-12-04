import fs from "fs";
import http from "http";
import https from "https";
import path from "path";

export const UPDATE_WHITELIST = Object.freeze([
  "src",
  "hooks",
  "scripts",
  "docs",
  "tests",
  "package.json",
  "package-lock.json",
  "start_orb_watcher.bat",
  "README.md",
  "CHANGELOG.md",
  "LICENSE"
]);

export const PROTECTED_USER_PATHS = Object.freeze([
  "state",
  "palette.json",
  "sounds",
  ".git",
  "node_modules"
]);

export const ALLOWED_UPDATE_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com"
]);

const REQUIRED_ENTRY_FILES = Object.freeze([
  "src/main/main.js",
  "src/main/window-manager.js",
  "hooks/hook-handler.mjs",
  "scripts/launcher.mjs",
  "scripts/apply-update.mjs"
]);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[A-Za-z0-9.-]+)?$/;
const RETRYABLE_FS_ERRORS = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retrySync(fn, attempts = 5, delayMs = 250) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_FS_ERRORS.has(err?.code) || i === attempts - 1) throw err;
      sleepSync(delayMs);
    }
  }
  throw lastErr;
}

function createCanceledError() {
  const err = new Error("已取消更新");
  err.code = "UPDATE_CANCELED";
  return err;
}

export function parseGithubRepo(repo) {
  const clean = String(repo || "").trim();
  return REPO_RE.test(clean) ? clean : null;
}

export function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a || "").trim());
  const mb = SEMVER_RE.exec(String(b || "").trim());
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

export function isAllowedUpdateUrl(urlStr, { allowLocalhost = false } = {}) {
  try {
    const u = new URL(String(urlStr || ""));
    if (allowLocalhost && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) {
      return true;
    }
    if (u.protocol !== "https:") return false;
    return ALLOWED_UPDATE_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function checkForUpdates({
  repo,
  currentVersion,
  githubToken = "",
  apiBaseUrl = "https://api.github.com",
  fetchImpl = fetch,
  signal = null,
  timeoutMs = 12000
}) {
  const cleanRepo = parseGithubRepo(repo);
  if (!cleanRepo) {
    return { ok: false, hasUpdate: false, currentVersion, error: "无效的 GitHub 仓库格式（应为 owner/repo）" };
  }
  if (signal?.aborted) {
    return { ok: false, canceled: true, hasUpdate: false, currentVersion, error: "已取消检查更新" };
  }

  const headers = {
    "User-Agent": `agy-orb-watcher/${currentVersion}`,
    Accept: "application/vnd.github+json"
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const ac = new AbortController();
  let timedOut = false;
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs) : null;
  const onParentAbort = () => ac.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });

  const cleanupSignal = () => {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  };

  try {
    const releaseUrl = `${apiBaseUrl.replace(/\/$/, "")}/repos/${cleanRepo}/releases/latest`;
    let res;
    try {
      res = await fetchImpl(releaseUrl, { headers, signal: ac.signal });
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, canceled: true, hasUpdate: false, currentVersion, error: "已取消检查更新" };
      }
      if (timedOut) {
        return { ok: false, hasUpdate: false, currentVersion, error: "检查更新超时，请检查网络连接或代理设置" };
      }
      return { ok: false, hasUpdate: false, currentVersion, error: `连接 GitHub 失败：${err?.message || err}` };
    }

    if (res.ok) {
      const data = await res.json();
      const tag = String(data.tag_name || "").trim();
      const latestVersion = tag.replace(/^v/i, "");
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const zipAsset = assets.find((a) => /\.zip$/i.test(String(a?.name || "")) && isAllowedUpdateUrl(a?.browser_download_url));
      const rawZipUrl =
        zipAsset?.browser_download_url ||
        (isAllowedUpdateUrl(data.zipball_url) ? data.zipball_url : `https://github.com/${cleanRepo}/archive/refs/tags/${tag}.zip`);

      return {
        ok: true,
        hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
        currentVersion,
        latestVersion,
        source: "release",
        releaseName: data.name || tag,
        releaseNotes: String(data.body || "").trim(),
        htmlUrl: data.html_url || `https://github.com/${cleanRepo}/releases`,
        downloadUrl: rawZipUrl
      };
    }

    if (res.status === 404) {
      // Fallback to default branch package.json when no formal Release tag exists yet
      const pkgUrl = `${apiBaseUrl.replace(/\/$/, "")}/repos/${cleanRepo}/contents/package.json?ref=main`;
      try {
        const pkgRes = await fetchImpl(pkgUrl, { headers, signal: ac.signal });
        if (pkgRes.ok) {
          const meta = await pkgRes.json();
          const decoded = Buffer.from(String(meta.content || ""), "base64").toString("utf8");
          const remotePkg = JSON.parse(decoded);
          const latestVersion = String(remotePkg.version || "").trim().replace(/^v/i, "");
          return {
            ok: true,
            hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
            currentVersion,
            latestVersion,
            source: "branch",
            releaseName: `main (v${latestVersion})`,
            releaseNotes: "从 GitHub main 分支检测到的最新提交版本。",
            htmlUrl: `https://github.com/${cleanRepo}`,
            downloadUrl: `https://github.com/${cleanRepo}/archive/refs/heads/main.zip`
          };
        }
        if (pkgRes.status === 404) {
          return {
            ok: false,
            hasUpdate: false,
            currentVersion,
            error: `仓库 ${cleanRepo} 暂无公开 Release 或可访问版本（私有仓库需在 state/settings.json 配置 githubToken）`
          };
        }
        return { ok: false, hasUpdate: false, currentVersion, error: `GitHub API 返回 HTTP ${pkgRes.status}` };
      } catch (err) {
        if (signal?.aborted) {
          return { ok: false, canceled: true, hasUpdate: false, currentVersion, error: "已取消检查更新" };
        }
        if (timedOut) {
          return { ok: false, hasUpdate: false, currentVersion, error: "读取仓库版本超时，请检查网络连接" };
        }
        return { ok: false, hasUpdate: false, currentVersion, error: `读取仓库版本失败：${err?.message || err}` };
      }
    }

    return { ok: false, hasUpdate: false, currentVersion, error: `GitHub API 返回 HTTP ${res.status}` };
  } finally {
    cleanupSignal();
  }
}

function downloadArchiveOnce(
  urlStr,
  destPath,
  { githubToken = "", maxBytes = 50 * 1024 * 1024, idleTimeoutMs = 20000, totalTimeoutMs = 90000, signal = null, onProgress = null, attempt = 1, allowLocalhost = false } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createCanceledError());
      return;
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.tmp`;
    let activeReq = null;
    let activeRes = null;
    let activeOut = null;
    let settled = false;

    const cleanupHandles = () => {
      clearTimeout(totalTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupHandles();
      try { activeReq?.destroy(); } catch {}
      try { activeRes?.destroy(); } catch {}
      const finishReject = () => {
        try { fs.unlinkSync(tmpPath); } catch {}
        reject(err);
      };
      if (activeOut && !activeOut.closed) {
        const guard = setTimeout(finishReject, 300);
        activeOut.once("close", () => {
          clearTimeout(guard);
          finishReject();
        });
        try {
          activeOut.destroy();
        } catch {
          clearTimeout(guard);
          finishReject();
        }
      } else {
        finishReject();
      }
    };

    const onAbort = () => fail(createCanceledError());
    signal?.addEventListener("abort", onAbort, { once: true });

    const totalTimer = totalTimeoutMs > 0
      ? setTimeout(() => fail(new Error("下载更新包总耗时超时，请重试或改用本地 .zip 安装")), totalTimeoutMs)
      : null;

    const requestHop = (currentUrl, hopsLeft) => {
      if (signal?.aborted) {
        fail(createCanceledError());
        return;
      }
      if (!isAllowedUpdateUrl(currentUrl, { allowLocalhost })) {
        const err = new Error(`Rejected non-allowlisted download host: ${currentUrl}`);
        err.nonRetryable = true;
        fail(err);
        return;
      }

      const parsed = new URL(currentUrl);
      const client = parsed.protocol === "http:" ? http : https;
      const headers = { "User-Agent": "agy-orb-watcher-updater" };
      if (githubToken && (parsed.hostname === "api.github.com" || parsed.hostname === "github.com")) {
        headers.Authorization = `Bearer ${githubToken}`;
      }

      const req = client.request(parsed, { method: "GET", headers, timeout: idleTimeoutMs }, (res) => {
        activeRes = res;
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (hopsLeft <= 0) {
            const err = new Error("Too many redirects while downloading update archive");
            err.nonRetryable = true;
            fail(err);
            return;
          }
          const nextUrl = new URL(res.headers.location, parsed).toString();
          requestHop(nextUrl, hopsLeft - 1);
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          const err = new Error(`Download failed with HTTP ${res.statusCode}`);
          if (res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 408 && res.statusCode !== 429) {
            err.nonRetryable = true;
          }
          fail(err);
          return;
        }

        const totalBytes = Number(res.headers["content-length"] || 0);
        let receivedBytes = 0;
        let lastEmitMs = 0;
        const out = fs.createWriteStream(tmpPath);
        activeOut = out;

        const emitProgress = (force = false) => {
          if (typeof onProgress !== "function") return;
          const now = Date.now();
          if (!force && now - lastEmitMs < 100) return;
          lastEmitMs = now;
          const percent = totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : null;
          onProgress({ receivedBytes, totalBytes, percent, attempt });
        };

        emitProgress(true);

        res.on("data", (chunk) => {
          receivedBytes += chunk.length;
          if (receivedBytes > maxBytes) {
            const err = new Error(`Update archive exceeds max allowed size (${maxBytes} bytes)`);
            err.nonRetryable = true;
            fail(err);
            return;
          }
          emitProgress(false);
        });
        res.on("error", fail);
        out.on("error", fail);
        out.on("finish", () => {
          if (settled) return;
          try {
            fs.renameSync(tmpPath, destPath);
            emitProgress(true);
            settled = true;
            cleanupHandles();
            resolve({ path: destPath, bytes: receivedBytes });
          } catch (err) {
            fail(err);
          }
        });
        res.pipe(out);
      });

      activeReq = req;
      req.on("timeout", () => fail(new Error("下载更新包连接超时（长时间无响应）")));
      req.on("error", fail);
      req.end();
    };

    requestHop(urlStr, 5);
  });
}

export async function downloadArchiveSafe(
  urlStr,
  destPath,
  {
    githubToken = "",
    maxBytes = 50 * 1024 * 1024,
    timeoutMs,
    idleTimeoutMs = 20000,
    totalTimeoutMs = 90000,
    retries = 2,
    signal = null,
    onProgress = null,
    allowLocalhost = false
  } = {}
) {
  const effectiveIdle = Number.isFinite(timeoutMs) ? timeoutMs : idleTimeoutMs;
  let lastErr = null;
  for (let attempt = 1; attempt <= Math.max(1, retries + 1); attempt++) {
    try {
      return await downloadArchiveOnce(urlStr, destPath, {
        githubToken,
        maxBytes,
        idleTimeoutMs: effectiveIdle,
        totalTimeoutMs,
        signal,
        onProgress,
        attempt,
        allowLocalhost
      });
    } catch (err) {
      lastErr = err;
      if (err?.code === "UPDATE_CANCELED" || signal?.aborted || err?.nonRetryable || attempt > retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
  throw lastErr;
}

export function preflightUpdateCheck(rootDir) {
  const stateDir = path.join(rootDir, "state");
  const pkgPath = path.join(rootDir, "package.json");

  for (const dir of [rootDir, stateDir]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `.preflight-${process.pid}-${Date.now()}.tmp`);
      fs.writeFileSync(probe, "ok", "utf8");
      fs.unlinkSync(probe);
    } catch (err) {
      return { ok: false, error: `目录无写入权限 (${dir})：${err?.code || err?.message || err}` };
    }
  }

  try {
    if (fs.existsSync(pkgPath)) {
      fs.accessSync(pkgPath, fs.constants.W_OK);
    }
  } catch (err) {
    return { ok: false, error: `核心文件只读或无写入权限 (${pkgPath})：${err?.code || err?.message || err}` };
  }

  return { ok: true };
}

export function acquireUpdateLock(stateDir, pid = process.pid, maxStaleMs = 5 * 60 * 1000) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, ".update.lock");

  if (fs.existsSync(lockPath)) {
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      const ageMs = Date.now() - Number(cur?.createdAtMs || 0);
      if (cur?.pid && cur.pid !== pid && isPidAlive(Number(cur.pid)) && ageMs < maxStaleMs) {
        throw new Error(`已有更新进程正在运行 (PID=${cur.pid})`);
      }
    } catch (err) {
      if (String(err?.message || "").includes("已有更新进程正在运行")) throw err;
    }
    try { fs.unlinkSync(lockPath); } catch {}
  }

  fs.writeFileSync(lockPath, JSON.stringify({ pid, createdAtMs: Date.now() }) + "\n", { flag: "wx" });
  return lockPath;
}

export function releaseUpdateLock(stateDir, pid = process.pid) {
  const lockPath = path.join(stateDir, ".update.lock");
  if (!fs.existsSync(lockPath)) return;
  try {
    const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (!cur?.pid || cur.pid === pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export function findLatestBackup(backupRootDir) {
  if (!fs.existsSync(backupRootDir)) return null;
  const dirs = fs.readdirSync(backupRootDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const full = path.join(backupRootDir, d.name);
      return { name: d.name, full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .filter((d) => fs.existsSync(path.join(d.full, "package.json")) || fs.existsSync(path.join(d.full, "src")))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return dirs[0]?.full || null;
}

function walkVerifyNoSymlinks(baseDir, currentDir) {
  const baseResolved = path.resolve(baseDir);
  for (const name of fs.readdirSync(currentDir)) {
    const full = path.join(currentDir, name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Unsafe symlink detected in update package: ${full}`);
    }
    const rel = path.relative(baseResolved, path.resolve(full));
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path traversal detected in update package: ${full}`);
    }
    if (st.isDirectory()) {
      walkVerifyNoSymlinks(baseResolved, full);
    }
  }
}

export function validateExtractedPackage(extractDir, currentPkg = {}) {
  if (!fs.existsSync(extractDir)) {
    return { ok: false, error: "解压目录不存在" };
  }

  let sourceDir = extractDir;
  if (!fs.existsSync(path.join(sourceDir, "package.json"))) {
    const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    if (entries.length === 1 && fs.existsSync(path.join(extractDir, entries[0].name, "package.json"))) {
      sourceDir = path.join(extractDir, entries[0].name);
    } else {
      return { ok: false, error: "更新包中缺少 package.json" };
    }
  }

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8"));
  } catch {
    return { ok: false, error: "更新包 package.json 解析失败" };
  }

  if (pkg.name !== "agy-orb-watcher") {
    return { ok: false, error: `无效的包名称：${pkg.name}` };
  }
  const version = String(pkg.version || "").trim().replace(/^v/i, "");
  if (!SEMVER_RE.test(version)) {
    return { ok: false, error: `无效的版本号：${pkg.version}` };
  }

  for (const rel of REQUIRED_ENTRY_FILES) {
    if (!fs.existsSync(path.join(sourceDir, rel))) {
      return { ok: false, error: `更新包缺少关键入口文件：${rel}` };
    }
  }

  try {
    walkVerifyNoSymlinks(sourceDir, sourceDir);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  const depsChanged =
    JSON.stringify(pkg.dependencies || {}) !== JSON.stringify(currentPkg?.dependencies || {}) ||
    JSON.stringify(pkg.devDependencies || {}) !== JSON.stringify(currentPkg?.devDependencies || {});

  return { ok: true, sourceDir, version, depsChanged };
}

function copyEntry(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to copy symlink: ${src}`);
  }
  retrySync(() => fs.cpSync(src, dst, { recursive: st.isDirectory(), force: true }));
}

function syncDirectoryInPlace(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((e) => e.name));

  // Best-effort remove stale entries not present in srcDir (never abort on Windows handle lock)
  for (const dstEnt of fs.readdirSync(dstDir, { withFileTypes: true })) {
    if (!srcNames.has(dstEnt.name)) {
      try {
        retrySync(() => fs.rmSync(path.join(dstDir, dstEnt.name), { recursive: true, force: true }));
      } catch {
        // ignore locked non-whitelisted/extra cache handle
      }
    }
  }

  for (const srcEnt of srcEntries) {
    const srcFull = path.join(srcDir, srcEnt.name);
    const dstFull = path.join(dstDir, srcEnt.name);
    const st = fs.lstatSync(srcFull);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink: ${srcFull}`);
    }
    if (st.isDirectory()) {
      syncDirectoryInPlace(srcFull, dstFull);
    } else {
      retrySync(() => fs.copyFileSync(srcFull, dstFull));
    }
  }
}

function replaceEntrySafe({
  srcItem,
  targetItem,
  rootDir,
  rel,
  tmpPrefix,
  oldPrefix,
  pendingTemps = [],
  oldStashes = [],
  simulateDirRenameEperm = null
}) {
  const st = fs.lstatSync(srcItem);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to copy symlink: ${srcItem}`);
  }

  if (!st.isDirectory()) {
    const tmpItem = path.join(rootDir, `${tmpPrefix}-${rel}-${process.pid}`);
    const oldItem = path.join(rootDir, `${oldPrefix}-${rel}-${process.pid}`);
    copyEntry(srcItem, tmpItem);
    pendingTemps.push(tmpItem);
    if (fs.existsSync(targetItem)) {
      retrySync(() => fs.renameSync(targetItem, oldItem));
      oldStashes.push({ oldItem, targetItem });
    }
    retrySync(() => fs.renameSync(tmpItem, targetItem));
    return;
  }

  const tmpItem = path.join(rootDir, `${tmpPrefix}-${rel}-${process.pid}`);
  const oldItem = path.join(rootDir, `${oldPrefix}-${rel}-${process.pid}`);
  copyEntry(srcItem, tmpItem);
  pendingTemps.push(tmpItem);

  let renamed = false;
  try {
    if (simulateDirRenameEperm && rel === simulateDirRenameEperm) {
      const simErr = new Error(`Simulated EPERM renaming ${targetItem}`);
      simErr.code = "EPERM";
      throw simErr;
    }
    if (fs.existsSync(targetItem)) {
      retrySync(() => fs.renameSync(targetItem, oldItem));
      oldStashes.push({ oldItem, targetItem });
    }
    retrySync(() => fs.renameSync(tmpItem, targetItem));
    renamed = true;
  } catch (err) {
    // If another process holds targetItem open (e.g. Explorer/indexer EPERM), roll back temp stash and sync in place
    if (oldStashes.length && oldStashes[oldStashes.length - 1]?.oldItem === oldItem && !fs.existsSync(targetItem)) {
      try { retrySync(() => fs.renameSync(oldItem, targetItem)); } catch {}
      oldStashes.pop();
    }
    try { retrySync(() => fs.rmSync(tmpItem, { recursive: true, force: true })); } catch {}
    if (!RETRYABLE_FS_ERRORS.has(err?.code)) {
      throw err;
    }
    syncDirectoryInPlace(srcItem, targetItem);
  }

  if (renamed) {
    const idx = pendingTemps.indexOf(tmpItem);
    if (idx >= 0) pendingTemps.splice(idx, 1);
  }
}

export function restoreBackup({ rootDir, backupDir, _simulateDirRenameEperm = null }) {
  if (!fs.existsSync(backupDir)) return [];
  const restored = [];
  for (const rel of UPDATE_WHITELIST) {
    const bakItem = path.join(backupDir, rel);
    const targetItem = path.join(rootDir, rel);
    if (fs.existsSync(bakItem)) {
      const tempList = [];
      const oldList = [];
      replaceEntrySafe({
        srcItem: bakItem,
        targetItem,
        rootDir,
        rel,
        tmpPrefix: ".rollback-tmp",
        oldPrefix: ".rollback-old",
        pendingTemps: tempList,
        oldStashes: oldList,
        simulateDirRenameEperm: _simulateDirRenameEperm
      });
      for (const t of tempList) {
        try { retrySync(() => fs.rmSync(t, { recursive: true, force: true })); } catch {}
      }
      for (const { oldItem } of oldList) {
        try { retrySync(() => fs.rmSync(oldItem, { recursive: true, force: true })); } catch {}
      }
      restored.push(rel);
    } else if (fs.existsSync(targetItem)) {
      try {
        retrySync(() => fs.rmSync(targetItem, { recursive: true, force: true }));
      } catch {
        // ignore locked stale entry on rollback
      }
    }
  }
  return restored;
}

export function applyWhitelistedUpdate({
  rootDir,
  sourceDir,
  backupDir,
  _injectFailureAfter = null,
  _simulateDirRenameEperm = null
}) {
  fs.mkdirSync(backupDir, { recursive: true });

  // 1. Back up current whitelisted paths strictly before any mutation
  for (const rel of UPDATE_WHITELIST) {
    const currentItem = path.join(rootDir, rel);
    if (fs.existsSync(currentItem)) {
      copyEntry(currentItem, path.join(backupDir, rel));
    }
  }

  const pendingTemps = [];
  const oldStashes = [];
  try {
    for (const rel of UPDATE_WHITELIST) {
      const nextItem = path.join(sourceDir, rel);
      if (!fs.existsSync(nextItem)) continue;

      const targetItem = path.join(rootDir, rel);
      replaceEntrySafe({
        srcItem: nextItem,
        targetItem,
        rootDir,
        rel,
        tmpPrefix: ".update-tmp",
        oldPrefix: ".update-old",
        pendingTemps,
        oldStashes,
        simulateDirRenameEperm: _simulateDirRenameEperm
      });

      if (_injectFailureAfter && rel === _injectFailureAfter) {
        throw new Error(`Injected failure after ${rel}`);
      }
    }

    for (const { oldItem } of oldStashes) {
      retrySync(() => fs.rmSync(oldItem, { recursive: true, force: true }));
    }
  } catch (err) {
    for (const tmpItem of pendingTemps) {
      try { retrySync(() => fs.rmSync(tmpItem, { recursive: true, force: true })); } catch {}
    }
    for (const { oldItem } of oldStashes) {
      try { retrySync(() => fs.rmSync(oldItem, { recursive: true, force: true })); } catch {}
    }
    restoreBackup({ rootDir, backupDir, _simulateDirRenameEperm });
    const wrapped = new Error(`Update failed and rolled back: ${err?.message || err}`);
    wrapped.rolledBack = true;
    throw wrapped;
  }

  return { ok: true, backupDir };
}

export function pruneOldBackups(backupRootDir, keepCount = 3) {
  if (!fs.existsSync(backupRootDir)) return;
  const dirs = fs.readdirSync(backupRootDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({
      name: d.name,
      full: path.join(backupRootDir, d.name),
      mtimeMs: fs.statSync(path.join(backupRootDir, d.name)).mtimeMs
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const item of dirs.slice(keepCount)) {
    try {
      fs.rmSync(item.full, { recursive: true, force: true });
    } catch {
      // ignore cleanup lock
    }
  }
}
