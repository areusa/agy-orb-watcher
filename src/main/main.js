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
import { checkForUpdates, downloadArchiveSafe, validateExtractedPackage } from "../core/updater.js";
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
  if (isCheckingUpdate) return;
  isCheckingUpdate = true;
  refreshTrayMenu();

  try {
    const settings = configStore.getSettings();
    const repo = settings.updateRepo || DEFAULT_UPDATE_REPO;
    const token = String(settings.githubToken || "").trim();
    const res = await checkForUpdates({ repo, currentVersion: APP_VERSION, githubToken: token });

    if (!res.ok) {
      await dialog.showMessageBox({
        type: "warning",
        title: "检查更新失败",
        message: "无法从 GitHub 获取最新版本",
        detail: `${res.error}\n\n若为私有仓库，请在 state/settings.json 的 githubToken 字段中填写只读 Access Token。`
      });
      return;
    }

    if (!res.hasUpdate) {
      const pick = await dialog.showMessageBox({
        type: "info",
        title: "已是最新版本",
        message: `当前已是最新版本 v${APP_VERSION}`,
        detail: `远端版本：v${res.latestVersion}（${res.source === "release" ? "GitHub Release" : "main 分支"}）`,
        buttons: ["确定", "打开 GitHub 仓库"],
        defaultId: 0
      });
      if (pick.response === 1 && res.htmlUrl) {
        shell.openExternal(res.htmlUrl);
      }
      return;
    }

    const notes = res.releaseNotes ? `\n\n更新说明：\n${res.releaseNotes.slice(0, 600)}` : "";
    const choice = await dialog.showMessageBox({
      type: "question",
      title: "发现新版本",
      message: `发现新版本 v${res.latestVersion}（当前 v${APP_VERSION}）`,
      detail: `将自动备份当前代码，并仅覆盖白名单代码与脚本，完整保留 state/、palette.json 与 sounds/。${notes}`,
      buttons: ["立即下载并更新", "查看发布页", "稍后"],
      defaultId: 0,
      cancelId: 2
    });

    if (choice.response === 1 && res.htmlUrl) {
      shell.openExternal(res.htmlUrl);
      return;
    }
    if (choice.response !== 0) return;

    const stagingDir = path.join(configStore.stateDir, ".update-staging", String(Date.now()));
    const zipPath = path.join(stagingDir, "update.zip");
    const extractDir = path.join(stagingDir, "extracted");

    try {
      await downloadArchiveSafe(res.downloadUrl, zipPath, { githubToken: token });
      await extractArchive(zipPath, extractDir);
      const check = validateExtractedPackage(extractDir, PKG_INFO);
      if (!check.ok) {
        throw new Error(check.error || "更新包校验失败");
      }

      const updaterScript = path.join(ROOT_DIR, "scripts", "apply-update.mjs");
      const args = [
        updaterScript,
        "--source", check.sourceDir,
        "--staging", stagingDir,
        "--port", String(activeControlPort),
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
    } catch (err) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      await dialog.showMessageBox({
        type: "error",
        title: "更新失败",
        message: "下载或校验更新包失败，当前程序未被修改",
        detail: err?.message || String(err)
      });
    }
  } finally {
    isCheckingUpdate = false;
    refreshTrayMenu();
  }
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
  ipcMain.on("watcher:close-panel", () => windowManager.closePanel());
  ipcMain.on("watcher:drag-start", (_event, serial) => windowManager.startDrag(serial));
  ipcMain.on("watcher:resize-panel", (_e, height) => windowManager.resizePanel(height));
  ipcMain.on("watcher:panel-ready", (e, transitionId) => windowManager.panelReady(e.sender, transitionId));
  ipcMain.on("watcher:panel-finished", (e, transitionId) => windowManager.panelFinished(e.sender, transitionId));
  ipcMain.on("watcher:fx-trigger", (_e, ev) => windowManager.triggerFx(ev));
  ipcMain.on("watcher:fx-sync", (_e, segments) => windowManager.syncFx(segments));
  ipcMain.on("watcher:fx-idle", () => windowManager.hideFx());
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
