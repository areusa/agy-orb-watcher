/**
 * Pure multi-monitor & mixed-DPI geometry calculations (in Electron DIP screen coordinates).
 * Zero Electron imports so it can be unit-tested across arbitrary display layouts.
 */

function rectContainsPoint(rect, pt) {
  return (
    pt.x >= rect.x &&
    pt.x < rect.x + rect.width &&
    pt.y >= rect.y &&
    pt.y < rect.y + rect.height
  );
}

function clamp(val, min, max) {
  if (max < min) return min;
  return Math.max(min, Math.min(max, val));
}

/**
 * Find the display containing `point`, or the nearest display by center distance.
 */
export function findTargetDisplay(point, displays) {
  if (!Array.isArray(displays) || displays.length === 0) {
    return {
      id: 0,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1032 },
      scaleFactor: 1
    };
  }

  const exact = displays.find((d) => rectContainsPoint(d.bounds, point));
  if (exact) return exact;

  let best = displays[0];
  let bestDistSq = Infinity;
  for (const d of displays) {
    const cx = d.bounds.x + d.bounds.width / 2;
    const cy = d.bounds.y + d.bounds.height / 2;
    const dx = point.x - cx;
    const dy = point.y - cy;
    const distSq = dx * dx + dy * dy;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      best = d;
    }
  }
  return best;
}

/**
 * Keep the orb bounds strictly inside `workArea` while preserving exact width & height
 * (critical across mixed-DPI boundaries on Windows).
 */
export function clampOrbBounds(orbRect, workArea, margin = 8) {
  const width = Math.round(orbRect.width);
  const height = Math.round(orbRect.height);
  const minX = workArea.x + margin;
  const maxX = workArea.x + workArea.width - width - margin;
  const minY = workArea.y + margin;
  const maxY = workArea.y + workArea.height - height - margin;

  return {
    x: Math.round(clamp(orbRect.x, minX, maxX)),
    y: Math.round(clamp(orbRect.y, minY, maxY)),
    width,
    height
  };
}

/**
 * Compute adaptive panel bounds anchored to the orb within the same display's workArea.
 * Never overflows left, right, top, or bottom even on portrait or narrow displays.
 */
export function computePanelBounds(orbRect, desiredSize, workArea, gap = 8, margin = 12) {
  const width = Math.round(Math.min(desiredSize.width, Math.max(240, workArea.width - margin * 2)));
  const height = Math.round(Math.min(desiredSize.height, Math.max(220, workArea.height - margin * 2)));

  const orbCenterX = orbRect.x + orbRect.width / 2;
  const workCenterX = workArea.x + workArea.width / 2;

  const leftSpace = orbRect.x - gap - (workArea.x + margin);
  const rightSpace = workArea.x + workArea.width - margin - (orbRect.x + orbRect.width + gap);
  const preferLeft = orbCenterX > workCenterX;

  let side = preferLeft ? "left" : "right";
  let x;
  let origin;

  if (preferLeft && leftSpace >= width) {
    side = "left";
    x = orbRect.x - gap - width;
    origin = "right bottom";
  } else if (!preferLeft && rightSpace >= width) {
    side = "right";
    x = orbRect.x + orbRect.width + gap;
    origin = "left bottom";
  } else if (leftSpace >= width) {
    side = "left";
    x = orbRect.x - gap - width;
    origin = "right bottom";
  } else if (rightSpace >= width) {
    side = "right";
    x = orbRect.x + orbRect.width + gap;
    origin = "left bottom";
  } else {
    // Ultra-narrow screen fallback: place above or below orb, clamped horizontally
    x = clamp(orbCenterX - width / 2, workArea.x + margin, workArea.x + workArea.width - width - margin);
    const aboveSpace = orbRect.y - gap - (workArea.y + margin);
    const belowSpace = workArea.y + workArea.height - margin - (orbRect.y + orbRect.height + gap);
    if (aboveSpace >= height || aboveSpace >= belowSpace) {
      side = "top";
      const y = clamp(orbRect.y - gap - height, workArea.y + margin, workArea.y + workArea.height - height - margin);
      return { x: Math.round(x), y: Math.round(y), width, height, side, origin: "center bottom" };
    }
    side = "bottom";
    const y = clamp(orbRect.y + orbRect.height + gap, workArea.y + margin, workArea.y + workArea.height - height - margin);
    return { x: Math.round(x), y: Math.round(y), width, height, side, origin: "center top" };
  }

  x = clamp(x, workArea.x + margin, workArea.x + workArea.width - width - margin);
  const preferredY = orbRect.y + orbRect.height - height;
  const y = clamp(preferredY, workArea.y + margin, workArea.y + workArea.height - height - margin);

  return { x: Math.round(x), y: Math.round(y), width, height, side, origin };
}

/**
 * Serialize orb position relative to its current display workArea so it adapts cleanly
 * if display resolution or arrangement changes across restarts.
 */
export function toRelativeAnchor(orbRect, display) {
  const wa = display.workArea;
  const spanX = Math.max(1, wa.width - orbRect.width);
  const spanY = Math.max(1, wa.height - orbRect.height);
  return {
    displayId: display.id,
    relX: Number(clamp((orbRect.x - wa.x) / spanX, 0, 1).toFixed(4)),
    relY: Number(clamp((orbRect.y - wa.y) / spanY, 0, 1).toFixed(4))
  };
}

/**
 * Restore orb bounds from saved relative anchor against current available displays.
 */
export function fromRelativeAnchor(anchor, displays, orbSize = { width: 80, height: 80 }, primaryDisplay = null) {
  const list = Array.isArray(displays) ? displays : [];
  const fallback = primaryDisplay || list[0] || {
    id: 0,
    workArea: { x: 0, y: 0, width: 1920, height: 1032 }
  };

  if (!anchor || typeof anchor.relX !== "number" || typeof anchor.relY !== "number") {
    const wa = fallback.workArea;
    return clampOrbBounds(
      { x: wa.x + wa.width - orbSize.width - 22, y: wa.y + wa.height - orbSize.height - 22, ...orbSize },
      wa
    );
  }

  const target = list.find((d) => String(d.id) === String(anchor.displayId)) || fallback;
  const wa = target.workArea;
  const spanX = Math.max(0, wa.width - orbSize.width);
  const spanY = Math.max(0, wa.height - orbSize.height);
  return clampOrbBounds(
    {
      x: wa.x + spanX * clamp(anchor.relX, 0, 1),
      y: wa.y + spanY * clamp(anchor.relY, 0, 1),
      width: orbSize.width,
      height: orbSize.height
    },
    wa
  );
}
