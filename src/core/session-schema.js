/**
 * Canonical session DTO, orb state summary, and counter-clockwise segmented ring math.
 * Pure domain module with zero Electron or DOM dependencies.
 */

export const STATUS_META = Object.freeze({
  alert:   { label: "异常阻塞", icon: "#mc-warning-line",      weight: 2.2,  ringOpacity: 1.0,  innerAlpha: 0.72 },
  waiting: { label: "待确认",   icon: "#mc-question-line",     weight: 1.65, ringOpacity: 0.96, innerAlpha: 0.58 },
  running: { label: "运行中",   icon: "#mc-loading-3-line",    weight: 1.0,  ringOpacity: 0.96, innerAlpha: 0.50 },
  done:    { label: "已完成",   icon: "#mc-check-circle-line", weight: 1.0,  ringOpacity: 0.85, innerAlpha: 0.28 },
  idle:    { label: "空闲",     icon: "#mc-minus-circle-line", weight: 1.0,  ringOpacity: 0.65, innerAlpha: 0 }
});

export function statusColorFromPalette(status, palette) {
  if (status === "alert") return palette.alert;
  if (status === "waiting") return palette.waiting;
  if (status === "running") return palette.runningRing || palette.running;
  if (status === "done") return palette.done;
  return palette.done;
}

/**
 * Compute aggregate orb state from current session list.
 * Precedence: alert > waiting > running > idle.
 */
export function computeOrbSummary(sessions) {
  const unreadCount = sessions.filter((s) => s.unread).length;
  if (sessions.some((s) => s.status === "alert")) {
    return { mode: "alert", icon: "#mc-warning-line", unreadCount };
  }
  if (sessions.some((s) => s.status === "waiting")) {
    return { mode: "waiting", icon: "#mc-question-line", unreadCount };
  }
  if (sessions.some((s) => s.status === "running")) {
    return { mode: "running", icon: "#mc-loading-3-line", unreadCount };
  }
  return { mode: "idle", icon: "#mc-antigravity-logo", unreadCount };
}

function polarXY(cx, cy, r, deg) {
  const rad = (deg * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

export function buildCCWArcPath(cx, cy, r, startDeg, endDeg) {
  const span = startDeg - endDeg;
  if (span <= 0.1) return "";
  const [x0, y0] = polarXY(cx, cy, r, startDeg);
  const [x1, y1] = polarXY(cx, cy, r, endDeg);
  const largeArc = span > 180 ? 1 : 0;
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${largeArc} 0 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

/**
 * Compute outer ring segments & directional inner-glow arcs.
 * - Excludes `idle` sessions from the outer ring.
 * - All idle => empty segments/glow (outer ring hidden).
 * - Single non-idle task => full 360 circle (no badge) or single continuous 294 arc (with badge).
 * - Multi-task => fixed list order counter-clockwise from top; alert (2.2x) & waiting (1.65x) elongated.
 */
export function computeRingGeometry(sessions, hasBadge, palette) {
  const active = sessions.filter((s) => s.status !== "idle");
  const n = active.length;
  if (n === 0) {
    return { isFullCircle: false, segments: [], glowArcs: [] };
  }

  const trackStart = hasBadge ? -75 : -90;
  const trackEnd = hasBadge ? -369 : -450;
  const totalSweep = trackStart - trackEnd;

  if (n === 1) {
    const s = active[0];
    const meta = STATUS_META[s.status] || STATUS_META.idle;
    const color = statusColorFromPalette(s.status, palette);

    if (!hasBadge) {
      return {
        isFullCircle: true,
        segments: [{
          id: s.id,
          index: 0,
          status: s.status,
          shape: "circle",
          cx: 40,
          cy: 40,
          r: 32.5,
          startDeg: trackStart,
          spanDeg: 360,
          color,
          opacity: meta.ringOpacity
        }],
        glowArcs: meta.innerAlpha > 0 ? [{
          id: s.id,
          shape: "circle",
          cx: 27,
          cy: 27,
          r: 25.5,
          color,
          opacity: meta.innerAlpha
        }] : []
      };
    }

    return {
      isFullCircle: false,
      segments: [{
        id: s.id,
        index: 0,
        status: s.status,
        shape: "path",
        d: buildCCWArcPath(40, 40, 32.5, trackStart, trackEnd),
        startDeg: trackStart,
        spanDeg: totalSweep,
        color,
        opacity: meta.ringOpacity
      }],
      glowArcs: meta.innerAlpha > 0 ? [{
        id: s.id,
        shape: "path",
        d: buildCCWArcPath(27, 27, 25.5, trackStart, trackEnd),
        color,
        opacity: meta.innerAlpha
      }] : []
    };
  }

  const gapCount = hasBadge ? n - 1 : n;
  const maxGapTotal = totalSweep * 0.34;
  const gapDeg = gapCount > 0 ? Math.min(13.8, maxGapTotal / gapCount) : 0;
  const arcBudget = Math.max(12, totalSweep - gapDeg * gapCount);

  const weights = active.map((s) => (STATUS_META[s.status] || STATUS_META.idle).weight);
  const weightSum = weights.reduce((acc, w) => acc + w, 0) || 1;

  const segments = [];
  const glowArcs = [];
  let cursor = trackStart;

  for (let i = 0; i < n; i++) {
    const s = active[i];
    const meta = STATUS_META[s.status] || STATUS_META.idle;
    const color = statusColorFromPalette(s.status, palette);
    const span = (arcBudget * weights[i]) / weightSum;
    const a0 = cursor;
    const a1 = cursor - span;

    segments.push({
      id: s.id,
      index: i,
      status: s.status,
      shape: "path",
      d: buildCCWArcPath(40, 40, 32.5, a0, a1),
      startDeg: a0,
      spanDeg: Number(span.toFixed(2)),
      color,
      opacity: meta.ringOpacity
    });

    if (meta.innerAlpha > 0) {
      glowArcs.push({
        id: s.id,
        shape: "path",
        d: buildCCWArcPath(27, 27, 25.5, a0, a1),
        color,
        opacity: meta.innerAlpha
      });
    }

    cursor = a1 - gapDeg;
  }

  return { isFullCircle: false, segments, glowArcs };
}
