import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeRingGeometry } from '../src/core/session-schema.js';

const require = createRequire(import.meta.url);

function resolveChromium() {
  if (process.env.PLAYWRIGHT_CORE_PATH) return require(process.env.PLAYWRIGHT_CORE_PATH).chromium;
  for (const pkg of ['playwright-core', 'playwright']) {
    try { return require(pkg).chromium; } catch {}
  }
  const npmRoot = path.join(process.env.APPDATA || '', 'npm', 'node_modules');
  if (fs.existsSync(npmRoot)) {
    for (const dir of fs.readdirSync(npmRoot)) {
      const candidate = path.join(npmRoot, dir, 'node_modules', 'playwright-core');
      if (fs.existsSync(candidate)) return require(candidate).chromium;
    }
  }
  throw new Error('playwright-core not found; set PLAYWRIGHT_CORE_PATH or install playwright-core');
}

function resolveChromiumExe() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const localApp = process.env.LOCALAPPDATA || '';
  if (fs.existsSync(localApp)) {
    for (const folder of fs.readdirSync(localApp)) {
      if (!folder.endsWith('-playwright')) continue;
      const base = path.join(localApp, folder);
      for (const sub of fs.readdirSync(base)) {
        if (!sub.startsWith('chromium-')) continue;
        for (const exeSub of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']) {
          const p = path.join(base, sub, exeSub);
          if (fs.existsSync(p)) return p;
        }
      }
    }
  }
  return undefined;
}

const chromium = resolveChromium();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'tests', 'screenshots');
const executablePath = resolveChromiumExe();
fs.mkdirSync(output, { recursive: true });

const results = [];
async function check(name, action) {
  try {
    const detail = await action();
    results.push({ name, status: 'pass', detail });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, status: 'fail', error: error.stack || String(error) });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });
try {
  const orb = await browser.newPage({ viewport: { width: 80, height: 80 } });
  const panel = await browser.newPage({ viewport: { width: 410, height: 620 } });
  const errors = [];
  for (const page of [orb, panel]) {
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.addInitScript(() => {
      let api;
      const listeners = [];
      const hoverListeners = [];
      window.__testEmitSnapshot = snapshot => listeners.forEach(listener => listener(snapshot));
      window.__testEmitHoverSession = id => hoverListeners.forEach(listener => listener(id || null));
      window.__testSentHoverSessions = [];
      Object.defineProperty(window, 'watcherApi', {
        configurable: true,
        get: () => api,
        set(value) {
          api = value;
          const original = value.onSnapshot;
          const origOnHover = value.onHoverSession;
          const origHoverSession = value.hoverSession;
          let pinned = true;
          value.togglePin = async () => ({ pinned: (pinned = !pinned) });
          value.onSnapshot = callback => {
            listeners.push(callback);
            return original(callback);
          };
          value.onHoverSession = callback => {
            hoverListeners.push(callback);
            return origOnHover ? origOnHover(callback) : () => {};
          };
          value.hoverSession = id => {
            window.__testSentHoverSessions.push(id || null);
            return origHoverSession ? origHoverSession(id) : undefined;
          };
        }
      });
    });
  }
  await orb.goto(`${pathToFileURL(path.join(root, 'src/renderer/orb/orb.html')).href}?preview=1`);
  await panel.goto(`${pathToFileURL(path.join(root, 'src/renderer/panel/panel.html')).href}?preview=1`);
  await orb.waitForTimeout(350);
  await panel.waitForTimeout(250);

  await check('preview loads without errors', async () => {
    assert.deepEqual(errors, []);
    assert.equal(await orb.locator('.ring-segment').count(), 3);
    assert.equal(await panel.locator('.session-card').count(), 3);
  });

  await check('orb stable snapshot preserves segment nodes', async () => {
    const result = await orb.evaluate(async () => {
      const before = [...document.querySelectorAll('.ring-segment')];
      const snapshot = (await window.watcherApi.getInitialState()).snapshot;
      for (let i = 0; i < 100; i++) window.__testEmitSnapshot(snapshot);
      return { count: before.length, same: before.every((node, i) => node === document.querySelectorAll('.ring-segment')[i]) };
    });
    assert.equal(result.same, true, JSON.stringify(result));
    return result;
  });

  await check('core geometry angles cover 360, 294 and weighted segments', async () => {
    const palette = { alert: '#de5952', waiting: '#fec17c', runningRing: '#9c8fff' };
    const one = [{ id: 'a', status: 'running' }];
    const full = computeRingGeometry(one, false, palette).segments[0];
    const badged = computeRingGeometry(one, true, palette).segments[0];
    const many = computeRingGeometry([...one, { id: 'b', status: 'alert' }, { id: 'c', status: 'waiting' }], true, palette).segments;
    assert.deepEqual([full.shape, full.startDeg, full.spanDeg], ['circle', -90, 360]);
    assert.deepEqual([badged.startDeg, badged.spanDeg], [-75, 294]);
    assert.equal(many.length, 3);
    assert.ok(many.every(segment => Number.isFinite(segment.startDeg) && segment.spanDeg > 0));
    assert.ok(Math.abs(many.reduce((sum, segment) => sum + segment.spanDeg, 0) + 13.8 * 2 - 294) < 0.02);
  });

  await check('new ring segment grows from zero at target midpoint', async () => {
    const phases = await orb.evaluate(async () => {
      const original = (await window.watcherApi.getInitialState()).snapshot;
      const updated = structuredClone(original);
      const template = updated.ringGeometry.segments[0];
      updated.ringGeometry.segments.push({ ...template, id: 'new-motion-segment', startDeg: -45, spanDeg: 50 });
      updated.ringGeometry.glowArcs.push({ ...updated.ringGeometry.glowArcs[0], id: 'new-motion-segment' });
      window.__testEmitSnapshot(updated);
      const node = document.querySelector('[data-session-id="new-motion-segment"].ring-segment');
      const start = node.getAttribute('d');
      await new Promise(resolve => setTimeout(resolve, 110));
      const middle = node.getAttribute('d');
      await new Promise(resolve => setTimeout(resolve, 180));
      return { start, middle, end: node.getAttribute('d'), sameNode: node === document.querySelector('[data-session-id="new-motion-segment"].ring-segment') };
    });
    assert.ok(phases.start === null || phases.start === '', JSON.stringify(phases));
    assert.ok(phases.middle?.startsWith('M '), JSON.stringify(phases));
    assert.ok(phases.end?.startsWith('M '));
    assert.equal(phases.sameNode, true);
    return phases;
  });

  await check('orb matrix and badge anchor move together', async () => {
    await orb.mouse.move(26, 40);
    await orb.mouse.move(51, 40, { steps: 2 });
    await orb.waitForTimeout(30);
    const value = await orb.evaluate(() => ({
      matrix: getComputedStyle(document.getElementById('orb-motion')).transform,
      badge: getComputedStyle(document.getElementById('badge-anchor')).transform,
      badgeRect: document.getElementById('unread-badge').getBoundingClientRect().toJSON()
    }));
    const m = value.matrix.match(/matrix\(([^)]+)\)/)?.[1].split(',').map(Number);
    const b = value.badge.match(/matrix\(([^)]+)\)/)?.[1].split(',').map(Number);
    assert.ok(m && b, JSON.stringify(value));
    assert.ok(Math.abs(b[4] - (m[4] + (m[0] - 1) * 37 - m[2] * 37)) < 0.5, JSON.stringify(value));
    assert.ok(value.badgeRect.x >= 0 && value.badgeRect.right <= 80, JSON.stringify(value));
    assert.ok(value.badgeRect.y >= 0 && value.badgeRect.bottom <= 80, JSON.stringify(value));
    return value;
  });

  await check('orb rejects stale snapshot revisions', async () => {
    const state = await orb.evaluate(async () => {
      const base = structuredClone((await window.watcherApi.getInitialState()).snapshot);
      const newer = { ...base, revision: 200, orbSummary: { ...base.orbSummary, unreadCount: 7 } };
      const older = { ...base, revision: 199, orbSummary: { ...base.orbSummary, unreadCount: 3 } };
      window.__testEmitSnapshot(newer);
      window.__testEmitSnapshot(older);
      return document.getElementById('unread-badge').textContent;
    });
    assert.equal(state, '7');
  });

  await check('reduced motion settles new segment immediately', async () => {
    await orb.emulateMedia({ reducedMotion: 'reduce' });
    const value = await orb.evaluate(async () => {
      const base = structuredClone((await window.watcherApi.getInitialState()).snapshot);
      base.revision = 201;
      base.ringGeometry.segments.push({ ...base.ringGeometry.segments[0], id: 'reduced-segment', startDeg: -20, spanDeg: 55 });
      window.__testEmitSnapshot(base);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return document.querySelector('.ring-segment[data-session-id="reduced-segment"]')?.getAttribute('d');
    });
    assert.ok(value?.startsWith('M '), String(value));
    await orb.emulateMedia({ reducedMotion: 'no-preference' });
  });

  await check('99+ badge stays inside 80px viewport during motion', async () => {
    await orb.evaluate(async () => {
      const base = structuredClone((await window.watcherApi.getInitialState()).snapshot);
      base.revision = 202;
      base.orbSummary.unreadCount = 120;
      window.__testEmitSnapshot(base);
    });
    await orb.mouse.move(30, 40);
    await orb.mouse.move(58, 40, { steps: 2 });
    await orb.waitForTimeout(35);
    const rect = await orb.locator('#unread-badge').boundingBox();
    assert.equal(await orb.locator('#unread-badge').textContent(), '99+');
    assert.ok(rect.x >= -0.5 && rect.y >= -0.5 && rect.x + rect.width <= 80.5 && rect.y + rect.height <= 80.5, JSON.stringify(rect));
    return rect;
  });

  await check('removal reverses from the in-flight arc on recovery', async () => {
    const phases = await orb.evaluate(async () => {
      const base = structuredClone((await window.watcherApi.getInitialState()).snapshot);
      base.revision = 203;
      window.__testEmitSnapshot(base);
      await new Promise(resolve => setTimeout(resolve, 350));
      const id = base.ringGeometry.segments[0].id;
      const node = [...document.querySelectorAll('.ring-segment')].find(item => item.dataset.sessionId === id);
      const removed = structuredClone(base);
      removed.revision = 204;
      removed.ringGeometry.segments = removed.ringGeometry.segments.filter(item => item.id !== id);
      removed.ringGeometry.glowArcs = removed.ringGeometry.glowArcs.filter(item => item.id !== id);
      window.__testEmitSnapshot(removed);
      await new Promise(resolve => setTimeout(resolve, 90));
      const shrinking = node.getAttribute('d');
      const recovered = structuredClone(base);
      recovered.revision = 205;
      window.__testEmitSnapshot(recovered);
      const reused = node === [...document.querySelectorAll('.ring-segment')].find(item => item.dataset.sessionId === id);
      await new Promise(resolve => setTimeout(resolve, 300));
      return { id, shrinking, final: node.getAttribute('d'), reused, connected: node.isConnected };
    });
    assert.equal(phases.reused, true, JSON.stringify(phases));
    assert.equal(phases.connected, true, JSON.stringify(phases));
    assert.ok(phases.shrinking?.startsWith('M ') && phases.final?.startsWith('M '), JSON.stringify(phases));
    assert.notEqual(phases.shrinking, phases.final);
    return phases;
  });

  await check('status change pulses only its own ring radius and glow', async () => {
    const phases = await orb.evaluate(async () => {
      const base = structuredClone((await window.watcherApi.getInitialState()).snapshot);
      base.revision = 206;
      window.__testEmitSnapshot(base);
      await new Promise(resolve => setTimeout(resolve, 270));
      const id = base.ringGeometry.segments[0].id;
      const target = [...document.querySelectorAll('.ring-segment')].find(item => item.dataset.sessionId === id);
      const other = [...document.querySelectorAll('.ring-segment')].find(item => item.dataset.sessionId !== id);
      const before = { target: target.getAttribute('d'), other: other.getAttribute('d'), status: target.getAttribute('data-status'), reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
      const changed = structuredClone(base);
      changed.revision = 207;
      changed.ringGeometry.segments[0].status = 'running';
      changed.ringGeometry.segments[0].color = '#9c8fff';
      const flash = [...document.querySelectorAll('.ring-flash')].find(item => item.dataset.sessionId === id);
      const samples = [];
      const observer = new MutationObserver(() => samples.push({ time: performance.now(), opacity: flash.getAttribute('opacity'), d: target.getAttribute('d') }));
      observer.observe(flash, { attributes: true });
      observer.observe(target, { attributes: true });
      window.__testEmitSnapshot(changed);
      await new Promise(resolve => setTimeout(resolve, 95));
      observer.disconnect();
      return { before, pulse: target.getAttribute('d'), other: other.getAttribute('d'), alpha: Number(flash.getAttribute('opacity')), status: target.getAttribute('data-status'), sameNode: target.isConnected, samples };
    });
    assert.equal(phases.sameNode, true);
    assert.notEqual(phases.pulse, phases.before.target, JSON.stringify(phases));
    assert.equal(phases.other, phases.before.other, JSON.stringify(phases));
    assert.ok(phases.alpha > 0, JSON.stringify(phases));
    return phases;
  });

  await check('settled and repeated snapshots write zero ring attributes', async () => {
    const writes = await orb.evaluate(async () => {
      const base = structuredClone((await window.watcherApi.getInitialState()).snapshot);
      base.revision = 208;
      window.__testEmitSnapshot(base);
      await new Promise(resolve => setTimeout(resolve, 450));
      const observer = new MutationObserver(() => {});
      observer.observe(document.getElementById('ring-segments'), { subtree: true, attributes: true });
      observer.observe(document.getElementById('inner-glow-layers'), { subtree: true, attributes: true });
      await new Promise(resolve => setTimeout(resolve, 80));
      const idle = observer.takeRecords().length;
      for (let revision = 209; revision < 309; revision++) {
        window.__testEmitSnapshot({ ...base, revision });
      }
      await new Promise(resolve => setTimeout(resolve, 80));
      const repeated = observer.takeRecords().length;
      observer.disconnect();
      return { idle, repeated };
    });
    assert.deepEqual(writes, { idle: 0, repeated: 0 });
    return writes;
  });

  await check('panel stable snapshot preserves card button and focus', async () => {
    const result = await panel.evaluate(async () => {
      const button = document.querySelector('.session-card [data-action="focus"]');
      button.focus();
      const snapshot = (await window.watcherApi.getInitialState()).snapshot;
      window.__testEmitSnapshot(snapshot);
      return { same: button === document.querySelector('.session-card [data-action="focus"]'), focused: document.activeElement === button };
    });
    assert.deepEqual(result, { same: true, focused: true });
    return result;
  });

  await check('pointer and keyboard activation switch pin once', async () => {
    const button = orb.locator('#orb-btn');
    const before = await orb.locator('#orb').getAttribute('data-pinned');
    await button.click();
    await orb.waitForTimeout(80);
    const afterPointer = await orb.locator('#orb').getAttribute('data-pinned');
    assert.notEqual(afterPointer, before);
    await button.focus();
    await orb.keyboard.press('Enter');
    await orb.waitForTimeout(80);
    assert.equal(await orb.locator('#orb').getAttribute('data-pinned'), before);
    await orb.keyboard.press('Space');
    await orb.waitForTimeout(80);
    assert.equal(await orb.locator('#orb').getAttribute('data-pinned'), afterPointer);
  });

  await check('panel hover syncs elastic ring bulge, supports rapid sweep & interruption, and settles to zero writes', async () => {
    const cards = panel.locator('.session-card');
    const cardIds = await cards.evaluateAll(list => list.map(n => n.dataset.id));
    assert.ok(cardIds.length >= 3);

    // 1. Panel card pointerover/pointerleave emits matching sessionId
    await cards.nth(0).hover();
    await panel.waitForTimeout(20);
    await cards.nth(1).hover();
    await panel.waitForTimeout(20);
    await panel.mouse.move(1, 1);
    await panel.waitForTimeout(20);
    const sent = await panel.evaluate(() => window.__testSentHoverSessions);
    assert.ok(sent.includes(cardIds[0]) && sent.includes(cardIds[1]) && sent.at(-1) === null, JSON.stringify(sent));

    // 2. Rapid sweep + same-segment interruption on orb springs ONLY targeted segments and settles cleanly
    const res = await orb.evaluate(async ([id0, id1, id2]) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const base = structuredClone((await window.watcherApi.getInitialState()).snapshot);
      base.revision = 401;
      window.__testEmitSnapshot(base);
      await wait(350);

      const seg0 = document.querySelector(`.ring-segment[data-session-id="${id0}"]`);
      const seg1 = document.querySelector(`.ring-segment[data-session-id="${id1}"]`);
      const flash0 = document.querySelector(`.ring-flash[data-session-id="${id0}"]`);
      const baseD0 = seg0.getAttribute('d');
      const baseD1 = seg1.getAttribute('d');

      // Rapid sweep across all three + immediate interruption on id0
      window.__testEmitHoverSession(id0);
      await wait(24);
      window.__testEmitHoverSession(id1);
      await wait(24);
      window.__testEmitHoverSession(id2);
      await wait(24);
      window.__testEmitHoverSession(id0);
      await wait(85);
      const midBulge0 = {
        d: seg0.getAttribute('d'),
        strokeW: Number(seg0.getAttribute('stroke-width')),
        flashAlpha: Number(flash0.getAttribute('opacity')),
        seg1AtMid: seg1.getAttribute('d'),
        sameNodes: seg0.isConnected && seg1.isConnected
      };

      // Interrupt mid-flight: release and re-enter same card rapidly
      window.__testEmitHoverSession(null);
      await wait(40);
      const midReleaseD = seg0.getAttribute('d');
      window.__testEmitHoverSession(id0);
      await wait(90);
      const reBulgeW = Number(seg0.getAttribute('stroke-width'));

      // Release and verify settles back to zero DOM writes
      window.__testEmitHoverSession(null);
      await wait(650);
      const observer = new MutationObserver(() => {});
      observer.observe(document.getElementById('ring-segments'), { subtree: true, attributes: true });
      await wait(80);
      const settledWrites = observer.takeRecords().length;
      observer.disconnect();

      return {
        baseD0,
        baseD1,
        midBulge0,
        midReleaseD,
        reBulgeW,
        finalD0: seg0.getAttribute('d'),
        finalW0: Number(seg0.getAttribute('stroke-width')),
        settledWrites
      };
    }, cardIds);

    assert.equal(res.midBulge0.sameNodes, true);
    assert.notEqual(res.midBulge0.d, res.baseD0, 'hovered segment must bulge outward');
    assert.ok(res.midBulge0.strokeW > 5.0, `expected widened stroke > 5.0, got ${res.midBulge0.strokeW}`);
    assert.ok(res.midBulge0.flashAlpha > 0.2, `expected flash glow alpha > 0.2, got ${res.midBulge0.flashAlpha}`);
    assert.ok(res.reBulgeW > 5.0, `re-interrupted same segment must spring outward cleanly, got ${res.reBulgeW}`);
    assert.equal(res.finalD0, res.baseD0, 'released segment settles back to rest radius');
    assert.equal(res.settledWrites, 0, 'settled hover state produces zero attribute writes');

    // 3. Reduced motion snaps hover highlight immediately without overshoot
    await orb.emulateMedia({ reducedMotion: 'reduce' });
    const red = await orb.evaluate(async (id0) => {
      window.__testEmitHoverSession(id0);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const seg0 = document.querySelector(`.ring-segment[data-session-id="${id0}"]`);
      const w = Number(seg0.getAttribute('stroke-width'));
      window.__testEmitHoverSession(null);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { hoveredW: w, restW: Number(seg0.getAttribute('stroke-width')) };
    }, cardIds[0]);
    await orb.emulateMedia({ reducedMotion: 'no-preference' });
    assert.ok(Math.abs(red.hoveredW - 5.75) < 0.05 && Math.abs(red.restW - 4.6) < 0.05, JSON.stringify(red));
    return { sentCount: sent.length, ...res.midBulge0, red };
  });

  await orb.screenshot({ path: path.join(output, 'orb-80.png') });
  await panel.screenshot({ path: path.join(output, 'panel-preview.png') });
  await check('no late renderer errors', async () => assert.deepEqual(errors, []));
} finally {
  await browser.close();
  fs.writeFileSync(path.join(output, 'motion-regression.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2), 'utf8');
}
if (results.some(result => result.status === 'fail')) process.exitCode = 1;
