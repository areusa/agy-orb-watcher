import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const GLOBAL_HOOKS_PATH = process.env.AGY_HOOKS_PATH || path.join(os.homedir(), ".gemini", "config", "hooks.json");
const HANDLER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "hook-handler.mjs");
const HOOK_KEY = "agy-orb-watcher";

function buildWatcherHookSpec() {
  const cmd = `node "${HANDLER_PATH}"`;
  return {
    enabled: true,
    SessionStart: [{ type: "command", command: cmd, timeout: 5 }],
    PreInvocation: [{ type: "command", command: cmd, timeout: 5 }],
    PostInvocation: [{ type: "command", command: cmd, timeout: 5 }],
    PreToolUse: [
      {
        matcher: "ask_question|write_file|edit_file|call_mcp_tool",
        hooks: [{ type: "command", command: cmd, timeout: 5 }]
      }
    ],
    PostToolUse: [
      {
        matcher: "*",
        hooks: [{ type: "command", command: cmd, timeout: 5 }]
      }
    ],
    Stop: [{ type: "command", command: cmd, timeout: 5 }]
  };
}

function main() {
  const uninstall = process.argv.includes("--uninstall");
  let existing = {};

  if (fs.existsSync(GLOBAL_HOOKS_PATH)) {
    const raw = fs.readFileSync(GLOBAL_HOOKS_PATH, "utf8");
    const bakPath = `${GLOBAL_HOOKS_PATH}.bak`;
    fs.writeFileSync(bakPath, raw, "utf8");
    if (raw.trim()) existing = JSON.parse(raw);
  } else {
    fs.mkdirSync(path.dirname(GLOBAL_HOOKS_PATH), { recursive: true });
  }

  if (uninstall) {
    delete existing[HOOK_KEY];
  } else {
    existing[HOOK_KEY] = buildWatcherHookSpec();
  }

  const tmp = `${GLOBAL_HOOKS_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(existing, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, GLOBAL_HOOKS_PATH);

  console.log(JSON.stringify({
    ok: true,
    action: uninstall ? "uninstalled" : "installed",
    hooksPath: GLOBAL_HOOKS_PATH,
    hookKey: HOOK_KEY
  }));
}

main();
