import fs from "fs";
import os from "os";
import path from "path";

export const DEFAULT_PALETTE = Object.freeze({
  running: "#7368d4",
  runningRing: "#9c8fff",
  waiting: "#fec17c",
  alert: "#de5952",
  done: "#6d6d74",
  unread: "#7368d4"
});

const GEMINI_ROOT = path.join(os.homedir(), ".gemini", "antigravity");

export const DEFAULT_SETTINGS = Object.freeze({
  brainDir: path.join(GEMINI_ROOT, "brain"),
  annotationsDir: path.join(GEMINI_ROOT, "annotations"),
  stallThresholdSec: 3600,
  taskHangThresholdSec: 180,
  pendingReplyThresholdSec: 600,
  lookbackHours: 2,
  maxSessions: 12,
  pollIntervalMs: 2500,
  ueCheckIntervalMs: 15000,
  excludeSessionIds: [],
  soundMuted: false,
  soundVolume: 0.75,
  updateRepo: "areusa/agy-orb-watcher",
  githubToken: ""
});

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * Local file-backed configuration & state persistence (never relies on browser cache).
 */
export class ConfigStore {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.stateDir = path.join(rootDir, "state");
    this.palettePath = path.join(rootDir, "palette.json");
    this.readStatePath = path.join(this.stateDir, "read-state.json");
    this.dismissedPath = path.join(this.stateDir, "dismissed.json");
    this.windowStatePath = path.join(this.stateDir, "window-state.json");
    this.settingsPath = path.join(this.stateDir, "settings.json");
    this.runtimePath = path.join(this.stateDir, "runtime.json");

    fs.mkdirSync(this.stateDir, { recursive: true });
  }

  getPalette() {
    const raw = readJsonSafe(this.palettePath, {});
    const out = { ...DEFAULT_PALETTE };
    for (const k of Object.keys(DEFAULT_PALETTE)) {
      if (typeof raw[k] === "string" && HEX_RE.test(raw[k].trim())) {
        out[k] = raw[k].trim().toLowerCase();
      }
    }
    return out;
  }

  setPalette(patch) {
    const next = this.getPalette();
    if (patch && typeof patch === "object") {
      for (const k of Object.keys(DEFAULT_PALETTE)) {
        if (typeof patch[k] === "string" && HEX_RE.test(patch[k].trim())) {
          next[k] = patch[k].trim().toLowerCase();
        }
      }
    }
    writeJsonAtomic(this.palettePath, next);
    return next;
  }

  resetPalette() {
    const next = { ...DEFAULT_PALETTE };
    writeJsonAtomic(this.palettePath, next);
    return next;
  }

  getSettings() {
    const raw = readJsonSafe(this.settingsPath, {});
    return { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  }

  saveSettings(partial) {
    const next = { ...this.getSettings(), ...(partial && typeof partial === "object" ? partial : {}) };
    writeJsonAtomic(this.settingsPath, next);
    return next;
  }

  getReadState() {
    const raw = readJsonSafe(this.readStatePath, {});
    return raw && typeof raw === "object" ? raw : {};
  }

  markSessionRead(sessionId, activityTs) {
    const map = this.getReadState();
    map[sessionId] = Math.max(Number(map[sessionId] || 0), Number(activityTs || Date.now()));
    writeJsonAtomic(this.readStatePath, map);
    return map;
  }

  markAllRead(sessions) {
    const map = this.getReadState();
    const now = Date.now();
    for (const s of sessions) {
      map[s.id] = Math.max(Number(map[s.id] || 0), Number(s.lastActivityMs || 0), now);
    }
    writeJsonAtomic(this.readStatePath, map);
    return map;
  }

  getDismissedState() {
    const raw = readJsonSafe(this.dismissedPath, {});
    return raw && typeof raw === "object" ? raw : {};
  }

  dismissSession(sessionId, activityTs) {
    const map = this.getDismissedState();
    map[sessionId] = Math.max(Number(map[sessionId] || 0), Number(activityTs || Date.now()));
    writeJsonAtomic(this.dismissedPath, map);
    return map;
  }

  getWindowState() {
    const raw = readJsonSafe(this.windowStatePath, { pinned: false, anchor: null });
    return {
      pinned: Boolean(raw?.pinned),
      anchor: raw?.anchor || null
    };
  }

  saveWindowState(partial) {
    const cur = this.getWindowState();
    const next = { ...cur, ...partial };
    writeJsonAtomic(this.windowStatePath, next);
    return next;
  }

  writeRuntime(info) {
    writeJsonAtomic(this.runtimePath, info);
  }

  clearRuntime(pid) {
    const cur = readJsonSafe(this.runtimePath, null);
    if (cur && cur.pid === pid) {
      try {
        fs.unlinkSync(this.runtimePath);
      } catch {
        // ignore cleanup race
      }
    }
  }
}
