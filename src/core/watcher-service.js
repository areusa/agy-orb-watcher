import { EventEmitter } from "events";
import fs from "fs";
import { execFile } from "child_process";
import { STATUS_META, computeOrbSummary, computeRingGeometry } from "./session-schema.js";
import {
  detectSessionAnomalies,
  evaluateLongRunCheckIn,
  evaluateTaskSilentHang,
  evaluatePendingReplyCheck
} from "./loop-detector.js";
import { AnnotationStore } from "./annotation-store.js";

/**
 * Pure business coordinator aggregating hook telemetry, transcript scans, read-state, and loop detection.
 * Emits:
 *  - 'snapshot' ({ sessions, palette, orbSummary, ringGeometry, updatedAt })
 *  - 'notify'   ({ session, reason })
 */
export class WatcherService extends EventEmitter {
  constructor({ configStore, hookStateStore, transcriptScanner, annotationStore }) {
    super();
    this.configStore = configStore;
    this.hookStateStore = hookStateStore;
    this.transcriptScanner = transcriptScanner;
    this.annotationStore = annotationStore || new AnnotationStore();

    this.pollTimer = null;
    this.ueTimer = null;
    this.hookWatcher = null;
    this.annotationWatcher = null;
    this.debounceRefresh = null;

    this.ueRunning = true;
    this.ueWasRunning = false;
    this.ueLastCheckMs = 0;
    this.lastAlertSignatures = new Map();
    this.latestSnapshot = null;
  }

  start() {
    this.#checkUeProcessOnce();
    this.refresh();

    const settings = this.configStore.getSettings();
    this.pollTimer = setInterval(() => this.refresh(), settings.pollIntervalMs || 2500);
    this.ueTimer = setInterval(() => this.#checkUeProcessOnce(), settings.ueCheckIntervalMs || 15000);

    const scheduleWatchRefresh = () => {
      clearTimeout(this.debounceRefresh);
      this.debounceRefresh = setTimeout(() => this.refresh(), 120);
    };

    try {
      this.hookWatcher = fs.watch(this.hookStateStore.hooksDir, scheduleWatchRefresh);
    } catch {
      // polling fallback handles updates
    }

    try {
      if (settings.annotationsDir && fs.existsSync(settings.annotationsDir)) {
        this.annotationWatcher = fs.watch(settings.annotationsDir, scheduleWatchRefresh);
      }
    } catch {
      // polling fallback handles updates
    }
  }

  stop() {
    clearInterval(this.pollTimer);
    clearInterval(this.ueTimer);
    clearTimeout(this.debounceRefresh);
    for (const watcher of [this.hookWatcher, this.annotationWatcher]) {
      if (!watcher) continue;
      try {
        watcher.close();
      } catch {
        // ignore close error
      }
    }
    this.hookWatcher = null;
    this.annotationWatcher = null;
  }

  #checkUeProcessOnce() {
    if (process.platform !== "win32") return;
    execFile(
      "tasklist",
      ["/FI", "IMAGENAME eq UnrealEditor.exe", "/FO", "CSV", "/NH"],
      { windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err) return;
        this.ueRunning = /UnrealEditor\.exe/i.test(stdout || "");
        if (this.ueRunning) this.ueWasRunning = true;
        this.ueLastCheckMs = Date.now();
      }
    );
  }

  getSnapshot() {
    return this.latestSnapshot || this.refresh();
  }

  markRead(sessionId) {
    const snap = this.latestSnapshot || this.refresh();
    const target = snap.sessions.find((s) => s.id === sessionId);
    if (!target) return snap;
    const readTs = Math.max(Number(target.lastActivityMs || 0), Date.now());
    this.configStore.markSessionRead(sessionId, readTs);
    return this.refresh();
  }

  markAllRead() {
    const snap = this.latestSnapshot || this.refresh();
    this.configStore.markAllRead(snap.sessions);
    return this.refresh();
  }

  dismissSession(sessionId) {
    const snap = this.latestSnapshot || this.refresh();
    const target = snap.sessions.find((s) => s.id === sessionId);
    this.configStore.dismissSession(sessionId, target?.lastActivityMs || Date.now());
    return this.refresh();
  }

  setPalette(patch) {
    this.configStore.setPalette(patch);
    return this.refresh();
  }

  resetPalette() {
    this.configStore.resetPalette();
    return this.refresh();
  }

  refresh() {
    const nowMs = Date.now();
    const settings = this.configStore.getSettings();
    const palette = this.configStore.getPalette();
    const readMap = this.configStore.getReadState();
    const dismissedMap = this.configStore.getDismissedState();
    const hookMap = this.hookStateStore.readAll();

    const scanned = this.transcriptScanner.scan(settings.brainDir, {
      lookbackHours: settings.lookbackHours,
      maxSessions: settings.maxSessions,
      excludeIds: settings.excludeSessionIds || []
    });

    const sessions = [];
    const notifySigById = new Map();
    for (const rec of scanned) {
      const annotation = this.annotationStore.get(settings.annotationsDir, rec.id);
      if (annotation?.archived) {
        continue;
      }

      const hookState = hookMap.get(rec.id) || null;
      const hookTs = Number(hookState?.updatedAtMs || 0);
      const transcriptFresh = rec.lastActivityMs > hookTs + 1500;
      const userCanceledCurrentTurn =
        hookState?.terminationReason === "USER_CANCELED" &&
        hookTs > 0 &&
        rec.runStartedAtMs <= hookTs + 1000;
      const transcriptCanceledCurrentTurn = Boolean(rec.lastStepCanceled && hookTs <= rec.lastActivityMs + 1500);
      const turnCanceled = userCanceledCurrentTurn || transcriptCanceledCurrentTurn;

      // Combine hook live state + transcript ground truth
      let status = rec.inferredStatus;
      if (turnCanceled) {
        status = rec.idleSec > 1800 ? "idle" : "done";
      } else if (hookState && !transcriptFresh) {
        if (hookState.status === "waiting") {
          status = "waiting";
        } else if (hookState.status === "alert") {
          status = "alert";
        } else if (hookState.status === "running") {
          status = rec.lastStepHasAskQuestion ? "waiting" : "running";
        } else if (hookState.status === "done") {
          if (rec.inferredStatus === "waiting") {
            status = "waiting";
          } else if (rec.activeTaskIds.length > 0 && hookState.fullyIdle === false) {
            status = "running";
          } else {
            status = rec.idleSec > 1800 ? "idle" : "done";
          }
        }
      }

      const runStartedAtMs = Math.max(rec.runStartedAtMs, hookState?.runStartedAtMs || 0);
      const lastActivityMs = Math.max(rec.lastActivityMs, hookTs);

      // Keep dismissed sessions hidden unless new activity occurred after dismissal
      const dismissedAtMs = Number(dismissedMap[rec.id] || 0);
      if (dismissedAtMs > 0 && lastActivityMs <= dismissedAtMs + 1000) {
        continue;
      }

      const usedUeTool = Boolean(rec.usedUeTool || hookState?.usedUeTool);
      const effectiveHook = !transcriptFresh ? hookState : { ...hookState, terminationReason: "" };

      const anomaly = turnCanceled
        ? null
        : detectSessionAnomalies({
            status,
            hookState: effectiveHook,
            activeTaskLogs: rec.activeTaskLogs,
            usedUeTool,
            ueRunning: this.ueRunning,
            terminalError: rec.terminalError
          });

      if (anomaly) {
        status = "alert";
      }

      const elapsedSec = status === "running"
        ? Math.max(0, Math.floor((nowMs - runStartedAtMs) / 1000))
        : Math.max(0, Math.floor((lastActivityMs - runStartedAtMs) / 1000));

      const effectiveReadMs = Math.max(
        Number(annotation?.lastUserViewMs || 0),
        Number(readMap[rec.id] || 0)
      );
      const taskHangCheck = evaluateTaskSilentHang({
        status,
        activeTaskLogs: rec.activeTaskLogs,
        lastActivityMs,
        effectiveReadMs,
        nowMs,
        taskHangThresholdSec: settings.taskHangThresholdSec ?? 180
      });
      if (taskHangCheck.triggered) {
        status = "waiting";
      }

      const awaitingFirstReply = Boolean(
        rec.awaitingFirstReply &&
        (!hookState || transcriptFresh || hookState.lastEvent === "PreInvocation" || hookState.lastEvent === "SessionStart")
      );
      const pendingReplyCheck = evaluatePendingReplyCheck({
        status,
        awaitingFirstReply,
        lastActivityMs,
        effectiveReadMs,
        nowMs,
        pendingReplyThresholdSec: settings.pendingReplyThresholdSec ?? 600
      });
      if (pendingReplyCheck.triggered) {
        status = "waiting";
      } else if (pendingReplyCheck.settledDone) {
        status = rec.idleSec > 1800 ? "idle" : "done";
      }

      const longRunCheck = evaluateLongRunCheckIn({
        status,
        lastActivityMs,
        effectiveReadMs,
        nowMs,
        longRunCheckSec: settings.longRunCheckSec || settings.stallThresholdSec || 3600
      });
      if (longRunCheck.triggered) {
        status = "waiting";
      }

      const isUnreadEligible = status === "alert" || status === "waiting" || status === "done";
      // 2.5s grace avoids false unread badges when a turn finishes while the user is actively viewing it
      const unread =
        taskHangCheck.triggered ||
        pendingReplyCheck.triggered ||
        longRunCheck.triggered ||
        (isUnreadEligible && lastActivityMs > effectiveReadMs + 2500);

      let note = "";
      if (anomaly) {
        note = anomaly.note;
      } else if (taskHangCheck.triggered) {
        note = taskHangCheck.note;
      } else if (pendingReplyCheck.triggered) {
        note = pendingReplyCheck.note;
      } else if (longRunCheck.triggered) {
        note = longRunCheck.note;
      } else if (status === "waiting") {
        note = (!transcriptFresh && hookState?.waitingNote) || rec.waitingNote || "等待人工确认后继续执行";
      } else if (status === "running") {
        const focus = (!transcriptFresh && hookState?.lastFocus) || rec.focusNote;
        if (focus) note = `当前阶段：${focus}`;
      }

      if (taskHangCheck.triggered) {
        notifySigById.set(
          rec.id,
          `waiting:${runStartedAtMs}:TASK_SILENT_HANG:${taskHangCheck.taskId}:${taskHangCheck.cycleAnchorMs}`
        );
      } else if (pendingReplyCheck.triggered) {
        notifySigById.set(
          rec.id,
          `waiting:${runStartedAtMs}:PENDING_REPLY_STALL:${pendingReplyCheck.cycleAnchorMs}`
        );
      } else if (longRunCheck.triggered) {
        notifySigById.set(rec.id, `waiting:${runStartedAtMs}:LONG_RUN:${longRunCheck.cycleAnchorMs}`);
      }

      const meta = STATUS_META[status] || STATUS_META.idle;
      sessions.push({
        id: rec.id,
        shortId: rec.shortId,
        title: annotation?.title || rec.title,
        status,
        statusLabel: meta.label,
        statusIcon: meta.icon,
        unread,
        createdAtMs: rec.createdAtMs,
        runStartedAtMs,
        lastActivityMs,
        elapsedSec,
        goal: rec.goal,
        note,
        logTail: rec.logTail,
        dirPath: rec.dirPath,
        transcriptPath: rec.transcriptPath
      });
    }

    const orbSummary = computeOrbSummary(sessions);
    const ringGeometry = computeRingGeometry(sessions, orbSummary.unreadCount > 0, palette);

    const snapshot = {
      revision: (this.latestSnapshot?.revision || 0) + 1,
      sessions,
      palette,
      orbSummary,
      ringGeometry,
      updatedAtMs: nowMs
    };

    // Emit notification events only on new alert/waiting transitions
    for (const s of sessions) {
      if (s.status !== "alert" && s.status !== "waiting") continue;
      const sig = notifySigById.get(s.id) || `${s.status}:${s.runStartedAtMs}:${s.note}`;
      if (this.lastAlertSignatures.get(s.id) !== sig) {
        this.lastAlertSignatures.set(s.id, sig);
        if (this.latestSnapshot) {
          this.emit("notify", { session: s });
        }
      }
    }

    this.latestSnapshot = snapshot;
    this.emit("snapshot", snapshot);
    return snapshot;
  }
}
