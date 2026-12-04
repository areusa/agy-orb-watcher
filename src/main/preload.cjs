const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("watcherApi", {
  onPanelLayout: (callback) => {
    const listener = (_event, layout) => callback(layout);
    ipcRenderer.on("watcher:panel-layout", listener);
    return () => ipcRenderer.removeListener("watcher:panel-layout", listener);
  },
  getInitialState: () => ipcRenderer.invoke("watcher:get-initial-state"),
  onSnapshot: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on("watcher:snapshot", handler);
    return () => ipcRenderer.removeListener("watcher:snapshot", handler);
  },
  onUiState: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on("watcher:ui-state", handler);
    return () => ipcRenderer.removeListener("watcher:ui-state", handler);
  },
  onPlaySfx: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("watcher:play-sfx", handler);
    return () => ipcRenderer.removeListener("watcher:play-sfx", handler);
  },
  onPanelPrepare: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on("watcher:panel-prepare", handler);
    return () => ipcRenderer.removeListener("watcher:panel-prepare", handler);
  },
  onPanelStart: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on("watcher:panel-start", handler);
    return () => ipcRenderer.removeListener("watcher:panel-start", handler);
  },
  onPanelExit: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on("watcher:panel-exit", handler);
    return () => ipcRenderer.removeListener("watcher:panel-exit", handler);
  },
  onFxLayout: (cb) => {
    const handler = (_event, layout) => cb(layout);
    ipcRenderer.on("watcher:fx-layout", handler);
    return () => ipcRenderer.removeListener("watcher:fx-layout", handler);
  },
  onFxEvent: (cb) => {
    const handler = (_event, ev) => cb(ev);
    ipcRenderer.on("watcher:fx-event", handler);
    return () => ipcRenderer.removeListener("watcher:fx-event", handler);
  },
  fxTrigger: (ev) => ipcRenderer.send("watcher:fx-trigger", ev),
  fxSync: (segments) => ipcRenderer.send("watcher:fx-sync", segments),
  fxIdle: () => ipcRenderer.send("watcher:fx-idle"),
  panelReady: (transitionId) => ipcRenderer.send("watcher:panel-ready", transitionId),
  panelFinished: (transitionId) => ipcRenderer.send("watcher:panel-finished", transitionId),
  markRead: (sessionId) => ipcRenderer.invoke("watcher:mark-read", sessionId),
  markAllRead: () => ipcRenderer.invoke("watcher:mark-all-read"),
  dismissSession: (sessionId) => ipcRenderer.invoke("watcher:dismiss-session", sessionId),
  setPalette: (patch) => ipcRenderer.invoke("watcher:set-palette", patch),
  resetPalette: () => ipcRenderer.invoke("watcher:reset-palette"),
  focusSession: (session) => ipcRenderer.invoke("watcher:focus-session", session),
  openSessionDir: (dirPath) => ipcRenderer.invoke("watcher:open-dir", dirPath),
  setHover: (source, active) => ipcRenderer.send("watcher:set-hover", { source, active }),
  hoverSession: (sessionId) => ipcRenderer.send("watcher:hover-session", sessionId || null),
  onHoverSession: (cb) => {
    const handler = (_event, sessionId) => cb(sessionId || null);
    ipcRenderer.on("watcher:hover-session", handler);
    return () => ipcRenderer.removeListener("watcher:hover-session", handler);
  },
  togglePin: () => ipcRenderer.invoke("watcher:toggle-pin"),
  closePanel: () => ipcRenderer.send("watcher:close-panel"),
  dragStart: serial => ipcRenderer.send("watcher:drag-start", serial),
  dragEnd: (serial, cancelled) => ipcRenderer.invoke("watcher:drag-end", serial, cancelled),
  resizePanel: (height) => ipcRenderer.send("watcher:resize-panel", height),
  resetOrbPosition: () => ipcRenderer.invoke("watcher:reset-orb")
});

contextBridge.exposeInMainWorld("updaterApi", {
  getState: () => ipcRenderer.invoke("updater:get-state"),
  onState: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on("updater:state", handler);
    return () => ipcRenderer.removeListener("updater:state", handler);
  },
  confirm: () => ipcRenderer.send("updater:confirm"),
  cancel: () => ipcRenderer.send("updater:cancel"),
  retry: () => ipcRenderer.send("updater:retry"),
  installLocalZip: () => ipcRenderer.send("updater:install-local-zip"),
  openExternal: (url) => ipcRenderer.send("updater:open-external", url),
  close: () => ipcRenderer.send("updater:close")
});
