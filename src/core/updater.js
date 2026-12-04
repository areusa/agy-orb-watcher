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
  fetchImpl = fetch
}) {
  const cleanRepo = parseGithubRepo(repo);
  if (!cleanRepo) {
    return { ok: false, hasUpdate: false, currentVersion, error: "无效的 GitHub 仓库格式（应为 owner/repo）" };
  }

  const headers = {
    "User-Agent": `agy-orb-watcher/${currentVersion}`,
    Accept: "application/vnd.github+json"
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const releaseUrl = `${apiBaseUrl.replace(/\/$/, "")}/repos/${cleanRepo}/releases/latest`;
  let res;
  try {
    res = await fetchImpl(releaseUrl, { headers });
  } catch (err) {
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
      const pkgRes = await fetchImpl(pkgUrl, { headers });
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
      return { ok: false, hasUpdate: false, currentVersion, error: `读取仓库版本失败：${err?.message || err}` };
    }
  }

  return { ok: false, hasUpdate: false, currentVersion, error: `GitHub API 返回 HTTP ${res.status}` };
}

export function downloadArchiveSafe(
  urlStr,
  destPath,
  { githubToken = "", maxBytes = 50 * 1024 * 1024, timeoutMs = 30000, allowLocalhost = false } = {}
) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.tmp`;

    const requestHop = (currentUrl, hopsLeft) => {
      if (!isAllowedUpdateUrl(currentUrl, { allowLocalhost })) {
        reject(new Error(`Rejected non-allowlisted download host: ${currentUrl}`));
        return;
      }

      const parsed = new URL(currentUrl);
      const client = parsed.protocol === "http:" ? http : https;
      const headers = { "User-Agent": "agy-orb-watcher-updater" };
      if (githubToken && (parsed.hostname === "api.github.com" || parsed.hostname === "github.com")) {
        headers.Authorization = `Bearer ${githubToken}`;
      }

      const req = client.request(parsed, { method: "GET", headers, timeout: timeoutMs }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (hopsLeft <= 0) {
            reject(new Error("Too many redirects while downloading update archive"));
            return;
          }
          const nextUrl = new URL(res.headers.location, parsed).toString();
          requestHop(nextUrl, hopsLeft - 1);
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Download failed with HTTP ${res.statusCode}`));
          return;
        }

        let total = 0;
        const out = fs.createWriteStream(tmpPath);
        const fail = (err) => {
          out.destroy();
          try { fs.unlinkSync(tmpPath); } catch {}
          reject(err);
        };

        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            fail(new Error(`Update archive exceeds max allowed size (${maxBytes} bytes)`));
          }
        });
        res.on("error", fail);
        out.on("error", fail);
        out.on("finish", () => {
          try {
            fs.renameSync(tmpPath, destPath);
            resolve({ path: destPath, bytes: total });
          } catch (err) {
            fail(err);
          }
        });
        res.pipe(out);
      });

      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Timed out downloading update archive"));
      });
      req.on("error", reject);
      req.end();
    };

    requestHop(urlStr, 5);
  });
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
  fs.cpSync(src, dst, { recursive: st.isDirectory(), force: true });
}

export function restoreBackup({ rootDir, backupDir }) {
  if (!fs.existsSync(backupDir)) return [];
  const restored = [];
  for (const rel of UPDATE_WHITELIST) {
    const bakItem = path.join(backupDir, rel);
    const targetItem = path.join(rootDir, rel);
    const tmpOld = path.join(rootDir, `.rollback-old-${path.basename(rel)}-${process.pid}`);
    if (fs.existsSync(bakItem)) {
      if (fs.existsSync(targetItem)) {
        fs.renameSync(targetItem, tmpOld);
      }
      copyEntry(bakItem, targetItem);
      if (fs.existsSync(tmpOld)) {
        fs.rmSync(tmpOld, { recursive: true, force: true });
      }
      restored.push(rel);
    } else if (fs.existsSync(targetItem)) {
      fs.rmSync(targetItem, { recursive: true, force: true });
    }
  }
  return restored;
}

export function applyWhitelistedUpdate({ rootDir, sourceDir, backupDir, _injectFailureAfter = null }) {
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
      const tmpItem = path.join(rootDir, `.update-tmp-${rel}-${process.pid}`);
      const oldItem = path.join(rootDir, `.update-old-${rel}-${process.pid}`);

      copyEntry(nextItem, tmpItem);
      pendingTemps.push(tmpItem);

      if (fs.existsSync(targetItem)) {
        fs.renameSync(targetItem, oldItem);
        oldStashes.push({ oldItem, targetItem });
      }
      fs.renameSync(tmpItem, targetItem);

      if (_injectFailureAfter && rel === _injectFailureAfter) {
        throw new Error(`Injected failure after ${rel}`);
      }
    }

    for (const { oldItem } of oldStashes) {
      fs.rmSync(oldItem, { recursive: true, force: true });
    }
  } catch (err) {
    for (const tmpItem of pendingTemps) {
      try { fs.rmSync(tmpItem, { recursive: true, force: true }); } catch {}
    }
    for (const { oldItem } of oldStashes) {
      try { fs.rmSync(oldItem, { recursive: true, force: true }); } catch {}
    }
    restoreBackup({ rootDir, backupDir });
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
