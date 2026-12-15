/**
 * 入口。?room=CODE 走联机；否则进大厅（创建房间 / 加入房间 / 单人挑战 / 我的卡组）。
 * 单人模式在同一页面内创建本地 GameSession，不建立 WebSocket。
 */
import { UI } from './ui/app';
import { NetClient } from './net/client';
import { createLocalDuel } from './net/local';
import { AIController } from './net/ai-controller';
import { battleDeckCheck, battleDeckCode, importPresetDeck, openDeckManager } from './ui/decks';
import { openRulebook } from './ui/rules';
import { PRESETS, presetById } from './core/presets';
// 字段登记表也挂到全局：字段归属是设计者的数据，允许在控制台里临时补一条试效果
import { FIELD_CARDS } from './core/fields';
import { preloadCardArtQueue } from './ui/cardArt';
import { decodeDeckCode, defOfId } from './core/deck';
import { renderDisconnected, renderGate as gateView, renderLobby, orientationGateHtml, startReconnectCountdown } from './ui/view/lobby';

declare const process: undefined;

const params = new URLSearchParams(location.search);

(window as unknown as Record<string, unknown>).kapaiFields = { FIELD_CARDS }; // ui-copy-allow: 调试句柄，不渲染到界面

const room = params.get('room');

/** 进入大厅/房间前预热自己的卡组卡图；重复名称会由预载队列去重。 */
function preloadOwnDeckArt(code: string): void {
  const spec = decodeDeckCode(code);
  if (!spec) return;
  const names = [...spec.deck, ...spec.river].map((id) => defOfId(id)?.name ?? '');
  void preloadCardArtQueue(names, 4);
}
preloadOwnDeckArt(battleDeckCode());

/*
 * 手机端只支持横屏（2026-12-04）。竖屏时保留当前页面与连接，只盖一层
 * 旋转提示；旋转后由 CSS 自动撤掉。这里不尝试调用屏幕方向锁：
 * iOS Safari 及普通浏览器不允许网页强制锁定方向。
 */
const orientationGate = document.createElement('div');
orientationGate.className = 'orientation-gate';
orientationGate.setAttribute('role', 'dialog');
orientationGate.setAttribute('aria-modal', 'true');
orientationGate.setAttribute('aria-label', '请横屏游玩');
orientationGate.innerHTML = orientationGateHtml();
document.body.appendChild(orientationGate);
const syncOrientation = (): void => {
  // 用视口宽高判断，兼容 iOS 地址栏收缩；桌面窄窗口不显示旋转提示。
  const handheld = window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
  const portrait = handheld && window.innerHeight > window.innerWidth;
  document.documentElement.classList.toggle('portrait-gated', portrait);
  document.querySelector('#app')?.toggleAttribute('inert', portrait);
  orientationGate.setAttribute('aria-hidden', String(!portrait));
};
window.addEventListener('resize', syncOrientation, { passive: true });
window.addEventListener('orientationchange', () => window.setTimeout(syncOrientation, 120), { passive: true });
syncOrientation();

function genRoom(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return [...buf].map((n) => alphabet[n % alphabet.length]).join('');
}

function bootNet(code: string): void {
  const keyStored = (() => {
    try {
      return localStorage.getItem(`kapaiKey:${code}`) ?? ''; // ui-copy-allow: 本地存储键名，玩家不可见，改名会丢重连身份
    } catch {
      return '';
    }
  })();
  const ui = new UI();
  (window as unknown as Record<string, unknown>).kapai = ui; // ui-copy-allow: 调试句柄，不渲染到界面
  const net = new NetClient();
  ui.bindNet(net);
  /*
   * 地址栏与邀请链接一律用**本地连接时的房间码**（URL 参数），
   * 不用服务器回传的 net.room —— 服务器回传值一旦解析错（历史上
   * do.ts 取错下标回了字面量 'room'），地址栏就被污染成 ?room=room，
   * 刷新全废。
   */
  const roomCode = code.toUpperCase();
  // hello 带上我的对战卡组码：开局时双方各用自己的卡组（服务器整组校验）
  void net.connect(location.origin, roomCode, keyStored, '', battleDeckCode()).then(() => {
    const u = new URL(location.href);
    u.searchParams.set('room', roomCode);
    history.replaceState(null, '', u.toString());
    if (!keyStored) {
      // 新玩家：提示把链接发给对手
      ui.notifyWaiting(`${location.origin}${location.pathname}?room=${roomCode}`);
    }
  }).catch((e: Error) => {
    const app = document.getElementById('app')!;
    app.innerHTML = renderDisconnected({ code: roomCode, detail: String(e.message ?? e), seconds: 30 });
    document.getElementById('ncreconnect')?.addEventListener('click', () => location.reload());
    document.getElementById('nchome')?.addEventListener('click', () => {
      location.href = location.pathname;
    });
    startReconnectCountdown(app, 30, () => location.reload());
  });
}

// ---------------------------------------------------------------- 单人挑战

function bootSolo(): void {
  const aiDeck = presetById('preset-burn');
  if (!aiDeck?.code) {
    document.getElementById('app')!.innerHTML = '<div style="padding:40px">AI 预设卡组不可用，请返回大厅。</div>';
    return;
  }
  const seedBuf = new Uint32Array(1);
  crypto.getRandomValues(seedBuf);
  const duel = createLocalDuel(battleDeckCode(), aiDeck.code, seedBuf[0] || 1);
  const ui = new UI();
  (window as unknown as Record<string, unknown>).kapai = ui; // ui-copy-allow: 调试句柄，不渲染到界面
  ui.bindNet(duel.human, { solo: true });
  const ai = new AIController(duel, {
    onThinking: (thinking) => ui.setAIThinking(thinking),
  });
  ui.onHome = () => {
    ai.stop();
    duel.stop();
  };
  // 终局「再来一局」：走 ?solo=1 重新进场，避免在旧页面上叠加第二套 UI/AI
  ui.onRestart = () => {
    ai.stop();
    duel.stop();
    location.href = `${location.pathname}?solo=1`;
  };
  window.addEventListener('pagehide', () => {
    ai.stop();
    duel.stop();
  }, { once: true });
  duel.start();
}

// ---------------------------------------------------------------- 大厅

function goRoom(code: string): void {
  location.href = `${location.pathname}?room=${code}`;
}

/** 卡组就绪后真正进入对局：单人直接开局；联机已在房间地址上则连接，否则跳转。 */
function proceed(code: string, fromRoom: boolean, solo = false): void {
  if (solo) bootSolo();
  else if (fromRoom) bootNet(code);
  else goRoom(code);
}

/**
 * 进房间前统一拦一道（用户 2026-12-04）：
 * 没有合法对战卡组就停在拦截页，说明原因、给「去构建卡组」按钮，
 * 并列出三套预设卡组一键开打。判定与联机校验共用 core/deck 的 deckComplete。
 */
let gateTimer = 0;
let gateSig = '';

function enterRoom(code: string, fromRoom: boolean, solo = false): void {
  if (battleDeckCheck().ok) {
    proceed(code, fromRoom, solo);
    return;
  }
  renderGate(code, fromRoom, solo);
  if (!gateTimer) {
    // 玩家在卡组管理器里补好卡组后关掉面板，这里把拦截页刷新成「可以进房间」
    gateTimer = window.setInterval(() => {
      const app = document.getElementById('app');
      if (!app || !app.querySelector('.gatepanel')) {
        window.clearInterval(gateTimer);
        gateTimer = 0;
        return;
      }
      renderGate(code, fromRoom, solo);
    }, 700);
  }
}

function renderGate(code: string, fromRoom: boolean, solo = false): void {
  const app = document.getElementById('app')!;
  const chk = battleDeckCheck();
  const sig = `${chk.ok}|${chk.why}`;
  // 状态没变就不重绘 —— 否则会把玩家正在点的按钮换掉
  if (sig === gateSig && app.querySelector('.gatepanel')) return;
  gateSig = sig;
  app.innerHTML = gateView({
    ok: chk.ok,
    why: chk.why,
    code,
    solo,
    fromRoom,
    presets: PRESETS.map((p) => ({ id: p.id, name: p.name, hero: p.hero, style: p.style })),
  });
  const q = <T extends HTMLElement>(sel: string): T | null => app.querySelector<T>(sel);
  q<HTMLButtonElement>('#gatego')?.addEventListener('click', () => proceed(code, fromRoom, solo));
  q<HTMLButtonElement>('#gatebuild')?.addEventListener('click', () => openDeckManager());
  q<HTMLButtonElement>('#gateback')?.addEventListener('click', () => {
    window.clearInterval(gateTimer);
    gateTimer = 0;
    location.href = location.pathname;
  });
  app.querySelectorAll<HTMLButtonElement>('.gatepreset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = presetById(btn.dataset.preset ?? '');
      if (preset?.code) preloadOwnDeckArt(preset.code);
      if (importPresetDeck(btn.dataset.preset ?? '')) proceed(code, fromRoom, solo);
      else renderGate(code, fromRoom, solo);
    });
  });
}

function lobby(): void {
  const app = document.getElementById('app')!;
  app.innerHTML = renderLobby();
  app.querySelector<HTMLButtonElement>('#create')!.onclick = () => enterRoom(genRoom(), false);
  app.querySelector<HTMLButtonElement>('#solo')!.onclick = () => enterRoom('', false, true);
  const join = () => {
    const v = app.querySelector<HTMLInputElement>('#code')!.value.trim().toUpperCase();
    if (v.length >= 3) enterRoom(v, false);
  };
  app.querySelector<HTMLButtonElement>('#join')!.onclick = join;
  app.querySelector<HTMLInputElement>('#code')!.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') join();
  });
  app.querySelector<HTMLButtonElement>('#mydecks')!.onclick = () => openDeckManager();
  app.querySelector<HTMLButtonElement>('#rules')!.onclick = () => openRulebook();
}

if (room) enterRoom(room, true);
else if (params.get('solo')) enterRoom('', false, true);
else lobby();
