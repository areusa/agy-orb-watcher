import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT_DIR, 'state');
const RUNTIME_PATH = path.join(STATE_DIR, 'runtime.json');
const LAUNCHER_LOG_PATH = path.join(STATE_DIR, 'launcher.log');
const MAIN_LOG_PATH = path.join(STATE_DIR, 'main.log');
const ELECTRON_EXE = path.join(ROOT_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const APP_ID = 'agy-orb-watcher';
const DEFAULT_PORT = 18775;

function logEvent(msg) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(LAUNCHER_LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch {
    // ignore log failure
  }
}

function readRuntime() {
  try {
    if (!fs.existsSync(RUNTIME_PATH)) return null;
    return JSON.parse(fs.readFileSync(RUNTIME_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function httpRequest(port, method, reqPath, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(body); } catch {}
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json });
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.end();
  });
}

async function probeInstance() {
  const runtime = readRuntime();
  const candidates = [];
  if (runtime && Number.isInteger(runtime.port)) candidates.push(runtime.port);
  if (!candidates.includes(DEFAULT_PORT)) candidates.push(DEFAULT_PORT);

  for (const port of candidates) {
    const res = await httpRequest(port, 'GET', '/api/health', 1200);
    if (res.ok && res.json && res.json.app === APP_ID) {
      return { running: true, port, health: res.json };
    }
  }
  if (runtime && fs.existsSync(RUNTIME_PATH)) {
    try {
      fs.unlinkSync(RUNTIME_PATH);
      logEvent(`Cleaned stale runtime.json (pid=${runtime.pid}, port=${runtime.port})`);
    } catch {
      // ignore
    }
  }
  return { running: false, port: DEFAULT_PORT, health: null };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await probeInstance();
    if (probe.running) return probe;
    await sleep(250);
  }
  return { running: false, port: DEFAULT_PORT, health: null };
}

async function waitForShutdown(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await httpRequest(port, 'GET', '/api/health', 700);
    if (!res.ok) return true;
    await sleep(200);
  }
  return false;
}

async function startWatcher() {
  if (!fs.existsSync(ELECTRON_EXE)) {
    logEvent(`Missing Electron binary: ${ELECTRON_EXE}`);
    console.error(`[agy-orb-watcher] 未找到 Electron 可执行文件: ${ELECTRON_EXE}`);
    process.exitCode = 1;
    return false;
  }
  const existing = await probeInstance();
  if (existing.running) {
    await httpRequest(existing.port, 'POST', '/api/show', 1500);
    logEvent(`Already running (pid=${existing.health.pid}, port=${existing.port}), showed panel`);
    console.log(`[agy-orb-watcher] 已在运行 (PID=${existing.health.pid}, Port=${existing.port})，已置顶显示。`);
    return true;
  }

  fs.mkdirSync(STATE_DIR, { recursive: true });
  const mainLogFd = fs.openSync(MAIN_LOG_PATH, 'a');
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  let child;
  try {
    child = spawn(ELECTRON_EXE, [ROOT_DIR], {
      cwd: ROOT_DIR,
      detached: true,
      windowsHide: false,
      env: childEnv,
      stdio: ['ignore', mainLogFd, mainLogFd],
    });
    child.unref();
  } finally {
    fs.closeSync(mainLogFd);
  }
  logEvent(`Spawned electron.exe (childPid=${child.pid})`);

  const ready = await waitForHealth(8000);
  if (!ready.running) {
    logEvent('Startup timeout waiting for /api/health');
    console.error('[agy-orb-watcher] 启动超时：8s 内未检测到 /api/health 就绪响应。');
    process.exitCode = 1;
    return false;
  }
  logEvent(`Ready (pid=${ready.health.pid}, port=${ready.port}, sessions=${ready.health.sessions ?? 0})`);
  console.log(
    `[agy-orb-watcher] 已启动 (PID=${ready.health.pid}, Port=${ready.port}, Sessions=${ready.health.sessions ?? 0})`
  );
  return true;
}

async function stopWatcher() {
  const existing = await probeInstance();
  if (!existing.running) {
    logEvent('Stop requested when not running');
    console.log('[agy-orb-watcher] 当前未检测到运行中的监视器实例。');
    return true;
  }
  await httpRequest(existing.port, 'POST', '/api/shutdown', 1500);
  const stopped = await waitForShutdown(existing.port, 5000);
  if (!stopped) {
    logEvent(`Stop timeout (port=${existing.port})`);
    console.error(`[agy-orb-watcher] 停止超时 (Port=${existing.port})。`);
    process.exitCode = 1;
    return false;
  }
  logEvent(`Stopped gracefully (pid=${existing.health.pid})`);
  console.log(`[agy-orb-watcher] 已优雅停止 (PID=${existing.health.pid})。`);
  return true;
}

function askChoice(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function runInteractive() {
  const existing = await probeInstance();
  if (!existing.running) {
    await startWatcher();
    return;
  }
  console.log(
    `\n检测到 Antigravity 悬浮监视球正在运行 (PID=${existing.health.pid}, Port=${existing.port}, 会话=${existing.health.sessions ?? 0}):`
  );
  console.log('  [1] 显示并置顶悬浮球（默认回车）');
  console.log('  [2] 停止当前监视器');
  console.log('  [3] 重启监视器');
  const choice = await askChoice('请选择操作 [1/2/3] (默认 1): ');
  if (choice === '' || choice === '1') {
    await httpRequest(existing.port, 'POST', '/api/show', 1500);
    console.log('[agy-orb-watcher] 已显示并置顶悬浮球。');
  } else if (choice === '2') {
    await stopWatcher();
  } else if (choice === '3') {
    const ok = await stopWatcher();
    if (ok) await startWatcher();
  } else {
    console.log('[agy-orb-watcher] 无效选项，未执行更改。');
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--status')) {
    const existing = await probeInstance();
    console.log(JSON.stringify(existing, null, 2));
    return;
  }
  if (args.has('--stop')) {
    await stopWatcher();
    return;
  }
  if (args.has('--restart')) {
    await stopWatcher();
    await startWatcher();
    return;
  }
  if (args.has('--interactive') && process.stdin.isTTY) {
    await runInteractive();
    return;
  }
  await startWatcher();
}

main().catch((err) => {
  console.error('[agy-orb-watcher] 启动器异常:', err?.stack || err?.message || String(err));
  process.exit(1);
});
