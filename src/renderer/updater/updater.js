(function initUpdaterUi() {
  const DEFAULT_STEPS = [
    { id: "check", label: "检查远端版本", state: "pending", detail: "" },
    { id: "preflight", label: "权限与环境预检", state: "pending", detail: "" },
    { id: "download", label: "下载更新包", state: "pending", detail: "" },
    { id: "verify", label: "解压与安全校验", state: "pending", detail: "" },
    { id: "apply", label: "备份并切换重启", state: "pending", detail: "" }
  ];

  const shellEl = document.querySelector(".upd-shell");
  const titleEl = document.getElementById("upd-title");
  const listEl = document.getElementById("step-list");
  const errorEl = document.getElementById("upd-error");
  const footerEl = document.getElementById("upd-footer");
  const closeXBtn = document.getElementById("btn-close-x");

  let previewState = null;

  function iconForState(state) {
    if (state === "active") return { id: "#mc-loading-3-line", spin: true };
    if (state === "done") return { id: "#mc-check-circle-line", spin: false };
    if (state === "error") return { id: "#mc-warning-line", spin: false };
    if (state === "skipped") return { id: "#mc-minus-circle-line", spin: false };
    return { id: "#mc-time-line", spin: false };
  }

  function makeBtn(label, { primary = false, ghost = false, disabled = false, id = "", onClick } = {}) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn" + (primary ? " btn-primary" : "") + (ghost ? " btn-ghost" : "");
    if (id) btn.id = id;
    btn.textContent = label;
    btn.disabled = disabled;
    if (onClick && !disabled) btn.addEventListener("click", onClick);
    return btn;
  }

  function createPreviewApi() {
    previewState = {
      phase: "running",
      title: "更新至 v1.0.3",
      currentVersion: "1.0.2",
      latestVersion: "1.0.3",
      htmlUrl: "https://github.com/areusa/agy-orb-watcher",
      progress: 58,
      error: "",
      canCancel: true,
      steps: [
        { id: "check", label: "检查远端版本", state: "done", detail: "v1.0.2 → v1.0.3" },
        { id: "preflight", label: "权限与环境预检", state: "done", detail: "目录可写" },
        { id: "download", label: "下载更新包", state: "active", detail: "58% · 1.2 MB" },
        { id: "verify", label: "解压与安全校验", state: "pending", detail: "" },
        { id: "apply", label: "备份并切换重启", state: "pending", detail: "" }
      ]
    };

    return {
      getState: async () => previewState,
      onState: () => () => {},
      confirm: () => {
        previewState = { ...previewState, phase: "running", canCancel: true };
        render(previewState);
      },
      cancel: () => {
        previewState = {
          ...previewState,
          phase: "canceled",
          title: "已取消更新",
          error: "已手动中止下载，当前版本未受影响。",
          canCancel: false,
          steps: previewState.steps.map((s) =>
            s.state === "active" ? { ...s, state: "error", detail: "已取消" } : s
          )
        };
        render(previewState);
      },
      retry: () => {
        previewState = {
          ...previewState,
          phase: "running",
          title: "更新至 v1.0.3",
          error: "",
          canCancel: true,
          steps: previewState.steps.map((s) =>
            s.id === "download" ? { ...s, state: "active", detail: "重试中..." } : s
          )
        };
        render(previewState);
      },
      installLocalZip: () => {},
      openExternal: () => {},
      close: () => {}
    };
  }

  const isPreview = new URLSearchParams(window.location.search).get("preview") === "1";
  const api = window.updaterApi || (isPreview ? createPreviewApi() : null);

  function render(state) {
    const st = state || {};
    const phase = st.phase || "checking";
    shellEl.dataset.phase = phase;
    titleEl.textContent = st.title || "检查更新";

    const steps = Array.isArray(st.steps) && st.steps.length ? st.steps : DEFAULT_STEPS;
    listEl.replaceChildren();
    for (const step of steps) {
      const li = document.createElement("li");
      li.className = "step-row";
      li.dataset.stepId = step.id;
      li.dataset.state = step.state || "pending";

      const iconWrap = document.createElement("span");
      iconWrap.className = "step-icon";
      const iconMeta = iconForState(step.state);
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "mc-icon" + (iconMeta.spin ? " spin" : ""));
      svg.setAttribute("width", "16");
      svg.setAttribute("height", "16");
      const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
      use.setAttribute("href", iconMeta.id);
      svg.appendChild(use);
      iconWrap.appendChild(svg);

      const main = document.createElement("div");
      main.className = "step-main";

      const top = document.createElement("div");
      top.className = "step-top";
      const labelEl = document.createElement("span");
      labelEl.className = "step-label";
      labelEl.textContent = step.label || step.id;
      const detailEl = document.createElement("span");
      detailEl.className = "step-detail";
      detailEl.textContent = step.detail || "";
      top.append(labelEl, detailEl);
      main.appendChild(top);

      if (step.id === "download" && step.state === "active") {
        const track = document.createElement("div");
        track.className = "progress-track";
        const fill = document.createElement("div");
        fill.className = "progress-fill";
        const pct = typeof st.progress === "number" ? Math.max(8, Math.min(100, st.progress)) : 28;
        fill.style.width = `${pct}%`;
        track.appendChild(fill);
        main.appendChild(track);
      }

      li.append(iconWrap, main);
      listEl.appendChild(li);
    }

    if (st.error) {
      errorEl.textContent = st.error;
      errorEl.classList.remove("hidden");
    } else {
      errorEl.textContent = "";
      errorEl.classList.add("hidden");
    }

    footerEl.replaceChildren();
    if (phase === "confirm") {
      footerEl.append(
        makeBtn("本地 .zip", { id: "btn-local-zip", ghost: true, onClick: () => api?.installLocalZip() }),
        makeBtn("稍后", { id: "btn-close", onClick: () => api?.close() }),
        makeBtn("立即更新", { id: "btn-confirm", primary: true, onClick: () => api?.confirm() })
      );
    } else if (phase === "checking" || (phase === "running" && st.canCancel !== false)) {
      footerEl.append(
        makeBtn("取消更新", { id: "btn-cancel", onClick: () => api?.cancel() })
      );
    } else if (phase === "applying" || (phase === "running" && st.canCancel === false)) {
      footerEl.append(
        makeBtn("正在切换重启...", { id: "btn-applying", disabled: true })
      );
    } else if (phase === "up_to_date") {
      if (st.htmlUrl) {
        footerEl.append(
          makeBtn("打开 GitHub", { id: "btn-open-github", ghost: true, onClick: () => api?.openExternal(st.htmlUrl) })
        );
      }
      footerEl.append(
        makeBtn("关闭", { id: "btn-close", primary: true, onClick: () => api?.close() })
      );
    } else {
      // error or canceled
      footerEl.append(
        makeBtn("本地 .zip 安装", { id: "btn-local-zip", ghost: true, onClick: () => api?.installLocalZip() }),
        makeBtn("重试", { id: "btn-retry", onClick: () => api?.retry() }),
        makeBtn("关闭", { id: "btn-close", primary: true, onClick: () => api?.close() })
      );
    }

    closeXBtn.disabled = phase === "applying" || (phase === "running" && st.canCancel === false);
  }

  closeXBtn.addEventListener("click", () => {
    const phase = shellEl.dataset.phase;
    if (phase === "checking" || (phase === "running" && !closeXBtn.disabled)) {
      api?.cancel();
    }
    if (!closeXBtn.disabled) api?.close();
  });

  if (isPreview) {
    window.__setUpdaterPreviewState = (next) => {
      previewState = next;
      render(next);
    };
  }

  if (api) {
    api.onState((next) => render(next));
    api.getState().then((initial) => render(initial));
  }
})();
