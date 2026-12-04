/**
 * Standalone preview adapter used ONLY when ?preview=1 is passed (e.g. Playwright UI tests).
 */
(function initPreviewAdapter() {
  if (window.watcherApi) return;
  const DEFAULT_PALETTE = {
    running: "#7368d4",
    runningRing: "#9c8fff",
    waiting: "#fec17c",
    alert: "#de5952",
    done: "#6d6d74",
    unread: "#7368d4"
  };

  const mockSessions = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      shortId: "11111111",
      title: "Shader Pipeline Task",
      status: "alert",
      statusLabel: "异常阻塞",
      statusIcon: "#mc-warning-line",
      unread: true,
      elapsedSec: 1819,
      goal: "验证本地渲染管线配置并完成构建核对",
      note: "工具连续报错 3 次（demo_mcp_tool）",
      logTail: "[23:40:15] demo_mcp_tool -> HTTP 18080 timeout"
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      shortId: "22222222",
      title: "Asset Effect Validation",
      status: "waiting",
      statusLabel: "待确认",
      statusIcon: "#mc-question-line",
      unread: true,
      elapsedSec: 342,
      goal: "按多尺度噪波参数验证粒子边缘表现",
      note: "ask_question：是否将当前噪波纹理参数切换为多尺度方案？",
      logTail: "[23:28:12] ask_question triggered"
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      shortId: "33333333",
      title: "Card UI Interaction",
      status: "running",
      statusLabel: "运行中",
      statusIcon: "#mc-loading-3-line",
      unread: false,
      elapsedSec: 735,
      goal: "修复悬停移出倾斜锁定与高光溢出问题",
      note: "当前阶段：正在执行自动化截图验收",
      logTail: "[23:30:42] update_focus: 正在执行自动化截图验收"
    }
  ];

  let snap = {
    sessions: mockSessions,
    palette: { ...DEFAULT_PALETTE },
    orbSummary: { mode: "alert", icon: "#mc-warning-line", unreadCount: 2 },
    ringGeometry: {
  "isFullCircle": false,
  "segments": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "index": 0,
      "status": "alert",
      "shape": "path",
      "d": "M 48.41 8.61 A 32.5 32.5 0 0 0 8.73 48.87",
      "startDeg": -75,
      "spanDeg": 120.84,
      "color": "#de5952",
      "opacity": 1
    },
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "index": 1,
      "status": "waiting",
      "shape": "path",
      "d": "M 11.75 56.07 A 32.5 32.5 0 0 0 56.38 68.07",
      "startDeg": -209.6412371134021,
      "spanDeg": 90.63,
      "color": "#fec17c",
      "opacity": 0.96
    },
    {
      "id": "33333333-3333-4333-8333-333333333333",
      "index": 2,
      "status": "running",
      "shape": "path",
      "d": "M 62.61 63.35 A 32.5 32.5 0 0 0 72.10 34.92",
      "startDeg": -314.07216494845363,
      "spanDeg": 54.93,
      "color": "#9c8fff",
      "opacity": 0.96
    }
  ],
  "glowArcs": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "shape": "path",
      "d": "M 33.60 2.37 A 25.5 25.5 0 0 0 2.47 33.96",
      "color": "#de5952",
      "opacity": 0.72
    },
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "shape": "path",
      "d": "M 4.84 39.61 A 25.5 25.5 0 0 0 39.85 49.02",
      "color": "#fec17c",
      "opacity": 0.58
    },
    {
      "id": "33333333-3333-4333-8333-333333333333",
      "shape": "path",
      "d": "M 44.74 45.32 A 25.5 25.5 0 0 0 52.19 23.01",
      "color": "#9c8fff",
      "opacity": 0.5
    }
  ]
}
  };

  let ui = { pinned: true, open: true, side: "left" };
  const listeners = [];
  const hoverListeners = new Set();

  window.watcherApi = {
    getInitialState: async () => ({ snapshot: snap, ui }),
    onSnapshot: (cb) => { listeners.push(cb); return () => {}; },
    onUiState: () => () => {},
    onHoverSession: (cb) => {
      hoverListeners.add(cb);
      return () => hoverListeners.delete(cb);
    },
    markRead: async (id) => {
      snap.sessions = snap.sessions.map((s) => (s.id === id ? { ...s, unread: false } : s));
      snap.orbSummary.unreadCount = snap.sessions.filter((s) => s.unread).length;
      listeners.forEach((fn) => fn(snap));
      return snap;
    },
    markAllRead: async () => {
      snap.sessions = snap.sessions.map((s) => ({ ...s, unread: false }));
      snap.orbSummary.unreadCount = 0;
      listeners.forEach((fn) => fn(snap));
      return snap;
    },
    dismissSession: async (id) => {
      snap.sessions = snap.sessions.filter((s) => s.id !== id);
      snap.orbSummary.unreadCount = snap.sessions.filter((s) => s.unread).length;
      listeners.forEach((fn) => fn(snap));
      return snap;
    },
    setPalette: async (patch) => {
      snap.palette = { ...snap.palette, ...patch };
      listeners.forEach((fn) => fn(snap));
      return snap;
    },
    resetPalette: async () => {
      snap.palette = { ...DEFAULT_PALETTE };
      listeners.forEach((fn) => fn(snap));
      return snap;
    },
    focusSession: async () => ({ ok: true }),
    openSessionDir: async () => true,
    setHover: () => {},
    hoverSession: (sessionId) => {
      const next = sessionId ? String(sessionId) : null;
      hoverListeners.forEach((fn) => fn(next));
    },
    togglePin: async () => ({ ...ui, pinned: !ui.pinned }),
    closePanel: () => {},
    dragStart: () => {},
    dragEnd: async (serial, cancelled) => ({ serial, wasMoved: false, state: cancelled ? null : await window.watcherApi.togglePin() }),
    resizePanel: () => {},
    resetOrbPosition: async () => {},
    fxTrigger: () => {},
    fxSync: () => {},
    fxIdle: () => {}
  };
})();
