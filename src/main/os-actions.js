import { clipboard, shell, Notification } from "electron";
import { execFile } from "child_process";

const lastNotifiedMs = new Map();

/**
 * Copy session identifier/title and bring Antigravity desktop window to the foreground on Windows.
 */
export function focusAntigravityAndCopy(session) {
  const label = `${session.shortId} ${session.title}`.trim();
  if (label) clipboard.writeText(label);

  if (process.platform !== "win32") return Promise.resolve({ ok: true, copied: label });

  const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@
$procs = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
if (-not $procs) {
  $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like "*Antigravity*" -and $_.MainWindowHandle -ne 0 }
}
$target = $procs | Select-Object -First 1
if ($target) {
  [WinFocus]::ShowWindowAsync($target.MainWindowHandle, 9) | Out-Null
  [WinFocus]::SetForegroundWindow($target.MainWindowHandle) | Out-Null
  Write-Output "FOCUSED"
} else {
  Write-Output "NOT_FOUND"
}
`;

  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      { windowsHide: true, timeout: 3000 },
      (_err, stdout) => {
        resolve({
          ok: true,
          copied: label,
          focusedWindow: /FOCUSED/.test(stdout || "")
        });
      }
    );
  });
}

export function openDirectory(dirPath) {
  if (!dirPath) return Promise.resolve(false);
  return shell.openPath(dirPath).then((err) => !err);
}

/**
 * Emit a rate-limited native OS notification for newly detected anomalies or waiting prompts.
 */
export function notifySessionAttention(session, options = {}) {
  if (!Notification.isSupported()) return;
  const now = Date.now();
  const prev = lastNotifiedMs.get(session.id) || 0;
  if (now - prev < 60000) return;
  lastNotifiedMs.set(session.id, now);

  const title = session.status === "alert" ? `会话异常：${session.title}` : `等待确认：${session.title}`;
  const body = session.note || session.goal || session.shortId;
  const n = new Notification({ title, body, silent: options.silent ?? false });
  n.on("click", () => {
    focusAntigravityAndCopy(session);
  });
  n.show();
}
