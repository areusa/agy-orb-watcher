import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

function resolvePlaywright() {
  if (process.env.PLAYWRIGHT_CORE_PATH) return require(process.env.PLAYWRIGHT_CORE_PATH);
  for (const pkg of ["playwright-core", "playwright"]) {
    try { return require(pkg); } catch {}
  }
  const npmRoot = path.join(process.env.APPDATA || "", "npm", "node_modules");
  if (fs.existsSync(npmRoot)) {
    for (const dir of fs.readdirSync(npmRoot)) {
      const candidate = path.join(npmRoot, dir, "node_modules", "playwright-core");
      if (fs.existsSync(candidate)) return require(candidate);
    }
  }
  throw new Error("playwright-core not found; set PLAYWRIGHT_CORE_PATH or install playwright-core");
}

function resolveChromiumExe() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const localApp = process.env.LOCALAPPDATA || "";
  if (fs.existsSync(localApp)) {
    for (const folder of fs.readdirSync(localApp)) {
      if (!folder.endsWith("-playwright")) continue;
      const base = path.join(localApp, folder);
      for (const sub of fs.readdirSync(base)) {
        if (!sub.startsWith("chromium-")) continue;
        for (const exeSub of ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"]) {
          const p = path.join(base, sub, exeSub);
          if (fs.existsSync(p)) return p;
        }
      }
    }
  }
  return undefined;
}

const playwright = resolvePlaywright();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const SHOT_DIR = path.join(__dirname, "screenshots");
const CHROMIUM_EXE = resolveChromiumExe();

fs.mkdirSync(SHOT_DIR, { recursive: true });

async function main() {
  const browser = await playwright.chromium.launch({
    ...(CHROMIUM_EXE ? { executablePath: CHROMIUM_EXE } : {}),
    headless: true
  });

  try {
    // 1. Verify Orb UI
    const orbPage = await browser.newPage({
      viewport: { width: 120, height: 120 },
      deviceScaleFactor: 1
    });
    const orbErrors = [];
    orbPage.on("console", (msg) => {
      if (msg.type() === "error") orbErrors.push(msg.text());
    });
    orbPage.on("pageerror", (err) => orbErrors.push(err.message));

    const orbUrl = `${pathToFileURL(path.join(ROOT_DIR, "src", "renderer", "orb", "orb.html")).href}?preview=1`;
    await orbPage.goto(orbUrl, { waitUntil: "networkidle" });
    await orbPage.evaluate(() => { document.body.style.background = "#141416"; });
    await orbPage.waitForTimeout(200);

    const orbCheck = await orbPage.evaluate(() => {
      const anchor = document.querySelector(".orb-anchor");
      const badge = document.querySelector(".unread-badge");
      const segments = document.querySelectorAll("#orb-ring-svg .ring-segment");
      const glowArcs = document.querySelectorAll("#orb-glow-svg .inner-glow-arc");
      const rect = anchor.getBoundingClientRect();
      return {
        state: anchor?.getAttribute("data-state"),
        badgeText: badge?.textContent?.trim(),
        segmentCount: segments.length,
        glowCount: glowArcs.length,
        width: rect.width,
        height: rect.height,
        hasPinDot: document.querySelector(".pin-dot") !== null
      };
    });

    assert.equal(orbErrors.length, 0, `orb console/page errors: ${orbErrors.join("; ")}`);
    assert.equal(orbCheck.state, "alert");
    assert.equal(orbCheck.badgeText, "2");
    assert.equal(orbCheck.segmentCount, 3);
    assert.equal(orbCheck.glowCount, 3);
    assert.equal(orbCheck.width, 80);
    assert.equal(orbCheck.height, 80);
    assert.equal(orbCheck.hasPinDot, false, "pin-dot must not exist on orb");

    const sfxReady = await orbPage.evaluate(() => typeof window.OrbSfx?.play === "function");
    assert.equal(sfxReady, true, "OrbSfx.play should be loaded on orbPage");
    for (const ev of ["done", "waiting", "alert"]) {
      const ok = await orbPage.evaluate((name) => window.OrbSfx.play({ event: name, volume: 0.5 }), ev);
      assert.equal(ok, true, `OrbSfx.play should handle ${ev}`);
      await orbPage.waitForTimeout(460);
    }
    assert.equal(orbErrors.length, 0, `orb SFX errors: ${orbErrors.join("; ")}`);

    await orbPage.screenshot({ path: path.join(SHOT_DIR, "prod_orb.png") });
    await orbPage.close();

    // 2. Verify Panel UI
    const panelPage = await browser.newPage({
      viewport: { width: 410, height: 620 },
      deviceScaleFactor: 1
    });
    const panelErrors = [];
    panelPage.on("console", (msg) => {
      if (msg.type() === "error") panelErrors.push(msg.text());
    });
    panelPage.on("pageerror", (err) => panelErrors.push(err.message));

    const panelUrl = `${pathToFileURL(path.join(ROOT_DIR, "src", "renderer", "panel", "panel.html")).href}?preview=1`;
    await panelPage.goto(panelUrl, { waitUntil: "networkidle" });
    await panelPage.evaluate(() => { document.body.style.background = "#141416"; });
    await panelPage.waitForTimeout(220);

    const layoutCheck = await panelPage.evaluate(() => {
      const unreadCard = document.querySelector('.session-card[data-unread="true"]');
      const dot = unreadCard?.querySelector(".card-unread-dot");
      const elapsed = unreadCard?.querySelector(".card-elapsed");
      const iconBox = unreadCard?.querySelector(".status-icon");
      const actionBtn = unreadCard?.querySelector(".action-btn");

      const cardRect = unreadCard.getBoundingClientRect();
      const dotRect = dot.getBoundingClientRect();
      const elapsedRect = elapsed.getBoundingClientRect();
      const iconStyle = getComputedStyle(iconBox);
      const actionStyle = getComputedStyle(actionBtn);

      return {
        cardCount: document.querySelectorAll(".session-card").length,
        dotWidth: Math.round(dotRect.width),
        dotHeight: Math.round(dotRect.height),
        dotRightGap: Number((cardRect.right - dotRect.right).toFixed(1)),
        dotTopGap: Number((dotRect.top - cardRect.top).toFixed(1)),
        noOverlapWithElapsed: elapsedRect.right <= dotRect.left,
        statusIconBorderWidth: iconStyle.borderTopWidth,
        actionBtnBorderWidth: actionStyle.borderTopWidth,
        panelWidth: document.getElementById("panel").getBoundingClientRect().width,
        panelHeight: document.getElementById("panel").getBoundingClientRect().height,
        hasDismissBtn: document.querySelector('[data-action="dismiss"] use')?.getAttribute("href") === "#mc-delete-2-line",
        hasLogBtn: document.querySelector('[data-action="log"]') !== null
      };
    });

    assert.equal(panelErrors.length, 0, `panel console/page errors: ${panelErrors.join("; ")}`);
    assert.equal(layoutCheck.cardCount, 3);
    assert.equal(layoutCheck.dotWidth, 8);
    assert.equal(layoutCheck.dotHeight, 8);
    assert.ok(layoutCheck.dotRightGap >= 7 && layoutCheck.dotRightGap <= 9, `dotRightGap=${layoutCheck.dotRightGap}`);
    assert.ok(layoutCheck.dotTopGap >= 7 && layoutCheck.dotTopGap <= 9, `dotTopGap=${layoutCheck.dotTopGap}`);
    assert.equal(layoutCheck.noOverlapWithElapsed, true, "unread dot must not collide with elapsed text");
    assert.equal(layoutCheck.statusIconBorderWidth, "0px");
    assert.equal(layoutCheck.actionBtnBorderWidth, "0px");
    assert.equal(layoutCheck.hasDismissBtn, true, "dismiss button should use #mc-delete-2-line");
    assert.equal(layoutCheck.hasLogBtn, false, "log drawer button should be removed");

    await panelPage.screenshot({ path: path.join(SHOT_DIR, "prod_panel.png") });

    // Interactive check: fixed height across filter tabs & dismiss button & inline palette drawer
    await panelPage.click('[data-filter="running"]');
    assert.equal(await panelPage.locator(".session-card").count(), 1);
    const heightRunning = await panelPage.evaluate(() => document.getElementById("panel").getBoundingClientRect().height);
    assert.equal(heightRunning, layoutCheck.panelHeight, "panel height must stay fixed on 1-item filter");

    await panelPage.click('[data-filter="all"]');
    assert.equal(await panelPage.locator(".session-card").count(), 3);
    const heightAll = await panelPage.evaluate(() => document.getElementById("panel").getBoundingClientRect().height);
    assert.equal(heightAll, layoutCheck.panelHeight, "panel height must stay identical when switching back to all");

    await panelPage.click('[data-action="dismiss"]');
    assert.equal(await panelPage.locator(".session-card").count(), 2);

    const paletteRemoved = await panelPage.evaluate(() => (
      document.getElementById("btn-palette") === null &&
      document.getElementById("palette-drawer") === null
    ));
    assert.equal(paletteRemoved, true, "palette button and drawer should be removed");

    await panelPage.close();

    // 3. Verify FX light-beam & sector overlay
    const fxPage = await browser.newPage({
      viewport: { width: 440, height: 440 },
      deviceScaleFactor: 1
    });
    const fxErrors = [];
    fxPage.on("console", (msg) => {
      if (msg.type() === "error") fxErrors.push(msg.text());
    });
    fxPage.on("pageerror", (err) => fxErrors.push(err.message));

    const fxUrl = `${pathToFileURL(path.join(ROOT_DIR, "src", "renderer", "fx", "fx.html")).href}?preview=1`;
    await fxPage.goto(fxUrl, { waitUntil: "networkidle" });
    await fxPage.evaluate(() => { document.body.style.background = "#141416"; });
    await fxPage.waitForTimeout(80);

    const longBefore = await fxPage.evaluate(() => window.__fxTestApi.getBeamMetrics("11111111"));
    const shortBefore = await fxPage.evaluate(() => window.__fxTestApi.getBeamMetrics("33333333"));
    assert.equal(longBefore?.tier, "long");
    assert.equal(longBefore?.mode, "beam");
    assert.ok(longBefore?.rectWidth > 160, `long rectWidth expected > 160, got ${longBefore?.rectWidth}`);
    const expectedLongHeight = 2 * 32.5 * Math.sin((120.84 * Math.PI) / 360) + 4.6;
    assert.ok(
      Math.abs(longBefore.rectHeight - expectedLongHeight) < 0.25,
      `beam height should match full segment including round caps (${expectedLongHeight.toFixed(2)}), got ${longBefore.rectHeight}`
    );
    assert.equal(shortBefore?.tier, "short");
    assert.equal(shortBefore?.mode, "beam");
    assert.ok(shortBefore?.rectWidth < 50, `short rectWidth expected < 50, got ${shortBefore?.rectWidth}`);
    await fxPage.screenshot({ path: path.join(SHOT_DIR, "prod_fx_beams.png") });

    // Independence: triggering a 3rd beam must not reset existing beam's startTime
    await fxPage.waitForTimeout(250);
    await fxPage.evaluate(() => {
      window.__fxTestApi.trigger({ id: "22222222", tier: "long", color: "#ffbc70", center: 110, span: 75 });
    });
    const longAfterThird = await fxPage.evaluate(() => window.__fxTestApi.getBeamMetrics("11111111"));
    assert.equal(longAfterThird?.startTime, longBefore.startTime, "other segment triggers must not interrupt running beam");

    // Dynamic angle & chord width tracking during segment redistribution
    await fxPage.evaluate(() => {
      window.__fxTestApi.sync([
        { id: "11111111", center: -100, span: 70, color: "#de5952" },
        { id: "33333333", center: 20, span: 54.93, color: "#9c8fff" },
        { id: "22222222", center: 110, span: 75, color: "#ffbc70" }
      ]);
    });
    await fxPage.waitForTimeout(250);
    const longTracked = await fxPage.evaluate(() => window.__fxTestApi.getBeamMetrics("11111111"));
    assert.ok(longTracked.rectHeight < longBefore.rectHeight, "beam chordHeight should shrink as span decreases");
    assert.notEqual(longTracked.transform, longBefore.transform, "beam angle transform should track center update");

    // Unified parallel geometry with tangent width cap when span > 180° + curved arc radialGradient
    await fxPage.evaluate(() => {
      window.__fxTestApi.trigger({ id: "wide-test", tier: "long", color: "#9c8fff", center: -30, span: 260 });
    });
    await fxPage.waitForTimeout(80);
    const wideMetrics = await fxPage.evaluate(() => window.__fxTestApi.getBeamMetrics("wide-test"));
    assert.equal(wideMetrics?.mode, "beam");
    assert.equal(wideMetrics?.gradTag, "radialgradient");
    assert.ok(
      Math.abs(wideMetrics.rectHeight - (2 * 32.5 + 4.6)) < 0.25,
      `wide beam >180deg should cap at tangent diameter 69.6px, got ${wideMetrics.rectHeight}`
    );
    await fxPage.screenshot({ path: path.join(SHOT_DIR, "prod_fx_wide.png") });

    // Wait past 1300ms lifetime so all beams auto-expire and notify idle
    await fxPage.waitForTimeout(1350);
    const activeAfterExpiry = await fxPage.evaluate(() => window.__fxTestApi.getActiveCount());
    assert.equal(activeAfterExpiry, 0, "all FX beams should auto-cleanup after 1300ms");
    assert.deepEqual(fxErrors, [], `FX console/page errors: ${fxErrors.join("; ")}`);
    await fxPage.close();

    // 4. Verify 5-step Updater modal UI (progress, cancel, error & local zip fallback)
    const updPage = await browser.newPage({ viewport: { width: 420, height: 380 } });
    const updErrors = [];
    updPage.on("console", (msg) => {
      if (msg.type() === "error") updErrors.push(msg.text());
    });
    updPage.on("pageerror", (err) => updErrors.push(err.message));

    await updPage.goto(pathToFileURL(path.resolve("src/renderer/updater/updater.html")).href + "?preview=1");
    await updPage.waitForSelector("#step-list .step-row");
    const stepCount = await updPage.locator("#step-list .step-row").count();
    assert.equal(stepCount, 5, "updater modal must show all 5 ordered steps");
    assert.equal(await updPage.locator("#btn-cancel").isVisible(), true);
    assert.equal(await updPage.locator(".progress-fill").isVisible(), true);

    await updPage.click("#btn-cancel");
    await updPage.waitForSelector("#btn-retry");
    assert.equal(await updPage.locator("#upd-error").isVisible(), true);
    assert.equal(await updPage.locator("#btn-local-zip").isVisible(), true);
    await updPage.screenshot({ path: path.join(SHOT_DIR, "prod_updater_modal.png") });
    assert.deepEqual(updErrors, [], `Updater console/page errors: ${updErrors.join("; ")}`);
    await updPage.close();

    console.log("PASS UI E2E:", JSON.stringify({ orbCheck, layoutCheck, paletteRemoved, fxVerified: true, updaterVerified: true }));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("FAIL UI E2E:", err?.stack || err?.message || String(err));
  process.exit(1);
});
