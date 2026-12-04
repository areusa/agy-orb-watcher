import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  acquireUpdateLock,
  applyWhitelistedUpdate,
  pruneOldBackups,
  releaseUpdateLock,
  restoreBackup
} from "../src/core/updater.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const STATE_DIR = path.join(ROOT_DIR, "state");
const UPDATE_LOG = path.join(STATE_DIR, "update.log");
const RESULT_PATH = path.join(STATE_DIR, "last-update-result.json");
const BACKUP_ROOT = path.join(STATE_DIR, ".update-backup");

function logLine(msg) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(UPDATE_LOG, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch {
    // ignore log error
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--deps-changed") {
      out.depsChanged = true;
    } else if (a.startsWith("--") && i + 1 < argv.length) {
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpRequest(port, method, reqPath, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode });
      }
    );
    req.on("timeout", () => { req.destroy(); resolve({ ok: false }); });
    req.on("error", () => resolve({ ok: false }));
    req.end();
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function writeUpdateResult(obj) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(RESULT_PATH, JSON.stringify({ ...obj, at: new Date().toISOString() }, null, 2) + "\n", "utf8");
  } catch {
    // ignore result write error
  }
}

async function shutdownExisting(port, prevPid) {
  if (port) {
    await httpRequest(port, "POST", "/api/shutdown", 1500);
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const healthUp = port ? (await httpRequest(port, "GET", "/api/health", 700)).ok : false;
    const pidUp = isPidAlive(prevPid);
    if (!healthUp && !pidUp) {
      await sleep(350);
      return;
    }
    await sleep(250);
  }

  // Only terminate the verified previous watcher PID if graceful shutdown stalled past 8s
  if (isPidAlive(prevPid)) {
    logLine(`Graceful shutdown timed out; terminating verified watcher PID=${prevPid}`);
    try { process.kill(prevPid); } catch {}
    const killDeadline = Date.now() + 3000;
    while (Date.now() < killDeadline && isPidAlive(prevPid)) {
      await sleep(200);
    }
  }
}

function runCommandSync(cmd, args, { asNode = false, timeoutMs = 30000 } = {}) {
  const cleanEnv = { ...process.env };
  if (asNode) {
    cleanEnv.ELECTRON_RUN_AS_NODE = "1";
  } else {
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
  }
  return spawnSync(cmd, args, { cwd: ROOT_DIR, encoding: "utf8", windowsHide: true, timeout: timeoutMs, env: cleanEnv });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sourceDir = args.source;
  const stagingDir = args.staging;
  const port = Number(args.port || 18775);
  const prevPid = Number(args["prev-pid"] || 0);
  const prevVersion = args["prev-version"] || "unknown";
  const newVersion = args["new-version"] || "unknown";
  const depsChanged = Boolean(args.depsChanged);

  if (!sourceDir || !fs.existsSync(sourceDir)) {
    throw new Error(`Missing update source directory: ${sourceDir}`);
  }

  acquireUpdateLock(STATE_DIR, process.pid);
  const backupDir = path.join(BACKUP_ROOT, `v${prevVersion}-${Date.now()}`);
  try {
    logLine(`Starting update v${prevVersion} -> v${newVersion} (depsChanged=${depsChanged}, prevPid=${prevPid})`);
    await shutdownExisting(port, prevPid);

    let rollbackReason = "";
    try {
      applyWhitelistedUpdate({ rootDir: ROOT_DIR, sourceDir, backupDir });
      logLine(`Applied whitelisted files (backup at ${backupDir})`);
    } catch (err) {
      rollbackReason = err?.message || String(err);
    }

    if (!rollbackReason && depsChanged) {
      const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
      let depRes = runCommandSync(npmCmd, ["ci", "--omit=optional"], { timeoutMs: 120000 });
      if (depRes.status !== 0) {
        depRes = runCommandSync(npmCmd, ["install", "--omit=optional"], { timeoutMs: 120000 });
      }
      if (depRes.status !== 0) {
        rollbackReason = `Dependency sync failed: ${(depRes.stderr || depRes.stdout || depRes.error?.message || "").slice(0, 300)}`;
      }
    }

    if (!rollbackReason) {
      const hookRes = runCommandSync(process.execPath, [path.join(ROOT_DIR, "hooks", "register-hooks.mjs")], {
        asNode: true,
        timeoutMs: 15000
      });
      logLine(`Hook re-registration exit=${hookRes.status}`);

      const startRes = runCommandSync(process.execPath, [path.join(ROOT_DIR, "scripts", "launcher.mjs"), "--start"], {
        asNode: true,
        timeoutMs: 30000
      });
      if (startRes.status !== 0) {
        rollbackReason = `Updated instance failed health check (exit=${startRes.status}): ${(startRes.stderr || startRes.stdout || startRes.error?.message || "").slice(0, 300)}`;
      }
    }

    if (rollbackReason) {
      logLine(`ERROR: ${rollbackReason}. Rolling back to v${prevVersion} and restarting...`);
      let rolledBack = true;
      try {
        restoreBackup({ rootDir: ROOT_DIR, backupDir });
      } catch (rbErr) {
        rolledBack = false;
        logLine(`WARN: Rollback encountered error: ${rbErr?.message || rbErr}`);
      }
      writeUpdateResult({
        ok: false,
        prevVersion,
        newVersion,
        error: rollbackReason,
        rolledBack,
        backupDir
      });
      runCommandSync(process.execPath, [path.join(ROOT_DIR, "hooks", "register-hooks.mjs")], { asNode: true, timeoutMs: 15000 });
      runCommandSync(process.execPath, [path.join(ROOT_DIR, "scripts", "launcher.mjs"), "--start"], { asNode: true, timeoutMs: 30000 });
      throw new Error(rollbackReason);
    }

    try { if (fs.existsSync(RESULT_PATH)) fs.unlinkSync(RESULT_PATH); } catch {}
    pruneOldBackups(BACKUP_ROOT, 3);
    logLine(`Update v${prevVersion} -> v${newVersion} completed cleanly.`);
  } finally {
    if (stagingDir && fs.existsSync(stagingDir)) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    }
    releaseUpdateLock(STATE_DIR, process.pid);
  }
}

main().catch((err) => {
  logLine(`FATAL: ${err?.stack || err?.message || String(err)}`);
  process.exit(1);
});
