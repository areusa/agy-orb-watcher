import { app, dialog, ipcMain, shell } from "electron";
import { execFile, spawn } from "child_process";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

import { ConfigStore } from "../core/config-store.js";
import { HookStateStore } from "../core/hook-state-store.js";
import { TranscriptScanner } from "../core/transcript-scanner.js";
import { AnnotationStore } from "../core/annotation-store.js";
import { pickStatusSoundEvent } from "../core/sound-policy.js";
import {
  checkForUpdates,
  downloadArchiveSafe,
  isAllowedUpdateUrl,
  preflightUpdateCheck,
  validateExtractedPackage
} from "../core/updater.js";
import { WatcherService } from "../core/watcher-service.js";
import { WindowManager } from "./window-manager.js";
import { TrayManager } from "./tray-manager.js";
import { focusAntigravityAndCopy, openDirectory, notifySessionAttention } from "./os-actions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const PKG_INFO = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
const APP_VERSION = String(PKG_INFO.version || "1.0.0");
const DEFAULT_UPDATE_REPO = String(PKG_INFO.agyUpdater?.repo || "areusa/agy-orb-watcher");
const SOUNDS_DIR = path.join(ROOT_DIR, "sounds");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");
const DEFAULT_CONTROL_PORT = 18775;

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

process.on("uncaughtException", (err) => {
  console.error("[main] uncaughtException:", err?.stack || err);
});
process.on("unhandledRejection", (err) => {
  console.error("[main] unhandledRejection:", err?.stack || err);
});

const configStore = new ConfigStore(ROOT_DIR);
const hookStateStore = new HookStateStore(configStore.stateDir);
const transcriptScanner = new TranscriptScanner();
const annotationStore = new AnnotationStore();
const watcherService = new WatcherService({ configStore, hookStateStore, transcriptScanner, annotationStore });
const windowManager = new WindowManager({ rootDir: ROOT_DIR, configStore, preloadPath: PRELOAD_PATH });

let trayManager = null;
let controlServer = null;
let activeControlPort = DEFAULT_CONTROL_PORT;
let prevStatusMap = new Map();
let hasAudioBaseline = false;
let isCheckingUpdate = false;
let updaterAbort = null;
let activeUpdateCheckRes = null;
let activeUpdateStagingDir = "";
let updaterUiState = null;

function createBaseSteps() {
  return [
    { id: "check", label: "检查远端版本", state: "pending", detail: "" },
    { id: "preflight", label: "权限与环境预检", state: "pending", detail: "" },
    { id: "download", label: "下载更新包", state: "pending", detail: "" },
    { id: "verify", label: "解压与安全校验", state: "pending", detail: "" },
    { id: "apply", label: "备份并切换重启", state: "pending", detail: "" }
  ];
}

function getSerializableUpdaterState() {
  if (!updaterUiState) {
    updaterUiState = {
      phase: "checking",
      title: "检查更新",
      progress: 0,
      error: "",
      htmlUrl: "",
      canCancel: true,
      steps: createBaseSteps()
    };
  }
  return updaterUiState;
}

function updateUiStep(stepId, patch) {
  const cur = getSerializableUpdaterState();
  cur.steps = cur.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s));
}

function pushUpdaterState(patch = {}) {
  updaterUiState = { ...getSerializableUpdaterState(), ...patch };
  windowManager.sendUpdaterState(updaterUiState);
}

function cleanActiveStaging() {
  if (activeUpdateStagingDir && fs.existsSync(activeUpdateStagingDir)) {
    try { fs.rmSync(activeUpdateStagingDir, { recursive: true, force: true }); } catch {}
  }
  activeUpdateStagingDir = "";
}

function formatBytesMb(bytes) {
  if (!bytes) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function launchApplyUpdater(sourceDir, check, stagingDir) {
  const updaterScript = path.join(ROOT_DIR, "scripts", "apply-update.mjs");
  const args = [
    updaterScript,
    "--source", sourceDir,
    "--staging", stagingDir,
    "--port", String(activeControlPort),
    "--prev-pid", String(process.pid),
    "--prev-version", APP_VERSION,
    "--new-version", check.version
  ];
  if (check.depsChanged) args.push("--deps-changed");

  const child = spawn(process.execPath, args, {
    cwd: ROOT_DIR,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
  });
  child.unref();
  setTimeout(() => app.quit(), 150);
}

function failActiveStep(errMsg, canceled = false) {
  const cur = getSerializableUpdaterState();
  cur.steps = cur.steps.map((s) =>
    s.state === "active" ? { ...s, state: "error", detail: canceled ? "已取消" : "失败" } : s
  );
  pushUpdaterState({
    phase: canceled ? "canceled" : "error",
    title: canceled ? "已取消更新" : "更新未完成",
    error: errMsg,
    canCancel: false
  });
}

async function runUpdateCheckFlow() {
  if (isCheckingUpdate) {
    windowManager.openUpdaterWindow(getSerializableUpdaterState());
    return;
  }

  isCheckingUpdate = true;
  activeUpdateCheckRes = null;
  cleanActiveStaging();
  updaterAbort = new AbortController();

  updaterUiState = {
    phase: "checking",
    title: "检查更新",
    progress: 0,
    error: "",
    htmlUrl: `https://github.com/${(configStore.getSettings().updateRepo || DEFAULT_UPDATE_REPO)}`,
    canCancel: true,
    steps: createBaseSteps()
  };
  updateUiStep("check", { state: "active", detail: "连接 GitHub..." });
  windowManager.openUpdaterWindow(updaterUiState);
  refreshTrayMenu();

  try {
    const settings = configStore.getSettings();
    const repo = settings.updateRepo || DEFAULT_UPDATE_REPO;
    const token = String(settings.githubToken || "").trim();
    const res = await checkForUpdates({
      repo,
      currentVersion: APP_VERSION,
      githubToken: token,
      signal: updaterAbort.signal,
      timeoutMs: 12000
    });

    if (updaterAbort.signal.aborted || res.canceled) {
      failActiveStep("已取消检查更新，当前版本未受影响。", true);
      return;
    }

    if (!res.ok) {
      failActiveStep(res.error || "无法从 GitHub 获取最新版本（可尝试重试或选择本地 .zip 安装）。");
      return;
    }

    activeUpdateCheckRes = res;
    if (!res.hasUpdate) {
      updateUiStep("check", {
        state: "done",
        detail: `v${res.latestVersion} (${res.source === "release" ? "Release" : "main"})`
      });
      for (const id of ["preflight", "download", "verify", "apply"]) {
        updateUiStep(id, { state: "skipped", detail: "" });
      }
      pushUpdaterState({
        phase: "up_to_date",
        title: `已是最新版本 v${APP_VERSION}`,
        htmlUrl: res.htmlUrl || "",
        error: "",
        canCancel: false
      });
      return;
    }

    updateUiStep("check", { state: "done", detail: `v${APP_VERSION} → v${res.latestVersion}` });
    pushUpdaterState({
      phase: "confirm",
      title: `发现新版本 v${res.latestVersion}`,
      htmlUrl: res.htmlUrl || "",
      error: "",
      canCancel: true
    });
  } catch (err) {
    failActiveStep(err?.message || String(err));
  } finally {
    isCheckingUpdate = false;
    refreshTrayMenu();
  }
}

async function runInstallFlow({ localZipPath = "" } = {}) {
  if (isCheckingUpdate) return;
  if (!localZipPath && !activeUpdateCheckRes?.downloadUrl) return;

  isCheckingUpdate = true;
  updaterAbort = new AbortController();
  const signal = updaterAbort.signal;
  refreshTrayMenu();

  const stagingDir = path.join(configStore.stateDir, ".update-staging", String(Date.now()));
  activeUpdateStagingDir = stagingDir;
  const zipPath = localZipPath || path.join(stagingDir, "update.zip");
  const extractDir = path.join(stagingDir, "extracted");

  try {
    pushUpdaterState({
      phase: "running",
      title: localZipPath ? "本地更新包安装" : `更新至 v${activeUpdateCheckRes.latestVersion}`,
      error: "",
      progress: 0,
      canCancel: true
    });

    if (localZipPath) {
      updateUiStep("check", { state: "done", detail: path.basename(localZipPath) });
    }

    // Step 2: Preflight permissions check before touching anything
    updateUiStep("preflight", { state: "active", detail: "检查写入权限..." });
    pushUpdaterState();
    const pre = preflightUpdateCheck(ROOT_DIR);
    if (signal.aborted) {
      failActiveStep("已取消更新，当前版本未受影响。", true);
      cleanActiveStaging();
      return;
    }
    if (!pre.ok) {
      failActiveStep(pre.error || "安装目录写入权限不足，未对当前程序做任何修改。");
      cleanActiveStaging();
      return;
    }
    updateUiStep("preflight", { state: "done", detail: "目录可写" });
    pushUpdaterState();

    // Step 3: Download archive (or skip when installing local zip)
    if (localZipPath) {
      updateUiStep("download", { state: "skipped", detail: "已选本地压缩包" });
      pushUpdaterState();
    } else {
      updateUiStep("download", { state: "active", detail: "准备下载..." });
      pushUpdaterState({ progress: 5 });
      const settings = configStore.getSettings();
      const token = String(settings.githubToken || "").trim();
      await downloadArchiveSafe(activeUpdateCheckRes.downloadUrl, zipPath, {
        githubToken: token,
        signal,
        retries: 2,
        idleTimeoutMs: 20000,
        totalTimeoutMs: 90000,
        onProgress: ({ receivedBytes, totalBytes, percent, attempt }) => {
          const retryNote = attempt > 1 ? ` (重试 ${attempt - 1})` : "";
          const pctText = typeof percent === "number" ? `${percent}% · ` : "";
          const sizeText = totalBytes > 0
            ? `${formatBytesMb(receivedBytes)} / ${formatBytesMb(totalBytes)}`
            : formatBytesMb(receivedBytes);
          updateUiStep("download", { state: "active", detail: `${pctText}${sizeText}${retryNote}` });
          pushUpdaterState({ progress: typeof percent === "number" ? percent : 30 });
        }
      });
      updateUiStep("download", { state: "done", detail: "下载完成" });
      pushUpdaterState({ progress: 100 });
    }

    if (signal.aborted) {
      failActiveStep("已取消更新，当前版本未受影响。", true);
      cleanActiveStaging();
      return;
    }

    // Step 4: Extract & strict validation
    updateUiStep("verify", { state: "active", detail: "正在解压..." });
    pushUpdaterState();
    await extractArchive(zipPath, extractDir);
    if (signal.aborted) {
      failActiveStep("已取消更新，当前版本未受影响。", true);
      cleanActiveStaging();
      return;
    }
    updateUiStep("verify", { state: "active", detail: "校验完整性与版本..." });
    pushUpdaterState();

    const check = validateExtractedPackage(extractDir, PKG_INFO);
    if (!check.ok) {
      throw new Error(check.error || "更新包校验失败");
    }
    updateUiStep("verify", { state: "done", detail: `校验通过 v${check.version}` });

    // Step 5: Backup, swap & restart
    updateUiStep("apply", { state: "active", detail: "备份并覆盖重启..." });
    pushUpdaterState({ phase: "applying", canCancel: false });
    activeUpdateStagingDir = ""; // Ownership transfers to detached apply-update.mjs
    launchApplyUpdater(check.sourceDir, check, stagingDir);
  } catch (err) {
    cleanActiveStaging();
    const canceled = err?.code === "UPDATE_CANCELED" || signal.aborted;
    failActiveStep(canceled ? "已取消更新，临时文件已清理。" : (err?.message || String(err)), canceled);
  } finally {
    isCheckingUpdate = false;
    refreshTrayMenu();
  }
}

async function handleInstallLocalZip() {
  if (isCheckingUpdate) return;
  const pick = await dialog.showOpenDialog(windowManager.updaterWindow || undefined, {
    title: "选择本地更新包 (.zip)",
    properties: ["openFile"],
    filters: [{ name: "Zip Archives", extensions: ["zip"] }]
  });
  if (pick.canceled || !pick.filePaths?.[0]) return;
  await runInstallFlow({ localZipPath: pick.filePaths[0] });
}

async function checkPreviousUpdateFailureOnBoot() {
  const resultPath = path.join(configStore.stateDir, "last-update-result.json");
  if (!fs.existsSync(resultPath)) return;
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(resultPath, "utf8"));
  } catch {
    info = null;
  }
  try { fs.unlinkSync(resultPath); } catch {}
  if (!info || info.ok !== false) return;

  const choice = await dialog.showMessageBox({
    type: "warning",
    title: "上次自动更新已自动回滚",
    message: `从 v${info.prevVersion || "?"} 更新至 v${info.newVersion || "?"} 未成功，已恢复原版本运行`,
    detail: `原因：${info.error || "未知错误"}\n\nstate/、palette.json 与 sounds/ 均未受影响。`,
    buttons: ["确定", "查看更新日志"],
    defaultId: 0
  });
  if (choice.response === 1) {
    const logFile = path.join(configStore.stateDir, "update.log");
    if (fs.existsSync(logFile)) shell.showItemInFolder(logFile);
    else openDirectory(configStore.stateDir);
  }
}

function refreshTrayMenu() {
  const snap = watcherService.getSnapshot();
  const settings = configStore.getSettings();
  const runCount = snap.sessions.filter((s) => s.status === "running").length;
  trayManager?.updateMenu(runCount, snap.orbSummary.unreadCount, Boolean(settings.soundMuted), isCheckingUpdate);
}

function extractArchive(zipPath, extractDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(extractDir, { recursive: true });
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "Expand-Archive -LiteralPath $env:AGY_ZIP_SRC -DestinationPath $env:AGY_ZIP_DST -Force"],
      {
        env: { ...process.env, AGY_ZIP_SRC: zipPath, AGY_ZIP_DST: extractDir },
        windowsHide: true,
        timeout: 60000
      },
      (err, _stdout, stderr) => {
        if (err) reject(new Error(stderr || err.message));
        else resolve();
      }
    );
  });
}

async function handleCheckUpdate() {
  if (isCheckingUpdate) {
    windowManager.openUpdaterWindow(getSerializableUpdaterState());
    return;
  }
  await runUpdateCheckFlow();
}

function resolveCustomSoundUrl(eventName) {
  for (const ext of [".wav", ".mp3", ".ogg"]) {
    const candidate = path.join(SOUNDS_DIR, `${eventName}${ext}`);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    } catch {
      // ignore invalid audio file checks
    }
  }
  return null;
}

function isLoopback(addr = "") {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(addr);
}

function startControlServer(startPort) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (!isLoopback(req.socket.remoteAddress || "")) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
        return;
      }

      if (req.method === "GET" && urlPath === "/api/health") {
        const snap = watcherService.getSnapshot();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true,
          app: "agy-orb-watcher",
          version: APP_VERSION,
          pid: process.pid,
          sessions: snap.sessions.length,
          running: snap.sessions.filter((s) => s.status === "running").length,
          unread: snap.orbSummary.unreadCount,
          soundMuted: Boolean(configStore.getSettings().soundMuted),
          orb: windowManager.getOrbDiagnostics()
        }));
        return;
      }

      if (req.method === "POST" && urlPath === "/api/debug-capture") {
        const outPath = path.join(ROOT_DIR, "tests", "screenshots", "electron_live_orb.png");
        windowManager.captureOrbPng(outPath)
          .then((bytes) => {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: Boolean(bytes), path: outPath, bytes: bytes || 0 }));
          })
          .catch((err) => {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          });
        return;
      }

      if (req.method === "POST" && urlPath === "/api/show") {
        windowManager.showPanel(true);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === "POST" && urlPath === "/api/shutdown") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, stopping: true }));
        setTimeout(() => app.quit(), 60);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Not Found" }));
    });

    function tryBind(port) {
      server.once("error", (err) => {
        if (err.code === "EADDRINUSE" && port < startPort + 50) {
          tryBind(port + 1);
          return;
        }
        resolve(null);
      });
      server.listen(port, "127.0.0.1", () => {
        configStore.writeRuntime({
          app: "agy-orb-watcher",
          pid: process.pid,
          port,
          startedAt: new Date().toISOString()
        });
        activeControlPort = port;
        controlServer = server;
        resolve(port);
      });
    }
    tryBind(startPort);
  });
}

function registerIpc() {
  ipcMain.handle("watcher:get-initial-state", () => {
    const snapshot = watcherService.getSnapshot();
    if (!windowManager.latestSnapshot || snapshot.revision > windowManager.latestSnapshot.revision) {
      windowManager.latestSnapshot = snapshot;
    }
    return { snapshot, ui: windowManager.getUiState() };
  });
  ipcMain.handle("watcher:mark-read", (_e, sessionId) => watcherService.markRead(sessionId));
  ipcMain.handle("watcher:mark-all-read", () => watcherService.markAllRead());
  ipcMain.handle("watcher:dismiss-session", (_e, sessionId) => watcherService.dismissSession(sessionId));
  ipcMain.handle("watcher:set-palette", (_e, patch) => watcherService.setPalette(patch));
  ipcMain.handle("watcher:reset-palette", () => watcherService.resetPalette());
  ipcMain.handle("watcher:focus-session", (_e, session) => focusAntigravityAndCopy(session));
  ipcMain.handle("watcher:open-dir", (_e, dirPath) => openDirectory(dirPath));
  ipcMain.handle("watcher:toggle-pin", () => windowManager.togglePin());
  ipcMain.handle("watcher:drag-end", (_event, serial, cancelled) => windowManager.endDrag(serial, cancelled));
  ipcMain.handle("watcher:reset-orb", () => windowManager.resetOrbToPrimaryBottomRight());

  ipcMain.on("watcher:set-hover", (_e, { source, active }) => windowManager.setHover(source, active));
  ipcMain.on("watcher:hover-session", (_e, sessionId) => windowManager.setHoveredSession(sessionId));
  ipcMain.on("watcher:close-panel", () => windowManager.closePanel());
  ipcMain.on("watcher:drag-start", (_event, serial) => windowManager.startDrag(serial));
  ipcMain.on("watcher:resize-panel", (_e, height) => windowManager.resizePanel(height));
  ipcMain.on("watcher:panel-ready", (e, transitionId) => windowManager.panelReady(e.sender, transitionId));
  ipcMain.on("watcher:panel-finished", (e, transitionId) => windowManager.panelFinished(e.sender, transitionId));
  ipcMain.on("watcher:fx-trigger", (_e, ev) => windowManager.triggerFx(ev));
  ipcMain.on("watcher:fx-sync", (_e, segments) => windowManager.syncFx(segments));
  ipcMain.on("watcher:fx-idle", () => windowManager.hideFx());

  ipcMain.handle("updater:get-state", () => getSerializableUpdaterState());
  ipcMain.on("updater:confirm", () => { runInstallFlow(); });
  ipcMain.on("updater:cancel", () => {
    updaterAbort?.abort();
    cleanActiveStaging();
  });
  ipcMain.on("updater:retry", () => {
    const cur = getSerializableUpdaterState();
    const checkDone = cur.steps.find((s) => s.id === "check")?.state === "done" && activeUpdateCheckRes?.hasUpdate;
    if (checkDone) runInstallFlow();
    else runUpdateCheckFlow();
  });
  ipcMain.on("updater:install-local-zip", () => { handleInstallLocalZip(); });
  ipcMain.on("updater:open-external", (_e, url) => {
    if (typeof url === "string" && isAllowedUpdateUrl(url)) {
      shell.openExternal(url);
    }
  });
  ipcMain.on("updater:close", () => {
    if (updaterUiState?.phase !== "applying") windowManager.closeUpdaterWindow();
  });
}

app.on("second-instance", () => {
  windowManager.showPanel(true);
});

app.whenReady().then(async () => {
  app.setAppUserModelId("agy.orb.watcher");
  fs.mkdirSync(SOUNDS_DIR, { recursive: true });
  registerIpc();
  windowManager.createWindows();

  trayManager = new TrayManager({
    appVersion: APP_VERSION,
    onTogglePin: () => windowManager.togglePin(),
    onToggleMute: () => {
      const cur = configStore.getSettings();
      configStore.saveSettings({ soundMuted: !cur.soundMuted });
      refreshTrayMenu();
    },
    onCheckUpdate: () => handleCheckUpdate(),
    onResetOrb: () => windowManager.resetOrbToPrimaryBottomRight(),
    onOpenDir: () => openDirectory(ROOT_DIR),
    onQuit: () => app.quit()
  });
  trayManager.init(Boolean(configStore.getSettings().soundMuted));

  watcherService.on("snapshot", (snap) => {
    windowManager.broadcastSnapshot(snap);
    const { event, nextMap } = pickStatusSoundEvent(prevStatusMap, snap.sessions, hasAudioBaseline);
    prevStatusMap = nextMap;
    hasAudioBaseline = true;

    const settings = configStore.getSettings();
    const muted = Boolean(settings.soundMuted);
    if (event && !muted) {
      windowManager.playSound({
        event,
        volume: settings.soundVolume ?? 0.75,
        customUrl: resolveCustomSoundUrl(event)
      });
    }

    const runCount = snap.sessions.filter((s) => s.status === "running").length;
    trayManager?.updateMenu(runCount, snap.orbSummary.unreadCount, muted, isCheckingUpdate);
  });

  watcherService.on("notify", ({ session }) => {
    const muted = Boolean(configStore.getSettings().soundMuted);
    notifySessionAttention(session, { silent: !muted });
  });

  watcherService.start();
  const initialSnap = watcherService.getSnapshot();
  windowManager.latestSnapshot = initialSnap;
  prevStatusMap = new Map((initialSnap.sessions || []).map((s) => [s.id, s.status]));
  hasAudioBaseline = true;
  await startControlServer(DEFAULT_CONTROL_PORT);
  checkPreviousUpdateFailureOnBoot();
});

app.on("window-all-closed", (e) => {
  e.preventDefault();
});

app.on("before-quit", () => {
  watcherService.stop();
  trayManager?.destroy();
  configStore.clearRuntime(process.pid);
  if (controlServer) {
    try {
      controlServer.close();
    } catch {
      // ignore close error
    }
  }
});
