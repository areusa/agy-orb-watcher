import fs from "fs";

const LOG_READ_TAIL_BYTES = 16384;
const TERMINAL_ERROR_REASONS = new Set([
  "ERROR",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED"
]);

function normalizeLine(line) {
  return line
    .replace(/\d{2}:\d{2}:\d{2}(\.\d+)?/g, "<T>")
    .replace(/\bframe=\d+\b/gi, "frame=<N>")
    .trim();
}

/**
 * Inspect an active Antigravity managed background task log (`task-*.log`) for spam/retry loops.
 */
export function inspectTaskLog(logPath, nowMs = Date.now()) {
  try {
    const stat = fs.statSync(logPath);
    const idleSec = Math.max(0, Math.floor((nowMs - stat.mtimeMs) / 1000));
    const size = stat.size;
    const readLen = Math.min(size, LOG_READ_TAIL_BYTES);
    const fd = fs.openSync(logPath, "r");
    let tailText = "";
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, size - readLen));
      tailText = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    const lines = tailText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const recent = lines.slice(-16);

    let repeatedLineCount = 0;
    if (recent.length >= 6) {
      const counts = new Map();
      for (const l of recent) {
        const key = normalizeLine(l);
        if (!key) continue;
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      for (const c of counts.values()) {
        if (c > repeatedLineCount) repeatedLineCount = c;
      }
    }

    return {
      logPath,
      mtimeMs: stat.mtimeMs,
      size,
      idleSec,
      repeatedLineCount,
      spamLoop: repeatedLineCount >= 8,
      tailLines: lines.slice(-5)
    };
  } catch {
    return null;
  }
}

/**
 * Hard-evidence anomaly evaluation (never guesses silent hangs on short timeouts).
 */
export function detectSessionAnomalies({
  status,
  hookState,
  activeTaskLogs,
  usedUeTool,
  ueRunning,
  terminalError
}) {
  if (hookState?.consecutiveErrors >= 3) {
    return {
      code: "TOOL_ERROR_LOOP",
      note: `工具连续报错 ${hookState.consecutiveErrors} 次（${hookState.lastToolName || "unknown"}）`
    };
  }

  if (hookState?.repeatedToolCount >= 4) {
    return {
      code: "TOOL_REPEAT_LOOP",
      note: `${hookState.lastToolName || "工具"} 连续 ${hookState.repeatedToolCount} 次同参重复调用`
    };
  }

  const spamTask = (activeTaskLogs || []).find((t) => t && t.spamLoop);
  if (spamTask) {
    return {
      code: "TASK_SPAM_LOOP",
      note: `后台任务日志连续 ${spamTask.repeatedLineCount} 行重复输出，疑似脚本死循环`
    };
  }

  if (status === "running" && usedUeTool && ueRunning === false) {
    return {
      code: "UE_DISCONNECTED",
      note: "检测到 UnrealEditor 进程未运行，可能已崩溃或关闭（请人工核对）"
    };
  }

  if (hookState?.terminationReason && TERMINAL_ERROR_REASONS.has(hookState.terminationReason)) {
    const errText = hookState.lastError ? `：${hookState.lastError}` : "";
    return {
      code: hookState.terminationReason,
      note: `执行因 ${hookState.terminationReason} 中止${errText}`
    };
  }

  if (status !== "done" && status !== "idle" && terminalError) {
    return {
      code: "TERMINAL_ERROR",
      note: terminalError
    };
  }

  return null;
}

/**
 * Evaluate silent-hang threshold for active non-daemon background command tasks.
 * Turns a running session into `waiting` when all active command logs stop producing output.
 */
export function evaluateTaskSilentHang({
  status,
  activeTaskLogs,
  lastActivityMs,
  effectiveReadMs,
  nowMs = Date.now(),
  taskHangThresholdSec = 180
}) {
  if (status !== "running" || taskHangThresholdSec <= 0) {
    return { triggered: false };
  }

  const candidates = (activeTaskLogs || []).filter((t) => t && t.isCommandTask !== false && !t.isDaemon);
  if (candidates.length === 0) {
    return { triggered: false };
  }

  if (candidates.some((t) => Number(t.idleSec || 0) < taskHangThresholdSec)) {
    return { triggered: false };
  }

  const anchorMs = Math.max(Number(lastActivityMs || 0), Number(effectiveReadMs || 0));
  if (!(anchorMs > 0 && nowMs - anchorMs >= taskHangThresholdSec * 1000)) {
    return { triggered: false };
  }

  let primary = candidates[0];
  for (const cand of candidates) {
    if (Number(cand.mtimeMs || 0) > Number(primary.mtimeMs || 0)) {
      primary = cand;
    }
  }

  const mins = Math.max(1, Math.floor(Number(primary.idleSec || 0) / 60));
  const rawTail = primary.tailLines?.[primary.tailLines.length - 1] || "";
  const snippet = rawTail.length > 64 ? `${rawTail.slice(0, 64)}…` : rawTail;
  const taskId = primary.taskId || "task";
  const note = snippet
    ? `后台脚本 ${taskId} 已 ${mins} 分钟无输出（疑似卡死）：${snippet}`
    : `后台脚本 ${taskId} 已 ${mins} 分钟无任何输出（疑似卡死）`;

  return {
    triggered: true,
    code: "TASK_SILENT_HANG",
    taskId,
    note
  };
}

/**
 * Evaluate silent-hang threshold when a bare user input has received no model response yet.
 * Turns a running session into `waiting` after `pendingReplyThresholdSec` (e.g. reverted or stalled first turn).
 */
export function evaluatePendingReplyCheck({
  status,
  awaitingFirstReply,
  lastActivityMs,
  effectiveReadMs,
  nowMs = Date.now(),
  pendingReplyThresholdSec = 600
}) {
  if (status !== "running" || !awaitingFirstReply || pendingReplyThresholdSec <= 0) {
    return { triggered: false };
  }
  const anchorMs = Math.max(Number(lastActivityMs || 0), Number(effectiveReadMs || 0));
  if (anchorMs > 0 && nowMs - anchorMs >= pendingReplyThresholdSec * 1000) {
    const mins = Math.max(1, Math.floor((nowMs - Number(lastActivityMs || anchorMs)) / 60000));
    return {
      triggered: true,
      code: "PENDING_REPLY_STALL",
      note: `已发送输入 ${mins} 分钟仍无模型响应（可能已撤回或首轮卡顿，请核对）`
    };
  }
  return { triggered: false };
}

/**
 * Evaluate the 60-minute (configurable) silent long-run check-in threshold.
 * Turns a silent running session into `waiting` until the user views/marks it read.
 */
export function evaluateLongRunCheckIn({
  status,
  lastActivityMs,
  effectiveReadMs,
  nowMs = Date.now(),
  longRunCheckSec = 3600
}) {
  if (status !== "running" || longRunCheckSec <= 0) {
    return { triggered: false };
  }
  const anchorMs = Math.max(Number(lastActivityMs || 0), Number(effectiveReadMs || 0));
  if (anchorMs > 0 && nowMs - anchorMs >= longRunCheckSec * 1000) {
    const mins = Math.floor((nowMs - Number(lastActivityMs || anchorMs)) / 60000);
    return {
      triggered: true,
      note: `已运行超过 ${Math.max(1, mins)} 分钟无新回调，请确认是否正常`
    };
  }
  return { triggered: false };
}
