(function () {
  const orb = document.getElementById("orb");
  const button = document.getElementById("orb-btn");
  const motion = document.getElementById("orb-motion");
  const clickLayer = document.getElementById("orb-click");
  const badge = document.getElementById("unread-badge");
  const badgeAnchor = document.getElementById("badge-anchor");
  const ring = document.getElementById("ring-segments");
  const glow = document.getElementById("inner-glow-layers");
  const icon = document.querySelector("#orb-icon-wrap use");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const records = new Map();
  const changing = new Set();
  let hoveredSessionId = null;
  let initial = true,
    revision = -1,
    frame = 0,
    lastTime = 0,
    pointer = null;
  let gesture = null,
    clickStart = -Infinity;
  let badgeWidth = 20;
  const pose = [0, 0, 0, 0, 0];
  const velocity = [0, 0, 0, 0, 0];
  let target = [0, 0, 0, 0, 0],
    inputTime = 0;
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  function attr(node, key, value) {
    value = String(value);
    if (node.getAttribute(key) !== value) node.setAttribute(key, value);
  }
  function path(cx, cy, radius, center, span) {
    if (span < 0.01) return "";
    const point = (a) => {
      const rad = (a * Math.PI) / 180;
      return [(cx + radius * Math.cos(rad)).toFixed(3), (cy + radius * Math.sin(rad)).toFixed(3)].join(" ");
    };
    const start = center + span / 2;
    if (span >= 359.999)
      return (
        "M " +
        point(start) +
        " A " +
        radius +
        " " +
        radius +
        " 0 1 0 " +
        point(start - 180) +
        " A " +
        radius +
        " " +
        radius +
        " 0 1 0 " +
        point(start - 360)
      );
    return (
      "M " +
      point(start) +
      " A " +
      radius +
      " " +
      radius +
      " 0 " +
      (span > 180 ? 1 : 0) +
      " 0 " +
      point(start - span)
    );
  }
  function node(parent, className) {
    const n = document.createElementNS("http://www.w3.org/2000/svg", "path");
    attr(n, "class", className);
    parent.append(n);
    return n;
  }
  function sample(r, now) {
    const t = reduced.matches ? 1 : Math.min(1, (now - r.start) / 220);
    const k = ease(t);
    r.center = r.fromCenter + (r.toCenter - r.fromCenter) * k;
    r.span = r.fromSpan + (r.toSpan - r.fromSpan) * k;
    return t < 1;
  }
  function pulse(r, now) {
    const age = now - r.flashStart;
    if (reduced.matches) return [0, age < 120 ? 0.35 : 0];
    if (age >= 320) return [0, 0];
    const times = [0, 90, 205, 320],
      offsets = [r.flashOffset, 2, -0.35, 0],
      alphas = [r.flashAlpha, 0.65, 0.2, 0];
    let i = age < 90 ? 0 : age < 205 ? 1 : 2;
    const k = ease(Math.max(0, (age - times[i]) / (times[i + 1] - times[i])));
    return [offsets[i] + (offsets[i + 1] - offsets[i]) * k, alphas[i] + (alphas[i + 1] - alphas[i]) * k];
  }
  function draw(r, now, dt) {
    const moving = sample(r, now);
    const [pulseOffset, pulseAlpha] = pulse(r, now);

    let hoverMoving = false;
    if (reduced.matches) {
      r.hoverVal = r.hoverTarget;
      r.hoverVel = 0;
    } else if (r.hoverVal !== r.hoverTarget || r.hoverVel !== 0) {
      for (let step = 0; step < 4; step++) {
        r.hoverVel += ((480 * (r.hoverTarget - r.hoverVal) - 28 * r.hoverVel) * dt) / 4;
        r.hoverVal += (r.hoverVel * dt) / 4;
      }
      if (Math.abs(r.hoverVal - r.hoverTarget) < 0.001 && Math.abs(r.hoverVel) < 0.005) {
        r.hoverVal = r.hoverTarget;
        r.hoverVel = 0;
      } else {
        hoverMoving = true;
      }
    }

    const h = Math.max(-0.18, r.hoverVal);
    const hPos = Math.max(0, h);
    const radius = 32.5 + pulseOffset + h * 2.35;
    const d = path(40, 40, radius, r.center, r.span);
    const outerOpacity = Math.min(1, r.baseOpacity + hPos * (1 - r.baseOpacity));
    const innerOpacity = Math.min(0.95, r.baseInnerOpacity + hPos * 0.34);

    attr(r.outer, "d", d);
    attr(r.outer, "stroke-width", (4.6 + hPos * 1.15).toFixed(3));
    attr(r.outer, "stroke-opacity", outerOpacity.toFixed(3));
    attr(r.flash, "d", d);
    attr(r.flash, "stroke-width", (5 + hPos * 1.6).toFixed(3));
    attr(r.flash, "opacity", Math.min(1, pulseAlpha + hPos * 0.55).toFixed(3));
    attr(r.inner, "d", path(27, 27, 25.5, r.center, r.span));
    attr(r.inner, "stroke-opacity", innerOpacity.toFixed(3));

    if (r.removing && !moving && !hoverMoving) {
      r.outer.remove();
      r.inner.remove();
      r.flash.remove();
      clearTimeout(r.highlightTimer);
      records.delete(r.id);
      return false;
    }
    return moving || hoverMoving || (!reduced.matches && now - r.flashStart < 320);
  }
  function wake() {
    if (!frame) frame = requestAnimationFrame(tick);
  }
  function tick(now) {
    frame = 0;
    const dt = Math.min(0.032, (now - (lastTime || now - 16)) / 1000);
    lastTime = now;
    let active = false;
    let pulseVisible = false;
    let hoverVisible = false;
    for (const r of changing) {
      if (pulse(r, now)[1] > 0) pulseVisible = true;
      if (r.hoverVal > 0.01 || r.hoverTarget > 0) hoverVisible = true;
      if (draw(r, now, dt)) active = true;
      else changing.delete(r);
    }
    if (now - inputTime > 85 || reduced.matches || gesture) target = [0, 0, 0, 0, 0];
    for (let i = 0; i < pose.length; i++) {
      // Small integration steps keep the spring stable after a slow display frame.
      for (let step = 0; step < 4; step++) {
        velocity[i] += ((484 * (target[i] - pose[i]) - 31.68 * velocity[i]) * dt) / 4;
        pose[i] += (velocity[i] * dt) / 4;
      }
      if (Math.abs(pose[i] - target[i]) < 0.0001 && Math.abs(velocity[i]) < 0.001) {
        pose[i] = target[i];
        velocity[i] = 0;
      } else active = true;
    }
    if (reduced.matches) {
      pose.fill(0);
      velocity.fill(0);
    }
    let [x, y, a, b, c] = pose;
    const fits = (k) => {
      const aa = 1 + a * k,
        bb = b * k,
        cc = 1 + c * k;
      const tx = x * k,
        ty = y * k;
      const radius = (pulseVisible || hoverVisible) ? 39.5 : records.size ? 35 : 32;
      const rx = radius * Math.hypot(aa, bb),
        ry = radius * Math.hypot(bb, cc);
      const dx = tx + a * k * 37 - bb * 37,
        dy = ty + bb * 37 - c * k * 37;
      return (
        Math.abs(tx) + rx <= 40 &&
        Math.abs(ty) + ry <= 40 &&
        (badge.dataset.count === "0" ||
          (77 + dx <= 80 && 77 + dx - badgeWidth >= 0 && 3 + dy >= 0 && 23 + dy <= 80))
      );
    };
    let scale = 1;
    if (!fits(1)) {
      let low = 0,
        high = 1;
      for (let i = 0; i < 10; i++) {
        const mid = (low + high) / 2;
        if (fits(mid)) low = mid;
        else high = mid;
      }
      scale = low;
    }
    x *= scale;
    y *= scale;
    a *= scale;
    b *= scale;
    c *= scale;
    const matrix = "matrix(" + [1 + a, b, b, 1 + c, x, y].join(",") + ")";
    if (motion.style.transform !== matrix) motion.style.transform = matrix;
    const shift = "translate(" + (x + a * 37 - b * 37) + "px," + (y + b * 37 - c * 37) + "px)";
    if (badgeAnchor.style.transform !== shift) badgeAnchor.style.transform = shift;
    const age = now - clickStart;
    let clickScale = 1;
    if (age < 360 && !reduced.matches) {
      const times = [0, 95, 220, 360],
        values = [1, 0.82, 1.075, 1];
      const i = age < 95 ? 0 : age < 220 ? 1 : 2;
      clickScale =
        values[i] + (values[i + 1] - values[i]) * ease((age - times[i]) / (times[i + 1] - times[i]));
      active = true;
    }
    clickLayer.style.transform = "scale(" + clickScale + ")";
    if (active) wake();
    else lastTime = 0;
  }
  function snapshot(snap) {
    if (!snap || (snap.revision != null && snap.revision <= revision)) return;
    if (snap.revision != null) revision = snap.revision;
    for (const [key, css] of Object.entries({
      running: "running",
      runningRing: "running-ring",
      waiting: "waiting",
      alert: "alert",
      done: "done",
      unread: "unread",
    })) {
      if (snap.palette?.[key]) document.documentElement.style.setProperty("--sem-" + css, snap.palette[key]);
    }
    const summary = snap.orbSummary || {};
    attr(orb, "data-state", summary.mode || "idle");
    attr(icon, "href", summary.icon || "#mc-antigravity-logo");
    const unread = Number(summary.unreadCount || 0);
    attr(badge, "data-count", unread);
    const text = unread > 99 ? "99+" : String(unread);
    if (badge.textContent !== text) {
      badge.textContent = text;
      badgeWidth = badge.offsetWidth;
    }
    const segments = snap.ringGeometry?.segments || [],
      seen = new Set();
    const glows = new Map((snap.ringGeometry?.glowArcs || []).map((g) => [g.id, g]));
    const now = performance.now();
    let cursor = unread ? -75 : -90;
    for (const seg of segments) {
      seen.add(seg.id);
      const start = seg.startDeg ?? cursor;
      cursor = start - seg.spanDeg - 13.8;
      const center = start - seg.spanDeg / 2;
      let r = records.get(seg.id);
      if (!r) {
        r = {
          id: seg.id,
          outer: node(ring, "ring-segment"),
          flash: node(ring, "ring-flash"),
          inner: node(glow, "inner-glow-arc"),
          center,
          span: initial ? seg.spanDeg : 0,
          toCenter: center,
          toSpan: initial ? seg.spanDeg : 0,
          start: now,
          flashStart: -Infinity,
          flashOffset: 0,
          flashAlpha: 0,
          hoverVal: 0,
          hoverVel: 0,
          hoverTarget: !initial && seg.id === hoveredSessionId ? 1 : 0,
          baseOpacity: seg.opacity,
          baseInnerOpacity: glows.get(seg.id)?.opacity || 0,
          status: seg.status,
        };
        attr(r.flash, "filter", "url(#ring-highlight)");
        ring.insertBefore(r.flash, r.outer);
        attr(r.inner, "stroke-width", 7.2);
        attr(r.inner, "filter", "url(#orb-inner-glow)");
        for (const n of [r.outer, r.inner, r.flash]) attr(n, "data-session-id", seg.id);
        records.set(seg.id, r);
        if (!initial) {
          const tier = seg.status === "running" ? "short" : ["done", "waiting", "alert"].includes(seg.status) ? "long" : "";
          if (tier) window.watcherApi?.fxTrigger?.({ id: seg.id, tier, color: seg.color, center, span: seg.spanDeg });
        }
      }
      if (r.fromCenter == null) {
        r.fromCenter = r.center;
        r.fromSpan = r.span;
      }
      sample(r, now);
      if (r.status !== seg.status && !r.removing) {
        [r.flashOffset, r.flashAlpha] = pulse(r, now);
        r.flashStart = now;
        clearTimeout(r.highlightTimer);
        if (reduced.matches)
          r.highlightTimer = setTimeout(() => {
            changing.add(r);
            wake();
          }, 125);
        const tier = seg.status === "running" ? "short" : ["done", "waiting", "alert"].includes(seg.status) ? "long" : "";
        if (tier) {
          window.watcherApi?.fxTrigger?.({ id: seg.id, tier, color: seg.color, center, span: seg.spanDeg });
        }
      }
      r.status = seg.status;
      const targetCenter = center + 360 * Math.round((r.center - center) / 360);
      if (r.removing || r.toCenter !== targetCenter || r.toSpan !== seg.spanDeg) {
        r.fromCenter = r.center;
        r.fromSpan = r.span;
        r.toCenter = targetCenter;
        r.toSpan = seg.spanDeg;
        r.start = now;
      }
      r.removing = false;
      r.baseOpacity = seg.opacity;
      r.baseInnerOpacity = glows.get(seg.id)?.opacity || 0;
      r.hoverTarget = r.id === hoveredSessionId ? 1 : 0;
      changing.add(r);
      for (const n of [r.outer, r.flash, r.inner]) attr(n, "stroke", seg.color);
      attr(r.outer, "data-status", seg.status);
      attr(r.outer, "data-span", seg.spanDeg);
    }
    for (const r of records.values())
      if (!seen.has(r.id) && !r.removing) {
        sample(r, now);
        r.fromCenter = r.center;
        r.toCenter = r.center;
        r.fromSpan = r.span;
        r.toSpan = 0;
        r.hoverTarget = 0;
        r.start = now;
        r.removing = true;
        changing.add(r);
      }
    if (!initial && window.watcherApi?.fxSync) {
      const fxPayload = [];
      for (const seg of segments) {
        const rec = records.get(seg.id);
        if (rec && !rec.removing) {
          fxPayload.push({ id: seg.id, center: rec.toCenter, span: rec.toSpan, color: seg.color });
        }
      }
      window.watcherApi.fxSync(fxPayload);
    }
    initial = false;
    wake();
  }
  function setHoveredSession(sessionId) {
    hoveredSessionId = sessionId ? String(sessionId) : null;
    for (const r of records.values()) {
      const nextTarget = !r.removing && r.id === hoveredSessionId ? 1 : 0;
      if (nextTarget !== r.hoverTarget) {
        r.hoverTarget = nextTarget;
        if (reduced.matches) {
          r.hoverVal = nextTarget;
          r.hoverVel = 0;
        } else if (nextTarget === 1) {
          r.hoverVel = Math.max(r.hoverVel, r.hoverVal > 0.25 ? 4.4 : 2.6);
        }
        changing.add(r);
      }
    }
    wake();
  }
  function ui(state) {
    if (!state) return;
    attr(orb, "data-pinned", Boolean(state.pinned));
    attr(button, "aria-pressed", Boolean(state.pinned));
  }
  orb.addEventListener("mouseenter", () => window.watcherApi?.setHover("orb", true));
  orb.addEventListener("mouseleave", () => {
    pointer = null;
    target.fill(0);
    wake();
    window.watcherApi?.setHover("orb", false);
  });
  orb.addEventListener("pointermove", (e) => {
    const now = performance.now();
    if (pointer && !gesture && !reduced.matches) {
      const dt = Math.max(8, now - pointer.time),
        vx = ((e.clientX - pointer.x) * 1000) / dt,
        vy = ((e.clientY - pointer.y) * 1000) / dt;
      const speed = Math.hypot(vx, vy),
        energy = Math.min(1, speed / 550),
        ux = speed ? vx / speed : 0,
        uy = speed ? vy / speed : 0;
      const travel = 10 * energy;
      const stretch = 0.13;
      const squeeze = 0.09;
      const strain = stretch + squeeze;
      target = [
        travel * ux,
        travel * uy,
        energy * (strain * ux * ux - squeeze),
        energy * strain * ux * uy,
        energy * (strain * uy * uy - squeeze),
      ];
      inputTime = now;
      wake();
    }
    pointer = { x: e.clientX, y: e.clientY, time: now };
  });
  let gestureSerial = 0;
  button.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    gesture = { id: e.pointerId, serial: ++gestureSerial };
    button.setPointerCapture(e.pointerId);
    target.fill(0);
    pointer = null;
    window.watcherApi?.dragStart(gesture.serial);
    wake();
  });
  let clickFlash;
  async function activate() {
    playActivation(await window.watcherApi?.togglePin());
  }
  function playActivation(state) {
    ui(state);
    if (state) {
      clickFlash?.cancel();
      const duration = reduced.matches ? 120 : 240;
      clickFlash = clickLayer.animate([{ opacity: 0.95 }, { opacity: 0 }], {
        pseudoElement: "::after",
        duration,
        easing: "ease-out",
      });
      clickStart = performance.now();
      wake();
    }
  }
  async function end(cancelled) {
    if (!gesture) return;
    const serial = gesture.serial;
    gesture = null;
    pointer = null;
    wake();
    const result = await window.watcherApi?.dragEnd(serial, cancelled);
    if (result?.state && result.serial === serial && gestureSerial === serial) playActivation(result.state);
  }
  button.addEventListener("pointerup", (e) => {
    if (gesture?.id === e.pointerId) end(false);
  });
  button.addEventListener("pointercancel", () => end(true));
  button.addEventListener("lostpointercapture", () => end(true));
  window.addEventListener("blur", () => {
    end(true);
    pointer = null;
    target.fill(0);
    wake();
  });
  button.addEventListener("click", (e) => {
    if (e.detail === 0) activate();
  });
  reduced.addEventListener("change", () => {
    target.fill(0);
    for (const r of records.values()) {
      if (reduced.matches) {
        r.hoverVal = r.hoverTarget;
        r.hoverVel = 0;
      }
      changing.add(r);
    }
    wake();
  });
  window.watcherApi?.onSnapshot(snapshot);
  window.watcherApi?.onHoverSession?.(setHoveredSession);
  window.watcherApi?.onUiState(ui);
  window.watcherApi?.onPlaySfx?.((ev) => window.OrbSfx?.play(ev));
  window.watcherApi?.getInitialState().then((res) => {
    if (res) {
      snapshot(res.snapshot);
      ui(res.ui);
    }
  });
})();

