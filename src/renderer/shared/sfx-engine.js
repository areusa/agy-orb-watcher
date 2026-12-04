(function initOrbSfx() {
  let ctx = null;
  let masterGain = null;
  let lastGlobalAt = 0;
  const lastEventAt = new Map();

  function getAudio() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!ctx) {
      ctx = new AudioCtx();
      masterGain = ctx.createGain();
      masterGain.gain.value = 0.75;
      masterGain.connect(ctx.destination);
    }
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function tone({ type = "sine", freq, start = 0, dur = 0.22, gain = 0.2, filterFreq = 0, baseGain }) {
    const c = getAudio();
    if (!c || !masterGain) return;
    masterGain.gain.value = baseGain;

    const t0 = c.currentTime + start;
    const osc = c.createOscillator();
    const env = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);

    const attack = 0.008;
    env.gain.setValueAtTime(0.0001, t0);
    env.gain.linearRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + Math.max(0.03, dur));

    if (filterFreq > 0) {
      const filter = c.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(filterFreq, t0);
      osc.connect(filter);
      filter.connect(env);
    } else {
      osc.connect(env);
    }

    env.connect(masterGain);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }

  function playBuiltIn(event, vol) {
    try {
      if (event === "done") {
        // D6 极简微光
        tone({ type: "sine", freq: 587.33, start: 0, dur: 0.28, gain: 0.15, baseGain: vol });
        tone({ type: "sine", freq: 880.0, start: 0.01, dur: 0.30, gain: 0.13, baseGain: vol });
        tone({ type: "sine", freq: 1479.98, start: 0.02, dur: 0.24, gain: 0.05, baseGain: vol });
      } else if (event === "waiting") {
        // C 悬浮脉冲
        tone({ type: "sine", freq: 587.33, start: 0, dur: 0.22, gain: 0.22, filterFreq: 2400, baseGain: vol });
        tone({ type: "sine", freq: 880.0, start: 0.11, dur: 0.24, gain: 0.13, filterFreq: 2400, baseGain: vol });
      } else if (event === "alert") {
        // A 晶莹水滴
        tone({ type: "triangle", freq: 587.33, start: 0, dur: 0.11, gain: 0.26, filterFreq: 1100, baseGain: vol });
        tone({ type: "triangle", freq: 440.0, start: 0.13, dur: 0.19, gain: 0.28, filterFreq: 1100, baseGain: vol });
      }
    } catch {
      // Ignore audio failures in headless/restricted audio environments
    }
  }

  function play(payload) {
    if (!payload || typeof payload !== "object") return false;
    const event = payload.event;
    if (event !== "done" && event !== "waiting" && event !== "alert") return false;

    const vol = Math.max(0, Math.min(1, Number(payload.volume ?? 0.75)));
    if (vol <= 0) return false;

    const now = performance.now();
    if (now - lastGlobalAt < 350) return false;
    if (now - (lastEventAt.get(event) || 0) < 450) return false;
    lastGlobalAt = now;
    lastEventAt.set(event, now);

    if (payload.customUrl) {
      try {
        const audio = new Audio(payload.customUrl);
        audio.volume = vol;
        const p = audio.play();
        if (p && typeof p.catch === "function") {
          p.catch(() => playBuiltIn(event, vol));
        }
        return true;
      } catch {
        // Fallback to built-in Web Audio synthesis
      }
    }

    playBuiltIn(event, vol);
    return true;
  }

  window.OrbSfx = { play };
})();
