import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  findTargetDisplay,
  clampOrbBounds,
  computePanelBounds,
  toRelativeAnchor,
  fromRelativeAnchor
} from "../src/core/display-layout.js";
import {
  computeOrbSummary,
  computeRingGeometry,
  statusColorFromPalette
} from "../src/core/session-schema.js";
import {
  inspectTaskLog,
  detectSessionAnomalies,
  evaluateLongRunCheckIn,
  evaluateTaskSilentHang,
  evaluatePendingReplyCheck
} from "../src/core/loop-detector.js";
import { spawnSync } from "node:child_process";
import { ConfigStore, DEFAULT_PALETTE } from "../src/core/config-store.js";
import { HookStateStore } from "../src/core/hook-state-store.js";
import { TranscriptScanner, isWaitingUserText, isUeToolCall } from "../src/core/transcript-scanner.js";
import { AnnotationStore, parsePbtxt } from "../src/core/annotation-store.js";
import { pickStatusSoundEvent } from "../src/core/sound-policy.js";
import {
  compareSemver,
  isAllowedUpdateUrl,
  checkForUpdates,
  downloadArchiveSafe,
  preflightUpdateCheck,
  acquireUpdateLock,
  releaseUpdateLock,
  findLatestBackup,
  validateExtractedPackage,
  applyWhitelistedUpdate,
  restoreBackup
} from "../src/core/updater.js";
import { WatcherService } from "../src/core/watcher-service.js";

// User's real 3-monitor mixed-DPI layout + stress narrow layouts
const REAL_DISPLAYS = [
  {
    id: 1,
    bounds: { x: 3840, y: 930, width: 1920, height: 1080 },
    workArea: { x: 3840, y: 930, width: 1920, height: 1032 },
    scaleFactor: 1
  },
  {
    id: 2,
    bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    workArea: { x: 0, y: 0, width: 2560, height: 1392 },
    scaleFactor: 1.5
  },
  {
    id: 3,
    bounds: { x: -1080, y: 93, width: 1080, height: 1920 },
    workArea: { x: -1080, y: 93, width: 1080, height: 1872 },
    scaleFactor: 1.25
  }
];

function assertInsideWorkArea(rect, wa, label) {
  assert.ok(rect.x >= wa.x, `${label}: x (${rect.x}) < wa.x (${wa.x})`);
  assert.ok(rect.y >= wa.y, `${label}: y (${rect.y}) < wa.y (${wa.y})`);
  assert.ok(
    rect.x + rect.width <= wa.x + wa.width,
    `${label}: right (${rect.x + rect.width}) > wa.right (${wa.x + wa.width})`
  );
  assert.ok(
    rect.y + rect.height <= wa.y + wa.height,
    `${label}: bottom (${rect.y + rect.height}) > wa.bottom (${wa.y + wa.height})`
  );
}

test("display-layout: multi-monitor & portrait & ultra-narrow placement never overflows workArea", () => {
  // Check display detection across all 3 real monitors + out-of-bounds point
  assert.equal(findTargetDisplay({ x: 4200, y: 1200 }, REAL_DISPLAYS).id, 1);
  assert.equal(findTargetDisplay({ x: 100, y: 100 }, REAL_DISPLAYS).id, 2);
  assert.equal(findTargetDisplay({ x: -500, y: 800 }, REAL_DISPLAYS).id, 3);
  assert.equal(findTargetDisplay({ x: -3000, y: 800 }, REAL_DISPLAYS).id, 3);

  const testDisplays = [
    ...REAL_DISPLAYS,
    {
      id: 4,
      bounds: { x: 0, y: 0, width: 1024, height: 768 },
      workArea: { x: 0, y: 0, width: 1024, height: 720 },
      scaleFactor: 1
    },
    {
      id: 5,
      bounds: { x: 0, y: 0, width: 360, height: 640 },
      workArea: { x: 0, y: 0, width: 360, height: 600 },
      scaleFactor: 2
    }
  ];

  const desiredPanel = { width: 386, height: 480 };

  for (const d of testDisplays) {
    const wa = d.workArea;
    const probePoints = [
      { name: "top-left", x: wa.x - 50, y: wa.y - 50 },
      { name: "top-right", x: wa.x + wa.width + 50, y: wa.y - 50 },
      { name: "bottom-left", x: wa.x - 50, y: wa.y + wa.height + 50 },
      { name: "bottom-right", x: wa.x + wa.width + 50, y: wa.y + wa.height + 50 },
      { name: "center", x: wa.x + wa.width / 2 - 40, y: wa.y + wa.height / 2 - 40 }
    ];

    for (const pt of probePoints) {
      const orb = clampOrbBounds({ x: pt.x, y: pt.y, width: 80, height: 80 }, wa, 8);
      assert.equal(orb.width, 80, `orb width must remain exact 80 DIP on display ${d.id}`);
      assert.equal(orb.height, 80, `orb height must remain exact 80 DIP on display ${d.id}`);
      assertInsideWorkArea(orb, wa, `orb display=${d.id} ${pt.name}`);

      const panel = computePanelBounds(orb, desiredPanel, wa, 8, 12);
      assertInsideWorkArea(panel, wa, `panel display=${d.id} ${pt.name}`);

      if (d.id !== 5) {
        assert.ok(
          pt.name === "top-left" || pt.name === "bottom-left"
            ? panel.side === "right"
            : pt.name === "top-right" || pt.name === "bottom-right"
              ? panel.side === "left"
              : true,
          `panel side flipped properly for display=${d.id} ${pt.name} (got ${panel.side})`
        );
      } else {
        // Ultra-narrow 360px display cannot place 336px panel beside 80px orb, falls back to top/bottom
        assert.ok(panel.side === "top" || panel.side === "bottom", `ultra-narrow expected top/bottom, got ${panel.side}`);
      }
    }
  }
});

test("display-layout: relative anchor round-trips cleanly & falls back when monitor disconnects", () => {
  const portrait = REAL_DISPLAYS[2];
  const orb = clampOrbBounds({ x: -100, y: 1800, width: 80, height: 80 }, portrait.workArea, 8);
  const anchor = toRelativeAnchor(orb, portrait);
  const restored = fromRelativeAnchor(anchor, REAL_DISPLAYS, { width: 80, height: 80 }, REAL_DISPLAYS[1]);
  assert.ok(Math.abs(restored.x - orb.x) <= 2);
  assert.ok(Math.abs(restored.y - orb.y) <= 2);

  // When portrait monitor is unplugged, restores proportionally inside primary display workArea
  const fallback = fromRelativeAnchor(anchor, [REAL_DISPLAYS[1]], { width: 80, height: 80 }, REAL_DISPLAYS[1]);
  assertInsideWorkArea(fallback, REAL_DISPLAYS[1].workArea, "fallback after monitor disconnect");
});

test("session-schema: ring rules (exclude idle, all-idle empty, 1-task full 360, alert/waiting elongation)", () => {
  const idleOnly = [
    { id: "1", status: "idle", unread: false },
    { id: "2", status: "idle", unread: false }
  ];
  assert.equal(computeOrbSummary(idleOnly).mode, "idle");
  assert.equal(computeOrbSummary(idleOnly).icon, "#mc-antigravity-logo");
  const idleRing = computeRingGeometry(idleOnly, false, DEFAULT_PALETTE);
  assert.equal(idleRing.segments.length, 0);
  assert.equal(idleRing.glowArcs.length, 0);

  // Single running session + no unread badge -> full seamless 360 circle
  const oneRunning = [
    { id: "a", status: "running", unread: false },
    { id: "b", status: "idle", unread: false }
  ];
  const fullRing = computeRingGeometry(oneRunning, false, DEFAULT_PALETTE);
  assert.equal(fullRing.isFullCircle, true);
  assert.equal(fullRing.segments.length, 1);
  assert.equal(fullRing.segments[0].shape, "circle");
  assert.equal(fullRing.segments[0].spanDeg, 360);
  assert.equal(fullRing.segments[0].color, DEFAULT_PALETTE.runningRing);

  // Single alert + unread badge -> single arc avoiding badge
  const oneAlert = [{ id: "a", status: "alert", unread: true }];
  const badgeRing = computeRingGeometry(oneAlert, true, DEFAULT_PALETTE);
  assert.equal(badgeRing.isFullCircle, false);
  assert.equal(badgeRing.segments.length, 1);
  assert.equal(badgeRing.segments[0].shape, "path");
  assert.equal(badgeRing.segments[0].spanDeg, 294);
  assert.equal(statusColorFromPalette("alert", DEFAULT_PALETTE), DEFAULT_PALETTE.alert);

  // Multi-task fixed order + weight elongation
  const mixed = [
    { id: "s1", status: "alert", unread: true },
    { id: "s2", status: "waiting", unread: false },
    { id: "s3", status: "running", unread: false },
    { id: "s4", status: "done", unread: false },
    { id: "s5", status: "idle", unread: false }
  ];
  const summary = computeOrbSummary(mixed);
  assert.equal(summary.mode, "alert");
  assert.equal(summary.unreadCount, 1);

  const ring = computeRingGeometry(mixed, true, DEFAULT_PALETTE);
  assert.deepEqual(
    ring.segments.map((s) => s.id),
    ["s1", "s2", "s3", "s4"] // idle excluded, list order preserved
  );
  assert.ok(ring.segments[0].spanDeg > ring.segments[1].spanDeg, "alert elongated > waiting");
  assert.ok(ring.segments[1].spanDeg > ring.segments[2].spanDeg, "waiting elongated > running");
  assert.equal(ring.segments[2].spanDeg, ring.segments[3].spanDeg, "running & done share 1x weight");
});

test("loop-detector: hard-evidence anomalies + 60-minute silent check-in boundary", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-loop-test-"));
  try {
    const spamLog = path.join(tmpDir, "task-spam.log");
    const lines = Array.from({ length: 12 }, (_, i) => `12:00:0${i % 9} retrying connection to 127.0.0.1:18080`);
    fs.writeFileSync(spamLog, lines.join("\n") + "\n", "utf8");

    const inspected = inspectTaskLog(spamLog, Date.now());
    assert.equal(inspected.spamLoop, true);
    assert.ok(inspected.repeatedLineCount >= 8);

    const a1 = detectSessionAnomalies({
      status: "running",
      hookState: { consecutiveErrors: 3, lastToolName: "call_mcp_tool" },
      activeTaskLogs: []
    });
    assert.equal(a1?.code, "TOOL_ERROR_LOOP");

    const a2 = detectSessionAnomalies({
      status: "running",
      hookState: { repeatedToolCount: 4, lastToolName: "read_file" },
      activeTaskLogs: []
    });
    assert.equal(a2?.code, "TOOL_REPEAT_LOOP");

    const a3 = detectSessionAnomalies({
      status: "running",
      hookState: null,
      activeTaskLogs: [inspected]
    });
    assert.equal(a3?.code, "TASK_SPAM_LOOP");

    // Non-UE tool session with UE in title must NOT trigger UE_DISCONNECTED
    const nonUe = detectSessionAnomalies({
      status: "running",
      hookState: null,
      activeTaskLogs: [],
      usedUeTool: false,
      ueRunning: false
    });
    assert.equal(nonUe, null);

    const a4 = detectSessionAnomalies({
      status: "running",
      hookState: null,
      activeTaskLogs: [],
      usedUeTool: true,
      ueRunning: false
    });
    assert.equal(a4?.code, "UE_DISCONNECTED");

    const a5 = detectSessionAnomalies({
      status: "alert",
      hookState: { terminationReason: "ERROR", lastError: "HTTP 503 Unavailable" },
      activeTaskLogs: []
    });
    assert.equal(a5?.code, "ERROR");
    assert.match(a5.note, /HTTP 503/);

    const clean = detectSessionAnomalies({
      status: "running",
      hookState: { consecutiveErrors: 0, repeatedToolCount: 1 },
      activeTaskLogs: [],
      usedUeTool: false,
      ueRunning: true
    });
    assert.equal(clean, null);

    // 60-minute silent running check-in & restore on read
    const t0 = 1_700_000_000_000;
    assert.equal(
      evaluateLongRunCheckIn({ status: "running", lastActivityMs: t0, effectiveReadMs: 0, nowMs: t0 + 3599_000, longRunCheckSec: 3600 }).triggered,
      false
    );
    assert.equal(
      evaluateLongRunCheckIn({ status: "running", lastActivityMs: t0, effectiveReadMs: 0, nowMs: t0 + 3600_000, longRunCheckSec: 3600 }).triggered,
      true
    );
    // Glancing before the 60-min deadline does NOT reset the countdown; reading AFTER deadline restores running
    assert.equal(
      evaluateLongRunCheckIn({ status: "running", lastActivityMs: t0, effectiveReadMs: t0 + 3500_000, nowMs: t0 + 3600_000, longRunCheckSec: 3600 }).triggered,
      true
    );
    assert.equal(
      evaluateLongRunCheckIn({ status: "running", lastActivityMs: t0, effectiveReadMs: t0 + 3601_000, nowMs: t0 + 3700_000, longRunCheckSec: 3600 }).triggered,
      false
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TranscriptScanner: synthetic scan parses top-level sessions and skips subagent transcripts", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-scan-sub-"));
  const topId = "aaaaaaaa-1111-4111-8111-111111111111";
  const subId = "bbbbbbbb-2222-4222-8222-222222222222";
  try {
    const topDir = path.join(tmpRoot, topId, ".system_generated", "logs");
    const subDir = path.join(tmpRoot, subId, ".system_generated", "logs");
    fs.mkdirSync(topDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(topDir, "transcript.jsonl"),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: nowIso, content: "<USER_REQUEST>Top session</USER_REQUEST>" }) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(subDir, "transcript.jsonl"),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", created_at: nowIso, content: "Subagent system boot" }) + "\n",
      "utf8"
    );

    const scanner = new TranscriptScanner();
    const records = scanner.scan(tmpRoot, { lookbackHours: 48, maxSessions: 15, stallThresholdSec: 240 });
    assert.equal(records.length, 1);
    assert.equal(records[0].id, topId);
    assert.equal(records.some((r) => r.id === subId), false, "subagent transcript should be excluded");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("WatcherService: isolated end-to-end aggregation, unread transitions, palette updates, and notifications", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-watcher-int-"));
  const fakeBrain = path.join(tmpRoot, "brain");
  const fakeAnnotations = path.join(tmpRoot, "annotations");
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const logDir = path.join(fakeBrain, sessionId, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(fakeAnnotations, { recursive: true });

  const nowIso = new Date().toISOString();
  const transcriptLines = [
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      timestamp: nowIso,
      content: "<USER_REQUEST>构建测试材质</USER_REQUEST>"
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      timestamp: nowIso,
      content: "等待用户确认参数"
    })
  ];
  fs.writeFileSync(path.join(logDir, "transcript.jsonl"), transcriptLines.join("\n") + "\n", "utf8");

  try {
    const configStore = new ConfigStore(tmpRoot);
    fs.writeFileSync(
      configStore.settingsPath,
      JSON.stringify({ brainDir: fakeBrain, annotationsDir: fakeAnnotations, lookbackHours: 24, maxSessions: 8 }),
      "utf8"
    );
    const hookStateStore = new HookStateStore(configStore.stateDir);
    const scanner = new TranscriptScanner();
    const watcher = new WatcherService({ configStore, hookStateStore, transcriptScanner: scanner });

    // Initial snapshot reads transcript
    const s1 = watcher.refresh();
    assert.equal(s1.sessions.length, 1);
    assert.equal(s1.sessions[0].id, sessionId);
    assert.equal(s1.sessions[0].status, "done");
    assert.equal(s1.sessions[0].unread, true);
    assert.equal(s1.orbSummary.unreadCount, 1);

    // Notify fired on subsequent hook escalation to waiting
    const notified = [];
    watcher.on("notify", (ev) => notified.push(ev));

    fs.writeFileSync(
      path.join(hookStateStore.hooksDir, `${sessionId}.json`),
      JSON.stringify({
        conversationId: sessionId,
        status: "waiting",
        updatedAtMs: Date.now() + 3000,
        lastToolName: "ask_question"
      }),
      "utf8"
    );

    const s2 = watcher.refresh();
    assert.equal(s2.sessions[0].status, "waiting");
    assert.equal(notified.length, 1);

    // Mark read clears unread dot & badge
    const s3 = watcher.markRead(sessionId);
    assert.equal(s3.sessions[0].unread, false);
    assert.equal(s3.orbSummary.unreadCount, 0);

    // Palette override propagates into ringGeometry colors and persists
    const s4 = watcher.setPalette({ waiting: "#ff9900" });
    assert.equal(s4.palette.waiting, "#ff9900");
    assert.equal(s4.ringGeometry.segments[0].color, "#ff9900");

    const s5 = watcher.resetPalette();
    assert.equal(s5.palette.waiting, DEFAULT_PALETTE.waiting);

    // Dismiss hides session & persists dismissed.json, and re-surfaces on newer activity
    const s6 = watcher.dismissSession(sessionId);
    assert.equal(s6.sessions.length, 0);
    assert.equal(fs.existsSync(configStore.dismissedPath), true);

    fs.writeFileSync(
      path.join(hookStateStore.hooksDir, `${sessionId}.json`),
      JSON.stringify({
        conversationId: sessionId,
        status: "running",
        updatedAtMs: Date.now() + 10000,
        lastToolName: "run_command"
      }),
      "utf8"
    );
    const s7 = watcher.refresh();
    assert.equal(s7.sessions.length, 1);
    assert.equal(s7.sessions[0].status, "running");

    // AnnotationStore live read-state sync + official title + archived filter
    const pbPath = path.join(fakeAnnotations, `${sessionId}.pbtxt`);
    const futureSec = Math.floor((Date.now() + 60000) / 1000);
    fs.writeFileSync(
      pbPath,
      `title:"Official Sidebar Title"  last_user_view_time:{seconds:${futureSec}  nanos:0}`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(hookStateStore.hooksDir, `${sessionId}.json`),
      JSON.stringify({
        conversationId: sessionId,
        status: "waiting",
        updatedAtMs: Date.now() + 15000,
        lastToolName: "ask_question"
      }),
      "utf8"
    );
    const s8 = watcher.refresh();
    assert.equal(s8.sessions[0].title, "Official Sidebar Title");
    assert.equal(s8.sessions[0].unread, false, "newer last_user_view_time clears unread without markRead");

    // Archived conversation is omitted automatically
    fs.writeFileSync(pbPath, `title:"Archived"  archived:true`, "utf8");
    const s9 = watcher.refresh();
    assert.equal(s9.sessions.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Business detection regressions: ask_question, Stop preservation, active-only task spam, 60m check-in restore, >250KB turn scan, hook-handler roundtrip", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-biz-reg-"));
  const fakeBrain = path.join(tmpRoot, "brain");
  const sid = "22222222-3333-4444-5555-666666666666";
  const sessDir = path.join(fakeBrain, sid);
  const logDir = path.join(sessDir, ".system_generated", "logs");
  const tasksDir = path.join(sessDir, ".system_generated", "tasks");
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });

  const oldIso = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
  const recentTurnMs = Date.now() - 120 * 1000;
  const recentIso = new Date(recentTurnMs).toISOString();
  const nowIso = new Date().toISOString();

  // Finished spam task-1.log MUST NOT trigger false TASK_SPAM_LOOP
  fs.writeFileSync(
    path.join(tasksDir, "task-1.log"),
    Array.from({ length: 12 }, () => "retrying old finished task").join("\n") + "\n",
    "utf8"
  );

  try {
    const configStore = new ConfigStore(tmpRoot);
    fs.writeFileSync(
      configStore.settingsPath,
      JSON.stringify({ brainDir: fakeBrain, annotationsDir: path.join(tmpRoot, "ann"), lookbackHours: 48, longRunCheckSec: 3600 }),
      "utf8"
    );
    const hookStateStore = new HookStateStore(configStore.stateDir);
    const watcher = new WatcherService({
      configStore,
      hookStateStore,
      transcriptScanner: new TranscriptScanner(),
      annotationStore: new AnnotationStore()
    });

    // 1. Large transcript (>250KB after latest USER_INPUT) + ask_question on lastStep + stale PreInvocation hook
    const bigPad = "x".repeat(2600);
    const tPath = path.join(logDir, "transcript.jsonl");
    const initLines = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: oldIso, content: "<USER_REQUEST>Old task</USER_REQUEST>" }),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: recentIso, content: "<USER_REQUEST>New turn goal</USER_REQUEST>" }),
      JSON.stringify({ type: "GENERIC", status: "RUNNING", created_at: recentIso, content: `Tool is running as a background task with task id: ${sid}/task-1` }),
      JSON.stringify({ type: "SYSTEM_MESSAGE", status: "DONE", created_at: recentIso, content: `Task id "${sid}/task-1" finished with result:` }),
      ...Array.from({ length: 110 }, (_, idx) => JSON.stringify({ type: "GENERIC", status: "DONE", created_at: nowIso, content: `step ${idx} ${bigPad}` })),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        tool_calls: [{ name: "ask_question", args: { questions: [{ question: "生成方案选哪一项？" }] } }]
      })
    ];
    fs.writeFileSync(tPath, initLines.join("\n") + "\n", "utf8");

    const r1 = watcher.refresh();
    assert.equal(r1.sessions.length, 1);
    assert.equal(r1.sessions[0].status, "waiting");
    assert.equal(r1.sessions[0].goal, "New turn goal");
    assert.match(r1.sessions[0].note, /生成方案选哪一项/);
    assert.ok(r1.sessions[0].elapsedSec < 3600, "elapsedSec must use recent USER_INPUT, not 2-day-old createdAt");

    // 2. Plain-text waiting + Stop hook with NO_TOOL_CALL must NOT overwrite waiting to done
    initLines.push(JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: new Date(Date.now() + 2000).toISOString(),
      content: "请确认是否继续修改？"
    }));
    fs.writeFileSync(tPath, initLines.join("\n") + "\n", "utf8");
    const hookFile = path.join(hookStateStore.hooksDir, `${sid}.json`);
    fs.writeFileSync(hookFile, JSON.stringify({
      conversationId: sid,
      status: "done",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      updatedAtMs: Date.now() + 3000
    }), "utf8");

    const r2 = watcher.refresh();
    assert.equal(r2.sessions[0].status, "waiting");

    // 3. Running session > 60 minutes without callbacks becomes waiting check-in, then restores on markRead
    const hookExe = path.resolve("hooks/hook-handler.mjs");
    const runHook = (ev) => {
      const res = spawnSync(process.execPath, [hookExe], {
        input: JSON.stringify(ev),
        env: { ...process.env, AGY_WATCHER_ROOT: tmpRoot },
        encoding: "utf8"
      });
      assert.equal(res.status, 0);
      return JSON.parse(res.stdout);
    };

    assert.deepEqual(runHook({ hookEventName: "PreToolUse", conversationId: sid, toolCall: { name: "ask_question", args: { questions: [{ question: "Hook 提问确认" }] } } }), { decision: "allow" });
    let hk = JSON.parse(fs.readFileSync(hookFile, "utf8"));
    assert.equal(hk.status, "waiting");
    assert.match(hk.waitingNote, /Hook 提问确认/);

    runHook({ hookEventName: "PostToolUse", conversationId: sid, toolCall: { name: "ask_question", args: {} } });
    hk = JSON.parse(fs.readFileSync(hookFile, "utf8"));
    assert.equal(hk.status, "running");

    // Verify identical "继续" after Stop resets runStartedAtMs, and 0-indexed invocationNum: 1 does NOT wipe repeat count
    runHook({ hookEventName: "PreInvocation", conversationId: sid, lastUserInput: "继续", invocationNum: 0 });
    const turn1Start = JSON.parse(fs.readFileSync(hookFile, "utf8")).runStartedAtMs;
    assert.deepEqual(runHook({ hookEventName: "Stop", conversationId: sid, lastUserInput: "继续", terminationReason: "NO_TOOL_CALL", fullyIdle: true }), { decision: "allow" });
    runHook({ hookEventName: "PreInvocation", conversationId: sid, lastUserInput: "继续", invocationNum: 0 });
    runHook({ hookEventName: "PostToolUse", conversationId: sid, toolCall: { name: "read_file", args: { Path: "a.txt" } } });
    runHook({ hookEventName: "PreInvocation", conversationId: sid, lastUserInput: "继续", invocationNum: 1 });
    runHook({ hookEventName: "PostToolUse", conversationId: sid, toolCall: { name: "read_file", args: { Path: "a.txt" } } });
    hk = JSON.parse(fs.readFileSync(hookFile, "utf8"));
    assert.ok(hk.runStartedAtMs >= turn1Start);
    assert.equal(hk.status, "running");
    assert.equal(hk.repeatedToolCount, 2, "0-indexed invocationNum: 1 must not reset repeatedToolCount");

    // Simulate > 60 min silence while running -> check-in waiting -> markRead restores running
    fs.writeFileSync(tPath, JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: new Date(Date.now() - 4000_000).toISOString(),
      content: "<USER_REQUEST>Long run</USER_REQUEST>"
    }) + "\n" + JSON.stringify({
      type: "GENERIC",
      status: "RUNNING",
      created_at: new Date(Date.now() - 3700_000).toISOString(),
      content: "running silently"
    }) + "\n", "utf8");
    const pastTime = new Date((Date.now() - 3700_000) / 1000 * 1000);
    fs.utimesSync(tPath, pastTime, pastTime);
    fs.unlinkSync(hookFile);

    const r3 = watcher.refresh();
    assert.equal(r3.sessions[0].status, "waiting");
    assert.equal(r3.sessions[0].unread, true);

    const r4 = watcher.markRead(sid);
    assert.equal(r4.sessions[0].status, "running", "markRead restores 60-min check-in back to running");
    assert.equal(r4.sessions[0].unread, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("AnnotationStore: parses pbtxt UTF-8 octal escapes, view timestamps, archived flag, and directory read", () => {
  const parsed = parsePbtxt(
    'title:"\\346\\265\\213\\350\\257\\225 D:\\\\Projects\\\\Demo"  last_user_view_time:{seconds:1796325446  nanos:354000000}  archived:true'
  );
  assert.equal(parsed.title, "测试 D:\\Projects\\Demo");
  assert.equal(parsed.lastUserViewMs, 1796325446354);
  assert.equal(parsed.archived, true);

  const tmpAnnDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ann-"));
  const synthId = "99999999-8888-4777-8666-555555555555";
  try {
    fs.writeFileSync(
      path.join(tmpAnnDir, `${synthId}.pbtxt`),
      'title:"Demo Session"  last_user_view_time:{seconds:1796325500  nanos:125000000}  archived:false\n',
      "utf8"
    );
    const store = new AnnotationStore();
    const rec = store.get(tmpAnnDir, synthId);
    assert.equal(rec?.title, "Demo Session");
    assert.equal(rec?.lastUserViewMs, 1796325500125);
    assert.equal(rec?.archived, false);
  } finally {
    fs.rmSync(tmpAnnDir, { recursive: true, force: true });
  }
});

test("sound-policy & settings: terminal status selection, priority, baseline suppression, and ConfigStore.saveSettings", () => {
  // Initial baseline must stay silent
  const first = pickStatusSoundEvent(new Map(), [
    { id: "s1", status: "done" },
    { id: "s2", status: "alert" }
  ], false);
  assert.equal(first.event, null);
  assert.equal(first.nextMap.get("s1"), "done");

  // Unchanged states stay silent
  const same = pickStatusSoundEvent(first.nextMap, [
    { id: "s1", status: "done" },
    { id: "s2", status: "alert" }
  ], true);
  assert.equal(same.event, null);

  // Transition back to running is silent (only done/waiting/alert play)
  const toRun = pickStatusSoundEvent(same.nextMap, [
    { id: "s1", status: "running" },
    { id: "s2", status: "alert" }
  ], true);
  assert.equal(toRun.event, null);

  // Simultaneous done + alert selects highest priority ("alert")
  const multi = pickStatusSoundEvent(toRun.nextMap, [
    { id: "s1", status: "done" },
    { id: "s2", status: "waiting" },
    { id: "s3", status: "alert" }
  ], true);
  assert.equal(multi.event, "alert");

  // Single transition to waiting / done selects exact status
  const wait = pickStatusSoundEvent(new Map([["s1", "running"]]), [{ id: "s1", status: "waiting" }], true);
  assert.equal(wait.event, "waiting");
  const done = pickStatusSoundEvent(new Map([["s1", "running"]]), [{ id: "s1", status: "done" }], true);
  assert.equal(done.event, "done");

  // Settings persistence round-trip
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sfx-cfg-"));
  try {
    const store = new ConfigStore(tmpRoot);
    assert.equal(store.getSettings().soundMuted, false);
    const saved = store.saveSettings({ soundMuted: true, soundVolume: 0.5 });
    assert.equal(saved.soundMuted, true);
    assert.equal(saved.soundVolume, 0.5);
    assert.equal(store.getSettings().soundMuted, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("updater: semver, host allowlist, release/branch check, validation, protected swap, and rollback", async () => {
  assert.equal(compareSemver("v1.0.1", "1.0.0"), 1);
  assert.equal(compareSemver("1.2.0", "1.1.9"), 1);
  assert.equal(compareSemver("1.0.0", "v1.0.0"), 0);
  assert.equal(compareSemver("0.9.9", "1.0.0"), -1);

  assert.equal(isAllowedUpdateUrl("https://api.github.com/repos/areusa/agy-orb-watcher/releases/latest"), true);
  assert.equal(isAllowedUpdateUrl("https://codeload.github.com/areusa/agy-orb-watcher/zip/refs/tags/v1.0.1"), true);
  assert.equal(isAllowedUpdateUrl("http://github.com/areusa/agy-orb-watcher"), false);
  assert.equal(isAllowedUpdateUrl("https://evil.example.com/update.zip"), false);

  // Release hit vs 404 branch fallback
  const relRes = await checkForUpdates({
    repo: "areusa/agy-orb-watcher",
    currentVersion: "1.0.0",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: "v1.0.2",
        name: "Release 1.0.2",
        body: "Bug fixes",
        html_url: "https://github.com/areusa/agy-orb-watcher/releases/tag/v1.0.2",
        zipball_url: "https://api.github.com/repos/areusa/agy-orb-watcher/zipball/v1.0.2",
        assets: []
      })
    })
  });
  assert.equal(relRes.ok, true);
  assert.equal(relRes.hasUpdate, true);
  assert.equal(relRes.latestVersion, "1.0.2");
  assert.equal(relRes.source, "release");

  const branchRes = await checkForUpdates({
    repo: "areusa/agy-orb-watcher",
    currentVersion: "1.0.0",
    fetchImpl: async (url) => {
      if (String(url).includes("/releases/latest")) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: Buffer.from(JSON.stringify({ name: "agy-orb-watcher", version: "1.0.0" })).toString("base64")
        })
      };
    }
  });
  assert.equal(branchRes.ok, true);
  assert.equal(branchRes.hasUpdate, false);
  assert.equal(branchRes.source, "branch");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-upd-"));
  const rootDir = path.join(tmpRoot, "live");
  const extractDir = path.join(tmpRoot, "extracted");
  const backupDir = path.join(tmpRoot, "backup");

  try {
    // Prepare live directory with protected user data
    fs.mkdirSync(path.join(rootDir, "src", "main"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "state"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "sounds"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "package.json"), JSON.stringify({ name: "agy-orb-watcher", version: "1.0.0" }), "utf8");
    fs.writeFileSync(path.join(rootDir, "src", "main", "main.js"), "// v1", "utf8");
    fs.writeFileSync(path.join(rootDir, "palette.json"), '{"waiting":"#ffbc70"}', "utf8");
    fs.writeFileSync(path.join(rootDir, "state", "settings.json"), '{"soundMuted":true}', "utf8");
    fs.writeFileSync(path.join(rootDir, "sounds", "done.wav"), "CUSTOM_WAV", "utf8");
    fs.writeFileSync(path.join(rootDir, ".git", "HEAD"), "ref: refs/heads/main", "utf8");
    fs.writeFileSync(path.join(rootDir, "node_modules", "marker.txt"), "keep", "utf8");

    // Prepare extracted GitHub-style wrapper directory
    const innerDir = path.join(extractDir, "areusa-agy-orb-watcher-abc123");
    for (const rel of ["src/main/main.js", "src/main/window-manager.js", "hooks/hook-handler.mjs", "scripts/launcher.mjs", "scripts/apply-update.mjs"]) {
      const p = path.join(innerDir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `// v1.1.0 ${rel}`, "utf8");
    }
    fs.writeFileSync(path.join(innerDir, "package.json"), JSON.stringify({ name: "agy-orb-watcher", version: "1.1.0" }), "utf8");
    fs.writeFileSync(path.join(innerDir, "palette.json"), '{"waiting":"#000000"}', "utf8"); // MUST be ignored!

    const valBad = validateExtractedPackage(path.join(tmpRoot, "missing"));
    assert.equal(valBad.ok, false);

    const valOk = validateExtractedPackage(extractDir, { devDependencies: {} });
    assert.equal(valOk.ok, true);
    assert.equal(valOk.version, "1.1.0");
    assert.equal(valOk.depsChanged, false);

    // Simulated failure mid-swap must roll back cleanly
    assert.throws(
      () => applyWhitelistedUpdate({ rootDir, sourceDir: valOk.sourceDir, backupDir, _injectFailureAfter: "src" }),
      (err) => err.rolledBack === true
    );
    assert.equal(fs.readFileSync(path.join(rootDir, "src", "main", "main.js"), "utf8"), "// v1", "rollback restores v1 code");

    // Clean apply updates whitelisted code while leaving protected user files untouched
    applyWhitelistedUpdate({ rootDir, sourceDir: valOk.sourceDir, backupDir: path.join(tmpRoot, "backup-ok") });
    assert.equal(fs.readFileSync(path.join(rootDir, "src", "main", "main.js"), "utf8"), "// v1.1.0 src/main/main.js");
    assert.equal(JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")).version, "1.1.0");
    assert.equal(fs.readFileSync(path.join(rootDir, "palette.json"), "utf8"), '{"waiting":"#ffbc70"}');
    assert.equal(fs.readFileSync(path.join(rootDir, "state", "settings.json"), "utf8"), '{"soundMuted":true}');
    assert.equal(fs.readFileSync(path.join(rootDir, "sounds", "done.wav"), "utf8"), "CUSTOM_WAV");
    assert.equal(fs.readFileSync(path.join(rootDir, ".git", "HEAD"), "utf8"), "ref: refs/heads/main");
    assert.equal(fs.readFileSync(path.join(rootDir, "node_modules", "marker.txt"), "utf8"), "keep");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("evaluateTaskSilentHang: triggers for stale non-daemon command task, skips daemon/timer, restores on read", () => {
  const now = Date.now();
  const baseTask = {
    taskId: "task-4041",
    isCommandTask: true,
    isDaemon: false,
    mtimeMs: now - 210_000,
    idleSec: 210,
    tailLines: ["=== P4 opened demo_asset ==="]
  };

  // Triggers with tail snippet
  const res1 = evaluateTaskSilentHang({
    status: "running",
    activeTaskLogs: [baseTask],
    lastActivityMs: now - 210_000,
    effectiveReadMs: 0,
    nowMs: now,
    taskHangThresholdSec: 180
  });
  assert.equal(res1.triggered, true);
  assert.equal(res1.code, "TASK_SILENT_HANG");
  assert.equal(res1.taskId, "task-4041");
  assert.match(res1.note, /task-4041.*3 分钟无输出.*=== P4 opened demo_asset ===/);

  // 0-byte / empty tail case
  const resEmpty = evaluateTaskSilentHang({
    status: "running",
    activeTaskLogs: [{ ...baseTask, tailLines: [] }],
    lastActivityMs: now - 240_000,
    effectiveReadMs: 0,
    nowMs: now,
    taskHangThresholdSec: 180
  });
  assert.equal(resEmpty.triggered, true);
  assert.match(resEmpty.note, /无任何输出/);

  // Restores immediately after effectiveReadMs
  const resRead = evaluateTaskSilentHang({
    status: "running",
    activeTaskLogs: [baseTask],
    lastActivityMs: now - 210_000,
    effectiveReadMs: now - 30_000,
    nowMs: now,
    taskHangThresholdSec: 180
  });
  assert.equal(resRead.triggered, false);

  // Skips daemon and timer/non-command tasks
  assert.equal(
    evaluateTaskSilentHang({
      status: "running",
      activeTaskLogs: [{ ...baseTask, isDaemon: true }],
      lastActivityMs: now - 210_000,
      effectiveReadMs: 0,
      nowMs: now,
      taskHangThresholdSec: 180
    }).triggered,
    false
  );
  assert.equal(
    evaluateTaskSilentHang({
      status: "running",
      activeTaskLogs: [{ ...baseTask, isCommandTask: false }],
      lastActivityMs: now - 210_000,
      effectiveReadMs: 0,
      nowMs: now,
      taskHangThresholdSec: 180
    }).triggered,
    false
  );

  // Skips if any active command task is still outputting (< threshold) or session had recent activity
  assert.equal(
    evaluateTaskSilentHang({
      status: "running",
      activeTaskLogs: [baseTask, { taskId: "task-4042", isCommandTask: true, isDaemon: false, mtimeMs: now - 10_000, idleSec: 10, tailLines: [] }],
      lastActivityMs: now - 210_000,
      effectiveReadMs: 0,
      nowMs: now,
      taskHangThresholdSec: 180
    }).triggered,
    false
  );
  assert.equal(
    evaluateTaskSilentHang({
      status: "running",
      activeTaskLogs: [baseTask],
      lastActivityMs: now - 15_000,
      effectiveReadMs: 0,
      nowMs: now,
      taskHangThresholdSec: 180
    }).triggered,
    false
  );
});

test("WatcherService + TranscriptScanner: detects silent-hung background command task, deduplicates notify, ignores timer/daemon", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hang-e2e-"));
  const brainDir = path.join(tmpRoot, "brain");
  const appRoot = path.join(tmpRoot, "app");

  try {
    // Use existing allowlisted demo UUIDs so sanitize stays clean
    const sidHung = "11111111-1111-4111-8111-111111111111";
    const sidTimer = "22222222-2222-4222-8222-222222222222";
    const sidDaemon = "33333333-3333-4333-8333-333333333333";

    const staleTime = new Date(Date.now() - 210_000);
    const staleIso = staleTime.toISOString();

    // 1. Hung non-daemon background command task
    {
      const dir = path.join(brainDir, sidHung);
      fs.mkdirSync(path.join(dir, ".system_generated", "logs"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".system_generated", "tasks"), { recursive: true });
      const logPath = path.join(dir, ".system_generated", "tasks", "task-4041.log");
      fs.writeFileSync(logPath, "step 1 ok\n=== P4 opened demo_asset ===\n", "utf8");
      fs.utimesSync(logPath, staleTime, staleTime);

      const trPath = path.join(dir, ".system_generated", "logs", "transcript.jsonl");
      const lines = [
        JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: staleIso, content: "Inspect demo assets" }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: staleIso, tool_calls: [{ name: "run_command", args: { CommandLine: "p4 opened", IsDaemon: false } }] }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: staleIso,
          content: `Tool is running as a background task with task id: ${sidHung}/task-4041\nTask Description: p4 opened demo\nTask logs are available at: file:///${logPath.replace(/\\/g, "/")}`
        }),
        JSON.stringify({ step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: staleIso, content: "Waiting for background task..." })
      ];
      fs.writeFileSync(trPath, lines.join("\n") + "\n", "utf8");
      fs.utimesSync(trPath, staleTime, staleTime);
    }

    // 2. Schedule timer task (no log / Timer: prefix) -> must stay running
    {
      const dir = path.join(brainDir, sidTimer);
      fs.mkdirSync(path.join(dir, ".system_generated", "logs"), { recursive: true });
      const trPath = path.join(dir, ".system_generated", "logs", "transcript.jsonl");
      const lines = [
        JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: staleIso, content: "Wait 20m" }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: staleIso,
          content: `Tool is running as a background task with task id: ${sidTimer}/task-29\nTask Description: Timer: 20m, Prompt: report`
        })
      ];
      fs.writeFileSync(trPath, lines.join("\n") + "\n", "utf8");
      fs.utimesSync(trPath, staleTime, staleTime);
    }

    // 3. IsDaemon: true server command -> must stay running
    {
      const dir = path.join(brainDir, sidDaemon);
      fs.mkdirSync(path.join(dir, ".system_generated", "logs"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".system_generated", "tasks"), { recursive: true });
      const logPath = path.join(dir, ".system_generated", "tasks", "task-88.log");
      fs.writeFileSync(logPath, "Server listening on 127.0.0.1:18080\n", "utf8");
      fs.utimesSync(logPath, staleTime, staleTime);

      const trPath = path.join(dir, ".system_generated", "logs", "transcript.jsonl");
      const lines = [
        JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: staleIso, content: "Start preview server" }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: staleIso, tool_calls: [{ name: "run_command", args: { CommandLine: "node server.js", IsDaemon: true } }] }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: staleIso,
          content: `Tool is running as a background task with task id: ${sidDaemon}/task-88\nTask Description: node server.js\nTask logs are available at: file:///${logPath.replace(/\\/g, "/")}`
        })
      ];
      fs.writeFileSync(trPath, lines.join("\n") + "\n", "utf8");
      fs.utimesSync(trPath, staleTime, staleTime);
    }

    const cfg = new ConfigStore(appRoot);
    cfg.saveSettings({
      brainDir,
      annotationsDir: path.join(tmpRoot, "annotations"),
      lookbackHours: 24,
      taskHangThresholdSec: 180
    });
    const svc = new WatcherService({
      configStore: cfg,
      hookStateStore: new HookStateStore(appRoot),
      transcriptScanner: new TranscriptScanner()
    });

    const notifies = [];
    svc.on("notify", (evt) => notifies.push(evt.session));

    // Seed initial baseline snapshot (pre-existing stale sessions don't spam on startup unless later transition,
    // wait: test notification on transition from healthy -> hung across refreshes!)
    const snap1 = svc.refresh();
    const sHung1 = snap1.sessions.find((s) => s.id === sidHung);
    const sTimer1 = snap1.sessions.find((s) => s.id === sidTimer);
    const sDaemon1 = snap1.sessions.find((s) => s.id === sidDaemon);
    assert.equal(sHung1?.status, "waiting");
    assert.equal(sHung1?.unread, true);
    assert.match(sHung1?.note || "", /task-4041.*=== P4 opened demo_asset ===/);
    assert.equal(sTimer1?.status, "running");
    assert.equal(sDaemon1?.status, "running");

    // Simulate user marking read -> restores cleanly to running
    svc.markRead(sidHung);
    const snapRead = svc.getSnapshot();
    const sHungRead = snapRead.sessions.find((s) => s.id === sidHung);
    assert.equal(sHungRead?.status, "running");
    assert.equal(sHungRead?.unread, false);

    // Lower threshold to 10s & verify backdating read-state triggers notify ONCE across multiple refreshes
    cfg.markSessionRead(sidHung, Date.now() - 20_000);
    // Overwrite read-state directly to simulate time advancing past threshold
    fs.writeFileSync(cfg.readStatePath, JSON.stringify({ [sidHung]: Date.now() - 120_000 }), "utf8");
    cfg.saveSettings({ taskHangThresholdSec: 60 });
    svc.refresh();
    svc.refresh();
    assert.equal(notifies.filter((n) => n.id === sidHung).length, 1, "check-in notify fires once even across repeated refreshes");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("USER_CANCELED priority + evaluatePendingReplyCheck & WatcherService bare USER_INPUT regression", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cancel-pending-"));
  const brainDir = path.join(tmpRoot, "brain");
  const hookExe = path.resolve("hooks/hook-handler.mjs");
  const runHook = (ev) => {
    const res = spawnSync(process.execPath, [hookExe], {
      input: JSON.stringify(ev),
      env: { ...process.env, AGY_WATCHER_ROOT: tmpRoot },
      encoding: "utf8"
    });
    assert.equal(res.status, 0);
    return JSON.parse(res.stdout);
  };

  try {
    const now = Date.now();

    // 1. Unit checks for evaluatePendingReplyCheck
    const pendOk = evaluatePendingReplyCheck({
      status: "running",
      awaitingFirstReply: true,
      lastActivityMs: now - 650_000,
      effectiveReadMs: 0,
      nowMs: now,
      pendingReplyThresholdSec: 600
    });
    assert.equal(pendOk.triggered, true);
    assert.equal(pendOk.code, "PENDING_REPLY_STALL");
    assert.match(pendOk.note, /已发送输入 10 分钟仍无模型响应/);

    // Not triggered after read, nor when planner already responded
    assert.equal(
      evaluatePendingReplyCheck({
        status: "running",
        awaitingFirstReply: true,
        lastActivityMs: now - 650_000,
        effectiveReadMs: now - 30_000,
        nowMs: now,
        pendingReplyThresholdSec: 600
      }).triggered,
      false
    );
    assert.equal(
      evaluatePendingReplyCheck({
        status: "running",
        awaitingFirstReply: false,
        lastActivityMs: now - 650_000,
        effectiveReadMs: 0,
        nowMs: now,
        pendingReplyThresholdSec: 600
      }).triggered,
      false
    );

    // 2. Hook handler Stop(USER_CANCELED, fullyIdle: false) must settle immediately to done & clear prior errors/pendingFeedback
    const sidCanceled = "11111111-1111-4111-8111-111111111111";
    const cfg = new ConfigStore(tmpRoot);
    cfg.saveSettings({
      brainDir,
      annotationsDir: path.join(tmpRoot, "annotations"),
      lookbackHours: 24,
      pendingReplyThresholdSec: 600
    });
    const hookStateStore = new HookStateStore(cfg.stateDir);
    const scanner = new TranscriptScanner();
    const svc = new WatcherService({ configStore: cfg, hookStateStore, transcriptScanner: scanner });

    // Trigger PreInvocation -> PostToolUse error -> PreToolUse RequestFeedback -> Stop(USER_CANCELED)
    runHook({ hookEventName: "PreInvocation", conversationId: sidCanceled, lastUserInput: "Do work", invocationNum: 0 });
    runHook({ hookEventName: "PostToolUse", conversationId: sidCanceled, toolCall: { name: "run_command", args: { CommandLine: "x" } }, error: "boom" });
    runHook({ hookEventName: "PostToolUse", conversationId: sidCanceled, toolCall: { name: "write_file", args: { ArtifactMetadata: { RequestFeedback: true } } } });
    assert.deepEqual(
      runHook({ hookEventName: "Stop", conversationId: sidCanceled, terminationReason: "USER_CANCELED", fullyIdle: false }),
      { decision: "allow" }
    );
    const canceledHookFile = path.join(hookStateStore.hooksDir, `${sidCanceled}.json`);
    const canceledHook = JSON.parse(fs.readFileSync(canceledHookFile, "utf8"));
    assert.equal(canceledHook.status, "done");
    assert.equal(canceledHook.consecutiveErrors, 0);
    assert.equal(canceledHook.repeatedToolCount, 0);
    assert.equal(canceledHook.pendingFeedback, false);

    // Dangling USER_INPUT flushed even 3s after Stop hook must stay done (never revert to running)
    const dirCanceled = path.join(brainDir, sidCanceled);
    fs.mkdirSync(path.join(dirCanceled, ".system_generated", "logs"), { recursive: true });
    const trCanceled = path.join(dirCanceled, ".system_generated", "logs", "transcript.jsonl");
    const t0 = canceledHook.updatedAtMs - 5000;
    const tFlushAfterHook = canceledHook.updatedAtMs + 3000;
    fs.writeFileSync(
      trCanceled,
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(t0).toISOString(),
        content: "<USER_REQUEST>Canceled turn</USER_REQUEST>"
      }) + "\n",
      "utf8"
    );
    fs.utimesSync(trCanceled, new Date(tFlushAfterHook), new Date(tFlushAfterHook));

    const snapCanceled = svc.refresh();
    assert.equal(snapCanceled.sessions[0].status, "done", "USER_CANCELED overrides trailing USER_INPUT even with delayed transcript flush");

    // Once a brand-new turn starts after the Stop timestamp, it must resume running
    const tNewTurn = canceledHook.updatedAtMs + 10_000;
    fs.appendFileSync(
      trCanceled,
      JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(tNewTurn).toISOString(),
        content: "<USER_REQUEST>Fresh turn</USER_REQUEST>"
      }) + "\n",
      "utf8"
    );
    fs.utimesSync(trCanceled, new Date(tNewTurn), new Date(tNewTurn));
    const snapResumed = svc.refresh();
    assert.equal(snapResumed.sessions[0].status, "running");

    // 3. Bare USER_INPUT stalled >= 600s -> waiting check-in (fires once), markRead restores running, PLANNER_RESPONSE does NOT trigger
    const sidBare = "22222222-2222-4222-8222-222222222222";
    const sidResponded = "33333333-3333-4333-8333-333333333333";
    const staleDate = new Date(Date.now() - 650_000);

    {
      const d = path.join(brainDir, sidBare);
      fs.mkdirSync(path.join(d, ".system_generated", "logs"), { recursive: true });
      const tr = path.join(d, ".system_generated", "logs", "transcript.jsonl");
      fs.writeFileSync(
        tr,
        JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: staleDate.toISOString(),
          content: "<USER_REQUEST>Reverted message</USER_REQUEST>"
        }) + "\n",
        "utf8"
      );
      fs.utimesSync(tr, staleDate, staleDate);
    }

    {
      const d = path.join(brainDir, sidResponded);
      fs.mkdirSync(path.join(d, ".system_generated", "logs"), { recursive: true });
      const tr = path.join(d, ".system_generated", "logs", "transcript.jsonl");
      fs.writeFileSync(
        tr,
        [
          JSON.stringify({
            step_index: 1,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: staleDate.toISOString(),
            content: "<USER_REQUEST>Long deep response turn</USER_REQUEST>"
          }),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: staleDate.toISOString(),
            tool_calls: [{ name: "read_file", args: { Path: "a.txt" } }]
          })
        ].join("\n") + "\n",
        "utf8"
      );
      fs.utimesSync(tr, staleDate, staleDate);
    }

    const notifies = [];
    svc.on("notify", (evt) => notifies.push(evt.session));

    const snapBare1 = svc.refresh();
    svc.refresh(); // repeated refresh at same effectiveReadMs must not duplicate notify
    const sBare1 = snapBare1.sessions.find((s) => s.id === sidBare);
    const sResp1 = snapBare1.sessions.find((s) => s.id === sidResponded);
    assert.equal(sBare1?.status, "waiting");
    assert.equal(sBare1?.unread, true);
    assert.match(sBare1?.note || "", /10 分钟仍无模型响应/);
    assert.equal(sResp1?.status, "running", "session with PLANNER_RESPONSE uses 60m check-in, not 10m bare check-in");
    assert.equal(notifies.filter((n) => n.id === sidBare).length, 1, "initial bare USER_INPUT check-in notify fires once");

    // Simulate markRead after firstDueMs -> settles bare USER_INPUT cleanly to done (not back to running)
    svc.markRead(sidBare);
    assert.equal(svc.getSnapshot().sessions.find((s) => s.id === sidBare)?.status, "done", "acknowledged bare USER_INPUT settles cleanly to done");

    // Simulate a subsequent turn occurring AFTER that read (read happened at -1300s, second turn happened at -620s)
    fs.writeFileSync(cfg.readStatePath, JSON.stringify({ [sidBare]: Date.now() - 1300_000 }), "utf8");
    const nextIso = new Date(Date.now() - 620_000).toISOString();
    const trBarePath = path.join(brainDir, sidBare, ".system_generated", "logs", "transcript.jsonl");
    fs.appendFileSync(
      trBarePath,
      JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: nextIso,
        content: "<USER_REQUEST>Second prompt</USER_REQUEST>"
      }) + "\n",
      "utf8"
    );
    fs.utimesSync(trBarePath, new Date(Date.now() - 620_000), new Date(Date.now() - 620_000));
    const snapCycle2 = svc.refresh();
    svc.refresh();
    assert.equal(snapCycle2.sessions.find((s) => s.id === sidBare)?.status, "waiting");
    assert.equal(notifies.filter((n) => n.id === sidBare).length, 2, "next turn check-in notify fires once across repeated refreshes");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("v1.0.3 FSM: transcript CANCELED step, PostInvocation/TERMINAL_STEP_TYPE, glancing-safe timer, & unflushed task log synthesis", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v103-fsm-"));
  const brainDir = path.join(tmpRoot, "brain");
  const hookExe = path.resolve("hooks/hook-handler.mjs");
  const runHook = (ev) => {
    const res = spawnSync(process.execPath, [hookExe], {
      input: JSON.stringify(ev),
      env: { ...process.env, AGY_WATCHER_ROOT: tmpRoot },
      encoding: "utf8"
    });
    assert.equal(res.status, 0);
    return JSON.parse(res.stdout);
  };

  try {
    const cfg = new ConfigStore(tmpRoot);
    cfg.saveSettings({
      brainDir,
      annotationsDir: path.join(tmpRoot, "annotations"),
      lookbackHours: 24,
      taskHangThresholdSec: 180,
      pendingReplyThresholdSec: 600
    });
    const hookStateStore = new HookStateStore(cfg.stateDir);
    const svc = new WatcherService({ configStore: cfg, hookStateStore, transcriptScanner: new TranscriptScanner() });

    // 1. Transcript status: "CANCELED" with stale PreInvocation hook (and NO Stop hook) -> immediately done
    const sidCanceled = "11111111-1111-4111-8111-111111111111";
    const tCanceled = Date.now() - 10_000;
    runHook({ hookEventName: "PreInvocation", conversationId: sidCanceled, lastUserInput: "sleep 60", invocationNum: 0 });
    // Backdate hook ts slightly so transcript step is concurrent/newer
    const hkPath = path.join(hookStateStore.hooksDir, `${sidCanceled}.json`);
    const hkObj = JSON.parse(fs.readFileSync(hkPath, "utf8"));
    hkObj.updatedAtMs = tCanceled - 500;
    fs.writeFileSync(hkPath, JSON.stringify(hkObj), "utf8");

    const dirCanceled = path.join(brainDir, sidCanceled);
    fs.mkdirSync(path.join(dirCanceled, ".system_generated", "logs"), { recursive: true });
    const trCanceled = path.join(dirCanceled, ".system_generated", "logs", "transcript.jsonl");
    fs.writeFileSync(
      trCanceled,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: new Date(tCanceled - 1000).toISOString(), content: "sleep 60" }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "CANCELED", created_at: new Date(tCanceled).toISOString(), thinking: "aborted before tool call" })
      ].join("\n") + "\n",
      "utf8"
    );
    fs.utimesSync(trCanceled, new Date(tCanceled), new Date(tCanceled));

    // 2. Active command task whose task-5.log was NEVER flushed to disk yet + user glanced BEFORE 180s -> still triggers at 180s!
    const sidBuffered = "22222222-2222-4222-8222-222222222222";
    const dirBuf = path.join(brainDir, sidBuffered);
    fs.mkdirSync(path.join(dirBuf, ".system_generated", "logs"), { recursive: true });
    const taskStartMs = Date.now() - 210_000;
    const glanceBeforeDueMs = taskStartMs + 120_000; // user glanced 2m after start (< 3m deadline)
    cfg.markSessionRead(sidBuffered, glanceBeforeDueMs);

    const trBuf = path.join(dirBuf, ".system_generated", "logs", "transcript.jsonl");
    fs.writeFileSync(
      trBuf,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: new Date(taskStartMs - 5000).toISOString(), content: "Run silent buffered command" }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(taskStartMs - 1000).toISOString(), tool_calls: [{ name: "run_command", args: { CommandLine: "Start-Sleep -Seconds 240" } }] }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: new Date(taskStartMs).toISOString(),
          content: `Tool is running as a background task with task id: ${sidBuffered}/task-5\nTask Description: Start-Sleep -Seconds 240\nTask logs are available at: file:///${dirBuf.replace(/\\/g, "/")}/.system_generated/tasks/task-5.log`
        }),
        JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(taskStartMs).toISOString(), content: "Waiting for task-5..." })
      ].join("\n") + "\n",
      "utf8"
    );
    fs.utimesSync(trBuf, new Date(taskStartMs), new Date(taskStartMs));

    const snap = svc.refresh();
    const sCanceled = snap.sessions.find((s) => s.id === sidCanceled);
    const sBuf = snap.sessions.find((s) => s.id === sidBuffered);
    assert.equal(sCanceled?.status, "done", "CANCELED transcript step settles to done immediately without Stop hook");
    assert.equal(sBuf?.status, "waiting", "unflushed task-5 triggers waiting at >=180s even if user glanced before deadline");
    assert.match(sBuf?.note || "", /task-5.*无任何输出/);

    // 3. PostInvocation & TERMINAL_STEP_TYPE Stop hook handling
    const sidPost = "33333333-3333-4333-8333-333333333333";
    runHook({ hookEventName: "PostInvocation", conversationId: sidPost });
    let hkPost = JSON.parse(fs.readFileSync(path.join(hookStateStore.hooksDir, `${sidPost}.json`), "utf8"));
    assert.equal(hkPost.status, "running");
    assert.equal(hkPost.lastEvent, "PostInvocation");
    runHook({ hookEventName: "Stop", conversationId: sidPost, terminationReason: "TERMINAL_STEP_TYPE", fullyIdle: false });
    hkPost = JSON.parse(fs.readFileSync(path.join(hookStateStore.hooksDir, `${sidPost}.json`), "utf8"));
    assert.equal(hkPost.status, "done");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("updater resilience: preflight, mutex lock + stale dead-PID recovery, download cancel, & findLatestBackup", async () => {
  const http = await import("node:http");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-upd-resilience-"));

  try {
    // 1. Preflight check succeeds on writable root
    const preOk = preflightUpdateCheck(tmpRoot);
    assert.equal(preOk.ok, true);

    // 2. Mutex lock + stale dead-PID lock cleanup + live-PID conflict rejection
    const stateDir = path.join(tmpRoot, "state");
    const lockPath = path.join(stateDir, ".update.lock");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAtMs: Date.now() }), "utf8");
    acquireUpdateLock(stateDir, process.pid); // dead PID stale lock cleaned automatically
    assert.equal(fs.existsSync(lockPath), true);
    assert.throws(() => acquireUpdateLock(stateDir, process.pid + 12345), /已有更新进程正在运行/);
    releaseUpdateLock(stateDir, process.pid);
    assert.equal(fs.existsSync(lockPath), false);

    // 3. findLatestBackup picks newest valid backup dir
    const bakRoot = path.join(stateDir, ".update-backup");
    const bak1 = path.join(bakRoot, "v1.0.0-1000");
    const bak2 = path.join(bakRoot, "v1.0.1-2000");
    const bakInvalid = path.join(bakRoot, "empty-3000");
    fs.mkdirSync(bak1, { recursive: true });
    fs.mkdirSync(bak2, { recursive: true });
    fs.mkdirSync(bakInvalid, { recursive: true });
    fs.writeFileSync(path.join(bak1, "package.json"), "{}", "utf8");
    fs.writeFileSync(path.join(bak2, "package.json"), "{}", "utf8");
    fs.utimesSync(bak1, new Date(1000), new Date(1000));
    fs.utimesSync(bak2, new Date(5000), new Date(5000));
    assert.equal(findLatestBackup(bakRoot), bak2);

    // 4. downloadArchiveSafe cancel cleans .tmp file and rejects with UPDATE_CANCELED
    const slowServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": "10240" });
      res.write(Buffer.alloc(128, 65));
      // Hold socket open until aborted
    });
    await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    const port = slowServer.address().port;
    const destZip = path.join(tmpRoot, "dl", "pkg.zip");
    const ac = new AbortController();
    const progressEvents = [];

    try {
      await assert.rejects(
        downloadArchiveSafe(`http://127.0.0.1:${port}/pkg.zip`, destZip, {
          allowLocalhost: true,
          retries: 0,
          signal: ac.signal,
          onProgress: (p) => {
            progressEvents.push(p);
            ac.abort();
          }
        }),
        (err) => err.code === "UPDATE_CANCELED"
      );
      assert.ok(progressEvents.length >= 1, "onProgress fired before abort");
      assert.equal(fs.existsSync(destZip), false);
      assert.equal(fs.existsSync(`${destZip}.tmp`), false, ".tmp cleaned on cancel");
    } finally {
      slowServer.close();
    }

    // 5. EPERM directory-rename fallback in applyWhitelistedUpdate and restoreBackup
    const liveDir = path.join(tmpRoot, "eperm-live");
    const nextDir = path.join(tmpRoot, "eperm-next");
    const bakDir = path.join(tmpRoot, "eperm-bak");
    fs.mkdirSync(path.join(liveDir, "tests", "screenshots"), { recursive: true });
    fs.mkdirSync(path.join(liveDir, "state"), { recursive: true });
    fs.writeFileSync(path.join(liveDir, "package.json"), JSON.stringify({ name: "agy-orb-watcher", version: "1.0.3" }), "utf8");
    fs.writeFileSync(path.join(liveDir, "palette.json"), '{"waiting":"#ffbc70"}', "utf8");
    fs.writeFileSync(path.join(liveDir, "state", "read-state.json"), '{"keep":true}', "utf8");
    fs.writeFileSync(path.join(liveDir, "tests", "old.test.mjs"), "// old", "utf8");
    fs.writeFileSync(path.join(liveDir, "tests", "screenshots", "stale.png"), "oldpng", "utf8");

    fs.mkdirSync(path.join(nextDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(nextDir, "package.json"), JSON.stringify({ name: "agy-orb-watcher", version: "1.0.5" }), "utf8");
    fs.writeFileSync(path.join(nextDir, "tests", "old.test.mjs"), "// new v1.0.5", "utf8");
    fs.writeFileSync(path.join(nextDir, "tests", "extra.test.mjs"), "// extra", "utf8");

    applyWhitelistedUpdate({
      rootDir: liveDir,
      sourceDir: nextDir,
      backupDir: bakDir,
      _simulateDirRenameEperm: "tests"
    });
    assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "package.json"), "utf8")).version, "1.0.5");
    assert.equal(fs.readFileSync(path.join(liveDir, "tests", "old.test.mjs"), "utf8"), "// new v1.0.5");
    assert.equal(fs.readFileSync(path.join(liveDir, "tests", "extra.test.mjs"), "utf8"), "// extra");
    assert.equal(fs.existsSync(path.join(liveDir, "tests", "screenshots", "stale.png")), false, "stale files pruned on sync");
    assert.equal(fs.readFileSync(path.join(liveDir, "palette.json"), "utf8"), '{"waiting":"#ffbc70"}');
    assert.equal(fs.readFileSync(path.join(liveDir, "state", "read-state.json"), "utf8"), '{"keep":true}');

    restoreBackup({ rootDir: liveDir, backupDir: bakDir, _simulateDirRenameEperm: "tests" });
    assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "package.json"), "utf8")).version, "1.0.3");
    assert.equal(fs.readFileSync(path.join(liveDir, "tests", "old.test.mjs"), "utf8"), "// old");
    assert.equal(fs.readFileSync(path.join(liveDir, "tests", "screenshots", "stale.png"), "utf8"), "oldpng");
    assert.equal(fs.existsSync(path.join(liveDir, "tests", "extra.test.mjs")), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Tightened plain-text waiting heuristic avoids past-tense/code false hits while keeping real prompts", () => {
  const longDoneReply = `${"引用说明：请确认参数无误。\n".repeat(16)}${"补充细节：全部检查通过。\n".repeat(12)}以上步骤均已完成并验证通过。`;
  const nonWaitingSamples = [
    "已将确认后的规则条目追加到 AGENTS.md，本轮无需其他修改。",
    "已根据确认后的方案完成修复，不需要你手动重启。",
    "无需你确认，后台已自动完成同步。",
    "已在 `transcript-scanner.js` 中收紧了 `请确认` 与 `确认后` 的匹配边界。",
    "为什么之前会误报？因为旧正则命中了正文中的确认后。现已修复。",
    "等待用户确认参数",
    longDoneReply
  ];
  for (const text of nonWaitingSamples) {
    assert.equal(isWaitingUserText(text), false, `Expected non-waiting for: ${text}`);
  }

  const waitingSamples = [
    "请确认是否按这个方案继续修改？",
    "要我顺手把这段也提交并推送吗？",
    "当前有两个选择，你倾向 A 还是 B？",
    "请回复你希望保留哪个版本。",
    "确认后再继续执行发布流程。",
    "需要你确认目标目录后我再写入。",
    "Should I proceed with pushing v1.0.6?"
  ];
  for (const text of waitingSamples) {
    assert.equal(isWaitingUserText(text), true, `Expected waiting for: ${text}`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-wait-text-"));
  try {
    const fakeBrain = path.join(tmpRoot, "brain");
    const sid = "33333333-3333-4333-8333-333333333333";
    const logDir = path.join(fakeBrain, sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const tPath = path.join(logDir, "transcript.jsonl");
    const nowIso = new Date().toISOString();

    const lines = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: nowIso, content: "confirm and apply rule" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        content: "已将确认后的规则条目追加到 AGENTS.md"
      })
    ];
    fs.writeFileSync(tPath, lines.join("\n") + "\n", "utf8");

    const scanner = new TranscriptScanner();
    const s1 = scanner.scan(fakeBrain);
    assert.equal(s1.length, 1);
    assert.equal(s1[0].inferredStatus, "done");

    const nextLines = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: nowIso, content: "next step" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(Date.now() + 1000).toISOString(),
        content: "请确认下一步是否继续？"
      })
    ];
    fs.appendFileSync(tPath, nextLines.join("\n") + "\n", "utf8");

    const s2 = scanner.scan(fakeBrain);
    assert.equal(s2.length, 1);
    assert.equal(s2[0].inferredStatus, "waiting");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Transient GENERIC tool errors stay running while ERROR_MESSAGE and PLANNER_RESPONSE ERROR trigger alert", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-generic-err-"));
  try {
    const fakeBrain = path.join(tmpRoot, "brain");
    const sid = "33333333-3333-4333-8333-333333333333";
    const logDir = path.join(fakeBrain, sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const tPath = path.join(logDir, "transcript.jsonl");

    const t0 = new Date(Date.now() - 4000).toISOString();
    const t1 = new Date(Date.now() - 2000).toISOString();
    fs.writeFileSync(
      tPath,
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: t0, content: "check provider" }),
        JSON.stringify({
          type: "GENERIC",
          status: "ERROR",
          error: "no summary returned from GenerateContent",
          created_at: t1,
          content: "Encountered error in step execution: no summary returned from GenerateContent"
        })
      ].join("\n") + "\n",
      "utf8"
    );

    const scanner = new TranscriptScanner();
    const rec1 = scanner.scan(fakeBrain);
    assert.equal(rec1.length, 1);
    assert.equal(rec1[0].inferredStatus, "running");
    assert.equal(rec1[0].terminalError, "");

    const configStore = new ConfigStore(tmpRoot);
    fs.writeFileSync(
      configStore.settingsPath,
      JSON.stringify({ brainDir: fakeBrain, annotationsDir: path.join(tmpRoot, "ann"), lookbackHours: 24 }),
      "utf8"
    );
    const hookStateStore = new HookStateStore(configStore.stateDir);
    fs.writeFileSync(
      path.join(hookStateStore.hooksDir, `${sid}.json`),
      JSON.stringify({
        conversationId: sid,
        status: "running",
        consecutiveErrors: 1,
        updatedAtMs: Date.now() - 1000,
        lastEvent: "PostToolUse",
        lastToolName: "search_web"
      }),
      "utf8"
    );

    const watcher = new WatcherService({
      configStore,
      hookStateStore,
      transcriptScanner: scanner,
      annotationStore: new AnnotationStore()
    });
    const notifies = [];
    watcher.on("notify", (ev) => notifies.push(ev));

    const snap1 = watcher.refresh();
    assert.equal(snap1.sessions.length, 1);
    assert.equal(snap1.sessions[0].status, "running");
    assert.equal(notifies.length, 0);

    // ERROR_MESSAGE still triggers alert and populates terminalError
    fs.appendFileSync(
      tPath,
      JSON.stringify({
        type: "ERROR_MESSAGE",
        status: "ERROR",
        error: "fatal error message",
        created_at: new Date().toISOString()
      }) + "\n",
      "utf8"
    );
    const rec2 = scanner.scan(fakeBrain);
    assert.equal(rec2.length, 1);
    assert.equal(rec2[0].inferredStatus, "alert");
    assert.match(rec2[0].terminalError, /fatal error message/);

    // PLANNER_RESPONSE ERROR still triggers alert and populates terminalError
    fs.appendFileSync(
      tPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        error: "upstream 503",
        created_at: new Date(Date.now() + 1000).toISOString()
      }) + "\n",
      "utf8"
    );
    const rec3 = scanner.scan(fakeBrain);
    assert.equal(rec3.length, 1);
    assert.equal(rec3[0].inferredStatus, "alert");
    assert.match(rec3[0].terminalError, /upstream 503/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Scoped UE tool detection avoids art-folder Material false positives in scanner and hook-handler", () => {
  // Non-UE commands and MCP calls mentioning Material/blueprint/niagara/wbp_ must return false
  assert.equal(
    isUeToolCall({
      name: "run_command",
      args: { CommandLine: "Get-ChildItem 'D:\\Art\\Material\\Characters' -Recurse" }
    }),
    false
  );
  assert.equal(
    isUeToolCall({
      name: "run_command",
      args: { CommandLine: "ls D:/assets/blueprint_refs/niagara_notes/wbp_draft.png" }
    }),
    false
  );
  assert.equal(
    isUeToolCall({
      name: "call_mcp_tool",
      args: { ServerName: "photoshop", ToolName: "photoshop_open_image", Arguments: { path: "D:/Art/Material/hero.png" } }
    }),
    false
  );
  assert.equal(
    isUeToolCall({
      name: "read_file",
      args: { Path: "D:\\Art\\Material\\demo.png" }
    }),
    false
  );

  // Genuine UE MCP calls and runtime commands must return true
  assert.equal(
    isUeToolCall({
      name: "call_mcp_tool",
      args: { ServerName: "unreal-mcp", ToolName: "get_assets", Arguments: {} }
    }),
    true
  );
  assert.equal(
    isUeToolCall({
      name: "call_mcp_tool",
      args: { ServerName: "custom_bridge", ToolName: "compile_material", Arguments: {} }
    }),
    true
  );
  assert.equal(
    isUeToolCall({
      name: "call_mcp_tool",
      args: { ServerName: "custom_bridge", ToolName: "inspect_node", Arguments: { asset: "/Game/UI/M_Demo" } }
    }),
    true
  );
  assert.equal(
    isUeToolCall({
      name: "run_command",
      args: { CommandLine: "UnrealEditor-Cmd.exe D:/Proj/Demo.uproject -run=pythonscript" }
    }),
    true
  );
  assert.equal(
    isUeToolCall({
      name: "run_command",
      args: { CommandLine: "python -c \"import unreal; unreal.EditorAssetLibrary.list_assets('/Game/')\"" }
    }),
    true
  );

  // Subprocess hook-handler roundtrip with Material directory vs unreal-mcp
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ue-scope-"));
  try {
    const sid = "33333333-3333-4333-8333-333333333333";
    const env = { ...process.env, AGY_WATCHER_ROOT: tmpRoot };
    const runHook = (payload) => {
      const res = spawnSync(process.execPath, ["hooks/hook-handler.mjs"], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env
      });
      assert.equal(res.status, 0, res.stderr);
    };

    runHook({ hookEventName: "PreInvocation", conversationId: sid, invocationNum: 0, lastUserInput: "scan art dir" });
    runHook({
      hookEventName: "PreToolUse",
      conversationId: sid,
      toolCall: { name: "run_command", args: { CommandLine: "Get-ChildItem 'D:\\Works\\Project\\Material\\Characters'" } }
    });
    runHook({
      hookEventName: "PostToolUse",
      conversationId: sid,
      toolCall: { name: "run_command", args: { CommandLine: "Get-ChildItem 'D:\\Works\\Project\\Material\\Characters'" } }
    });

    const hookPath = path.join(tmpRoot, "state", "hooks", `${sid}.json`);
    const st1 = JSON.parse(fs.readFileSync(hookPath, "utf8"));
    assert.equal(st1.usedUeTool, false, "Material folder command must not set usedUeTool");

    runHook({
      hookEventName: "PreToolUse",
      conversationId: sid,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "unreal-mcp", ToolName: "get_layers", Arguments: {} } }
    });
    const st2 = JSON.parse(fs.readFileSync(hookPath, "utf8"));
    assert.equal(st2.usedUeTool, true, "unreal-mcp call_mcp_tool must set usedUeTool");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
