#!/usr/bin/env node
/**
 * E2 & E3: Headless Chromium UI verification for settings.html, pet-menu.html, and index.html.
 *
 * Tests the REAL production Vite build (no source code forks) in HeadlessChrome:
 *   1. E2 Browser mode (no window.__TAURI__):
 *      - index.html renders builtin canvas without errors
 *      - settings.html hides #character-packs-panel (does not expose unavailable import controls)
 *   2. E2 Desktop mode (settings.html with mocked window.__TAURI__):
 *      - Renders installed external packs with pure text (XSS payload renders literally, 0 injected tags)
 *      - Handles very long pack/member names & duplicate member display names across packs cleanly
 *      - Checks minimum settings viewport width (360px): no horizontal overflow (scrollWidth <= clientWidth)
 *      - Distinct (packId, memberId) buttons send exact request_character_selection payload
 *      - Displays capability tags, pending hidden-window status ("显示桌宠后生效"), fallback reason, errors
 *      - Active pack uninstall button is disabled ("使用中"); switching to builtin re-enables & completes uninstall
 *      - Changing opacity / keyboardLayout does NOT reset active external pack back to builtin
 *      - Keyboard focusability & aria-pressed semantics
 *   3. E3 Custom pet menu (pet-menu.html with mocked window.__TAURI__):
 *      - Builtin mode: warm/cool theme, 3-level categorized submenu intact, exclusive action label flips
 *      - External member with 0 menu actions: #interact-trigger hidden, layout width collapses to root-only
 *      - External member with custom actions: #interact-trigger visible, #submenu-custom-interact populated,
 *        clicking emits close_pet_menu with { interactAction: { actionId, selectionVersion } }
 *      - Text scaling simulation (150% font size): 3-level menu fits measured layout without clipping
 *
 * Usage:
 *   node scripts/check-desktop-ui.mjs [--browser <path>]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowserBinary, launchChrome } from './headless-chrome.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const fullPath = path.join(rootDir, rel);
      if (!fullPath.startsWith(rootDir) || !fs.existsSync(fullPath)) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }
  close() {
    this.ws.close();
  }
}

async function withPage(port, width, height, initScript, fn) {
  const createResp = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = await createResp.json();
  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (initScript) {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
    }
    const evalJson = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `(async () => { ${expression} })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
        throw new Error(`Page eval failed: ${text}`);
      }
      return res.result?.value;
    };
    const goto = async (url) => {
      await cdp.send('Page.navigate', { url });
      await evalJson(`
        await new Promise((resolve) => {
          if (document.readyState === 'complete') return setTimeout(resolve, 60);
          window.addEventListener('load', () => setTimeout(resolve, 60), { once: true });
        });
      `);
    };
    return await fn({ cdp, goto, evalJson });
  } finally {
    cdp.close();
    await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {});
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

// Exercise the production index entry point. Only the desktop IPC, clock and
// pointer capture are simulated. Observe the actual canvas, never call the runtime.
function installPetMock(pack, mac = false) {
  const handlers = {};
  let ready;
  const startup = new Promise(resolve => { ready = resolve; });
  let version = 1;
  const packId = pack?.manifest.id ?? 'builtin.yierbubu';
  const prefs = {
    character: '一二', devicesFacePet: false, keyProjection: !pack, opacity: 100, powerSaving: false,
    accessories: pack ? {
      [packId + ':leaf:hat']: { enabled: true, variant: 'red' },
      [packId + ':bud:hat']: { enabled: true, variant: 'blue' },
    } : { 'builtin:airpodsMax': { enabled: true } },
  };
  const selection = memberId => ({ packId, memberId });
  const emit = (name, payload) => handlers[name]({ payload });
  const confirmations = [];
  const monitors = [];
  const restWindowCalls = [];
  window.__TAURI__ = {
    window: { getCurrentWindow: () => ({ listen: async (key, handler) => { handlers[key] = handler; } }) },
    core: { async invoke(command, args) {
      if (command === 'enter_rest_reminder_window') restWindowCalls.push('enter');
      if (command === 'leave_rest_reminder_window') restWindowCalls.push('leave');
      if (command === 'ai_status') return {
        revision: 0, preferences: { codex: false, claude: false, reactions: false, team: false },
        codex: { active: 0, pending: 0 }, claude: { active: 0, pending: 0 }, notice: null,
      };
      if (command === 'set_music_monitor') monitors.push(args);
      if (command === 'get_pet_settings') {
        await startup;
        return { preferences: prefs, sceneTop: 50, musicAvailable: true, lowPowerMode: mac ? false : undefined,
          inputEnabled: true, characterSelection: selection(pack ? 'leaf' : 'yier'), selectionVersion: version };
      }
      if (command === 'load_character_pack') return pack;
      if (command === 'set_character_selection') {
        if (args.requestSeq !== version) throw new Error('Bad request sequence');
        const snapshot = { ...args, version: ++version };
        emit('pet-character-selection', snapshot);
        return snapshot;
      }
      if (command === 'confirm_pet_exit') confirmations.push(performance.now());
    } },
  };
  window.runPetChecks = async () => {
    const check = (value, message) => { if (!value) throw new Error(message + ' at ' + now); };
    let now = 1000;
    let seq = 0;
    const tasks = new Map();
    performance.now = () => now;
    window.setTimeout = (fn, ms) => {
      tasks.set(++seq, { at: now + ms, fn });
      return seq;
    };
    window.requestAnimationFrame = fn => setTimeout(() => fn(now), 16);
    window.cancelAnimationFrame = window.clearTimeout = key => tasks.delete(key);
    function tick(ms) {
      const until = now + ms;
      let count = 0;
      while (tasks.size) {
        const [id, job] = [...tasks].sort((a, b) => a[1].at - b[1].at)[0];
        if (job.at > until) break;
        check(++count < 10000, 'Timer spin');
        tasks.delete(id);
        now = job.at;
        job.fn();
      }
      now = until;
    }
    const canvas = document.querySelector('#bear-scene');
    canvas.setPointerCapture = () => {};
    const ctx = canvas.getContext('2d');
    const clear = ctx.clearRect.bind(ctx);
    const transform = ctx.transform.bind(ctx);
    const fill = ctx.fill.bind(ctx);
    let frames = 0;
    let matrices = [];
    let hats = [];
    ctx.clearRect = (...args) => {
      // Keyboard patches and desk caches can also clear subrectangles.
      if (args[2] === 600 && args[3] >= 500) { frames++; matrices = []; hats = []; }
      clear(...args);
    };
    ctx.transform = (...args) => { matrices.push(args); transform(...args); };
    if (pack) ctx.fill = (...args) => {
      if (ctx.fillStyle === '#f30123' || ctx.fillStyle === '#3102ff') hats.push(ctx.fillStyle);
      fill(...args);
    };
    // A scale of 1 and a seat at (120,150) put the model origin at (180,168).
    const translated = dy => matrices.some(([a, , , d, x, y]) =>
      a === 1 && d === 1 && x === 180 && Math.abs(y - 168 - dy) < 0.01);
    const settle = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
    const switchTo = async memberId => {
      emit('pet-activate-selection', { requestSeq: version, selection: selection(memberId) });
      await settle();
    };
    if (!pack) {
      // Force a daytime phone idle and skip random short actions.
      Date.prototype.getHours = () => 12;
      Math.random = () => 0.9;
      ready();
      await settle();
      const label = () => canvas.getAttribute('aria-label');
      const wearing = member => check(label() === member + '戴着耳机坐在键盘和鼠标前', 'Expected headphones, got ' + label());
      const checkPhoneIdle = (member, headphoneStroke) => {
        emit('pet-input', { kind: 'activity' });
        tick(118000);
        wearing(member);
        music(true);
        tick(1999);
        check(label() === member + '正在听歌', 'Missing rhythm before phone idle');
        const stroke = ctx.stroke;
        const wornFrames = new Set();
        ctx.stroke = function (...args) {
          if (this.strokeStyle === headphoneStroke) wornFrames.add(frames);
          return stroke.apply(this, args);
        };
        const first = frames;
        tick(1);
        check(label().includes('玩手机'), 'Music changed phone idle deadline, got ' + label());
        music(false);
        tick(5000);
        check(label().includes('玩手机'), 'Phone idle stopped early');
        emit('pet-input', { kind: 'activity' });
        tick(700);
        ctx.stroke = stroke;
        check(frames > first && wornFrames.size === frames - first, 'Headphones disappeared during phone idle or exit');
        wearing(member);
      };
      // Phone and fishing alternate. Interrupt fishing while taking off the headphones.
      const interruptFishing = member => {
        emit('pet-input', { kind: 'activity' });
        tick(120000);
        check(label().includes('摘下耳机'), 'Fishing should still require take-off');
        emit('pet-input', { kind: 'activity' });
        tick(1000);
        wearing(member);
      };
      const requestAction = detail => canvas.dispatchEvent(new CustomEvent('pet-ai-action', { detail }));
      const requestResult = detail => canvas.dispatchEvent(new CustomEvent('pet-ai-result', { detail }));
      // A compatible action can start while putting on headphones. Its timer must survive.
      tick(3100);
      check(label().includes('戴上耳机'), 'Startup did not begin putting on headphones');
      requestAction('tea');
      check(label().includes('戴上耳机'), 'AI action interrupted an accessory transition');
      emit('pet-interact', 'tea');
      tick(1900);
      requestAction('boba');
      check(label().includes('喝热茶'), 'AI action interrupted a menu action');
      requestResult('aiCelebrate');
      canvas.dispatchEvent(new Event('pet-ai-stop'));
      check(label().includes('喝热茶'), 'Result interrupted a manual action');
      tick(100);
      check(label().includes('喝热茶'), 'Compatible action did not start');
      const actions = { start: 'tea', typing: 'none', command: 'none', testing: 'none',
        attention: 'cheekRub', end: 'stretch', passed: 'none', failed: 'none' };
      const requests = [];
      const collectRequest = event => requests.push(event.detail);
      canvas.addEventListener('pet-ai-action', collectRequest);
      emit('pet-ai-status', {
        revision: 1, preferences: { codex: true, claude: false, reactions: true, team: false, actions },
        codex: { active: 1, pending: 0 }, claude: { active: 0, pending: 0 }, notice: { tool: 'codex', kind: 'attention' },
      });
      canvas.removeEventListener('pet-ai-action', collectRequest);
      check(label().includes('喝热茶') && !requests.length, 'Approval interrupted a manual action');
      tick(6000);
      wearing('一二');

      const aiReactions = member => {
        const before = canvas.toDataURL();
        const pose = (id, description, result = false) => {
          if (result) requestResult(id);
          else requestAction(id);
          tick(515);
          check(label().includes(member) && label().includes(description), id + ' did not resolve for ' + member + ': ' + label());
          check(canvas.toDataURL() !== before, id + ' did not render');
        };
        const approval = () => check(label().includes('吹口哨'), 'Expected approval fallback: ' + label());
        pose('aiThink', '喝热茶');
        pose('aiType', '喝珍珠奶茶');
        check(!document.querySelector('#press-status').textContent.includes('按下'), 'Fallback generated real input');
        pose('aiRaise', '吹口哨');
        requestAction('aiType');
        approval();
        canvas.dispatchEvent(new Event('pet-ai-stop'));
        wearing(member);
        // A menu binding selected by the hook is automatic too.
        pose('tea', '喝热茶');
        pose('aiRaise', '吹口哨');
        canvas.dispatchEvent(new Event('pet-ai-stop'));
        wearing(member);
        pose('aiCelebrate', '喝可乐', true);
        requestResult('stretch');
        requestResult('aiFrustrated'); // The fallback requires taking off headphones.
        check(label().includes('喝可乐'), 'An incompatible result interrupted the current action');
        emit('pet-low-power', true);
        requestAction('aiThink');
        wearing(member);
        emit('pet-low-power', false);
        pose('aiType', '喝珍珠奶茶');
        emit('pet-input', { kind: 'backgroundKey', code: 'KeyD', down: true });
        tick(100);
        check(!label().includes('喝珍珠奶茶'), 'Real input did not interrupt the work fallback');
        requestAction('aiRaise');
        check(!label().includes('吹口哨'), 'AI interrupted real typing');
        emit('pet-input', { kind: 'backgroundKey', code: 'KeyD', down: false });
        tick(1300);
        wearing(member);

        // A native session reset may arrive instead of the matching key-up.
        // Hiding explicitly cancels a pose and never queues another one.
        requestAction('aiType');
        tick(320);
        emit('pet-visible', false);
        requestAction('aiCelebrate');
        emit('pet-visible', true);
        tick(180);
        wearing(member);
        emit('pet-input', { kind: 'backgroundKey', code: 'KeyF', down: true });
        tick(100);
        emit('pet-input', { kind: 'reset' });
        tick(1300);
        pose('aiRaise', '吹口哨');
        // Brief WebView occlusion preserves the pose. A long one must
        // neither restart an expired pose nor replay a hidden request.
        const occlude = ms => {
          Object.defineProperty(document, 'hidden', { value: true, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
          try {
            tick(ms);
            requestAction('aiFrustrated');
          } finally {
            delete document.hidden;
            document.dispatchEvent(new Event('visibilitychange'));
          }
        };
        occlude(250);
        approval();
        occlude(5000);
        tick(300);
        wearing(member);
        pose('aiThink', '喝热茶');
        canvas.dispatchEvent(new Event('pet-ai-stop'));
        wearing(member);
      };
      aiReactions('一二');
      const current = () => monitors.at(-1);
      check(current()?.enabled, 'Wearing headphones should start the media monitor');
      const music = (playing, generation = current().generation) => emit('pet-music', [generation, playing]);
      const dancing = () => check(label() === '一二正在听歌', 'Expected music, got ' + label());
      for (const id of [null, {}, 'unknown', 'sleep', 'headStack', 'nosePick', 'cheekRub']) {
        requestAction(id);
        wearing('一二');
      }
      emit('pet-low-power', true);
      requestAction('tea');
      wearing('一二');
      emit('pet-low-power', false);
      requestAction('tea');
      check(label().includes('喝热茶'), 'AI action did not use the current menu');
      emit('pet-input', { kind: 'activity' });
      tick(1200);
      wearing('一二');
      music(true);
      tick(650);
      wearing('一二');
      music(false);
      tick(300);
      wearing('一二');
      music(true);
      tick(900);
      dancing();
      requestAction('tea');
      dancing();
      let musicNotes = 0;
      const previousStroke = ctx.stroke;
      ctx.stroke = function (...args) {
        if (this.strokeStyle === '#ee8698' || this.strokeStyle === '#a482ce') musicNotes++;
        return previousStroke.apply(this, args);
      };
      const before = frames;
      tick(1000);
      check(musicNotes > 0, 'Music notes missing');
      check(frames - before >= 28 && frames - before <= 31, 'Music must have its own 30fps cadence');
      check(matrices.some(([a,b]) => Math.abs(b) > .01 && a > .9), 'No music tilt');
      const announcement = document.querySelector('#ai-announcement');
      canvas.addEventListener('pet-ai-action', collectRequest);
      const preferences = { codex: true, claude: true, reactions: true, team: false, actions };
      const notify = (revision, tool, kind, active, pending) => emit('pet-ai-status', {
        revision: revision + 1, preferences: { ...preferences, actions: { ...actions } }, notice: kind ? { tool, kind } : null,
        codex: { active, pending: 0 }, claude: { active: pending ? 1 : 0, pending },
      });
      const texts = [];
      const fillText = ctx.fillText;
      ctx.fillText = function (value, ...args) {
        texts.push(value);
        return fillText.call(this, value, ...args);
      };
      notify(1, 'claude', 'attention', 1, 2);
      notify(1, 'claude', 'attention', 1, 2);
      notify(0, 'codex', 'end', 0, 0);
      check(announcement.textContent.includes('2 项待确认') && requests.join() === 'cheekRub', 'Lost or repeated prompt');
      notify(2, 'codex', 'end', 0, 2);
      check(announcement.textContent.includes('待确认') && requests.length === 1,
        'Another session displaced a pending approval');
      canvas.dispatchEvent(new Event('pointerenter'));
      check(texts.includes('Codex 本轮已结束'), 'Missing last completed tool alongside pending prompt');
      canvas.dispatchEvent(new Event('pointerleave'));
      notify(3, 'claude', 'resume', 1, 1);
      check(!announcement.textContent && texts.at(-1) === '1', 'Missing remaining approval badge');
      canvas.dispatchEvent(new Event('pointerenter'));
      check(texts.includes('Codex · 1 个会话运行中') && texts.includes('Claude Code · 1 项待确认'), 'Missing hover details');
      canvas.dispatchEvent(new Event('pointerleave'));
      notify(4, 'claude', 'cancel', 1, 0);
      check(!announcement.textContent, 'Cancellation reported a failure');
      notify(5, 'codex', 'attention', 1, 0);
      check(announcement.textContent === 'Codex 等你确认', 'Missing transient prompt');
      tick(5100);
      check(!announcement.textContent, 'Transient prompt failed to expire');
      notify(6, 'codex', 'end', 0, 0);
      check(announcement.textContent === 'Codex 本轮已结束', 'Stop should not imply success');
      notify(7, 'codex', null, 0, 0);
      check(!announcement.textContent, 'Manual clear retained stale text');
      const agent = (revision, workers, kind) => emit('pet-ai-status', {
        revision, preferences: { ...preferences, team: true },
        codex: { active: 1, pending: 0, workers }, claude: { active: 0, pending: 0 },
        notice: { tool: 'codex', kind },
      });
      agent(9, 1, 'join');
      canvas.dispatchEvent(new Event('pointerenter'));
      check(texts.includes('Codex · 1 会话 · 1 子任务'), 'Subagent counted as a separate conversation');
      agent(10, 0, 'leave');
      check(!announcement.textContent, 'Subagent stop announced completion');
      canvas.dispatchEvent(new Event('pointerleave'));
      notify(10, 'codex', null, 0, 0);
      check(requests.join() === 'cheekRub,cheekRub,stretch', 'Unexpected motion for approval, stop or subagent');
      notify(11, 'codex', 'typing', 1, 0);
      notify(12, 'codex', 'failed', 0, 0);
      check(requests.length === 3 && announcement.textContent === 'Codex 本轮失败', 'Silent choices lost failure text');
      preferences.reactions = false;
      notify(13, 'codex', 'attention', 1, 0);
      check(requests.length === 3 && announcement.textContent === 'Codex 等你确认', 'Motion switch disabled reminders');
      notify(14, 'codex', null, 0, 0);
      preferences.reactions = true;
      ctx.fillText = fillText;
      dancing();
      const musicGeneration = current().generation;
      for (const powerSaving of [true, false]) {
        emit('pet-preferences', { ...prefs, powerSaving });
        const start = frames;
        tick(1000);
        check(Math.abs(frames - start - (powerSaving ? 15 : 30)) <= 1, 'Incorrect live music cadence');
        check(current().generation === musicGeneration, 'Power change restarted media monitoring');
        dancing();
      }
      // Simulate high refresh. The interaction owns redraws until it settles.
      const normalRAF = window.requestAnimationFrame;
      window.requestAnimationFrame = fn => setTimeout(() => fn(now), 1000 / 144);
      for (const powerSaving of [false, true]) {
        emit('pet-preferences', { ...prefs, powerSaving });
        const start = frames;
        const keycaps = new Set();
        for (let i = 0; i < 10; ++i) {
          for (const down of [true, false]) {
            emit('pet-input', { kind: 'backgroundKey', code: i % 2 ? 'KeyA' : 'KeyP', down });
            tick(50);
          }
          for (const canvas of document.querySelectorAll('#key-projections canvas')) keycaps.add(canvas);
        }
        check(keycaps.size === 6, 'Typing did not reuse the six projection canvases');
        const target = powerSaving ? 30 : 60;
        check(Math.abs(frames - start - target) <= 3, 'Unexpected 144Hz typing cadence: ' + (frames - start));
        tick(3000);
        const resumed = frames;
        tick(1000);
        check(Math.abs(frames - resumed - target / 2) <= 1, 'Music timer missing or duplicated after typing');
      }
      window.requestAnimationFrame = normalRAF;
      emit('pet-preferences', prefs);
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyK', down: true });
      tick(135);
      dancing();
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyK', down: false });
      music(false);
      tick(160);
      dancing();
      music(true);
      tick(400);
      dancing();
      music(false);
      tick(330);
      wearing('一二');
      music(true);
      tick(40);
      dancing();
      tick(650);
      music(false);
      tick(240);
      wearing('一二');
      tick(300);
      wearing('一二');
      const stopped = frames;
      tick(600);
      check(frames === stopped, 'Music kept rendering after fade-out');
      // Test the configured choice without relying on the optional action consumer.
      actions.attention = 'boba';
      notify(15, 'codex', 'attention', 1, 0);
      canvas.removeEventListener('pet-ai-action', collectRequest);
      check(requests.at(-1) === 'boba' && requests.length === 4, 'Ignored custom action choice');
      emit('pet-input', { kind: 'activity' });
      tick(1200);
      notify(16, 'codex', null, 0, 0);
      wearing('一二');

      // Exercise the same production settings in both standalone and combined builds.
      const overlay = [];
      ctx.fillText = function (value, ...args) {
        if (/Codex|Claude|待确认|^[1-9]$/.test(value)) overlay.push(value);
        return fillText.call(this, value, ...args);
      };
      canvas.addEventListener('pet-ai-action', collectRequest);
      Object.assign(actions, { command: 'tea', testing: 'boba', passed: 'stretch', failed: 'cheekRub' });
      tick(8100);
      notify(17, 'codex', 'command', 1, 0);
      check(requests.at(-1) === 'tea', 'Command action ignored');
      canvas.dispatchEvent(new Event('pointerenter'));
      check(overlay.some(s => s.includes('最近发起命令')), 'Missing command activity on hover');
      emit('pet-input', { kind: 'activity' });
      tick(8100);
      notify(18, 'codex', 'testing', 1, 0);
      check(overlay.some(s => s.includes('最近发起测试')) && requests.at(-1) === 'boba',
        'Test activity did not replace command activity');
      emit('pet-input', { kind: 'activity' });
      tick(1200);
      notify(19, 'claude', 'attention', 1, 2);
      check(announcement.textContent.includes('待确认'), 'Missing approval before mode change');
      // Release the previous action before expecting another one. The full
      // desktop intentionally ignores motion requests while a menu pose is busy.
      emit('pet-input', { kind: 'activity' });
      tick(1200);
      wearing('一二');
      preferences.actionsOnly = true;
      overlay.length = 0;
      notify(20, 'claude', null, 1, 2);
      canvas.dispatchEvent(new Event('pointerleave'));
      canvas.dispatchEvent(new Event('pointerenter'));
      let resultReactions = 0;
      const onResult = () => resultReactions++;
      canvas.addEventListener('pet-ai-result', collectRequest);
      canvas.addEventListener('pet-ai-result', onResult);
      const beforeSilentRequest = requests.length;
      notify(21, 'claude', 'attention', 1, 3);
      notify(22, 'codex', 'passed', 1, 3);
      check(!announcement.textContent && !overlay.length && resultReactions === 0
        && requests.length === beforeSilentRequest + 1 && requests.at(-1) === 'boba',
        'Overlay leaked in actions-only mode or a report displaced an approval');
      emit('pet-input', { kind: 'activity' });
      tick(1200);
      preferences.actionsOnly = false;
      notify(23, 'claude', null, 1, 3);
      check(overlay.includes('3') && overlay.some(s => s.includes('3 项待确认')), 'Lost pending approvals on mode toggle');
      canvas.dispatchEvent(new Event('pointerleave'));
      notify(24, 'claude', 'resume', 1, 0);
      const beforeReports = requests.length;
      notify(25, 'codex', 'passed', 0, 0);
      check(announcement.textContent === 'Codex 验收通过' && requests.at(-1) === 'stretch', 'Explicit success missing');
      notify(26, 'codex', 'checkfailed', 0, 0);
      check(announcement.textContent === 'Codex 验收未通过' && requests.at(-1) === 'cheekRub', 'Check failure missing');
      notify(27, 'codex', 'runfailed', 0, 0);
      check(announcement.textContent === 'Codex 本轮失败', 'Codex CLI error was not distinguished from check failure');
      check(resultReactions === 3 && requests.slice(beforeReports).join() === 'stretch,cheekRub,cheekRub',
        'Each report must deliver one result action with no separate stop or duplicate');
      canvas.removeEventListener('pet-ai-result', onResult);
      preferences.actionsOnly = true;
      preferences.reactions = false;
      notify(28, 'codex', 'end', 0, 0);
      check(announcement.textContent === 'Codex 本轮已结束', 'Disabling actions left text hidden');
      notify(29, 'codex', null, 0, 0);
      preferences.team = true;
      notify(30, 'codex', 'attention', 1, 0);
      notify(31, 'codex', 'start', 2, 0);
      check(announcement.textContent === 'Codex 等你确认', 'A parallel session displaced a transient prompt');
      notify(32, 'codex', 'end', 1, 0);
      check(announcement.textContent === 'Codex 等你确认', 'A parallel stop displaced a transient prompt');
      tick(5100);
      check(!announcement.textContent, 'Parallel activity extended a transient prompt');
      notify(33, 'codex', 'attention', 1, 0);
      notify(34, 'codex', 'start', 1, 0);
      check(!announcement.textContent, 'A new turn retained its old transient prompt');
      emit('pet-ai-status', {
        revision: 36, preferences, notice: { tool: 'claude', kind: 'attention' },
        codex: { active: 1, pending: 1 }, claude: { active: 1, pending: 1 },
      });
      check(announcement.textContent === '还有 2 项待确认', 'Missing two-tool approval summary');
      notify(36, 'codex', 'resume', 1, 1);
      check(!announcement.textContent && overlay.at(-1) === '1', 'Stale count after the other tool resumed');
      emit('pet-ai-status', {
        revision: 38, preferences, notice: { tool: 'claude', kind: 'attention' },
        codex: { active: 1, pending: 0 }, claude: { active: 1, pending: 2 },
      });
      emit('pet-ai-status', {
        revision: 39, preferences, notice: { tool: 'claude', kind: 'start' },
        codex: { active: 1, pending: 0 }, claude: { active: 2, pending: 2 },
      });
      check(announcement.textContent === '还有 2 项待确认', 'A parallel session displaced a counted prompt');
      notify(39, 'codex', null, 0, 0);
      tick(8100);
      preferences.reactions = true;
      preferences.team = false;
      Object.assign(actions, { start: 'aiThink', typing: 'aiType', command: 'aiType', testing: 'aiType',
        attention: 'aiRaise', end: 'none', passed: 'aiCelebrate', failed: 'aiFrustrated' });
      const initialCount = requests.length;
      let stops = 0;
      const countStops = () => stops++;
      canvas.addEventListener('pet-ai-stop', countStops);
      notify(40, 'codex', 'start', 1, 0);
      tick(100);
      notify(41, 'codex', 'typing', 1, 0);
      notify(42, 'codex', 'testing', 1, 0);
      notify(43, 'claude', 'attention', 1, 1);
      notify(44, 'codex', 'passed', 1, 1);
      check(requests.slice(initialCount).join() === 'aiThink,aiType,aiRaise', 'Missed first work or displaced approval: ' + requests.slice(initialCount).join());
      notify(45, 'claude', 'resume', 1, 0);
      check(stops === 1, 'Resolved approval did not release its pose');
      notify(46, 'codex', 'end', 0, 0);
      check(requests.length === initialCount + 3, 'Normal Stop triggered a result');
      notify(47, 'codex', 'passed', 0, 0);
      notify(48, 'codex', 'runfailed', 0, 0);
      check(requests.slice(-2).join() === 'aiCelebrate,aiFrustrated', 'Explicit results lost their motions');
      preferences.reactions = false;
      notify(49, 'codex', null, 0, 0);
      check(stops === 2, 'Disabling reactions left a pose running');
      canvas.removeEventListener('pet-ai-stop', countStops);
      // A Space change can hide WebKit before the permission request arrives.
      // In actions-only mode this gesture is the entire notification.
      preferences.reactions = preferences.actionsOnly = true;
      const originalNow = Date.now;
      Date.now = () => now;
      let revision = 50;
      const prompt = (kind, pending) => notify(revision++, 'claude', kind, 0, pending);
      const occlude = () => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      };
      const uncover = () => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
      };
      try {
        const count = requests.length;
        const expected = count + Number(mac);
        occlude();
        prompt('attention', 1);
        tick(250);
        check(requests.length === count, 'Played an approval while WebKit was hidden');
        if (mac) emit('pet-exposed', true);
        uncover();
        check(requests.length === expected && (!mac || requests.at(-1) === 'aiRaise') && !announcement.textContent,
          'Lost or repeated an approval across native exposure and WebKit reveal');
        prompt('resume', 0);
        occlude();
        prompt('attention', 1);
        prompt('resume', 0);
        uncover();
        occlude();
        prompt('attention', 1);
        tick(3100);
        uncover();
        prompt('resume', 0);
        emit('pet-visible', false);
        prompt('attention', 1);
        emit('pet-visible', true);
        prompt('resume', 0);
        check(requests.length === expected, 'Replayed a resolved, expired or explicitly hidden approval');
        // A second tool can ask and finish while the first is still waiting.
        occlude();
        notify(revision++, 'codex', 'attention', 1, 0);
        notify(revision++, 'claude', 'attention', 1, 1);
        notify(revision++, 'claude', 'resume', 1, 0);
        tick(1600);
        uncover();
        check(requests.length === expected + Number(mac) && (!mac || requests.at(-1) === 'aiRaise'),
          'Incorrect reaction after one of two tools resumed');
        occlude();
        uncover();
        notify(revision++, 'codex', 'end', 0, 0);
        occlude();
        notify(revision++, 'codex', 'testing', 1, 0);
        uncover();
        occlude();
        prompt('attention', 1);
        preferences.reactions = false;
        prompt(null, 1);
        preferences.reactions = true;
        prompt(null, 1);
        uncover();
        check(requests.length === expected + Number(mac), 'Replayed a seen prompt, routine activity or disabled reaction');
        // The pending count is 1 in both cases. It matters which request survived.
        const approval = (kind, pending, pendingRevision, active = 1) => {
          const seq = ++revision;
          emit('pet-ai-status', {
            revision: seq, preferences, notice: kind ? { tool: 'codex', kind } : null,
            codex: { active, pending, pendingRevision: pendingRevision ?? seq }, claude: { active: 0, pending: 0 },
          });
          return seq;
        };
        const old = approval('attention', 1);
        const shown = requests.length;
        occlude();
        approval('attention', 2);
        approval('resume', 1, old);
        uncover();
        check(requests.length === shown, 'Resolving the new request replayed a previously visible prompt');
        occlude();
        const recent = approval('attention', 2);
        approval('resume', 1, recent);
        uncover();
        check(requests.length === shown + Number(mac), 'Resolving the previous request dropped a new prompt');
        tick(5100);
        occlude();
        approval('attention', 1, recent); // No request ID, the older count did not grow.
        approval('resume', 0, 0);
        uncover();
        check(requests.length === shown + 2 * Number(mac), 'Resolving an older request swallowed a transient prompt');
        // A different session expires silently while the new Claude prompt is still pending.
        const beforeExpiry = requests.length;
        occlude();
        notify(revision++, 'claude', 'attention', 1, 1);
        prompt(null, 1);
        uncover();
        check(requests.length === beforeExpiry + Number(mac), 'Silent expiry discarded an unrelated approval');
        prompt('resume', 0);
        occlude();
        prompt('attention', 1);
        prompt(null, 0);
        uncover();
        check(requests.length === beforeExpiry + Number(mac), 'A cleared approval survived a silent update');
        // One of two sessions of the same tool expires. The count is identical
        // in both cases, but only a request first seen while hidden can replay.
        const earlier = approval('attention', 1);
        const seenBefore = requests.length;
        occlude();
        approval('attention', 2, undefined, 2);
        approval(null, 1, earlier);
        uncover();
        check(requests.length === seenBefore, 'Silent expiry replayed the older approval');
        occlude();
        const newer = approval('attention', 2, undefined, 2);
        approval(null, 1, newer);
        uncover();
        check(requests.length === seenBefore + Number(mac), 'Silent expiry lost the newer approval');
      } finally {
        delete document.hidden;
        Date.now = originalNow;
      }
      // Without a paired renderer, overlapping work still reaches the single
      // action selected for the original event. End is not a success report.
      notify(revision++, 'codex', null, 0, 0);
      preferences.team = true;
      preferences.actionsOnly = false;
      actions.end = 'tea';
      tick(8100);
      const beforeGroup = requests.length;
      notify(revision++, 'codex', 'start', 2, 0);
      notify(revision++, 'codex', 'testing', 2, 0);
      notify(revision++, 'codex', 'end', 1, 0);
      notify(revision++, 'codex', 'end', 0, 0);
      check(requests.slice(beforeGroup).join() === 'aiThink,aiType,tea'
        && announcement.textContent === 'Codex 本轮已结束', 'Missing single fallback after a group event');
      preferences.reactions = preferences.team = false;
      notify(revision++, 'codex', null, 0, 0);
      emit('pet-input', { kind: 'activity' });
      tick(1500);
      canvas.removeEventListener('pet-ai-result', collectRequest);
      canvas.removeEventListener('pet-ai-action', collectRequest);
      ctx.fillText = fillText;
      wearing('一二');
      const stale = current().generation;
      music(true);
      const caps = [...document.querySelectorAll('#key-projections canvas')];
      emit('pet-visible', false);
      check(!document.querySelector('#key-projections canvas') && caps.every(c => !c.width && !c.height),
        'Hidden pet retained projection canvases');
      check(!current().enabled, 'Hidden pet still monitors music');
      emit('pet-visible', true);
      check(current().enabled && current().generation !== stale, 'No fresh music subscription on reveal');
      music(true, stale);
      tick(1100);
      wearing('一二');
      emit('pet-preferences', { ...prefs, musicMotion: false, musicNotes: false });
      check(current().enabled, 'Obsolete music preferences stopped monitoring');
      musicNotes = 0;
      music(true);
      tick(1600);
      dancing();
      check(musicNotes > 0, 'Obsolete music preferences suppressed notes');
      ctx.stroke = previousStroke;
      emit('pet-interact', 'tea');
      tick(1000);
      check(label().includes('喝热茶'), 'Music blocked a manually requested action');
      tick(7200);
      dancing();
      // A model change takes off the old pair first. Color changes keep the same pose.
      const originalStroke = ctx.stroke;
      const chooseBear = variant => emit('pet-preferences', { ...prefs, accessories: {
        'builtin:airpodsMax': { enabled: true, model: 'beihaiBear', variant: 'purple' },
        'builtin:beihaiBear': { enabled: true, variant },
      } });
      const strokes = new Set();
      const earTransforms = [];
      ctx.stroke = function (...args) {
        strokes.add(this.strokeStyle);
        if (Math.abs(this.lineWidth - 6.15) < .001 &&
          (this.strokeStyle === '#134b1e' || this.strokeStyle === '#b75e7d')) {
          earTransforms.push(this.getTransform());
        }
        return originalStroke.apply(this, args);
      };
      const checkCatBand = () => {
        const bounds = canvas.closest('.scene-stage').getBoundingClientRect();
        check(canvas.height === 550 && Math.abs(bounds.top - 50) < .05 && Math.abs(bounds.height - 500) < .05,
          'Extra space must sit above the original stage');
        const height = m => Math.hypot(m.c, m.d);
        const restingHeight = height(earTransforms.at(-1));
        music(true);
        tick(1500);
        dancing();
        earTransforms.length = 0;
        const gradient = ctx.createLinearGradient;
        let gradients = 0;
        ctx.createLinearGradient = function (...args) {
          gradients++;
          return gradient.apply(this, args);
        };
        tick(1450);
        ctx.createLinearGradient = gradient;
        check(gradients === 0, 'Stable listening pose recreated gradients');
        check(earTransforms.length >= 70 && earTransforms.length % 2 === 0, 'Cat ears missing during sway');
        const firstHeight = height(earTransforms[0]);
        check(Math.abs(firstHeight - restingHeight) < .001, 'Head size changed when music started');
        for (let i = 0; i < earTransforms.length; i += 2) {
          const left = earTransforms[i], right = earTransforms[i + 1];
          check(Math.abs(height(left) - firstHeight) < .001, 'Headband compressed during sway');
          const relative = left.inverse().multiply(right);
          check(Math.abs(relative.f) < .001, 'One cat ear slipped relative to the other');
        }
        music(false);
        tick(550);
        wearing('一二');
      };
      chooseBear('bear-cat-black');
      check(!current().enabled, 'Music still active during take-off');
      tick(1700);
      check(label().includes('戴上耳机'), 'Beihai did not replace Max');
      tick(1900);
      wearing('一二');
      check(strokes.has('#2df516'), 'Black cat lights missing');
      checkCatBand();
      strokes.clear();
      chooseBear('bear-cat-pink');
      wearing('一二');
      check(strokes.has('#b75e7d') && strokes.has('#ffffff') && !strokes.has('#2df516'), 'Pink cat lights mismatch');
      checkCatBand();
      // Sweep through both sides of the beat while gripping the mouse. The
      // shoulder must stay filled from the cheek to the forearm.
      music(true);
      tick(1500);
      for (let i = 0; i < 24; i++) {
        emit('pet-input', { kind: 'mouse', dx: i % 2 ? -4 : 4, dy: 0 });
        tick(75);
        if (i < 4) continue;
        dancing();
        const shoulder = ctx.getImageData(75, 345, 88, 55).data;
        for (let y = 0; y < 55; y++) {
          const x = Math.round(67 - y * .54);
          check(shoulder[(y * 88 + x) * 4 + 3] >= 240, 'Gap between mouse paw and shoulder');
        }
      }
      music(false);
      tick(1200);
      wearing('一二');

      const group = (active, workers, kind, pending = 0, enabled = true) =>
        canvas.dispatchEvent(new CustomEvent('pet-ai-group', {
          cancelable: true, detail: { active, workers, kind, pending, enabled },
        }));
      const phases = [];
      const capturePhase = event => phases.push(event.detail);
      canvas.addEventListener('pet-ai-team-action', capturePhase);
      group(1, 0, 'start');
      check(group(1, 1, 'join'), 'An unavailable pair consumed the solo action');
      check(group(1, 1, 'testing'), 'An unavailable review consumed the test action');
      group(1, 0, 'leave');
      check(group(0, 0, 'end'), 'An unavailable sign-off consumed the end action');
      check(phases.join() === 'teamCode,teamReview,teamHighFive', 'Lost phases: ' + phases);
      wearing('一二');
      group(2, 0, 'start');
      group(1, 0, 'cancel');
      check(!group(0, 0, 'end'), 'Cancelled group fell back to an end action');
      group(2, 0, 'start', 0, false);
      check(group(0, 0, 'end', 0, false), 'Disabled team option consumed a single end action');
      canvas.removeEventListener('pet-ai-team-action', capturePhase);
      wearing('一二');

      // Only EarPods should draw white cord cores.
      let cables = 0;
      let cableScale = 0;
      let cablePath;
      const buds = [];
      ctx.stroke = function (...args) {
        if (this.strokeStyle === '#a3aaba') {
          check(this.lineWidth === 1.625, 'EarPods cable outline is not half width');
          const { a, b } = this.getTransform();
          cableScale = Math.hypot(a, b);
          cablePath = args[0];
        } else if (cablePath && args[0] === cablePath) {
          check(this.strokeStyle === '#ffffff' && this.lineWidth === 1, 'EarPods cable core is not half width');
          cablePath = undefined;
          cables++;
        }
        if (this.strokeStyle === '#a0a6b3' && Math.abs(this.lineWidth - 1.05) < 0.001) {
          const { a, b, e, f } = this.getTransform();
          check(Math.abs(Math.hypot(a, b) / cableScale - 0.5) < 0.001, 'EarPods shell is not half size');
          buds.push([e / canvas.width, (f - 50) / 500]);
        }
        return originalStroke.apply(this, args);
      };
      emit('pet-preferences', { ...prefs, accessories: {
        'builtin:airpodsMax': { enabled: true, model: 'earPods', variant: 'purple' },
      } });
      tick(2000);
      check(label().includes('戴上耳机'), 'EarPods did not replace Beihai');
      emit('pet-visible', false);
      emit('pet-visible', true);
      wearing('一二');
      check(cables > 0, 'No EarPods wires rendered');
      emit('pet-interact', 'headStack');
      check(label().includes('叠叠乐'), 'EarPods delayed the jump for a separate take-off');
      tick(1500);
      buds.length = 0;
      tick(80);
      check(buds.length >= 2 && buds.at(-1)[1] < 0.6, 'EarPods missing before first paw contact');
      const [left, right] = buds.slice(-2);
      buds.length = 0;
      tick(300);
      check(buds.length >= 20, 'EarPods fall skipped intermediate frames');
      check(buds.at(-2)[0] < left[0] - 0.05 && buds.at(-1)[0] > right[0] + 0.05
        && buds.at(-2)[1] > left[1] + 0.12 && buds.at(-1)[1] > right[1] + 0.12,
        'EarPods did not separate and fall on the first landing');
      tick(300);
      cables = 0;
      tick(3000);
      check(!cables, 'EarPods reappeared during later bounces or the return jump');
      tick(4000);
      wearing('一二');
      check(cables > 0, 'EarPods were not put back on after head stack');
      checkPhoneIdle('一二', '#a3aaba');
      interruptFishing('一二');
      tick(121000);
      check(label().includes('玩手机'), 'Expected phone idle before changing models');
      emit('pet-preferences', prefs);
      tick(3800);
      check(label().includes('戴上耳机'), 'Max did not replace EarPods');
      cables = 0;
      tick(2000);
      wearing('一二');
      check(!cables, 'EarPods wires remained on Max');
      ctx.stroke = originalStroke;
      emit('pet-input', { kind: 'activity' });

      // Track the silver band in canvas coordinates, including its motion after contact.
      const stroke = ctx.stroke;
      let bandY;
      ctx.stroke = function (...args) {
        if (this.strokeStyle === '#f2f4f8' && this.lineWidth === 6) {
          bandY = (this.getTransform().transformPoint({ x: 119, y: 91 }).y - 50) / 500;
        }
        return stroke.apply(this, args);
      };
      emit('pet-interact', 'headStack');
      check(label().includes('叠叠乐'), 'Head stack waited for a separate take-off');
      tick(620);
      check(bandY > 0 && bandY < 0.6, 'Headphones missing during peek');
      const wornY = bandY;
      tick(180);
      check(bandY > wornY + 0.15, 'Visitor did not knock headphones down toward the keyboard');
      tick(260);
      bandY = undefined;
      tick(500);
      check(bandY === undefined, 'Headphones returned before landing');
      ctx.stroke = stroke;
      // Sample the middle of each 80 ms slot, starting at 1520 + 40 ms.
      const painted = [];
      const firstStackFrame = frames;
      const drawImage = ctx.drawImage;
      ctx.drawImage = () => { throw new Error('Head stack must use vector paths'); };
      for (let i = 0; i < 36; i++) {
        if (i) tick(80);
        painted.push(canvas.toDataURL());
      }
      ctx.drawImage = drawImage;
      check(frames - firstStackFrame === 35, 'Head stack redrew between poses');
      check(new Set(painted.slice(0, 5)).size === 5, 'Missing head stack poses');
      check(painted.every((p, i) => p === painted[i % 6]), 'Head stack timing drifted');
      tick(1300);
      check(label().includes('戴上耳机'), 'Headphones did not resume after the visitor left');
      tick(2000);
      wearing('一二');

      // A new menu choice waits for the entire exit, including the return to the wall.
      emit('pet-interact', 'headStack');
      tick(800);
      emit('pet-interact', 'tea');
      check(label().includes('叠叠乐'), 'Menu interrupted the falling headset');
      tick(4100);
      emit('pet-interact', 'cheekRub');
      tick(500);
      check(!label().includes('揉脸') && !label().includes('喝热茶'), 'Menu interrupted the return jump');
      tick(300);
      check(label().includes('正在揉脸'), 'Last menu choice did not run after head stack');
      tick(9000);
      wearing('一二');

      emit('pet-interact', 'cheekRub');
      check(label().includes('摘下耳机'), 'Manual action skipped take-off');
      // Take-off ends at 1550 ms. Input at 1551 ms precedes the next 16 ms frame.
      tick(1551);
      emit('pet-input', { kind: 'activity' });
      tick(32);
      check(label().includes('正在揉脸'), 'Manual action was lost or interrupted by putting headphones back on');
      tick(9000);
      wearing('一二');
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: true });
      check(document.querySelector('#key-projections').childElementCount > 0, 'Manual action kept keyboard locked');
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: false });
      tick(500);

      // Simulate Win+L lock screen where key-up is lost and backend emits reset.
      emit('pet-input', { kind: 'backgroundKey', code: 'MetaLeft', down: true });
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyL', down: true });
      tick(120);
      check(document.querySelector('#press-status').textContent.includes('按下'), 'Expected held key status before reset');
      emit('pet-input', { kind: 'reset' });
      tick(16);
      check(document.querySelector('#press-status').textContent === '', 'Reset did not clear stuck lock-screen keys');
      await switchTo('bubu');
      tick(300);
      check(label().includes('摘下耳机'), 'Switch skipped take-off');
      await switchTo('yier');
      tick(9000);
      wearing('一二');

      // Hold MetaLeft across a character-switch headphone take-off (which blocks input
      // without clearing held keys) and send reset mid-transition.
      emit('pet-input', { kind: 'backgroundKey', code: 'MetaLeft', down: true });
      tick(32);
      await switchTo('bubu');
      tick(300);
      check(label().includes('摘下耳机'), 'Switch skipped take-off');
      emit('pet-input', { kind: 'reset' });
      // Once take-off completes and handoff starts, input is unblocked before put-on runs.
      tick(1400);
      check(!document.querySelector('#press-status').textContent.includes('按下'), 'Unexpected press status before re-press');
      emit('pet-input', { kind: 'backgroundKey', code: 'MetaLeft', down: true });
      check(
        document.querySelector('#press-status').textContent.includes('按下'),
        'Reset during headphone transition did not clear held key',
      );
      emit('pet-input', { kind: 'backgroundKey', code: 'MetaLeft', down: false });
      tick(9000);
      wearing('布布');

      aiReactions('布布');
      requestAction('boba');
      check(label().includes('布布') && label().includes('奶茶'), 'Stale member used after handoff');
      emit('pet-input', { kind: 'activity' });
      tick(1200);
      wearing('布布');

      // Changing the preference during the peek must not start a second take-off or put-on.
      emit('pet-interact', 'headStack');
      tick(550);
      emit('pet-preferences', { ...prefs, accessories: { 'builtin:airpodsMax': { enabled: false } } });
      tick(250);
      check(label().includes('叠叠乐'), 'Accessory preference interrupted the peek');
      tick(7000);
      check(label() === '布布坐在键盘和鼠标前', 'Disabled headphones came back');
      emit('pet-preferences', prefs);
      tick(2200);
      wearing('布布');

      interruptFishing('布布');
      checkPhoneIdle('布布', '#2c2f37');

      // After cooldown, a roll at the 50% threshold must skip the entire idle period.
      tick(55000);
      emit('pet-input', { kind: 'activity' });
      Math.random = () => 0.5;
      for (let elapsed = 0; elapsed < 45000; elapsed += 1000) {
        tick(1000);
        wearing('布布');
      }
      const triggerRandomStack = () => {
        emit('pet-input', { kind: 'activity' });
        Math.random = () => 0.49; // Pass the shared roll and pick headStack in [8/17, 10/17).
        tick(24999);
        wearing('布布');
        tick(1);
        for (let elapsed = 25000; elapsed < 45000 && !label().includes('叠叠乐'); elapsed += 100) tick(100);
        check(label().includes('叠叠乐'), 'Idle did not trigger head stack');
        Math.random = () => 0.9;
      };
      triggerRandomStack();
      tick(1000);
      emit('pet-input', { kind: 'activity' });
      emit('pet-input', { kind: 'mouse', dx: 30, dy: 10 });
      tick(1600);
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: true });
      check(label().includes('叠叠乐'), 'Input interrupted a random head stack');
      check(!document.querySelector('#key-projections').childElementCount, 'Typing leaked into head stack');
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: false });
      tick(2200);
      emit('pet-input', { kind: 'activity' });
      tick(300);
      check(!label().includes('戴上耳机'), 'Input skipped the return jump');
      tick(2600);
      wearing('布布');

      // Input during the peek must not cancel the swat or override the accessory preference.
      tick(90000);
      emit('pet-input', { kind: 'activity' });
      tick(90000);
      triggerRandomStack();
      tick(400);
      emit('pet-preferences', { ...prefs, accessories: { 'builtin:airpodsMax': { enabled: false } } });
      emit('pet-input', { kind: 'activity' });
      tick(3000);
      check(label().includes('叠叠乐'), 'Activity interrupted the peek');
      tick(2500);
      check(label() === '布布坐在键盘和鼠标前', 'Head stack ignored disabled headphones');
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: true });
      check(document.querySelector('#key-projections').childElementCount > 0, 'Head stack kept keyboard locked');
      emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: false });
      emit('pet-preferences', prefs);
      tick(2200);
      wearing('布布');

      emit('pet-interact', 'stretch');
      tick(500);
      emit('pet-interact', 'tea');
      tick(2000);
      check(label().includes('喝热茶'), 'Superseded action displaced the new menu selection');
      tick(6000);
      wearing('布布');

      emit('pet-interact', 'headStack');
      tick(500);
      emit('pet-interact', 'tea');
      await switchTo('yier');
      tick(3600);
      check(label().includes('叠叠乐'), 'Handoff interrupted head stack');
      tick(1700);
      check(label().includes('正在交接给一二'), 'Handoff did not start after head stack');
      tick(7000);
      wearing('一二');

      Date.prototype.getHours = () => 1;
      emit('pet-input', { kind: 'activity' });
      tick(126000);
      check(label().includes('打瞌睡'), 'Late-night sleep never started');
      for (const powerSaving of [false, true, false]) {
        emit('pet-preferences', { ...prefs, powerSaving });
        const start = frames;
        tick(2000);
        check(Math.abs(frames - start - (powerSaving ? 16 : 30)) <= 1, 'Incorrect sleep cadence');
      }
      emit('pet-low-power', true);
      requestAction('aiRaise');
      check(label().includes('打瞌睡'), 'A suppressed approval woke the pet');
      emit('pet-low-power', false);
      requestResult('aiFrustrated');
      tick(450);
      check(label().includes('揉脸'), 'A sleeping pet missed the failure fallback');
      canvas.dispatchEvent(new Event('pet-ai-stop'));
      tick(126000);
      check(label().includes('打瞌睡'), 'Late-night sleep did not resume');
      requestAction('aiRaise');
      tick(600);
      check(label().includes('吹口哨'), 'A sleeping pet missed an approval');
      tick(6000); // Finish the reminder and put the headphones back on.
      wearing('一二');
      Date.prototype.getHours = () => 12;
      // Exercise the production idle dispatcher without the newer WebKit API.
      const hasOwn = Object.hasOwn;
      try {
        Object.hasOwn = undefined;
        tick(126000);
        check(/摸鱼|玩手机/.test(label()), 'Daytime idle did not start');
        requestResult('aiCelebrate');
        tick(450);
        check(label().includes('喝可乐'), 'A passive idle blocked the result fallback');
      } finally {
        Object.hasOwn = hasOwn;
      }
      emit('pet-input', { kind: 'activity' });
      tick(4000);
      wearing('一二');

      // Built-in rest reminder postpone button must stay clickable without replacing its text node mid-click.
      emit('pet-preferences', {
        ...prefs,
        restReminder: { enabled: true, minutes: 28, condition: 'interval', breakMinutes: 5, postponeMinutes: 3, idleResetMinutes: 5 },
      });
      emit('pet-rest-now');
      tick(5000);
      const restControls = document.querySelector('#rest-reminder-controls');
      const postponeBtn = document.querySelector('#rest-reminder-postpone');
      check(!restControls.hidden && !postponeBtn.hidden, 'Rest postpone controls did not appear');
      const btnRect = postponeBtn.getBoundingClientRect();
      check(btnRect.width > 0 && btnRect.height > 0, 'Rest postpone button has zero bounds');
      check(
        document.elementFromPoint(btnRect.left + btnRect.width / 2, btnRect.top + btnRect.height / 2) === postponeBtn,
        'Rest postpone button is covered at its center',
      );
      const initialBtnTextNode = postponeBtn.firstChild;
      postponeBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
      tick(1200);
      check(postponeBtn.firstChild === initialBtnTextNode, 'Rest postpone button text node replaced during click');
      postponeBtn.click();
      check(restControls.hidden && restWindowCalls.join() === 'enter,leave', 'Rest postpone did not leave centered rest window immediately: ' + restWindowCalls.join());
      tick(1500);
      // Also check postponing immediately during the initial 4s rubbing phase.
      tick(2500); // Allow headphones to finish putting back on after first rest.
      emit('pet-rest-now');
      tick(2500);
      check(!restControls.hidden && restWindowCalls.join() === 'enter,leave,enter', 'Second rest did not enter centered rest window: ' + restWindowCalls.join());
      postponeBtn.click();
      check(restControls.hidden && restWindowCalls.join() === 'enter,leave,enter,leave', 'Rubbing-phase postpone did not leave centered rest window immediately: ' + restWindowCalls.join());
      tick(1500);
      emit('pet-preferences', prefs);

      emit('pet-interact', 'headStack');
      tick(800);
      emit('pet-exit');
      tick(3000);
      check(confirmations.length === 1, 'Exit replayed take-off after the headphones were knocked off');
      return frames;
    }
    ready();
    await settle();
    check(translated(21), 'Missing external entrance');
    tick(480);
    check(!translated(21), 'Entrance did not finish');
    tick(1040);
    check(translated(17), 'Random action did not run');
    emit('pet-input', { kind: 'activity' });
    tick(48);
    check(translated(17), 'Input interrupted a protected random timeline');
    tick(1112);
    check(!translated(17), 'Random action ignored cooldown');
    const beforeBlink = frames;
    tick(130);
    check(frames > beforeBlink + 2, 'No blink while sitting still');
    tick(1800);
    check(translated(13), 'Idle threshold ignored');
    tick(500);
    check(translated(13), 'Looping idle ended');
    emit('pet-input', { kind: 'activity' });
    tick(48);
    check(!translated(13), 'Input did not stop idle');
    emit('pet-interact', { actionId: 'nod', version });
    tick(48);
    check(translated(19), 'Menu action missing');
    emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: true });
    tick(48);
    check(!translated(19), 'Keyboard did not interrupt menu action');
    emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: false });
    tick(300);
    const pointer = (type, dx = 0) => {
      const rect = canvas.closest('.scene-stage').getBoundingClientRect();
      canvas.dispatchEvent(new PointerEvent(type, {
        pointerId: 1, isPrimary: true, pointerType: 'mouse', bubbles: true,
        button: 0, buttons: type === 'pointerup' ? 0 : 1,
        clientX: rect.left + (360 + dx) * rect.width / 600,
        clientY: rect.top + 218 * rect.height / 500,
      }));
    };
    emit('pet-interact', { actionId: 'wave', version });
    tick(48);
    pointer('pointerdown');
    pointer('pointerup');
    emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: true });
    emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: false });
    emit('pet-interact', { actionId: 'wave', version });
    emit('pet-interact', { actionId: 'nod', version });
    tick(144);
    check(translated(15), 'Input or another menu action interrupted a protected timeline');
    tick(128);
    check(translated(19), 'Last queued menu action did not start after the timeline');
    emit('pet-input', { kind: 'activity' });
    pointer('pointerdown');
    pointer('pointerup');
    tick(48);
    check(translated(23), 'Click action missing');
    tick(300);
    pointer('pointerdown');
    tick(448);
    check(translated(25), 'Hold action missing');
    pointer('pointerup');
    tick(300);
    pointer('pointerdown');
    pointer('pointermove', 16);
    tick(48);
    check(translated(16), 'Drag ignored model scale');
    pointer('pointerup', 16);
    tick(300);
    check(hats.join() === '#f30123', 'Outgoing accessory missing before handoff');
    emit('pet-interact', { actionId: 'wave', version });
    emit('pet-interact', { actionId: 'nod', version });
    await switchTo('bud');
    tick(160);
    check(translated(15), 'Handoff interrupted a protected timeline');
    tick(320);
    check(translated(-18), 'Missing directional handoff');
    check(hats.join() === '#f30123,#3102ff', 'Handoff mixed member colors or lost the partner accessory');
    tick(400);
    check(canvas.getAttribute('aria-label') === '小芽' && !translated(-18), 'Handoff did not finish');
    check(hats.join() === '#3102ff', 'Incoming accessory missing after handoff');
    const idleFrames = frames;
    tick(4200);
    check(frames > idleFrames && frames < idleFrames + 24, 'Zero-action member must blink and sleep between blinks');
    const reminder = { enabled: true, minutes: 1, condition: 'interval' };
    emit('pet-preferences', { ...prefs, keyProjection: true, restReminder: reminder });
    tick(63048);
    const button = document.querySelector('#rest-reminder-acknowledge');
    check(!button.hidden, 'Zero-action member lost the rest prompt');
    emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: true });
    check(document.querySelector('#key-projections').childElementCount > 0, 'Rest prompt locked keyboard input');
    emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: false });
    button.click();
    check(button.hidden, 'Zero-action acknowledgement failed');
    await switchTo('leaf');
    check(translated(0) && !translated(21), 'Unregistered reverse direction must switch immediately');
    emit('pet-preferences', { ...prefs, restReminder: reminder });
    emit('pet-input', { kind: 'backgroundKey', code: 'KeyA', down: true });
    tick(60048);
    check(translated(27), 'Rest start hook missing');
    tick(3000);
    check(!button.hidden, 'Rest button missing');
    button.click();
    tick(48);
    check(button.hidden && translated(29), 'Rest acknowledgement hook missing');
    const start = now;
    emit('pet-exit');
    tick(3000);
    check(!confirmations.length, 'Long exit truncated');
    tick(2100);
    check(confirmations.length === 1 && confirmations[0] - start >= 5000, 'Exit confirmation missing');
    return frames;
  };
}

async function checkPetHost(port, baseUrl) {
  const root = path.join(REPO_ROOT, 'examples/character-packs/sprouts-starter');
  const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  const manifest = read('manifest.json');
  const models = Object.fromEntries(manifest.members.map(m => [m.model, read(m.model)]));
  for (const model of Object.values(models)) {
    model.accessories = [{
      id: 'hat', label: '帽子', z: 'overlay', layerId: 'head',
      variants: [
        { id: 'red', label: '红', palette: { hat: '#f30123' } },
        { id: 'blue', label: '蓝', palette: { hat: '#3102ff' } },
      ],
      shapes: [{ commands: [['M', 80, 40], ['L', 120, 20], ['L', 160, 40], ['Z']], fill: 'hat' }],
    }];
  }
  manifest.handoffs[0].partnerBehavior = { target: 'head.y', keyframes: [[0, 40], [520, 0]] };
  models['characters/a.json'].scale = 1;
  manifest.members[1].actions = [];
  const action = (id, trigger, dy, duration = 240, loop = false) => ({
    id, triggers: [trigger],
    behavior: { target: 'head.y', keyframes: [[0, dy], [duration, dy]], loop },
  });
  const pointer = gesture => ({ type: 'pointer', area: 'tip', gesture });
  manifest.members[0].actions = [
    action('enter', { type: 'entrance' }, 21, 400),
    action('leave', { type: 'exit' }, 31, 5000),
    action('sway', { type: 'idle', afterMs: 3000, loop: true }, 13),
    { ...action('flick', { type: 'random', intervalMs: 1000, chance: 1, cooldownMs: 9000 }, 17), interruptible: false },
    { ...action('wave', { type: 'menu' }, 15), interruptible: false },
    action('nod', { type: 'menu' }, 19, 240, true),
    action('click', pointer('click'), 23),
    action('hold', pointer('hold'), 25),
    { id: 'drag', triggers: [pointer('drag')], behavior: { bindings: [
      { input: 'drag.dx', range: [0, 40], target: 'head.y', values: [0, 40] },
    ] } },
    action('rest', { type: 'restReminder', phase: 'start' }, 27, 4000),
    action('ack', { type: 'restReminder', phase: 'acknowledge' }, 29),
  ];
  const init = '(' + installPetMock.toString() + ')(' + JSON.stringify({ manifest, models }) + ')';
  await withPage(port, 600, 550, init, async ({ goto, evalJson }) => {
    await goto(baseUrl + '/index.html');
    await evalJson('return window.runPetChecks()');
  });
}

async function runTests(port, baseUrl) {
  const results = [];

  // 1. Browser mode: index.html + settings.html without __TAURI__
  await withPage(port, 600, 500, null, async ({ goto, evalJson }) => {
    await goto(`${baseUrl}/index.html`);
    const info = await evalJson(`
      const canvas = document.querySelector('canvas');
      return { hasCanvas: !!canvas, w: canvas?.width ?? 0, h: canvas?.height ?? 0 };
    `);
    assert(info.hasCanvas && info.w > 0 && info.h > 0, `Browser index.html canvas failed: ${JSON.stringify(info)}`);
    results.push('browser-index-preview');
  });

  await withPage(port, 440, 720, null, async ({ goto, evalJson }) => {
    await goto(`${baseUrl}/settings.html`);
    const info = await evalJson(`
      const panel = document.querySelector('#character-packs-panel');
      const importBtn = document.querySelector('#import-pack-action');
      const radios = [...document.querySelectorAll('input[name="character"]')].map((r) => r.value);
      return {
        panelHidden: panel?.hidden === true,
        panelDisplay: panel ? getComputedStyle(panel).display : null,
        importVisible: importBtn ? importBtn.offsetParent !== null : false,
        radios,
      };
    `);
    assert(info.panelHidden && info.panelDisplay === 'none' && !info.importVisible, `Browser settings must hide pack panel: ${JSON.stringify(info)}`);
    assert(info.radios.includes('一二') && info.radios.includes('布布'), `Builtin radios missing: ${JSON.stringify(info)}`);
    results.push('browser-settings-hides-pack-panel');
  });

  // 2. Desktop mode: settings.html with mocked Tauri API at exact tauri.conf.json minWidth (340px)
  const settingsMockScript = `
    window.__mockState = {
      invokes: [],
      listeners: {},
      selection: { packId: 'example.sprouts', memberId: 'leaf' },
      selectionVersion: 2,
      deferNext: false,
      packs: [
        {
          id: 'example.sprouts',
          name: '超长角色包名称测试_SuperLongCharacterPackTitleForEllipsisOverflowCheck_0123456789',
          version: '1.0.0',
          author: '<img src=x onerror="window.__xss=1">Author',
          members: [
            { id: 'leaf', name: '小叶', supportedTriggers: ['pointer', 'menu', 'idle', 'random'], menuActions: [{ id: 'wiggle', label: '抖叶子' }],
              accessories: [{ id: 'hat', label: '帽子', defaultEnabled: true }, { id: 'bow', label: '蝴蝶结' }] },
            { id: 'bud', name: '超长成员名字测试_SuperLongMemberNameOverflowCheck', supportedTriggers: ['idle'], menuActions: [] }
          ]
        },
        {
          id: 'example.duplicate',
          name: '同名测试包',
          version: '0.2.0',
          author: 'Tester',
          members: [
            { id: 'dup_a', name: '小叶', supportedTriggers: [], menuActions: [] },
            { id: 'dup_b', name: '小豆', supportedTriggers: [], menuActions: [] }
          ]
        }
      ],
      emit(event, payload) {
        for (const fn of (this.listeners[event] || [])) fn({ payload });
      },
    };
    window.__TAURI__ = {
      window: {
        getCurrentWindow() {
          return {
            listen(event, cb) {
              (window.__mockState.listeners[event] ||= []).push(cb);
              return Promise.resolve(() => {});
            }
          };
        }
      },
      core: {
        async invoke(cmd, args) {
          window.__mockState.invokes.push({ cmd, args });
          if (cmd === 'ai_status' || cmd === 'set_ai_preferences' || cmd === 'clear_ai_sessions') {
            window.__mockState.ai = args?.preferences ?? window.__mockState.ai ??
              { codex: false, claude: false, reactions: false, team: false,
                actionsOnly: false, actions: { start: 'aiThink', typing: 'aiType', command: 'aiType', testing: 'aiType',
                  attention: 'aiRaise', end: 'none', passed: 'aiCelebrate', failed: 'aiFrustrated' } };
            return { preferences: window.__mockState.ai };
          }
          if (cmd === 'get_pet_settings') {
            return {
              appVersion: '0.3.0',
              musicAvailable: true,
              preferences: {
                character: '一二',
                scale: 1,
                opacity: 1,
                alwaysOnTop: true,
                keyProjection: true,
                powerSaving: false,
                devicesFacePet: true,
                keyboardLayout: '87',
                updateMode: 'manual',
                restReminder: { enabled: false, minutes: 30, condition: 'noFishing' }
              },
              characterSelection: window.__mockState.selection,
              selectionVersion: window.__mockState.selectionVersion,
              selectionFallbackReason: '上次使用的角色包已移除，已切回内置角色。',
              autostart: false,
              gameMode: false,
            };
          }
          if (cmd === 'list_character_packs') {
            return window.__mockState.packs;
          }
          if (cmd === 'request_character_selection') {
            if (window.__mockState.deferNext) {
              window.__mockState.deferNext = false;
              return { status: 'deferred', requestSeq: 10 };
            }
            window.__mockState.selection = args.selection;
            window.__mockState.selectionVersion += 1;
            queueMicrotask(() => {
              window.__mockState.emit('pet-character-selection', {
                selection: window.__mockState.selection,
                version: window.__mockState.selectionVersion,
              });
            });
            return { status: 'dispatched', requestSeq: 11 };
          }
          if (cmd === 'uninstall_character_pack') {
            if (window.__mockState.selection.packId === args.packId) {
              throw { code: 'PACK_IN_USE', message: '该角色包正在使用中' };
            }
            window.__mockState.packs = window.__mockState.packs.filter((p) => p.id !== args.packId);
            return null;
          }
          if (cmd === 'pick_character_pack_file') {
            return '/tmp/fake.ybpack';
          }
          if (cmd === 'install_character_pack') {
            throw { code: 'ARCHIVE_CORRUPT', message: '压缩包损坏', field: 'archive' };
          }
          if (cmd === 'set_pet_preference') {
            queueMicrotask(() => {
              window.__mockState.emit('pet-preferences', {
                character: '一二',
                scale: 1,
                opacity: args.change.kind === 'opacity' ? args.change.value : 1,
                alwaysOnTop: true,
                keyProjection: true,
                devicesFacePet: true,
                keyboardLayout: args.change.kind === 'keyboardLayout' ? args.change.value : '87',
                updateMode: 'manual',
                restReminder: { enabled: false, minutes: 30, condition: 'noFishing' }
              });
            });
            return null;
          }
          return null;
        }
      }
    };
  `;

  await withPage(port, 340, 760, settingsMockScript, async ({ goto, evalJson }) => {
    await goto(`${baseUrl}/settings.html`);
    const initial = await evalJson(`
      await new Promise((r) => setTimeout(r, 80));
      const panel = document.querySelector('#character-packs-panel');
      const cards = [...document.querySelectorAll('.pack-card')];
      const statusEl = document.querySelector('#pack-status');
      const injectedImgs = document.querySelectorAll('#character-pack-list img').length;
      const authorText = cards[0]?.querySelector('.pack-card-meta')?.textContent ?? '';
      const memberBtns = [...document.querySelectorAll('.pack-member-btn')];
      const activeUninstall = cards[0]?.querySelector('.pack-uninstall-btn');
      const inactiveUninstall = cards[1]?.querySelector('.pack-uninstall-btn');
      const switchBuiltin = document.querySelector('#switch-builtin-action');
      const overflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      return {
        panelVisible: panel && !panel.hidden,
        cardCount: cards.length,
        fallbackShown: statusEl?.textContent ?? '',
        injectedImgs,
        xssTriggered: Boolean(window.__xss),
        authorText,
        memberLabels: memberBtns.map((b) => ({ text: b.textContent, pressed: b.getAttribute('aria-pressed'), pack: b.closest('.pack-card')?.dataset.packId })),
        activeUninstallDisabled: activeUninstall?.disabled,
        activeUninstallText: activeUninstall?.textContent,
        inactiveUninstallDisabled: inactiveUninstall?.disabled,
        switchBuiltinVisible: switchBuiltin && !switchBuiltin.hidden,
        overflowX,
      };
    `);
    assert(initial.panelVisible, 'Desktop settings pack panel should be visible');
    const ai = await evalJson(`
      const panel = document.querySelector('#ai-settings');
      const controls = [...panel.querySelectorAll('input')];
      const bindings = document.querySelector('#ai-actions');
      const choices = [...bindings.querySelectorAll('select')];
      const off = controls.every(input => !input.checked) && bindings.hidden && controls[2].disabled;
      controls[0].click();
      await Promise.resolve();
      controls[1].click();
      await Promise.resolve();
      controls[0].click();
      await Promise.resolve();
      controls[2].click();
      await Promise.resolve();
      const only = panel.querySelector('[data-ai="actionsOnly"]');
      const valid = !bindings.hidden && !only.disabled && document.documentElement.scrollWidth <= document.documentElement.clientWidth
        && choices.every(s => [...s.options].filter(o => o.value.startsWith('ai')).every(o => o.text.startsWith('自动 · ')))
        && choices.map(s => s.value).join() === 'aiThink,aiType,aiType,aiType,aiRaise,none,aiCelebrate,aiFrustrated'
        && choices.every(s => [...s.options].map(o => o.value).join() === 'none,aiThink,aiType,aiRaise,aiCelebrate,aiFrustrated,tea,boba,cola,noodle,drumstick,cookie,cheekRub,stretch,whistle');
      only.click();
      await Promise.resolve();
      const attention = panel.querySelector('[data-ai-action="attention"]');
      for (const [kind, value] of [['start', 'cola'], ['passed', 'cookie']]) {
        const item = panel.querySelector('[data-ai-action="' + kind + '"]');
        item.value = value;
        item.dispatchEvent(new Event('change'));
        await Promise.resolve();
        if (window.__mockState.ai.actions[kind] !== value) return false;
      }
      attention.value = 'boba';
      attention.dispatchEvent(new Event('change'));
      await Promise.resolve();
      controls[2].click();
      await Promise.resolve();
      const saved = bindings.hidden && only.disabled && window.__mockState.ai.actionsOnly
        && window.__mockState.ai.actions.attention === 'boba';
      panel.querySelector('button').click();
      await Promise.resolve();
      return off && valid && saved && attention.value === 'boba' && !panel.hidden
        && !controls[0].checked && controls[1].checked && !controls[2].disabled
        && window.__mockState.invokes.at(-1).cmd === 'clear_ai_sessions';
    `);
    assert(ai, 'AI settings should default off, preserve the other tool, and support clearing');
    const powerToggle = await evalJson(`
      const input = document.querySelector('input[name="powerSaving"]');
      if (!input?.getClientRects().length || input.checked) return false;
      input.click();
      await new Promise(r => setTimeout(r, 20));
      return window.__mockState.invokes.some(({cmd, args}) =>
        cmd === 'set_pet_preference' && args.change.kind === 'powerSaving' && args.change.value === true);
    `);
    assert(powerToggle, 'Windows power saving should default to off and send the saved preference');
    assert(initial.cardCount === 2, `Expected 2 pack cards, got ${initial.cardCount}`);
    assert(initial.injectedImgs === 0 && !initial.xssTriggered, 'XSS payload must render as pure text');
    assert(initial.authorText.includes('<img src=x'), `Author text should render literal string: ${initial.authorText}`);
    assert(initial.fallbackShown.includes('已移除'), `Fallback reason missing: ${initial.fallbackShown}`);
    assert(initial.activeUninstallDisabled && initial.activeUninstallText === '使用中', 'Active pack uninstall must be disabled');
    assert(!initial.inactiveUninstallDisabled, 'Inactive pack uninstall must be enabled');
    assert(initial.switchBuiltinVisible, 'Switch-to-builtin button should be visible while external pack is active');
    assert(initial.overflowX <= 1, `Horizontal overflow at 340px minWidth viewport: ${initial.overflowX}px`);
    const toggles = await evalJson(`
      const checked = id => document.querySelector('[data-accessory-toggle="' + id + '"]').checked;
      const defaults = [checked('hat'), checked('bow')];
      window.__mockState.emit('pet-preferences', { accessories: {
        'example.sprouts:leaf:hat': { enabled: false },
        'example.sprouts:leaf:bow': { enabled: true },
      } });
      return [...defaults, checked('hat'), checked('bow')];
    `);
    assert(toggles.join() === 'true,false,false,true', 'Accessory defaults or saved overrides ignored: ' + toggles);

    // Verify duplicate display name ("小叶") in second pack selects (example.duplicate, dup_a)
    // and deferred hidden-window status shows "显示桌宠后生效"
    const interactRes = await evalJson(`
      window.__mockState.deferNext = true;
      const dupCard = document.querySelector('.pack-card[data-pack-id="example.duplicate"]');
      const dupLeafBtn = dupCard.querySelector('.pack-member-btn');
      dupLeafBtn.focus();
      const focusedOk = document.activeElement === dupLeafBtn;
      dupLeafBtn.click();
      await new Promise((r) => setTimeout(r, 60));
      const deferredMsg = document.querySelector('#pack-status').textContent;
      const lastReq = window.__mockState.invokes.filter((i) => i.cmd === 'request_character_selection').at(-1);

      // Now change keyboardLayout while external pack is active: must NOT reset active pack!
      const kb = document.querySelector('#keyboard-layout');
      kb.value = '104';
      kb.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const stillExternal = document.querySelector('.pack-card[data-pack-id="example.sprouts"]').dataset.active === 'true';

      // Trigger failed import to verify structured error announcement
      document.querySelector('#import-pack-action').click();
      await new Promise((r) => setTimeout(r, 60));
      const errMsg = document.querySelector('#pack-status').textContent;
      const errTone = document.querySelector('#pack-status').dataset.tone;

      // Switch back to builtin, then uninstall example.sprouts
      document.querySelector('#switch-builtin-action').click();
      await new Promise((r) => setTimeout(r, 80));
      const builtinSwitchHidden = document.querySelector('#switch-builtin-action').hidden;
      const uninstallBtn = document.querySelector('.pack-card[data-pack-id="example.sprouts"] .pack-uninstall-btn');
      const canUninstallNow = !uninstallBtn.disabled;
      uninstallBtn.click();
      await new Promise((r) => setTimeout(r, 80));
      const remainingCards = document.querySelectorAll('.pack-card').length;

      // Uninstall last remaining pack to verify empty-state hint is NOT truncated/clipped
      document.querySelector('.pack-card[data-pack-id="example.duplicate"] .pack-uninstall-btn').click();
      await new Promise((r) => setTimeout(r, 80));
      const emptyEl = document.querySelector('.pack-empty');
      const emptyStyle = emptyEl ? getComputedStyle(emptyEl) : null;
      const emptyClipped = emptyEl ? emptyEl.scrollWidth > emptyEl.clientWidth + 1 : true;
      const importBtn = document.querySelector('#import-pack-action');
      const importClipped = importBtn ? importBtn.scrollWidth > importBtn.clientWidth + 1 : true;

      return {
        focusedOk,
        deferredMsg,
        lastReq,
        stillExternal,
        errMsg,
        errTone,
        builtinSwitchHidden,
        canUninstallNow,
        remainingCards,
        emptyVisible: Boolean(emptyEl && emptyEl.textContent.includes('导入 .ybpack')),
        emptyWhiteSpace: emptyStyle?.whiteSpace ?? null,
        emptyClipped,
        importClipped,
      };
    `);
    assert(interactRes.focusedOk, 'Member button should accept keyboard focus');
    assert(interactRes.deferredMsg.includes('显示桌宠后生效'), `Expected deferred message, got: ${interactRes.deferredMsg}`);
    assert(
      interactRes.lastReq?.args?.selection?.packId === 'example.duplicate'
        && interactRes.lastReq?.args?.selection?.memberId === 'dup_a',
      `Duplicate display name button sent wrong ref: ${JSON.stringify(interactRes.lastReq)}`,
    );
    assert(interactRes.stillExternal, 'Changing keyboardLayout must not reset external pack to builtin');
    assert(interactRes.errTone === 'error' && interactRes.errMsg.includes('ARCHIVE_CORRUPT'), `Error notice mismatch: ${JSON.stringify(interactRes)}`);
    assert(interactRes.builtinSwitchHidden && interactRes.canUninstallNow && interactRes.remainingCards === 1, `Switch-back & uninstall flow failed: ${JSON.stringify(interactRes)}`);
    assert(
      interactRes.emptyVisible && interactRes.emptyWhiteSpace !== 'nowrap' && !interactRes.emptyClipped && !interactRes.importClipped,
      `Empty-state hint or import button clipped: ${JSON.stringify(interactRes)}`,
    );
    const headphones = await evalJson(`
      const control = type => document.querySelector('[data-accessory-' + type + '="airpodsMax"]');
      const choose = (type, value) => {
        const select = control(type);
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      };
      control('toggle').click();
      const initial = control('model').value;
      const labels = Array.from(control('model').options, option => option.textContent);
      choose('variant', 'purple');
      choose('model', 'beihaiBear');
      const styles = Array.from(control('variant').options, option => option.textContent);
      choose('variant', 'bear-cat-black');
      choose('model', 'earPods');
      const whiteOnly = control('model').value === 'earPods' && !control('variant');
      choose('model', 'beihaiBear');
      const bearColor = control('variant').value;
      choose('model', 'airpodsMax');
      return [...labels, initial, whiteOnly, control('variant').value, control('variant').options.length, bearColor, ...styles];
    `);
    assert(headphones.join() === 'BearPods Max,BearPods,北海巨熊,airpodsMax,true,purple,6,bear-cat-black,黑色,粉色,萌猫版黑色,萌猫版粉色',
      'Built-in model/variant mismatch: ' + headphones);
    const musicControls = await evalJson(`
      return !!document.querySelector('[name=musicMotion], [name=musicNotes], .music-hint')
        || /听歌律动|漂浮音符/.test(document.body.textContent);
    `);
    assert(!musicControls, 'Retired music controls still present');
    results.push('desktop-settings-pack-ui');
  });

  // 3. Desktop mode: pet-menu.html (builtin 3-level + 0-action external + custom-action external + 150% font scaling)
  const menuMockScript = `
    window.__menuMock = {
      state: {
        paused: false,
        character: '一二',
        isBuiltin: true,
        theme: 'warm',
        switchLabel: '叫布布来顶班',
        selectionVersion: 1,
        menuActions: [],
        restStatusLabel: '下次休息：约 28 分钟后（16:48）',
        restCanTriggerNow: true,
        expandLeft: false,
        layoutSeq: 1,
      },
      fitCalls: [],
      closedActions: [],
      listeners: {},
      emit(event, payload) {
        for (const fn of (this.listeners[event] || [])) fn({ payload });
      },
    };
    window.__TAURI__ = {
      window: {
        getCurrentWindow() {
          return {
            listen(event, cb) {
              (window.__menuMock.listeners[event] ||= []).push(cb);
              return Promise.resolve(() => {});
            }
          };
        }
      },
      core: {
        async invoke(cmd, args) {
          if (cmd === 'pet_menu_state') return window.__menuMock.state;
          if (cmd === 'fit_pet_menu') {
            window.__menuMock.fitCalls.push(args);
            return false;
          }
          if (cmd === 'close_pet_menu') {
            window.__menuMock.closedActions.push(args);
            return null;
          }
          return null;
        }
      }
    };
  `;

  await withPage(port, 600, 420, menuMockScript, async ({ goto, evalJson }) => {
    await goto(`${baseUrl}/pet-menu.html`);
    const menuChecks = await evalJson(`
      await new Promise((r) => setTimeout(r, 80));
      const builtinFit = window.__menuMock.fitCalls.at(-1);
      const builtinInteractVisible = !document.querySelector('#interact-trigger').hidden;
      const builtinTheme = document.documentElement.dataset.theme;
      const builtinSwitch = document.querySelector('#switch-character').textContent;
      const restStatusText = document.querySelector('#rest-status')?.textContent;
      const restNowEnabled = !document.querySelector('#rest-now')?.disabled;
      window.__menuMock.emit('pet-rest-status', '下次休息：约 27 分钟后（16:48）');
      const liveRestStatusText = document.querySelector('#rest-status')?.textContent;
      if (document.querySelector('#submenu-do [data-interact]')?.dataset.interact !== 'headStack') {
        throw new Error('Head stack should be first in the builtin action submenu');
      }

      // Switch to 0-action external member
      window.__menuMock.state = {
        paused: false,
        character: '一二',
        isBuiltin: false,
        theme: 'cool',
        switchLabel: '叫小芽来顶班',
        selectionVersion: 5,
        menuActions: [],
        expandLeft: false,
        layoutSeq: 2,
      };
      window.__menuMock.emit('pet-character-selection', {
        selection: { packId: 'example.zero', memberId: 'a' },
        version: 5,
      });
      await new Promise((r) => setTimeout(r, 80));
      const zeroInteractHidden = document.querySelector('#interact-trigger').hidden;
      const zeroTheme = document.documentElement.dataset.theme;
      const zeroSwitch = document.querySelector('#switch-character').textContent;
      const zeroFit = window.__menuMock.fitCalls.at(-1);

      // Fire pet-preferences while on 0-action external pack: must NOT overwrite switch label or theme
      window.__menuMock.emit('pet-preferences', { character: '布布' });
      await new Promise((r) => setTimeout(r, 40));
      const zeroSwitchAfterPrefs = document.querySelector('#switch-character').textContent;

      // Switch to external member with custom menu actions
      window.__menuMock.state = {
        paused: false,
        character: '一二',
        isBuiltin: false,
        theme: 'warm',
        switchLabel: '叫小芽来顶班',
        selectionVersion: 7,
        menuActions: [
          { id: 'wiggle', label: '抖抖叶子' },
          { id: 'stretch_leaf', label: '伸展枝条' },
        ],
        expandLeft: false,
        layoutSeq: 3,
      };
      window.__menuMock.emit('pet-character-selection', {
        selection: { packId: 'example.sprouts', memberId: 'leaf' },
        version: 7,
      });
      await new Promise((r) => setTimeout(r, 80));
      const customInteractVisible = !document.querySelector('#interact-trigger').hidden;
      const customFit = window.__menuMock.fitCalls.at(-1);
      // Open interact submenu & click second custom action
      document.querySelector('#interact-trigger').click();
      await new Promise((r) => setTimeout(r, 40));
      const customPanelVisible = !document.querySelector('#submenu-custom-interact').hidden;
      const customItems = [...document.querySelectorAll('#submenu-custom-interact [role="menuitem"]')];
      customItems[1].click();
      await new Promise((r) => setTimeout(r, 40));
      const dispatchedAction = window.__menuMock.closedActions.at(-1);

      // Simulate 150% Windows text scaling on 3-level builtin menu and confirm layout grows & has no clipping
      document.documentElement.style.fontSize = '24px';
      window.__menuMock.state = {
        paused: false,
        character: '布布',
        isBuiltin: true,
        theme: 'cool',
        switchLabel: '叫一二来顶班',
        selectionVersion: 8,
        menuActions: [],
        expandLeft: false,
        layoutSeq: 4,
      };
      window.__menuMock.emit('pet-character-selection', {
        selection: { packId: 'builtin.yierbubu', memberId: 'bubu' },
        version: 8,
      });
      await new Promise((r) => setTimeout(r, 80));
      const scaledFit = window.__menuMock.fitCalls.at(-1);
      const rootRect = document.querySelector('#menu-root').getBoundingClientRect();

      return {
        builtinFit,
        builtinInteractVisible,
        builtinTheme,
        builtinSwitch,
        restStatusText,
        restNowEnabled,
        liveRestStatusText,
        zeroInteractHidden,
        zeroTheme,
        zeroSwitch,
        zeroSwitchAfterPrefs,
        zeroFit,
        customInteractVisible,
        customFit,
        customPanelVisible,
        customItemLabels: customItems.map((b) => b.textContent),
        dispatchedAction,
        scaledFit,
        rootOverflow: document.querySelector('#menu-root').scrollHeight - Math.ceil(rootRect.height),
      };
    `);

    assert(menuChecks.builtinInteractVisible && menuChecks.builtinTheme === 'warm', `Builtin menu check failed: ${JSON.stringify(menuChecks)}`);
    assert(
      menuChecks.restStatusText === '下次休息：约 28 分钟后（16:48）'
        && menuChecks.restNowEnabled
        && menuChecks.liveRestStatusText === '下次休息：约 27 分钟后（16:48）',
      `Rest status in pet-menu failed: ${JSON.stringify(menuChecks)}`,
    );
    assert(menuChecks.zeroInteractHidden && menuChecks.zeroTheme === 'cool' && menuChecks.zeroSwitch === '叫小芽来顶班', `0-action external menu failed: ${JSON.stringify(menuChecks)}`);
    assert(menuChecks.zeroSwitchAfterPrefs === '叫小芽来顶班', 'pet-preferences must not clobber external pack menu label');
    assert(menuChecks.zeroFit.width < menuChecks.builtinFit.width - 100, `0-action menu width should collapse to root-only: ${menuChecks.zeroFit.width} vs ${menuChecks.builtinFit.width}`);
    assert(menuChecks.customInteractVisible && menuChecks.customPanelVisible, 'Custom interact submenu should open');
    assert(
      menuChecks.customItemLabels.join(',') === '抖抖叶子,伸展枝条',
      `Custom menu items mismatch: ${JSON.stringify(menuChecks.customItemLabels)}`,
    );
    assert(
      menuChecks.dispatchedAction?.action?.interactAction?.actionId === 'stretch_leaf'
        && menuChecks.dispatchedAction?.action?.interactAction?.selectionVersion === 7,
      `Custom menu action dispatch mismatch: ${JSON.stringify(menuChecks.dispatchedAction)}`,
    );
    assert(menuChecks.customFit.width > menuChecks.zeroFit.width && menuChecks.customFit.width < menuChecks.builtinFit.width, 'Custom 2-level width should sit between 1-level and 3-level');
    assert(menuChecks.scaledFit.width >= menuChecks.builtinFit.width && menuChecks.rootOverflow <= 1, `150% text scaling check failed: ${JSON.stringify(menuChecks)}`);
    results.push('desktop-pet-menu-dynamic-and-scaled');
  });

  await checkPetHost(port, baseUrl);
  results.push('desktop-main-vector-lifecycle');
  for (const mac of [false, true]) {
    await withPage(port, 600, 550, '(' + installPetMock.toString() + ')(null,' + mac + ')', async ({ goto, evalJson }) => {
      await goto(baseUrl + '/index.html');
      await evalJson('return window.runPetChecks()');
    });
    results.push(mac ? 'desktop-main-macos-exposure' : 'desktop-main-headphone-lifecycle');
  }
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  let browserPath = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--browser' && args[i + 1]) browserPath = args[++i];
  }
  const resolvedBrowser = findBrowserBinary(browserPath);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yierbubu-ui-dist-'));
  let server;
  let chrome;
  try {
    const windows = process.platform === 'win32';
    const npm = windows ? [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : [];
    execFileSync(windows ? process.execPath : 'npm', [...npm, 'run', 'build', '--', '--outDir', outDir], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    const started = await startStaticServer(outDir);
    server = started.server;
    chrome = await launchChrome(resolvedBrowser);
    const results = await runTests(chrome.port, started.baseUrl);
    console.log(`PASS desktop UI (E2/E3): ${results.length} suites passed (${results.join(', ')})`);
  } finally {
    await chrome?.close();
    server?.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
