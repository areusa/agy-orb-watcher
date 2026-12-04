import { Tray, Menu, nativeImage } from "electron";
import zlib from "zlib";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/**
 * Generate a crisp 32x32 RGBA PNG icon buffer in pure Node for Windows System Tray.
 */
function buildTrayPngBuffer() {
  const size = 32;
  const raw = Buffer.alloc(size * (1 + size * 4), 0);

  const cx = 15.5;
  const cy = 15.5;
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const r = Math.hypot(dx, dy);
      const px = rowStart + 1 + x * 4;

      if (r <= 14.2) {
        // Outer theme-purple ring (11.2..14.2)
        if (r >= 11.4) {
          raw[px] = 156;
          raw[px + 1] = 143;
          raw[px + 2] = 255;
          raw[px + 3] = 255;
        } else if (r >= 10.2) {
          raw[px] = 20;
          raw[px + 1] = 20;
          raw[px + 2] = 20;
          raw[px + 3] = 255;
        } else {
          // Dark orb interior + crisp center chevron silhouette
          const inMark =
            dy >= -5.5 &&
            dy <= 5.5 &&
            Math.abs(Math.abs(dx) - (dy + 5.5) * 0.45) <= 1.85 &&
            dy - Math.abs(dx) * 0.55 <= 2.2;
          if (inMark) {
            raw[px] = 237;
            raw[px + 1] = 237;
            raw[px + 2] = 237;
            raw[px + 3] = 255;
          } else {
            raw[px] = 20;
            raw[px + 1] = 20;
            raw[px + 2] = 20;
            raw[px + 3] = 255;
          }
        }
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

export class TrayManager {
  constructor({ onTogglePin, onToggleMute, onCheckUpdate, onResetOrb, onOpenDir, onQuit, appVersion = "1.0.0" }) {
    this.tray = null;
    this.onTogglePin = onTogglePin;
    this.onToggleMute = onToggleMute;
    this.onCheckUpdate = onCheckUpdate;
    this.onResetOrb = onResetOrb;
    this.onOpenDir = onOpenDir;
    this.onQuit = onQuit;
    this.appVersion = appVersion;
  }

  init(muted = false) {
    const icon = nativeImage.createFromBuffer(buildTrayPngBuffer());
    this.tray = new Tray(icon);
    this.tray.setToolTip(`Antigravity 会话监视球 v${this.appVersion}`);
    this.tray.on("click", () => this.onTogglePin?.());
    this.updateMenu(0, 0, muted, false);
  }

  updateMenu(runningCount = 0, unreadCount = 0, muted = false, checkingUpdate = false) {
    if (!this.tray) return;
    this.tray.setToolTip(`Antigravity 监视球 v${this.appVersion} · ${runningCount} 运行中 · ${unreadCount} 未读`);
    const menu = Menu.buildFromTemplate([
      { label: `展开 / 固定面板 (${runningCount} 运行 · ${unreadCount} 未读)`, click: () => this.onTogglePin?.() },
      { label: muted ? "提示音：已静音（点击开启）" : "提示音：已开启（点击静音）", click: () => this.onToggleMute?.() },
      { label: checkingUpdate ? "正在检查更新..." : `检查更新 (v${this.appVersion})`, enabled: !checkingUpdate, click: () => this.onCheckUpdate?.() },
      { label: "重置悬浮球到主屏右下角", click: () => this.onResetOrb?.() },
      { label: "打开配置与日志目录", click: () => this.onOpenDir?.() },
      { type: "separator" },
      { label: "退出监视器", click: () => this.onQuit?.() }
    ]);
    this.tray.setContextMenu(menu);
  }

  destroy() {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
