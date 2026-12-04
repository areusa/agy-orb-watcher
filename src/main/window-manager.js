import { BrowserWindow, screen } from "electron";
import fs from "fs";
import path from "path";
import {
  findTargetDisplay,
  clampOrbBounds,
  computePanelBounds,
  toRelativeAnchor,
  fromRelativeAnchor
} from "../core/display-layout.js";

const ORB_SIZE = { width: 80, height: 80 };
const ORB_HIT_RADIUS = 35;
const FX_HALF_EXTENT = 220;
const PANEL_WIDTH = 392;
const PANEL_HEIGHT = 540;

/**
 * Manages the frameless transparent always-on-top Orb, Panel, and permanently click-through FX windows
 * across mixed-DPI multi-monitor setups.
 */
export class WindowManager {
  constructor({ rootDir, configStore, preloadPath }) {
    this.rootDir = rootDir;
    this.configStore = configStore;
    this.preloadPath = preloadPath;

    this.orbWindow = null;
    this.panelWindow = null;
    this.fxWindow = null;
    this.updaterWindow = null;
    this.updaterLoaded = false;

    const saved = this.configStore.getWindowState();
    this.pinned = Boolean(saved.pinned);
    this.hoverSources = new Set();
    this.closeTimer = null;
    this.openTimer = null;
    this.dragTimer = null;
    this.hoverTimer = null;
    this.dragState = null;
    this.panelSide = "left";
    this.desiredPanelHeight = PANEL_HEIGHT;
    this.onFocusGain = null;
    this.panelPhase = "hidden";
    this.transitionId = 0;
    this.latestSnapshot = null;
    this.panelLoaded = false;
    this.fxLoaded = false;
    this.exitTimer = null;
    this.panelBounds = null;
    this.fxBounds = null;
    this.fxActive = false;
    this.orbIgnoresInput = false;
    this.panelIgnoresInput = true;
    this.hoveredSessionId = null;
  }

  createWindows() {
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const saved = this.configStore.getWindowState();
    const initOrb = fromRelativeAnchor(saved.anchor, displays, ORB_SIZE, primary);

    this.fxWindow = new BrowserWindow({
      x: initOrb.x - 180,
      y: initOrb.y - 180,
      width: FX_HALF_EXTENT * 2,
      height: FX_HALF_EXTENT * 2,
      transparent: true,
      frame: false,
      focusable: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    // FX overlay is permanently OS-level click-through and never intercepts mouse or touch events
    this.fxWindow.setIgnoreMouseEvents(true);
    this.fxWindow.setAlwaysOnTop(true, "screen-saver");
    this.fxWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.fxWindow.webContents.on("did-finish-load", () => {
      this.fxLoaded = true;
      this.#positionFxToOrb();
    });
    this.fxWindow.loadFile(path.join(this.rootDir, "src", "renderer", "fx", "fx.html"));

    this.orbWindow = new BrowserWindow({
      x: initOrb.x,
      y: initOrb.y,
      width: ORB_SIZE.width,
      height: ORB_SIZE.height,
      transparent: true,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    this.orbWindow.setAlwaysOnTop(true, "screen-saver");
    this.orbWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.orbWindow.once("ready-to-show", () => {
      if (this.orbWindow && !this.orbWindow.isDestroyed()) {
        this.orbWindow.showInactive();
        this.orbWindow.setAlwaysOnTop(true, "screen-saver");
        this.#enforceZOrder();
      }
    });
    this.orbWindow.webContents.on("did-fail-load", (_e, code, desc) => {
      console.error(`[orbWindow] did-fail-load (${code}): ${desc}`);
    });
    this.orbWindow.webContents.on("render-process-gone", (_e, details) => {
      console.error("[orbWindow] render-process-gone:", details?.reason);
    });
    this.orbWindow.loadFile(path.join(this.rootDir, "src", "renderer", "orb", "orb.html"));

    this.panelWindow = new BrowserWindow({
      x: initOrb.x - PANEL_WIDTH - 8,
      y: initOrb.y,
      width: PANEL_WIDTH,
      height: this.desiredPanelHeight,
      transparent: true,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    this.panelWindow.setAlwaysOnTop(true, "screen-saver");
    this.panelWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.panelWindow.loadFile(path.join(this.rootDir, "src", "renderer", "panel", "panel.html"));
    this.panelWindow.webContents.on("did-finish-load", () => {
      this.panelLoaded = true;
      if (this.panelPhase === "entering") this.preparePanel();
    });

    this.panelWindow.on("focus", () => {
      setImmediate(() => {
        if (this.orbWindow && !this.orbWindow.isDestroyed() && this.orbWindow.isVisible()) {
          this.orbWindow.moveTop();
        }
      });
    });

    this.panelWindow.on("blur", () => {
      if (!this.pinned && this.hoverSources.size === 0) {
        this.hidePanel();
      }
    });

    this.#scheduleHoverTick(32);
    this.orbWindow.once("closed", () => {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
      if (this.fxWindow && !this.fxWindow.isDestroyed()) this.fxWindow.destroy();
      if (this.updaterWindow && !this.updaterWindow.isDestroyed()) this.updaterWindow.destroy();
    });
    const onDisplayChange = () => this.#reclampAll();
    screen.on("display-metrics-changed", onDisplayChange);
    screen.on("display-added", onDisplayChange);
    screen.on("display-removed", onDisplayChange);

    if (this.pinned) {
      this.panelWindow.once("ready-to-show", () => this.showPanel(false));
    }
  }

  #scheduleHoverTick(delayMs) {
    clearTimeout(this.hoverTimer);
    this.hoverTimer = setTimeout(() => {
      const nextDelay = this.setHover();
      if (this.orbWindow && !this.orbWindow.isDestroyed()) {
        this.#scheduleHoverTick(nextDelay);
      }
    }, delayMs);
  }

  #enforceZOrder() {
    if (this.fxActive && this.fxWindow && !this.fxWindow.isDestroyed()) {
      this.fxWindow.setAlwaysOnTop(true, "screen-saver");
    }
    if (this.panelWindow && !this.panelWindow.isDestroyed() && this.panelWindow.isVisible()) {
      this.panelWindow.setAlwaysOnTop(true, "screen-saver");
      this.panelWindow.moveTop();
    }
    if (this.orbWindow && !this.orbWindow.isDestroyed()) {
      this.orbWindow.setAlwaysOnTop(true, "screen-saver");
      this.orbWindow.moveTop();
    }
  }

  getUiState() {
    return {
      pinned: this.pinned,
      open: this.isPanelVisible(),
      side: this.panelSide,
      panelPhase: this.panelPhase,
      transitionId: this.transitionId
    };
  }

  isPanelVisible() {
    return this.panelPhase === "entering" || this.panelPhase === "visible";
  }

  broadcastSnapshot(snapshot) {
    this.latestSnapshot = snapshot;
    if (this.orbWindow && !this.orbWindow.isDestroyed()) this.orbWindow.webContents.send("watcher:snapshot", snapshot);
    if (this.panelPhase === "visible" || this.panelPhase === "entering") {
      if (this.panelLoaded && this.panelWindow && !this.panelWindow.isDestroyed()) {
        this.panelWindow.webContents.send("watcher:snapshot", snapshot);
      }
    }
  }

  broadcastUiState() {
    const ui = this.getUiState();
    for (const win of [this.orbWindow, this.panelWindow]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send("watcher:ui-state", ui);
      }
    }
  }

  playSound(payload) {
    if (this.orbWindow && !this.orbWindow.isDestroyed()) {
      this.orbWindow.webContents.send("watcher:play-sfx", payload);
    }
  }

  setHoveredSession(sessionId) {
    const next = sessionId ? String(sessionId) : null;
    if (next === this.hoveredSessionId) return;
    this.hoveredSessionId = next;
    if (this.orbWindow && !this.orbWindow.isDestroyed()) {
      this.orbWindow.webContents.send("watcher:hover-session", next);
    }
  }

  setHover() {
    if (!this.orbWindow || this.orbWindow.isDestroyed()) return 120;
    if (this.dragState || this.dragFading) return 32;

    const cursor = screen.getCursorScreenPoint();
    const inside = (rect) =>
      Boolean(rect) &&
      cursor.x >= rect.x &&
      cursor.x < rect.x + rect.width &&
      cursor.y >= rect.y &&
      cursor.y < rect.y + rect.height;

    const orb = this.orbWindow.getBounds();
    const dist = Math.hypot(cursor.x - (orb.x + 40), cursor.y - (orb.y + 40));
    const overOrb = dist <= ORB_HIT_RADIUS;
    const orbIgnore = !overOrb;
    if (orbIgnore !== this.orbIgnoresInput) {
      this.orbWindow.setIgnoreMouseEvents(orbIgnore, { forward: true });
      this.orbIgnoresInput = orbIgnore;
    }

    const overPanel = this.panelPhase !== "hidden" && inside(this.panelTarget);
    const panelAcceptingInput =
      this.panelPhase === "visible" ||
      (this.panelPhase === "entering" && this.panelWindow && !this.panelWindow.isDestroyed() && this.panelWindow.isVisible());
    const ignorePanelInput = !panelAcceptingInput || overOrb || !overPanel;
    if (ignorePanelInput !== this.panelIgnoresInput && this.panelWindow && !this.panelWindow.isDestroyed()) {
      this.panelWindow.setIgnoreMouseEvents(ignorePanelInput, { forward: true });
      this.panelIgnoresInput = ignorePanelInput;
    }

    if (!overOrb && !overPanel) this.waitForOrbExit = false;
    const source = this.waitForOrbExit ? null : overOrb ? "orb" : overPanel ? "panel" : null;
    this.hoverSources.clear();
    if (source) this.hoverSources.add(source);

    if (!this.pinned) {
      if (source) {
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
        if (this.panelPhase === "exiting") this.showPanel(false);
        if (source === "orb" && this.panelPhase === "hidden" && !this.openTimer) {
          this.openTimer = setTimeout(() => {
            this.openTimer = null;
            if (!this.dragState && !this.dragFading && !this.waitForOrbExit) {
              const point = screen.getCursorScreenPoint();
              const bounds = this.orbWindow.getBounds();
              if (Math.hypot(point.x - (bounds.x + 40), point.y - (bounds.y + 40)) <= ORB_HIT_RADIUS) {
                this.showPanel(false);
              }
            }
          }, 200);
        }
      } else {
        clearTimeout(this.openTimer);
        this.openTimer = null;
        if (this.isPanelVisible() && !this.closeTimer) {
          this.closeTimer = setTimeout(() => {
            this.closeTimer = null;
            this.setHover();
            if (!this.dragState && !this.pinned && !this.hoverSources.size) this.hidePanel();
          }, 260);
        }
      }
    }

    return this.panelPhase !== "hidden" || dist <= 110 ? 32 : 120;
  }

  togglePin() {
    this.pinned = !this.pinned;
    this.configStore.saveWindowState({ pinned: this.pinned });
    if (this.pinned) {
      this.showPanel(true);
    } else if (this.hoverSources.size === 0) {
      this.hidePanel();
    } else {
      this.broadcastUiState();
    }
    return this.getUiState();
  }

  closePanel() {
    this.pinned = false;
    this.stealPanelFocus = false;
    this.waitForOrbExit = true;
    clearTimeout(this.openTimer);
    this.openTimer = null;
    this.hoverSources.clear();
    clearTimeout(this.closeTimer);
    this.configStore.saveWindowState({ pinned: false });
    this.setHoveredSession(null);
    this.hidePanel();
  }

  showPanel(stealFocus = false) {
    if (!this.panelWindow || this.panelWindow.isDestroyed() || !this.orbWindow) return;
    if (this.dragFading || this.dragState?.moved) return;
    if (this.panelPhase === "hidden") this.#positionPanelToOrb();
    this.stealPanelFocus = this.stealPanelFocus || stealFocus;
    if (this.panelPhase === "visible") {
      if (stealFocus) this.panelWindow.focus();
      this.stealPanelFocus = false;
      this.broadcastUiState();
      return;
    }
    if (this.panelPhase === "entering") {
      if (stealFocus && this.panelWindow.isVisible()) {
        this.panelWindow.focus();
        this.stealPanelFocus = false;
      }
      this.broadcastUiState();
      return;
    }
    clearTimeout(this.exitTimer);
    this.panelWindow.setIgnoreMouseEvents(true, { forward: true });
    this.panelIgnoresInput = true;
    this.panelPhase = "entering";
    this.transitionId += 1;
    this.preparePanel();
    this.#enforceZOrder();
    this.broadcastUiState();
  }

  preparePanel() {
    if (!this.panelLoaded || this.panelPhase !== "entering") return;
    this.panelWindow.webContents.send("watcher:panel-prepare", {
      transitionId: this.transitionId,
      snapshot: this.latestSnapshot,
      side: this.panelSide,
      origin: this.panelOrigin,
      layout: this.panelLayout,
      alreadyVisible: this.panelWindow.isVisible()
    });
  }

  panelReady(sender, transitionId) {
    if (sender !== this.panelWindow?.webContents || this.panelPhase !== "entering" || transitionId !== this.transitionId) return;
    if (!this.panelWindow.isVisible()) {
      if (this.stealPanelFocus) this.panelWindow.show();
      else this.panelWindow.showInactive();
    } else if (this.stealPanelFocus) {
      this.panelWindow.focus();
    }
    this.#enforceZOrder();
    this.stealPanelFocus = false;
    this.panelWindow.webContents.send("watcher:panel-start", { transitionId, side: this.panelSide, origin: this.panelOrigin });
  }

  panelFinished(sender, transitionId) {
    if (sender !== this.panelWindow?.webContents || transitionId !== this.transitionId) return;
    if (this.panelPhase === "exiting") {
      clearTimeout(this.exitTimer);
      this.panelPhase = "hidden";
      this.panelWindow.hide();
      this.hoverSources.delete("panel");
      if (this.dragFading) {
        this.dragFading = false;
        if (!this.dragState && this.pinned) this.showPanel(false);
      }
    } else if (this.panelPhase === "entering") {
      this.panelPhase = "visible";
      this.setHover();
    }
    this.broadcastUiState();
  }

  hidePanel(dragFade = false) {
    if (!this.panelWindow || this.panelWindow.isDestroyed() || this.panelPhase === "hidden" || (this.panelPhase === "exiting" && !dragFade)) return;
    this.setHoveredSession(null);
    clearTimeout(this.exitTimer);
    this.panelWindow.setIgnoreMouseEvents(true, { forward: true });
    this.panelIgnoresInput = true;

    this.panelPhase = "exiting";
    this.transitionId += 1;
    const transitionId = this.transitionId;
    this.stealPanelFocus = false;
    if (this.panelLoaded) {
      this.panelWindow.webContents.send("watcher:panel-exit", {
        dragFade,
        transitionId,
        side: this.panelSide,
        origin: this.panelOrigin
      });
    }
    this.exitTimer = setTimeout(() => this.panelFinished(this.panelWindow?.webContents, transitionId), dragFade ? 260 : 400);
    this.broadcastUiState();
  }

  resizePanel() {
    // Fixed window height prevents shrinkage when switching filter tabs
  }

  triggerFx(ev) {
    if (!this.fxWindow || this.fxWindow.isDestroyed() || !this.fxLoaded || this.dragState?.moved) return;
    this.#positionFxToOrb();
    if (!this.fxActive) {
      this.fxActive = true;
      this.fxWindow.setIgnoreMouseEvents(true);
      this.fxWindow.showInactive();
      this.#enforceZOrder();
    }
    this.fxWindow.webContents.send("watcher:fx-event", { type: "trigger", ...ev });
  }

  syncFx(segments) {
    if (!this.fxWindow || this.fxWindow.isDestroyed() || !this.fxLoaded || !this.fxActive) return;
    this.fxWindow.webContents.send("watcher:fx-event", { type: "sync", segments });
  }

  hideFx(clear = false) {
    if (!this.fxWindow || this.fxWindow.isDestroyed()) return;
    if (clear && this.fxLoaded) {
      this.fxWindow.webContents.send("watcher:fx-event", { type: "clear" });
    }
    this.fxActive = false;
    if (this.fxWindow.isVisible()) this.fxWindow.hide();
  }

  startDrag(serial) {
    if (!this.orbWindow || this.orbWindow.isDestroyed()) return;
    clearInterval(this.dragTimer);
    if (this.orbIgnoresInput) {
      this.orbWindow.setIgnoreMouseEvents(false);
      this.orbIgnoresInput = false;
    }
    const startCursor = screen.getCursorScreenPoint();
    const startBounds = this.orbWindow.getBounds();
    this.dragState = { serial, startCursor, startBounds, moved: false };

    const sampleDrag = () => {
      if (!this.dragState || !this.orbWindow || this.orbWindow.isDestroyed()) return;
      const cur = screen.getCursorScreenPoint();
      const dx = cur.x - this.dragState.startCursor.x;
      const dy = cur.y - this.dragState.startCursor.y;
      if (!this.dragState.moved && Math.hypot(dx, dy) > 6) {
        this.dragState.moved = true;
        this.setHoveredSession(null);
        clearTimeout(this.openTimer);
        clearTimeout(this.closeTimer);
        this.openTimer = this.closeTimer = null;
        this.hoverSources.clear();
        this.hideFx(true);
        this.dragFading = this.panelPhase !== "hidden";
        if (this.dragFading) this.hidePanel(true);
      }
      if (this.dragState.moved) {
        const nextBounds = {
          x: Math.round(this.dragState.startBounds.x + dx),
          y: Math.round(this.dragState.startBounds.y + dy),
          width: ORB_SIZE.width,
          height: ORB_SIZE.height
        };
        this.orbWindow.setBounds(nextBounds);
      }
    };
    this.dragSample = sampleDrag;
    this.dragTimer = setInterval(sampleDrag, 16);
  }

  endDrag(serial, cancelled = true) {
    if (!this.dragState || this.dragState.serial !== serial) return { ignored: true };
    this.dragSample?.();
    clearInterval(this.dragTimer);
    this.dragTimer = null;
    this.dragSample = null;
    const wasMoved = Boolean(this.dragState?.moved);
    this.dragState = null;

    if (wasMoved && this.orbWindow && !this.orbWindow.isDestroyed()) {
      const b = this.orbWindow.getBounds();
      const center = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      const displays = screen.getAllDisplays();
      const targetDisplay = findTargetDisplay(center, displays);
      const clamped = clampOrbBounds(
        { x: b.x, y: b.y, width: ORB_SIZE.width, height: ORB_SIZE.height },
        targetDisplay.workArea
      );
      this.orbWindow.setBounds(clamped);
      this.configStore.saveWindowState({ anchor: toRelativeAnchor(clamped, targetDisplay) });
      this.#positionFxToOrb(clamped);
      if (this.pinned && !this.dragFading) this.showPanel(false);
      else this.setHover();
    }

    const state = !cancelled && !wasMoved ? this.togglePin() : null;
    return { wasMoved, state, serial };
  }

  resetOrbToPrimaryBottomRight() {
    if (!this.orbWindow || this.orbWindow.isDestroyed()) return;
    const primary = screen.getPrimaryDisplay();
    const wa = primary.workArea;
    const clamped = clampOrbBounds(
      {
        x: wa.x + wa.width - ORB_SIZE.width - 22,
        y: wa.y + wa.height - ORB_SIZE.height - 22,
        width: ORB_SIZE.width,
        height: ORB_SIZE.height
      },
      wa
    );
    this.orbWindow.setBounds(clamped);
    this.orbWindow.showInactive();
    this.configStore.saveWindowState({ anchor: toRelativeAnchor(clamped, primary) });
    this.#positionFxToOrb(clamped);
    if (this.isPanelVisible()) this.#positionPanelToOrb();
  }

  #positionFxToOrb(orbBounds = this.orbWindow?.getBounds()) {
    if (!this.orbWindow || !this.fxWindow || this.fxWindow.isDestroyed() || !orbBounds) return;
    const orbCenter = {
      x: orbBounds.x + orbBounds.width / 2,
      y: orbBounds.y + orbBounds.height / 2
    };
    const displays = screen.getAllDisplays();
    const display = findTargetDisplay(orbCenter, displays);
    const wa = display.workArea;

    // Strictly clamp FX overlay inside the active display's workArea to avoid mixed-DPI seam artifacts
    const left = Math.round(Math.max(wa.x, orbCenter.x - FX_HALF_EXTENT));
    const top = Math.round(Math.max(wa.y, orbCenter.y - FX_HALF_EXTENT));
    const right = Math.round(Math.min(wa.x + wa.width, orbCenter.x + FX_HALF_EXTENT));
    const bottom = Math.round(Math.min(wa.y + wa.height, orbCenter.y + FX_HALF_EXTENT));
    const nextBounds = {
      x: left,
      y: top,
      width: Math.max(80, right - left),
      height: Math.max(80, bottom - top)
    };

    if (!this.fxBounds || Object.keys(nextBounds).some((k) => nextBounds[k] !== this.fxBounds[k])) {
      this.fxWindow.setBounds(nextBounds);
      this.fxBounds = nextBounds;
    }
    if (this.fxLoaded) {
      this.fxWindow.webContents.send("watcher:fx-layout", {
        cx: orbCenter.x - nextBounds.x,
        cy: orbCenter.y - nextBounds.y,
        width: nextBounds.width,
        height: nextBounds.height
      });
    }
  }

  #positionPanelToOrb(orbBounds = this.orbWindow?.getBounds()) {
    if (!this.orbWindow || !this.panelWindow) return;
    const orbCenter = {
      x: orbBounds.x + orbBounds.width / 2,
      y: orbBounds.y + orbBounds.height / 2
    };
    const displays = screen.getAllDisplays();
    const display = findTargetDisplay(orbCenter, displays);
    const wa = display.workArea;
    const panelBounds = computePanelBounds(
      { x: orbBounds.x, y: orbBounds.y, width: ORB_SIZE.width, height: ORB_SIZE.height },
      { width: PANEL_WIDTH, height: this.desiredPanelHeight },
      wa
    );
    this.panelSide = panelBounds.side;
    this.panelOrigin = (orbCenter.x - panelBounds.x - 4) + "px " + (orbCenter.y - panelBounds.y - 4) + "px";

    // Clamp expanded window bounds strictly inside workArea so mixed-DPI seam crossings never occur
    const x = Math.max(wa.x, Math.min(orbBounds.x, panelBounds.x - 32));
    const y = Math.max(wa.y, Math.min(orbBounds.y, panelBounds.y - 32));
    const right = Math.min(wa.x + wa.width, Math.max(orbBounds.x + orbBounds.width, panelBounds.x + panelBounds.width + 32));
    const bottom = Math.min(wa.y + wa.height, Math.max(orbBounds.y + orbBounds.height, panelBounds.y + panelBounds.height + 32));
    this.panelTarget = panelBounds;
    const nextBounds = {
      x,
      y,
      width: Math.max(panelBounds.width, right - x),
      height: Math.max(panelBounds.height, bottom - y)
    };
    const current = this.panelWindow.getBounds();
    if (Object.keys(nextBounds).some((key) => current[key] !== nextBounds[key])) {
      this.panelWindow.setBounds(nextBounds);
    }
    const actual = this.panelWindow.getContentBounds();
    this.panelLayout = { x: panelBounds.x - actual.x, y: panelBounds.y - actual.y, width: panelBounds.width, height: panelBounds.height };
    const key = JSON.stringify(this.panelLayout);
    if (key !== this.layoutKey && this.panelLoaded) {
      this.panelWindow.webContents.send("watcher:panel-layout", this.panelLayout);
      this.layoutKey = key;
    }
    this.panelBounds = nextBounds;
  }

  getOrbDiagnostics() {
    if (!this.orbWindow || this.orbWindow.isDestroyed()) {
      return { visible: false, bounds: null };
    }
    return {
      visible: this.orbWindow.isVisible(),
      bounds: this.orbWindow.getBounds()
    };
  }

  openUpdaterWindow(initialState = null) {
    if (this.updaterWindow && !this.updaterWindow.isDestroyed()) {
      this.updaterWindow.show();
      this.updaterWindow.focus();
      if (initialState && this.updaterLoaded) {
        this.updaterWindow.webContents.send("updater:state", initialState);
      }
      return this.updaterWindow;
    }

    const orbBounds = this.orbWindow && !this.orbWindow.isDestroyed() ? this.orbWindow.getBounds() : null;
    const center = orbBounds ? { x: orbBounds.x + orbBounds.width / 2, y: orbBounds.y + orbBounds.height / 2 } : null;
    const displays = screen.getAllDisplays();
    const display = center ? findTargetDisplay(center, displays) : screen.getPrimaryDisplay();
    const wa = display.workArea;
    const width = 380;
    const height = 330;
    const x = Math.round(wa.x + (wa.width - width) / 2);
    const y = Math.round(wa.y + (wa.height - height) / 2);

    this.updaterLoaded = false;
    this.updaterWindow = new BrowserWindow({
      x,
      y,
      width,
      height,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: false,
      alwaysOnTop: true,
      show: false,
      backgroundColor: "#141414",
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    this.updaterWindow.once("ready-to-show", () => {
      if (this.updaterWindow && !this.updaterWindow.isDestroyed()) {
        this.updaterWindow.show();
        this.updaterWindow.focus();
      }
    });
    this.updaterWindow.webContents.on("did-finish-load", () => {
      this.updaterLoaded = true;
      if (initialState && this.updaterWindow && !this.updaterWindow.isDestroyed()) {
        this.updaterWindow.webContents.send("updater:state", initialState);
      }
    });
    this.updaterWindow.once("closed", () => {
      this.updaterWindow = null;
      this.updaterLoaded = false;
    });
    this.updaterWindow.loadFile(path.join(this.rootDir, "src", "renderer", "updater", "updater.html"));
    return this.updaterWindow;
  }

  sendUpdaterState(state) {
    if (this.updaterLoaded && this.updaterWindow && !this.updaterWindow.isDestroyed()) {
      this.updaterWindow.webContents.send("updater:state", state);
    }
  }

  closeUpdaterWindow() {
    if (this.updaterWindow && !this.updaterWindow.isDestroyed()) {
      this.updaterWindow.close();
    }
  }

  async captureOrbPng(outPath) {
    if (!this.orbWindow || this.orbWindow.isDestroyed()) return null;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const img = await this.orbWindow.webContents.capturePage();
    const buf = img.toPNG();
    fs.writeFileSync(outPath, buf);
    return buf.length;
  }

  #reclampAll() {
    if (!this.orbWindow || this.orbWindow.isDestroyed()) return;
    const b = this.orbWindow.getBounds();
    const displays = screen.getAllDisplays();
    const display = findTargetDisplay({ x: b.x + b.width / 2, y: b.y + b.height / 2 }, displays);
    const clamped = clampOrbBounds(
      { x: b.x, y: b.y, width: ORB_SIZE.width, height: ORB_SIZE.height },
      display.workArea
    );
    this.orbWindow.setBounds(clamped);
    this.#positionFxToOrb(clamped);
    if (this.isPanelVisible()) this.#positionPanelToOrb();
  }
}
