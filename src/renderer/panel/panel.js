(function initPanelRenderer() {
  const el = {
    frame: document.getElementById("panel-frame"),
    panel: document.getElementById("panel"),
    btnReadAll: document.getElementById("btn-read-all"),
    btnPin: document.getElementById("btn-pin"),
    pinIcon: document.querySelector("#pin-btn-icon use"),
    btnClose: document.getElementById("btn-close"),
    filterBar: document.getElementById("filter-bar"),
    sessionList: document.getElementById("session-list"),
    countAll: document.getElementById("count-all"),
    countRunning: document.getElementById("count-running"),
    countAttention: document.getElementById("count-attention"),
    countUnread: document.getElementById("count-unread")
  };

  let snapshot = null;
  let filter = "all";
  let appliedRevision = -1;
  let snapshotTime = 0;
  let transitionId = 0;
  let phase = "hidden";
  let transitionTimer = null;
  let elapsedTimer = null;
  let transitionTarget = "hidden";
  let transitionStarted = false;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const cards = new Map();
  let hoveredSessionId = null;

  function setHoveredSession(sessionId) {
    const next = sessionId ? String(sessionId) : null;
    if (next === hoveredSessionId) return;
    hoveredSessionId = next;
    window.watcherApi?.hoverSession?.(next);
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    if (h > 0) return `${h}h ${pad(m)}m ${pad(rem)}s`;
    if (m > 0) return `${m}m ${pad(rem)}s`;
    return `${rem}s`;
  }

  function applyPalette(palette) {
    if (!palette) return;
    const style = document.documentElement.style;
    if (palette.running) style.setProperty("--sem-running", palette.running);
    if (palette.runningRing) style.setProperty("--sem-running-ring", palette.runningRing);
    if (palette.waiting) style.setProperty("--sem-waiting", palette.waiting);
    if (palette.alert) style.setProperty("--sem-alert", palette.alert);
    if (palette.done) style.setProperty("--sem-done", palette.done);
    if (palette.unread) style.setProperty("--sem-unread", palette.unread);
  }

  function filteredSessions() {
    const all = snapshot?.sessions || [];
    if (filter === "running") return all.filter((s) => s.status === "running");
    if (filter === "attention") return all.filter((s) => s.status === "alert" || s.status === "waiting");
    if (filter === "unread") return all.filter((s) => s.unread);
    return all;
  }

  function renderCounts() {
    const all = snapshot?.sessions || [];
    const unreadCount = all.filter((s) => s.unread).length;
    el.countAll.textContent = all.length;
    el.countRunning.textContent = all.filter((s) => s.status === "running").length;
    el.countAttention.textContent = all.filter((s) => s.status === "alert" || s.status === "waiting").length;
    el.countUnread.textContent = unreadCount;
    el.btnReadAll.disabled = unreadCount === 0;
  }

  function renderList() {
    const items = filteredSessions();
    const active = document.activeElement;
    const focusedCard = active?.closest?.(".session-card");
    const focusId = focusedCard?.dataset.id;
    const focusAction = active?.dataset?.action;
    const previousIds = [...el.sessionList.querySelectorAll(".session-card")].map((node) => node.dataset.id);
    const keep = new Set(items.map((session) => session.id));
    const existing = new Set((snapshot?.sessions || []).map((session) => session.id));
    for (const [id, refs] of cards) {
      if (!keep.has(id)) {
        refs.card.remove();
        if (!existing.has(id)) cards.delete(id);
      }
    }
    let empty = el.sessionList.querySelector(".empty-state");
    if (!items.length) {
      if (!empty) {
        empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "当前筛选下没有会话";
        el.sessionList.append(empty);
      }
    } else {
      empty?.remove();
    }
    for (const session of items) {
      let refs = cards.get(session.id);
      if (!refs) {
        const card = document.createElement("article");
        card.className = "session-card";
        card.innerHTML = `<span class="card-unread-dot" aria-hidden="true"></span><div class="card-top"><div class="card-title-group"><span class="status-icon"><svg class="mc-icon"><use></use></svg></span><span class="card-name"></span></div><span class="card-elapsed"><svg class="mc-icon elapsed-icon"><use href="#mc-time-line"></use></svg><span></span></span></div><div class="card-goal"></div><div class="card-note"></div><div class="card-footer"><span class="card-id"></span><div class="card-actions"><button class="action-btn" type="button" data-action="focus" title="置顶窗口并复制 ID" aria-label="置顶窗口并复制 ID"><svg class="mc-icon"><use href="#mc-external-link-line"></use></svg></button><button class="action-btn" type="button" data-action="dismiss" title="移出监视列表（有新活动时自动恢复）" aria-label="移出监视列表"><svg class="mc-icon"><use href="#mc-delete-2-line"></use></svg></button></div></div>`;
        card.dataset.id = session.id;
        const actions = card.querySelectorAll("[data-action]");
        actions.forEach((button) => { button.dataset.id = session.id; });
        refs = {
          card,
          icon: card.querySelector(".status-icon"),
          iconUse: card.querySelector(".status-icon use"),
          name: card.querySelector(".card-name"),
          elapsed: card.querySelector(".card-elapsed span"),
          elapsedWrap: card.querySelector(".card-elapsed"),
          goal: card.querySelector(".card-goal"),
          note: card.querySelector(".card-note"),
          shortId: card.querySelector(".card-id")
        };
        cards.set(session.id, refs);
      }
      const setText = (node, value) => {
        const text = String(value ?? "");
        if (node.textContent !== text) node.textContent = text;
      };
      if (refs.card.dataset.status !== session.status) refs.card.dataset.status = session.status;
      const unread = String(Boolean(session.unread));
      if (refs.card.dataset.unread !== unread) refs.card.dataset.unread = unread;
      if (refs.icon.dataset.status !== session.status) refs.icon.dataset.status = session.status;
      if (refs.icon.title !== session.statusLabel) refs.icon.title = session.statusLabel || "";
      if (refs.icon.getAttribute("aria-label") !== (session.statusLabel || "")) {
        refs.icon.setAttribute("aria-label", session.statusLabel || "");
      }
      const href = session.statusIcon || "#mc-minus-circle-line";
      if (refs.iconUse.getAttribute("href") !== href) refs.iconUse.setAttribute("href", href);
      setText(refs.name, session.title);
      if (refs.name.title !== session.title) refs.name.title = session.title || "";
      setText(refs.goal, session.goal);
      setText(refs.note, session.note);
      if (refs.note.hidden !== !session.note) refs.note.hidden = !session.note;
      setText(refs.shortId, session.shortId);
      const elapsedTitle = session.status === "running" ? "本轮进行时长" : "本轮耗时";
      if (refs.elapsedWrap.title !== elapsedTitle) refs.elapsedWrap.title = elapsedTitle;
      setText(refs.elapsed, formatDuration(session.elapsedSec));
    }
    const nextIds = items.map((session) => session.id);
    if (previousIds.length !== nextIds.length || previousIds.some((id, index) => id !== nextIds[index])) {
      items.forEach((session, index) => {
        const card = cards.get(session.id).card;
        const at = el.sessionList.children[index];
        if (at !== card) el.sessionList.insertBefore(card, at || null);
      });
    }
    if (hoveredSessionId && !keep.has(hoveredSessionId)) {
      setHoveredSession(null);
    }
    if (focusId && !keep.has(focusId)) {
      const oldIndex = previousIds.indexOf(focusId);
      const next = items[Math.min(oldIndex, items.length - 1)];
      const button = next && cards.get(next.id).card.querySelector(`[data-action="${focusAction}"]`);
      (button || el.filterBar.querySelector(`[data-filter="${filter}"]`))?.focus();
    } else if (focusId && document.activeElement !== active && active?.isConnected) {
      active.focus();
    }
  }

  function renderSnapshot(nextSnap) {
    if (!nextSnap) return;
    if (Number.isFinite(nextSnap.revision) && nextSnap.revision <= appliedRevision) return;
    if (Number.isFinite(nextSnap.revision)) appliedRevision = nextSnap.revision;
    snapshot = nextSnap;
    snapshotTime = performance.now();
    applyPalette(snapshot.palette);
    renderCounts();
    renderList();
  }

  function applyUiState(ui) {
    if (!ui) return;
    const pinned = Boolean(ui.pinned);
    el.btnPin.setAttribute("aria-pressed", String(pinned));
    if (el.pinIcon) {
      el.pinIcon.setAttribute("href", pinned ? "#mc-pin-fill" : "#mc-pin-line");
    }
  }

  el.frame.addEventListener("mouseenter", () => window.watcherApi?.setHover("panel", true));
  el.frame.addEventListener("mouseleave", () => {
    setHoveredSession(null);
    window.watcherApi?.setHover("panel", false);
  });

  el.sessionList.addEventListener("pointerover", (e) => {
    const card = e.target.closest?.(".session-card");
    setHoveredSession(card?.dataset?.id || null);
  });
  el.sessionList.addEventListener("pointerleave", () => setHoveredSession(null));

  el.btnReadAll.addEventListener("click", () => {
    window.watcherApi?.markAllRead();
  });

  el.btnPin.addEventListener("click", async () => {
    const ui = await window.watcherApi?.togglePin();
    applyUiState(ui);
  });

  el.btnClose.addEventListener("click", () => {
    window.watcherApi?.closePanel();
  });

  const indicator = el.filterBar.querySelector(".tab-indicator");
  function positionIndicator(instant = false) {
    const tab = el.filterBar.querySelector('[aria-selected="true"]');
    if (!tab || !indicator) return;
    if (instant) indicator.style.transition = "none";
    indicator.style.transform = "translateX(" + tab.offsetLeft + "px)";
    indicator.style.width = tab.offsetWidth + "px";
    indicator.style.top = tab.offsetTop + "px";
    indicator.style.height = tab.offsetHeight + "px";
    if (instant) {
      void indicator.offsetWidth;
      indicator.style.removeProperty("transition");
    }
  }
  const tabResize = new ResizeObserver(() => positionIndicator(true));
  el.filterBar.querySelectorAll("[data-filter]").forEach((tab) => tabResize.observe(tab));
  positionIndicator(true);
  el.filterBar.addEventListener("click", (e) => {
    const tab = e.target.closest("[data-filter]");
    if (!tab) return;
    filter = tab.dataset.filter;
    el.filterBar.querySelectorAll("[data-filter]").forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn === tab));
    });
    positionIndicator(false);
    renderList();
  });

  el.sessionList.addEventListener("click", (e) => {
    const actionBtn = e.target.closest("[data-action]");
    if (actionBtn) {
      e.stopPropagation();
      const id = actionBtn.dataset.id;
      const session = (snapshot?.sessions || []).find((s) => s.id === id);
      if (!session) return;
      if (session.unread) window.watcherApi?.markRead(id);

      if (actionBtn.dataset.action === "focus") {
        window.watcherApi?.focusSession(session);
      } else if (actionBtn.dataset.action === "dismiss") {
        window.watcherApi?.dismissSession(id);
      }
      return;
    }

    const card = e.target.closest(".session-card");
    if (!card) return;
    const id = card.dataset.id;
    const session = (snapshot?.sessions || []).find((s) => s.id === id);
    if (session && session.unread) {
      window.watcherApi?.markRead(id);
    }
  });

  function settleTransition(id, target) {
    if (id !== transitionId) return;
    cancelAnimationFrame(transitionTimer);
    transitionTimer = null;
    transitionStarted = false;
    phase = target === "visible" ? "visible" : "hidden";
    if (phase === "hidden") {
      setHoveredSession(null);
      stopElapsedTimer();
    }
    window.watcherApi?.panelFinished?.(id);
  }

  function updateElapsed() {
    if (!snapshot) return;
    for (const session of snapshot.sessions) {
      if (session.status !== "running") continue;
      const node = cards.get(session.id)?.elapsed;
      const elapsed = Number(session.elapsedSec || 0) + (performance.now() - snapshotTime) / 1000;
      const value = formatDuration(elapsed);
      if (node && node.textContent !== value) node.textContent = value;
    }
  }

  function startElapsedTimer() {
    if (elapsedTimer !== null) return;
    updateElapsed();
    elapsedTimer = setInterval(updateElapsed, 1000);
  }

  function stopElapsedTimer() {
    if (elapsedTimer === null) return;
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }

  let progress = 0;
  let speed = 0;
  let contentOpacity = 0;
  let flight = null;
  let dragFadeAnim = null;
  let center = [0, 0];
  let width = 1, height = 1;

  function applyLayout(layout) {
    if (!layout) return;
    Object.assign(el.frame.style, { position: "absolute", left: layout.x + "px",
      top: layout.y + "px", width: layout.width + "px", height: layout.height + "px" });
    width = layout.width - 8;
    height = layout.height - 8;
  }
  window.watcherApi?.onPanelLayout?.(applyLayout);

  function paint() {
    const scaleX = (54 + (width - 54) * progress) / width;
    const scaleY = (54 + (height - 54) * progress) / height;
    const x = (center[0] - 27) * (1 - progress);
    const y = (center[1] - 27) * (1 - progress);
    const radius = 27 - 13 * Math.min(1, Math.max(0, progress));
    el.panel.style.transform = "translate(" + x + "px," + y + "px) scale(" + scaleX + "," + scaleY + ")";
    el.panel.style.borderRadius = radius / scaleX + "px / " + radius / scaleY + "px";
    el.panel.style.setProperty("--content-opacity", contentOpacity);
  }

  // Cubic Hermite segments share position and velocity at every turn.
  function sampleFlight(now) {
    const elapsed = Math.max(0, now - flight.start);
    const points = flight.points;
    let i = 1;
    while (i < points.length - 1 && elapsed > points[i][0]) i++;
    const [t0,p0,v0] = points[i-1], [t1,p1,v1] = points[i];
    const duration = t1 - t0;
    const t = Math.min(1, (elapsed - t0) / duration), u = 1 - t;
    progress = u*u*(1+2*t)*p0 + t*t*(3-2*t)*p1 + duration*(t*u*u*v0 - t*t*u*v1);
    speed = 6*t*u*(p1-p0)/duration + u*(1-3*t)*v0 + t*(3*t-2)*v1;
    const fade = flight.open ? (elapsed - 150) / 350 : elapsed / 65;
    const mix = Math.max(0, Math.min(1, fade));
    contentOpacity = flight.alpha + ((flight.open ? 1 : 0) - flight.alpha) * mix;
    return elapsed >= points.at(-1)[0];
  }
  function step(now) {
    if (!flight) return;
    const finished = sampleFlight(now);
    paint();
    if (finished) {
      flight = null;
      settleTransition(transitionId, transitionTarget);
    } else transitionTimer = requestAnimationFrame(step);
  }
  function startTransition(id, target, side, origin) {
    if (id < transitionId) return;
    dragFadeAnim?.cancel();
    dragFadeAnim = null;
    const now = performance.now();
    if (flight) sampleFlight(now);
    cancelAnimationFrame(transitionTimer);
    transitionId = id;
    transitionTarget = target;
    transitionStarted = true;
    if (origin) center = origin.split(" ").map(parseFloat);
    const open = target === "visible";
    el.panel.style.opacity = "1";
    if (reducedMotion.matches) {
      progress = contentOpacity = open ? 1 : 0;
      speed = 0;
      flight = null;
      paint();
      settleTransition(id,target);
      return;
    }
    // Scale anticipation to the distance already travelled on a reversal.
    const peak = open ? 1.052 : progress + .05 * progress;
    flight = { start: now, alpha: contentOpacity, open, points: open
      ? [[0,progress,speed],[150,progress+(1-progress)*.16,(1-progress)*.003],[345,peak,0],[428,.992,0],[500,1,0]]
      : [[0,progress,speed],[68,peak,0],[135,peak*.76,-peak*.008],[240,0,0]] };
    step(now);
  }
  reducedMotion.addEventListener("change", () => {
    if (reducedMotion.matches && flight) startTransition(transitionId, transitionTarget);
  });
  window.watcherApi?.onPanelPrepare?.(({transitionId:id, snapshot:next, layout, origin, alreadyVisible}) => {
    if (id < transitionId) return;
    dragFadeAnim?.cancel();
    dragFadeAnim = null;
    el.panel.style.opacity = "1";
    if (flight) {
      sampleFlight(performance.now());
      cancelAnimationFrame(transitionTimer);
      flight = null;
    }
    transitionId = id;
    applyLayout(layout);
    renderSnapshot(next);
    if (!alreadyVisible) {
      flight = null;
      progress = speed = contentOpacity = 0;
      if (origin) center = origin.split(" ").map(parseFloat);
      paint();
    }
    phase = "entering";
    startElapsedTimer();
    window.watcherApi?.panelReady?.(id);
  });
  window.watcherApi?.onPanelStart?.(({ transitionId: id, side, origin }) => startTransition(id, "visible", side, origin));
  window.watcherApi?.onPanelExit?.(({ transitionId: id, side, origin, dragFade }) => {
    if (id < transitionId) return;
    phase = "exiting";
    setHoveredSession(null);
    stopElapsedTimer();
    if (dragFade) {
      transitionId = id;
      cancelAnimationFrame(transitionTimer);
      flight = null;
      transitionStarted = false;
      const duration = reducedMotion.matches ? 0 : 120;
      dragFadeAnim?.cancel();
      const fade = el.panel.animate([{opacity: getComputedStyle(el.panel).opacity}, {opacity: 0}], {
        duration, easing: "ease-out"
      });
      dragFadeAnim = fade;
      el.panel.style.opacity = "0";
      fade.finished.then(() => {
        if (dragFadeAnim === fade) dragFadeAnim = null;
        if (id !== transitionId) return;
        progress = speed = contentOpacity = 0;
        paint();
        settleTransition(id, "hidden");
      }).catch(() => {});
      return;
    }
    startTransition(id, "hidden", side, origin);
  });

  window.watcherApi?.onSnapshot(renderSnapshot);
  window.watcherApi?.onUiState(applyUiState);
  window.watcherApi?.getInitialState().then((res) => {
    if (!res) return;
    if (!window.watcherApi?.onPanelPrepare) {
      phase = "visible";
      el.panel.dataset.phase = "visible";
      renderSnapshot(res.snapshot);
      startElapsedTimer();
    }
    applyUiState(res.ui);
  });
})();


