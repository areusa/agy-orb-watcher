(function initFxOverlay() {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const DURATION_MS = 1300;
  const TRACK_TRANSITION_MS = 220;
  const RING_RADIUS = 32.5;
  const RING_STROKE = 4.6;

  const TIER_SPEC = Object.freeze({
    short: { length: 38, alpha: 0.88, coreAlpha: 0.64, coreRatio: 0.64 },
    long: { length: 168, alpha: 0.96, coreAlpha: 0.72, coreRatio: 0.62 }
  });

  const svg = document.getElementById("fx-svg");
  const defs = svg.querySelector("defs");
  const maskBg = document.getElementById("fx-mask-bg");
  const maskHole = document.getElementById("fx-mask-hole");
  const beamsGroup = document.getElementById("fx-beams");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

  const beams = new Map();
  let layout = { cx: 220, cy: 220, width: 440, height: 440 };
  let frameId = 0;

  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

  function hslToRgbStr(hDeg, s, l) {
    const h = ((hDeg % 360) + 360) % 360 / 360;
    let r;
    let g;
    let b;
    if (s <= 0) {
      r = g = b = l;
    } else {
      const hue2rgb = (p, q, t) => {
        let tt = t;
        if (tt < 0) tt += 1;
        if (tt > 1) tt -= 1;
        if (tt < 1 / 6) return p + (q - p) * 6 * tt;
        if (tt < 1 / 2) return q;
        if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
        return p;
      };
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      r = hue2rgb(p, q, h + 1 / 3);
      g = hue2rgb(p, q, h);
      b = hue2rgb(p, q, h - 1 / 3);
    }
    return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
  }

  function lerpAngle(fromDeg, toDeg, t) {
    const delta = ((toDeg - fromDeg + 540) % 360) - 180;
    return (fromDeg + delta * t + 360) % 360;
  }

  function deriveGlowPalette(hex) {
    const raw = String(hex || "").trim();
    let m = /^#([0-9a-f]{6})$/i.exec(raw);
    let r8;
    let g8;
    let b8;
    if (m) {
      const n = parseInt(m[1], 16);
      r8 = (n >> 16) & 255;
      g8 = (n >> 8) & 255;
      b8 = n & 255;
    } else {
      m = /^#([0-9a-f]{3})$/i.exec(raw);
      if (!m) return { base: hex, midHot: hex, hot: hex };
      r8 = parseInt(m[1][0] + m[1][0], 16);
      g8 = parseInt(m[1][1] + m[1][1], 16);
      b8 = parseInt(m[1][2] + m[1][2], 16);
    }
    const r = r8 / 255;
    const g = g8 / 255;
    const b = b8 / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0;
    let s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
      else if (max === g) h = ((b - r) / d + 2) * 60;
      else h = ((r - g) / d + 4) * 60;
    }
    if (s < 0.08) {
      return {
        base: hex,
        midHot: hslToRgbStr(h, s, Math.min(0.92, l + 0.24)),
        hot: hslToRgbStr(h, s, Math.min(0.98, l + 0.42))
      };
    }
    let targetHue;
    if (h >= 315 || h < 75) targetHue = 54;
    else if (h >= 200 && h < 315) targetHue = 188;
    else if (h >= 75 && h < 135) targetHue = 68;
    else targetHue = 185;

    return {
      base: hex,
      midHot: hslToRgbStr(
        lerpAngle(h, targetHue, 0.4),
        Math.min(1, s + 0.28),
        Math.min(0.76, Math.max(l + 0.14, 0.66))
      ),
      hot: hslToRgbStr(
        lerpAngle(h, targetHue, 0.78),
        Math.min(1, s + 0.35),
        Math.min(0.84, Math.max(l + 0.24, 0.76))
      )
    };
  }

  function setAttr(node, key, val) {
    const s = String(val);
    if (node.getAttribute(key) !== s) node.setAttribute(key, s);
  }

  function applyLayout(next) {
    if (!next) return;
    layout = {
      cx: Number(next.cx ?? 220),
      cy: Number(next.cy ?? 220),
      width: Number(next.width ?? 440),
      height: Number(next.height ?? 440)
    };
    setAttr(svg, "viewBox", `0 0 ${layout.width} ${layout.height}`);
    setAttr(maskBg, "width", layout.width);
    setAttr(maskBg, "height", layout.height);
    setAttr(maskHole, "cx", layout.cx);
    setAttr(maskHole, "cy", layout.cy);
  }

  function computeBeamFade(ageMs) {
    if (reducedMotion.matches) {
      return ageMs < 260 ? 0.55 * (1 - ageMs / 260) : 0;
    }
    if (ageMs < 0 || ageMs >= DURATION_MS) return 0;
    if (ageMs <= 70) {
      return easeOutCubic(ageMs / 70);
    }
    const decay = (ageMs - 70) / (DURATION_MS - 70);
    return Math.pow(Math.max(0, 1 - decay), 1.5);
  }

  function sampleSegmentTrack(beam, now) {
    const t = reducedMotion.matches ? 1 : Math.min(1, (now - beam.trackStart) / TRACK_TRANSITION_MS);
    const k = easeOutCubic(t);
    beam.center = beam.fromCenter + (beam.toCenter - beam.fromCenter) * k;
    beam.span = beam.fromSpan + (beam.toSpan - beam.fromSpan) * k;
  }

  function createBeamNodes(id) {
    const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, "_");
    const gradId = `fx-grad-${safeId}`;
    const coreGradId = `fx-core-grad-${safeId}`;

    const grad = document.createElementNS(SVG_NS, "radialGradient");
    setAttr(grad, "id", gradId);
    setAttr(grad, "gradientUnits", "userSpaceOnUse");
    setAttr(grad, "cx", "0");
    setAttr(grad, "cy", "0");
    const stop0 = document.createElementNS(SVG_NS, "stop");
    const stopMid = document.createElementNS(SVG_NS, "stop");
    const stopTail = document.createElementNS(SVG_NS, "stop");
    const stop1 = document.createElementNS(SVG_NS, "stop");
    setAttr(stop1, "offset", "100%");
    grad.append(stop0, stopMid, stopTail, stop1);
    defs.append(grad);

    const coreGrad = document.createElementNS(SVG_NS, "radialGradient");
    setAttr(coreGrad, "id", coreGradId);
    setAttr(coreGrad, "gradientUnits", "userSpaceOnUse");
    setAttr(coreGrad, "cx", "0");
    setAttr(coreGrad, "cy", "0");
    const cStop0 = document.createElementNS(SVG_NS, "stop");
    const cStopMid = document.createElementNS(SVG_NS, "stop");
    const cStop1 = document.createElementNS(SVG_NS, "stop");
    setAttr(cStop1, "offset", "100%");
    coreGrad.append(cStop0, cStopMid, cStop1);
    defs.append(coreGrad);

    const group = document.createElementNS(SVG_NS, "g");
    setAttr(group, "class", "fx-beam");
    setAttr(group, "data-session-id", id);

    const rect = document.createElementNS(SVG_NS, "rect");
    setAttr(rect, "fill", `url(#${gradId})`);
    setAttr(rect, "filter", "url(#fx-beam-soft)");

    const coreRect = document.createElementNS(SVG_NS, "rect");
    setAttr(coreRect, "class", "fx-beam-core");
    setAttr(coreRect, "fill", `url(#${coreGradId})`);
    setAttr(coreRect, "filter", "url(#fx-beam-core)");

    group.append(rect, coreRect);
    beamsGroup.append(group);

    return {
      group,
      rect,
      coreRect,
      grad,
      stop0,
      stopMid,
      stopTail,
      stop1,
      coreGrad,
      cStop0,
      cStopMid,
      cStop1
    };
  }

  function removeBeam(id, beam) {
    beam.nodes.group.remove();
    beam.nodes.grad.remove();
    beam.nodes.coreGrad.remove();
    beams.delete(id);
  }

  function wake() {
    if (!frameId) frameId = requestAnimationFrame(tick);
  }

  function handleTrigger(ev) {
    const id = String(ev.id || "");
    if (!id) return;
    const now = performance.now();
    const existing = beams.get(id);
    const tier = ev.tier === "short" ? "short" : "long";
    const center = Number(ev.center ?? -90);
    const span = Number(ev.span ?? 60);

    if (existing) {
      sampleSegmentTrack(existing, now);
      existing.startTime = now;
      existing.tier = tier;
      existing.color = ev.color || existing.color || "#9c8fff";
      existing.fromCenter = center;
      existing.toCenter = center;
      existing.center = center;
      existing.fromSpan = span;
      existing.toSpan = span;
      existing.span = span;
      existing.trackStart = now;
    } else {
      const nodes = createBeamNodes(id);
      beams.set(id, {
        id,
        startTime: now,
        tier,
        color: ev.color || "#9c8fff",
        fromCenter: center,
        toCenter: center,
        center,
        fromSpan: span,
        toSpan: span,
        span,
        trackStart: now,
        nodes
      });
    }
    wake();
  }

  function handleSync(segments) {
    if (!Array.isArray(segments)) return;
    const now = performance.now();
    const byId = new Map(segments.map((s) => [String(s.id), s]));

    for (const [id, beam] of beams) {
      sampleSegmentTrack(beam, now);
      const next = byId.get(id);
      if (next) {
        const nextCenter = Number(next.center) + 360 * Math.round((beam.center - Number(next.center)) / 360);
        const nextSpan = Number(next.span);
        if (Math.abs(beam.toCenter - nextCenter) > 0.01 || Math.abs(beam.toSpan - nextSpan) > 0.01) {
          beam.fromCenter = beam.center;
          beam.fromSpan = beam.span;
          beam.toCenter = nextCenter;
          beam.toSpan = nextSpan;
          beam.trackStart = now;
        }
        if (next.color) beam.color = next.color;
      } else if (beam.toSpan > 0) {
        beam.fromCenter = beam.center;
        beam.fromSpan = beam.span;
        beam.toCenter = beam.center;
        beam.toSpan = 0;
        beam.trackStart = now;
      }
    }
    if (beams.size > 0) wake();
  }

  function tick(now) {
    frameId = 0;
    const outerRadius = RING_RADIUS;

    for (const [id, beam] of beams) {
      const age = now - beam.startTime;
      const fade = computeBeamFade(age);
      if (fade <= 0.001 && age >= 10) {
        removeBeam(id, beam);
        continue;
      }

      sampleSegmentTrack(beam, now);
      const spec = TIER_SPEC[beam.tier] || TIER_SPEC.long;
      const alpha = Math.min(1, spec.alpha * fade);
      const coreAlpha = Math.min(1, spec.coreAlpha * fade);
      const glow = deriveGlowPalette(beam.color);
      const {
        group,
        rect,
        coreRect,
        grad,
        stop0,
        stopMid,
        stopTail,
        stop1,
        coreGrad,
        cStop0,
        cStopMid,
        cStop1
      } = beam.nodes;

      setAttr(group, "data-tier", beam.tier);
      beam.mode = "beam";

      const clampedSpan = Math.max(0, Math.min(360, beam.span));
      if (clampedSpan <= 0.05) {
        setAttr(rect, "display", "none");
        setAttr(coreRect, "display", "none");
        continue;
      }

      // Unified directional parallel rectangle; cap half-angle at 90° (tangent diameter) when arc > 180°
      const halfRad = Math.min(Math.PI / 2, (clampedSpan * Math.PI) / 360);
      const fullWidth = 2 * outerRadius * Math.sin(halfRad) + RING_STROKE;
      const startX = outerRadius * Math.cos(halfRad);
      const rOuter = outerRadius + spec.length;
      const beamWidth = rOuter - startX;
      const rCoreOuter = outerRadius + spec.length * spec.coreRatio;
      const coreWidth = rCoreOuter - startX;

      setAttr(group, "transform", `translate(${layout.cx}, ${layout.cy}) rotate(${beam.center.toFixed(3)})`);
      setAttr(rect, "display", "");
      setAttr(rect, "x", startX.toFixed(2));
      setAttr(rect, "y", (-fullWidth / 2).toFixed(2));
      setAttr(rect, "width", beamWidth.toFixed(2));
      setAttr(rect, "height", fullWidth.toFixed(2));

      setAttr(coreRect, "display", "");
      setAttr(coreRect, "x", startX.toFixed(2));
      setAttr(coreRect, "y", (-fullWidth / 2).toFixed(2));
      setAttr(coreRect, "width", coreWidth.toFixed(2));
      setAttr(coreRect, "height", fullWidth.toFixed(2));

      const inner = outerRadius / rOuter;
      const mid = inner + 0.42 * (1 - inner);
      const tail = inner + 0.74 * (1 - inner);
      setAttr(grad, "r", rOuter.toFixed(2));
      setAttr(stop0, "offset", `${(inner * 100).toFixed(2)}%`);
      setAttr(stop0, "stop-color", glow.midHot);
      setAttr(stop0, "stop-opacity", alpha.toFixed(3));
      setAttr(stopMid, "offset", `${(mid * 100).toFixed(2)}%`);
      setAttr(stopMid, "stop-color", beam.color);
      setAttr(stopMid, "stop-opacity", (alpha * 0.72).toFixed(3));
      setAttr(stopTail, "offset", `${(tail * 100).toFixed(2)}%`);
      setAttr(stopTail, "stop-color", beam.color);
      setAttr(stopTail, "stop-opacity", (alpha * 0.28).toFixed(3));
      setAttr(stop1, "stop-color", beam.color);
      setAttr(stop1, "stop-opacity", "0");

      const cInner = outerRadius / rCoreOuter;
      const cMid = cInner + 0.48 * (1 - cInner);
      setAttr(coreGrad, "r", rCoreOuter.toFixed(2));
      setAttr(cStop0, "offset", `${(cInner * 100).toFixed(2)}%`);
      setAttr(cStop0, "stop-color", glow.hot);
      setAttr(cStop0, "stop-opacity", coreAlpha.toFixed(3));
      setAttr(cStopMid, "offset", `${(cMid * 100).toFixed(2)}%`);
      setAttr(cStopMid, "stop-color", glow.midHot);
      setAttr(cStopMid, "stop-opacity", (coreAlpha * 0.52).toFixed(3));
      setAttr(cStop1, "stop-color", beam.color);
      setAttr(cStop1, "stop-opacity", "0");
    }

    if (beams.size > 0) {
      wake();
    } else {
      window.watcherApi?.fxIdle?.();
    }
  }

  window.watcherApi?.onFxLayout?.(applyLayout);
  window.watcherApi?.onFxEvent?.((ev) => {
    if (!ev) return;
    if (ev.type === "trigger") handleTrigger(ev);
    else if (ev.type === "sync") handleSync(ev.segments);
    else if (ev.type === "clear") {
      for (const [id, beam] of beams) removeBeam(id, beam);
      window.watcherApi?.fxIdle?.();
    }
  });

  // Standalone preview mode for Playwright visual & regression testing (?preview=1)
  if (!window.watcherApi) {
    applyLayout({ cx: 220, cy: 220, width: 440, height: 440 });
    window.__fxTestApi = {
      trigger: handleTrigger,
      sync: handleSync,
      getActiveCount: () => beams.size,
      getBeamMetrics: (id) => {
        const b = beams.get(id);
        if (!b) return null;
        return {
          tier: b.tier,
          mode: b.mode || null,
          startTime: b.startTime,
          center: b.center,
          span: b.span,
          rectWidth: Number(b.nodes.rect.getAttribute("width") || 0),
          rectHeight: Number(b.nodes.rect.getAttribute("height") || 0),
          gradTag: b.nodes.grad.tagName.toLowerCase(),
          transform: b.nodes.group.getAttribute("transform") || ""
        };
      }
    };
    handleTrigger({ id: "11111111", tier: "long", color: "#de5952", center: -135, span: 120.84 });
    handleTrigger({ id: "33333333", tier: "short", color: "#9c8fff", center: 20, span: 54.93 });
  }
})();
