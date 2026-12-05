import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UE_MCP_SERVER_RE = /(?:^|[^a-z0-9])(?:unreal|ue\d*|unreal[-_]?mcp|ue[-_]?mcp)(?:$|[^a-z0-9])|unreal/i;
const UE_MCP_TOOL_RE =
  /(?:unreal|uasset|blueprint|niagara|compile_?material|export_?material|material_?node|material_?graph|material_?instance|editor_?python|editor_?validator|ue_)/i;
const UE_ASSET_PATH_RE = /(?:^|["'\s\[])\/Game\/[A-Za-z0-9_.-]+/;
const UE_CMD_RUNTIME_RE =
  /\b(?:UnrealEditor(?:-Cmd)?(?:\.exe)?|unreal\.Editor[A-Za-z0-9_]*|unreal\.Material[A-Za-z0-9_]*|EditorAssetLibrary|MaterialEditingLibrary|unreal_editor_mcp|ue_mcp)\b/i;
const TERMINAL_ERROR_REASONS = new Set([
  "ERROR",
  "MAX_INVOCATIONS",
  "MAX_FORCED_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED"
]);
const TERMINAL_DONE_REASONS = new Set([
  "USER_CANCELED",
  "TERMINAL_STEP_TYPE",
  "TERMINAL_CUSTOM_HOOK",
  "INJECTED_RESPONSE"
]);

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
  fs.writeFileSync(tmp, JSON.stringify(value) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function toolSignature(toolCall) {
  if (!toolCall) return "";
  try {
    return `${toolCall.name || ""}:${JSON.stringify(toolCall.args || {})}`;
  } catch {
    return String(toolCall.name || "");
  }
}

function extractAskQuestionNote(toolCall) {
  try {
    const raw = toolCall?.args?.questions;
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

function isUeToolCall(toolCall) {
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

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function outputAndExit(eventName) {
  if (eventName === "Stop" || eventName === "PreToolUse") {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
  } else {
    process.stdout.write("{}");
  }
}

async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    outputAndExit("");
    return;
  }

  const eventName = payload.hookEventName || "";
  const id = payload.conversationId;
  if (!id) {
    outputAndExit(eventName);
    return;
  }

  const rootDir = process.env.AGY_WATCHER_ROOT || DEFAULT_ROOT;
  const hooksStateDir = path.join(rootDir, "state", "hooks");
  const nowMs = Date.now();
  const statePath = path.join(hooksStateDir, `${id}.json`);
  const prev = readJsonSafe(statePath, {
    conversationId: id,
    runStartedAtMs: nowMs,
    lastUserInput: "",
    lastInvocationNum: null,
    consecutiveErrors: 0,
    repeatedToolCount: 0,
    lastToolSignature: "",
    lastToolName: "",
    lastFocus: "",
    waitingNote: "",
    pendingFeedback: false,
    usedUeTool: false
  });

  const userInput = typeof payload.lastUserInput === "string" ? payload.lastUserInput.trim() : "";
  const invNum = typeof payload.invocationNum === "number" ? payload.invocationNum : prev.lastInvocationNum;
  const startedNewTurn =
    eventName === "SessionStart" ||
    (eventName === "PreInvocation" && (
      prev.lastEvent === "Stop" ||
      Boolean(userInput && userInput !== prev.lastUserInput) ||
      (typeof payload.invocationNum === "number" && payload.invocationNum === 0 && prev.lastInvocationNum !== 0)
    ));

  const next = {
    ...prev,
    conversationId: id,
    lastEvent: eventName,
    cwd: payload.cwd || prev.cwd || "",
    transcriptPath: payload.transcriptPath || prev.transcriptPath || "",
    lastUserInput: userInput || prev.lastUserInput,
    lastInvocationNum: invNum,
    runStartedAtMs: startedNewTurn ? nowMs : (prev.runStartedAtMs || nowMs),
    updatedAtMs: nowMs
  };

  if (eventName === "SessionStart" || eventName === "PreInvocation") {
    next.status = "running";
    next.terminationReason = "";
    next.lastError = "";
    next.fullyIdle = false;
    next.waitingNote = "";
    if (startedNewTurn) {
      next.consecutiveErrors = 0;
      next.repeatedToolCount = 0;
      next.lastToolSignature = "";
      next.pendingFeedback = false;
      next.usedUeTool = false;
    }
  } else if (eventName === "PostInvocation") {
    next.status = prev.status === "waiting" ? "waiting" : "running";
  } else if (eventName === "PreToolUse") {
    const tool = payload.toolCall || {};
    const name = tool.name || "";
    next.lastToolName = name || prev.lastToolName;
    if (isUeToolCall(tool)) next.usedUeTool = true;

    if (name === "ask_question") {
      next.status = "waiting";
      next.waitingNote = extractAskQuestionNote(tool);
    } else if ((name === "write_file" || name === "edit_file") && tool.args?.ArtifactMetadata?.RequestFeedback === true) {
      next.pendingFeedback = true;
    }
  } else if (eventName === "PostToolUse") {
    const tool = payload.toolCall || {};
    const name = tool.name || "";
    const sig = toolSignature(tool);
    next.lastToolName = name;
    if (isUeToolCall(tool)) next.usedUeTool = true;

    if (payload.error) {
      next.consecutiveErrors = (prev.consecutiveErrors || 0) + 1;
      next.lastError = String(payload.error).slice(0, 240);
    } else {
      next.consecutiveErrors = 0;
      next.lastError = "";
    }

    if (sig && sig === prev.lastToolSignature) {
      next.repeatedToolCount = (prev.repeatedToolCount || 1) + 1;
    } else {
      next.repeatedToolCount = 1;
      next.lastToolSignature = sig;
    }

    if (name === "update_focus" && tool.args?.focus) {
      next.lastFocus = String(tool.args.focus);
    } else if (name === "update_steps" && tool.args?.steps) {
      try {
        const steps = typeof tool.args.steps === "string" ? JSON.parse(tool.args.steps) : tool.args.steps;
        const activeStep = Array.isArray(steps) ? steps.find((s) => s.status === "in_progress") : null;
        if (activeStep?.title) next.lastFocus = activeStep.title;
      } catch {
        // ignore malformed step preview
      }
    }

    if (name === "ask_question") {
      next.waitingNote = "";
      next.pendingFeedback = false;
      next.status = "running";
    } else if ((name === "write_file" || name === "edit_file") && tool.args?.ArtifactMetadata?.RequestFeedback === true) {
      next.pendingFeedback = true;
      next.status = "running";
    } else {
      next.pendingFeedback = false;
      next.status = "running";
    }
  } else if (eventName === "Stop") {
    const reason = payload.terminationReason || "NO_TOOL_CALL";
    next.terminationReason = reason;
    next.fullyIdle = Boolean(payload.fullyIdle);
    next.lastError = String(payload.error || "").slice(0, 240);

    if (TERMINAL_ERROR_REASONS.has(reason)) {
      next.status = "alert";
    } else if (TERMINAL_DONE_REASONS.has(reason)) {
      next.status = "done";
      next.waitingNote = "";
      next.pendingFeedback = false;
      next.consecutiveErrors = 0;
      next.repeatedToolCount = 0;
      next.lastToolSignature = "";
    } else if (payload.fullyIdle === false) {
      // Background tasks remain active while the planner awaits notifications
      next.status = "running";
    } else if (prev.pendingFeedback) {
      next.status = "waiting";
      next.waitingNote = "等待确认执行计划 / 产物反馈";
    } else {
      next.status = "done";
      next.consecutiveErrors = 0;
    }
  }

  writeJsonAtomic(statePath, next);
  outputAndExit(eventName);
}

main().catch(() => {
  process.stdout.write("{}");
});
