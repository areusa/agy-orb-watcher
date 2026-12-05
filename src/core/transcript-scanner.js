import fs from "fs";
import path from "path";
import { inspectTaskLog } from "./loop-detector.js";

const HEAD_BYTES = 4096;
const TAIL_WINDOWS = [196608, 524288, 1048576, 2097152];
const UE_MCP_SERVER_RE = /(?:^|[^a-z0-9])(?:unreal|ue\d*|unreal[-_]?mcp|ue[-_]?mcp)(?:$|[^a-z0-9])|unreal/i;
const UE_MCP_TOOL_RE =
  /(?:unreal|uasset|blueprint|niagara|compile_?material|export_?material|material_?node|material_?graph|material_?instance|editor_?python|editor_?validator|ue_)/i;
const UE_ASSET_PATH_RE = /(?:^|["'\s\[])\/Game\/[A-Za-z0-9_.-]+/;
const UE_CMD_RUNTIME_RE =
  /\b(?:UnrealEditor(?:-Cmd)?(?:\.exe)?|unreal\.Editor[A-Za-z0-9_]*|unreal\.Material[A-Za-z0-9_]*|EditorAssetLibrary|MaterialEditingLibrary|unreal_editor_mcp|ue_mcp)\b/i;
const CANCELED_STATUSES = new Set(["CANCELED", "CANCELLED", "ABORTED"]);

/** Detect whether a tool call actually interacts with Unreal Editor rather than matching generic folder words. */
export function isUeToolCall(toolCall) {
  if (!toolCall) return false;
  const name = String(toolCall.name || "");
  const args = toolCall.args || {};
  if (name === "call_mcp_tool") {
    const server = String(args.ServerName || args.serverName || args.server || "");
    const toolName = String(args.ToolName || args.toolName || args.tool || "");
    if (UE_MCP_SERVER_RE.test(server) || UE_MCP_TOOL_RE.test(toolName)) return true;
    try {
      const serialized = JSON.stringify(args.Arguments ?? args);
      return UE_ASSET_PATH_RE.test(serialized);
    } catch {
      return false;
    }
  }
  if (name === "run_command") {
    const cmd = String(args.CommandLine || args.command || args.cmd || "");
    return UE_CMD_RUNTIME_RE.test(cmd);
  }
  return false;
}

function readSliceUtf8(filePath, start, length) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function cleanUserPrompt(rawText = "") {
  let text = rawText;
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) text = reqMatch[1];
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "")
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/@\[[^\]]+\]\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text;
}

function summarizeTitle(dirPath, firstUserText, sessionId) {
  const contextCandidates = ["session-context.md", "task.md"];
  for (const name of contextCandidates) {
    const p = path.join(dirPath, name);
    try {
      if (!fs.existsSync(p)) continue;
      const head = readSliceUtf8(p, 0, 1024);
      const heading = head.match(/^#\s+(.+)$/m);
      if (heading) {
        const cleaned = heading[1]
          .replace(/session-context|会话上下文|执行上下文/gi, "")
          .replace(/^[:：\-–—\s]+|[:：\-–—\s]+$/g, "")
          .trim();
        if (cleaned.length >= 4 && cleaned.length <= 42) return cleaned;
      }
    } catch {
      // fallback to prompt
    }
  }

  const promptClean = cleanUserPrompt(firstUserText)
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  if (promptClean.length >= 3) {
    return promptClean.length > 32 ? `${promptClean.slice(0, 32)}…` : promptClean;
  }
  return `Session ${sessionId.slice(0, 8)}`;
}

function safeParseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function parseStepToolCalls(step) {
  if (!step) return [];
  if (Array.isArray(step.toolCalls)) return step.toolCalls;
  if (Array.isArray(step.tool_calls)) return step.tool_calls;
  return [];
}

function extractAskQuestionText(tc) {
  try {
    const raw = tc?.args?.questions;
    const list = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(list) && list[0]?.question) {
      const q = String(list[0].question).replace(/\s+/g, " ").trim();
      return q.length > 76 ? `待确认：${q.slice(0, 76)}…` : `待确认：${q}`;
    }
  } catch {
    // ignore malformed preview
  }
  return "ask_question：等待人工选择确认";
}

const ZH_WAIT_PROMPT_RE =
  /(?<!无需再|不需要|无需|不必|不用|不再|不是|没有|已经|已将|已完成|不|无|未|已|别|勿)(?:等待你|等你|请确认|请回复|请告知|请选择|请告诉我|请补充|请提供|确认后再(?:继续|执行|处理|推进|修改|提交|发送|写入|操作)?|待你确认|等你确认|需要你(?:确认|选择|提供|回复|操作|决定|补充|授权))/;

const EN_WAIT_PROMPT_RE =
  /(?<!don't\s|do not\s|no need to\s|already\s)\b(?:please confirm|let me know|waiting for (?:your|you to)|reply with|which (?:option|approach|one) (?:do you|would you)|should i (?:proceed|continue|go ahead))\b/i;

const TRAILING_INTERACTIVE_CUE_RE =
  /(?:是否|要不要|还是|倾向|选哪|哪种|哪个|哪一个|可以吗|行吗|好吗|需要我|需要你|继续吗|要我|你希望|你想|你觉得|确认一下|怎么处理|如何处理|下一步|\b(?:should i|would you|do you want|which one|proceed|continue|confirm)\b)/i;

/** Detect plain-text prompts at the tail of a reply that ask the user to confirm or choose before continuing. */
export function isWaitingUserText(rawText = "") {
  const cleaned = String(rawText || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned) return false;

  const tail = cleaned.slice(-280);
  const tailLines = tail.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const lastBlock = tailLines.slice(-4).join("\n");
  if (!lastBlock) return false;

  if (ZH_WAIT_PROMPT_RE.test(lastBlock) || EN_WAIT_PROMPT_RE.test(lastBlock)) {
    return true;
  }

  if (/[？?]["'”’）)\s]*$/.test(lastBlock) && TRAILING_INTERACTIVE_CUE_RE.test(lastBlock)) {
    return true;
  }

  return false;
}

function parseTailWindow(transcriptPath, statSize, windowBytes) {
  const tailOffset = Math.max(0, statSize - windowBytes);
  const tailChunk = readSliceUtf8(transcriptPath, tailOffset, statSize - tailOffset);
  let lines = tailChunk.split(/\r?\n/).filter(Boolean);
  if (tailOffset > 0 && lines.length > 1) {
    lines = lines.slice(1);
  }
  const steps = [];
  for (const line of lines) {
    const parsed = safeParseJsonLine(line);
    if (parsed) steps.push(parsed);
  }
  return { steps, tailOffset };
}

function formatClock(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function collectActiveTaskLogs(dirPath, activeTaskEntries, nowMs) {
  const logs = [];
  if (!activeTaskEntries || activeTaskEntries.length === 0) return logs;
  const tasksDir = path.join(dirPath, ".system_generated", "tasks");
  for (const entry of activeTaskEntries) {
    const meta = typeof entry === "string" ? { taskId: entry, isCommandTask: true, isDaemon: false } : entry;
    if (!meta?.taskId) continue;
    const logPath = path.join(tasksDir, `${meta.taskId}.log`);
    const info = inspectTaskLog(logPath, nowMs);
    if (info) {
      logs.push({
        ...info,
        taskId: meta.taskId,
        isCommandTask: meta.isCommandTask !== false,
        isDaemon: Boolean(meta.isDaemon),
        startedAtMs: Number(meta.startedAtMs || 0),
        description: meta.description || ""
      });
    } else if (meta.isCommandTask !== false && Number(meta.startedAtMs || 0) > 0) {
      // Command moved to background whose log file has not flushed stdout to disk yet
      logs.push({
        logPath,
        taskId: meta.taskId,
        mtimeMs: Number(meta.startedAtMs),
        size: 0,
        idleSec: Math.max(0, Math.floor((nowMs - Number(meta.startedAtMs)) / 1000)),
        repeatedLineCount: 0,
        spamLoop: false,
        tailLines: [],
        isCommandTask: true,
        isDaemon: Boolean(meta.isDaemon),
        startedAtMs: Number(meta.startedAtMs),
        description: meta.description || ""
      });
    }
  }
  return logs;
}

/**
 * High-efficiency cached read-only scanner for ~/.gemini/antigravity/brain/<sessionId>.
 */
export class TranscriptScanner {
  constructor() {
    this.cache = new Map();
  }

  scan(brainDir, { lookbackHours = 2, maxSessions = 12, excludeIds = [] } = {}) {
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const nowMs = Date.now();
    const cutoffMs = nowMs - lookbackHours * 3600 * 1000;
    const excludeSet = new Set(excludeIds);
    const candidates = [];

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const id = ent.name;
      if (excludeSet.has(id)) continue;
      const dirPath = path.join(brainDir, id);
      const transcriptPath = path.join(dirPath, ".system_generated", "logs", "transcript.jsonl");
      try {
        const stat = fs.statSync(transcriptPath);
        if (stat.size === 0 || stat.mtimeMs < cutoffMs) continue;
        candidates.push({ id, dirPath, transcriptPath, stat });
      } catch {
        // directory has no transcript
      }
    }

    const parsed = [];
    for (const item of candidates) {
      const record = this.#inspectOne(item, nowMs);
      if (record) parsed.push(record);
    }

    parsed.sort((a, b) => (b.createdAtMs - a.createdAtMs) || a.id.localeCompare(b.id));
    return parsed.slice(0, maxSessions);
  }

  #inspectOne({ id, dirPath, transcriptPath, stat }, nowMs) {
    const cached = this.cache.get(id);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      if (cached.isTopLevel === false) return null;
      const rec = cached.record;
      // Always refresh active background task logs even when transcript mtime is unchanged
      const activeTaskLogs = collectActiveTaskLogs(dirPath, rec.activeTaskMeta || rec.activeTaskIds, nowMs);
      const latestLogMtime = activeTaskLogs.reduce((m, t) => Math.max(m, t.size > 0 ? t.mtimeMs : 0), 0);
      const lastActivityMs = Math.max(rec.baseActivityMs, latestLogMtime);
      return {
        ...rec,
        activeTaskLogs,
        lastActivityMs,
        idleSec: Math.max(0, Math.floor((nowMs - lastActivityMs) / 1000))
      };
    }

    let headChunk = "";
    try {
      headChunk = readSliceUtf8(transcriptPath, 0, Math.min(stat.size, HEAD_BYTES));
    } catch {
      return null;
    }

    const firstNewline = headChunk.indexOf("\n");
    const firstLine = (firstNewline >= 0 ? headChunk.slice(0, firstNewline) : headChunk).trim();
    const firstStep = safeParseJsonLine(firstLine);
    if (!firstStep || firstStep.source !== "USER_EXPLICIT") {
      this.cache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, isTopLevel: false });
      return null;
    }

    const createdAtMs = Date.parse(firstStep.created_at || "") || stat.birthtimeMs || stat.mtimeMs;
    const title = cached?.record?.title || summarizeTitle(dirPath, firstStep.content || "", id);

    // Expand backward up to 2MB until the latest USER_EXPLICIT USER_INPUT is found
    let steps = [];
    let latestUser = null;
    try {
      for (const winSize of TAIL_WINDOWS) {
        const res = parseTailWindow(transcriptPath, stat.size, winSize);
        steps = res.steps;
        latestUser = null;
        for (let i = steps.length - 1; i >= 0; i--) {
          const s = steps[i];
          if (s.source === "USER_EXPLICIT" && s.type === "USER_INPUT") {
            latestUser = s;
            break;
          }
        }
        if (latestUser || res.tailOffset === 0) break;
      }
    } catch {
      return null;
    }

    if (steps.length === 0) return null;

    let latestFocus = "";
    let latestStepTitle = "";
    let requestFeedbackPending = false;
    let usedUeTool = false;
    let pendingDaemonCommand = false;
    const activeTaskMap = new Map();

    const turnStartIdx = latestUser ? steps.indexOf(latestUser) : Math.max(0, steps.length - 40);
    const turnSteps = steps.slice(Math.max(0, turnStartIdx));

    for (const s of turnSteps) {
      if (s.type === "GENERIC" && s.status === "RUNNING" && s.content) {
        const content = String(s.content);
        const tm = content.match(/task id:\s*(?:[a-z0-9-]+\/)?(task-\d+)/i);
        if (tm) {
          const taskId = tm[1];
          const hasLogFile = /Task logs are available at:/i.test(content);
          const descMatch = content.match(/Task Description:\s*(.+)/i);
          const description = (descMatch?.[1] || "").trim().slice(0, 140);
          const isTimerOrCron = /^(?:Timer|Cron):/i.test(description);
          const isDaemon =
            pendingDaemonCommand ||
            /\b(http\.server|dev\s+server|vite\b|nodemon\b|webpack\b.*--watch|tsc\b.*--watch|tail\s+-f)\b/i.test(description);
          activeTaskMap.set(taskId, {
            taskId,
            isCommandTask: hasLogFile && !isTimerOrCron,
            isDaemon,
            startedAtMs: Date.parse(s.created_at || "") || nowMs,
            description
          });
          pendingDaemonCommand = false;
        }
      } else if (s.type === "SYSTEM_MESSAGE" && s.content) {
        const txt = String(s.content);
        const dm = txt.match(/Task id\s+"?(?:[a-z0-9-]+\/)?(task-\d+)"?\s+(?:finished|was canceled|failed)/i);
        if (dm) activeTaskMap.delete(dm[1]);
      }

      for (const tc of parseStepToolCalls(s)) {
        if (tc.name === "update_focus" && tc.args?.focus) {
          latestFocus = String(tc.args.focus);
        } else if (tc.name === "update_steps" && tc.args?.steps) {
          try {
            const arr = typeof tc.args.steps === "string" ? JSON.parse(tc.args.steps) : tc.args.steps;
            const inProg = Array.isArray(arr) ? arr.find((x) => x.status === "in_progress") : null;
            if (inProg?.title) latestStepTitle = inProg.title;
          } catch {
            // ignore partial arg preview
          }
        } else if (tc.name === "manage_task" && tc.args?.Action === "kill" && tc.args?.TaskId) {
          const km = String(tc.args.TaskId).match(/(task-\d+)/i);
          if (km) activeTaskMap.delete(km[1]);
        }

        if (tc.name === "run_command") {
          pendingDaemonCommand = tc.args?.IsDaemon === true || tc.args?.IsDaemon === "true";
        }

        if (
          (tc.name === "write_file" || tc.name === "edit_file") &&
          tc.args?.ArtifactMetadata?.RequestFeedback === true
        ) {
          requestFeedbackPending = true;
        } else if (tc.name && tc.name !== "update_focus" && tc.name !== "update_steps") {
          requestFeedbackPending = false;
        }

        if (isUeToolCall(tc)) {
          usedUeTool = true;
        }
      }
    }

    const lastStep = steps[steps.length - 1];
    const lastTools = parseStepToolCalls(lastStep);
    const askCall = lastTools.find((tc) => tc.name === "ask_question");
    const lastStepHasAskQuestion = Boolean(askCall);
    const awaitingFirstReply = lastStep.type === "USER_INPUT" && lastStep.source === "USER_EXPLICIT";
    const lastStepCanceled = CANCELED_STATUSES.has(String(lastStep?.status || "").toUpperCase());

    const activeTaskIds = [...activeTaskMap.keys()];
    const activeTaskMeta = [...activeTaskMap.values()];
    const activeTaskLogs = collectActiveTaskLogs(dirPath, activeTaskMeta, nowMs);
    const latestLogMtime = activeTaskLogs.reduce((m, t) => Math.max(m, t.size > 0 ? t.mtimeMs : 0), 0);

    const runStartedAtMs = Date.parse(latestUser?.created_at || "") || createdAtMs;
    const baseActivityMs = Math.max(Date.parse(lastStep?.created_at || "") || 0, stat.mtimeMs);
    const lastActivityMs = Math.max(baseActivityMs, latestLogMtime);
    const idleSec = Math.max(0, Math.floor((nowMs - lastActivityMs) / 1000));

    const goal = cleanUserPrompt(latestUser?.content || firstStep.content || "") || title;
    const goalShort = goal.length > 92 ? `${goal.slice(0, 92)}…` : goal;

    let inferredStatus = "running";
    let waitingNote = "";
    let terminalError = "";

    if (lastStepCanceled) {
      inferredStatus = idleSec > 1800 ? "idle" : "done";
    } else if (lastStepHasAskQuestion || lastStep.status === "WAITING" || lastStep.status === "WAITING_FOR_USER") {
      inferredStatus = "waiting";
      waitingNote = askCall ? extractAskQuestionText(askCall) : "等待人工确认后继续执行";
    } else if (
      lastStep.type === "ERROR_MESSAGE" ||
      (lastStep.type !== "GENERIC" && lastStep.status === "ERROR" && lastStep.error)
    ) {
      inferredStatus = "alert";
      terminalError = String(lastStep.error || "执行发生错误").replace(/\s+/g, " ").trim().slice(0, 220);
    } else if (lastStep.type === "PLANNER_RESPONSE" && lastStep.status === "DONE" && lastTools.length === 0) {
      const preview = String(lastStep.content || "");
      const textQuestion = isWaitingUserText(preview);
      if (requestFeedbackPending || textQuestion) {
        inferredStatus = "waiting";
        waitingNote = requestFeedbackPending && !textQuestion ? "等待确认执行计划 / 产物反馈" : "等待人工确认后继续执行";
      } else if (activeTaskIds.length > 0) {
        inferredStatus = "running";
      } else {
        inferredStatus = idleSec > 1800 ? "idle" : "done";
      }
    }

    const logTailLines = [];
    logTailLines.push(`[${formatClock(lastActivityMs)}] ${lastStep.type} ${lastStep.status || ""}`);
    if (latestFocus || latestStepTitle) {
      logTailLines.push(`[Focus] ${latestFocus || latestStepTitle}`);
    }
    if (lastStep.content) {
      const cleanSnippet = String(lastStep.content).replace(/\s+/g, " ").trim().slice(0, 180);
      if (cleanSnippet) logTailLines.push(cleanSnippet);
    }
    for (const tl of activeTaskLogs.slice(0, 1)) {
      if (tl.tailLines?.length) {
        logTailLines.push(`[${path.basename(tl.logPath)}] ${tl.tailLines[tl.tailLines.length - 1]}`);
      }
    }

    const record = {
      id,
      shortId: id.slice(0, 8),
      title,
      dirPath,
      transcriptPath,
      createdAtMs,
      runStartedAtMs,
      baseActivityMs,
      lastActivityMs,
      idleSec,
      inferredStatus,
      lastStepHasAskQuestion,
      lastStepCanceled,
      awaitingFirstReply,
      waitingNote,
      terminalError,
      usedUeTool,
      activeTaskIds,
      activeTaskMeta,
      activeTaskLogs,
      goal: goalShort,
      focusNote: latestFocus || latestStepTitle || "",
      lastStepType: lastStep.type,
      lastStepStatus: lastStep.status,
      logTail: logTailLines.join("\n")
    };

    this.cache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, isTopLevel: true, record });
    return record;
  }
}
