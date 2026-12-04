import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyWhitelistedUpdate, pruneOldBackups, restoreBackup } from "../src/core/updater.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const STATE_DIR = path.join(ROOT_DIR, "state");
const UPDATE_LOG = path.join(STATE_DIR, "update.log");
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

async function shutdownExisting(port) {
  if (!port) return;
  await httpRequest(port, "POST", "/api/shutdown", 1500);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const probe = await httpRequest(port, "GET", "/api/health", 700);
    if (!probe.ok) {
      await sleep(350);
      return;
    }
    await sleep(250);
  }
}

function runCommandSync(cmd, args, { asNode = false } = {}) {
  const cleanEnv = { ...process.env };
  if (asNode) {
    cleanEnv.ELECTRON_RUN_AS_NODE = "1";
  } else {
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
  }
  return spawnSync(cmd, args, { cwd: ROOT_DIR, encoding: "utf8", windowsHide: true, env: cleanEnv });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sourceDir = args.source;
  const stagingDir = args.staging;
  const port = Number(args.port || 18775);
  const prevVersion = args["prev-version"] || "unknown";
  const newVersion = args["new-version"] || "unknown";
  const depsChanged = Boolean(args.depsChanged);

  if (!sourceDir || !fs.existsSync(sourceDir)) {
    throw new Error(`Missing update source directory: ${sourceDir}`);
  }

  logLine(`Starting update v${prevVersion} -> v${newVersion} (depsChanged=${depsChanged})`);
  await shutdownExisting(port);

  const backupDir = path.join(BACKUP_ROOT, `v${prevVersion}-${Date.now()}`);
  applyWhitelistedUpdate({ rootDir: ROOT_DIR, sourceDir, backupDir });
  logLine(`Applied whitelisted files (backup at ${backupDir})`);

  let rollbackReason = "";
  if (depsChanged) {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    let depRes = runCommandSync(npmCmd, ["ci", "--omit=optional"]);
    if (depRes.status !== 0) {
      depRes = runCommandSync(npmCmd, ["install", "--omit=optional"]);
    }
    if (depRes.status !== 0) {
      rollbackReason = `Dependency sync failed: ${(depRes.stderr || depRes.stdout || "").slice(0, 300)}`;
    }
  }

  if (!rollbackReason) {
    const hookRes = runCommandSync(process.execPath, [path.join(ROOT_DIR, "hooks", "register-hooks.mjs")], { asNode: true });
    logLine(`Hook re-registration exit=${hookRes.status}`);

    const startRes = runCommandSync(process.execPath, [path.join(ROOT_DIR, "scripts", "launcher.mjs"), "--start"], { asNode: true });
    if (startRes.status !== 0) {
      rollbackReason = `Updated instance failed health check (exit=${startRes.status}): ${(startRes.stderr || startRes.stdout || "").slice(0, 300)}`;
    }
  }

  if (rollbackReason) {
    logLine(`ERROR: ${rollbackReason}. Rolling back to v${prevVersion}...`);
    restoreBackup({ rootDir: ROOT_DIR, backupDir });
    runCommandSync(process.execPath, [path.join(ROOT_DIR, "hooks", "register-hooks.mjs")], { asNode: true });
    runCommandSync(process.execPath, [path.join(ROOT_DIR, "scripts", "launcher.mjs"), "--start"], { asNode: true });
    throw new Error(rollbackReason);
  }

  if (stagingDir && fs.existsSync(stagingDir)) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
  }
  pruneOldBackups(BACKUP_ROOT, 3);
  logLine(`Update v${prevVersion} -> v${newVersion} completed cleanly.`);
}

main().catch((err) => {
  logLine(`FATAL: ${err?.stack || err?.message || String(err)}`);
  process.exit(1);
});
