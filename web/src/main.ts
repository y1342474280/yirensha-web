/**
 * 入口。?room=CODE 走联机；否则进大厅（创建房间 / 加入房间 / 我的卡组）。
 *
 * 2026-10-22：同屏热座模式已删除（用户决定，减少双模式维护负担）——
 * 这一层从此只有"大厅"和"联机对局"两种状态。
 */
import { UI } from './ui/app';
import { NetClient } from './net/client';
import { battleDeckCheck, battleDeckCode, importPresetDeck, openDeckManager } from './ui/decks';
import { openRulebook } from './ui/rules';
import { PRESETS } from './core/presets';
// 字段登记表也挂到全局：字段归属是设计者的数据，允许在控制台里临时补一条试效果
import { FIELD_CARDS } from './core/fields';

declare const process: undefined;

const params = new URLSearchParams(location.search);
(window as unknown as Record<string, unknown>).kapaiFields = { FIELD_CARDS };

const room = params.get('room');

function genRoom(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return [...buf].map((n) => alphabet[n % alphabet.length]).join('');
}

function bootNet(code: string): void {
  const keyStored = (() => {
    try {
      return localStorage.getItem(`kapaiKey:${code}`) ?? '';
    } catch {
      return '';
    }
  })();
  const ui = new UI();
  (window as unknown as Record<string, unknown>).kapai = ui;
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
    document.getElementById('app')!.innerHTML = `<div style="padding:40px;font-size:15px">
      ⚠ ${String(e.message ?? e)}<br><br>
      <button class="btn" onclick="location.href=location.pathname">回大厅</button></div>`;
  });
}

// ---------------------------------------------------------------- 大厅

function goRoom(code: string): void {
  location.href = `${location.pathname}?room=${code}`;
}

/** 卡组就绪后真正进房间：已经在房间地址上就直接开局，否则跳过去 */
function proceed(code: string, fromRoom: boolean): void {
  if (fromRoom) bootNet(code);
  else goRoom(code);
}

/**
 * 进房间前统一拦一道（用户 2026-12-04）：
 * 没有合法对战卡组就停在拦截页，说明原因、给「去构建卡组」按钮，
 * 并列出三套预设卡组一键开打。判定与联机校验共用 core/deck 的 deckComplete。
 */
let gateTimer = 0;
let gateSig = '';

function enterRoom(code: string, fromRoom: boolean): void {
  if (battleDeckCheck().ok) {
    proceed(code, fromRoom);
    return;
  }
  renderGate(code, fromRoom);
  if (!gateTimer) {
    // 玩家在卡组管理器里补好卡组后关掉面板，这里把拦截页刷新成「可以进房间」
    gateTimer = window.setInterval(() => {
      const app = document.getElementById('app');
      if (!app || !app.querySelector('.gatepanel')) {
        window.clearInterval(gateTimer);
        gateTimer = 0;
        return;
      }
      renderGate(code, fromRoom);
    }, 700);
  }
}

function renderGate(code: string, fromRoom: boolean): void {
  const app = document.getElementById('app')!;
  const chk = battleDeckCheck();
  const sig = `${chk.ok}|${chk.why}`;
  // 状态没变就不重绘 —— 否则会把玩家正在点的按钮换掉
  if (sig === gateSig && app.querySelector('.gatepanel')) return;
  gateSig = sig;
  const presets = PRESETS.map(
    (p) =>
      `<button class="lgbtn gatepreset" data-preset="${p.id}">${p.name} · ${p.hero}<small>${p.style}</small></button>`,
  ).join('');
  app.innerHTML = `
    <div class="lobbybg">
      <div class="lobbypanel gatepanel">
        <h1 class="lgtitle">${chk.ok ? '卡组就绪' : '先备一副卡组'}</h1>
        <div class="lgsub">${
          chk.ok ? `对战卡组已通过校验，可以进入房间 ${code}` : '对战需要一副合法的对战卡组：牌堆 30 张 + 牌河 5 张，并绑定一位英雄'
        }</div>
        <div class="gatemsg${chk.ok ? ' ok' : ''}">${chk.ok ? '✓ 已设为对战卡组' : `⚠ ${chk.why}`}</div>
        <div class="lgcol">
          ${
            chk.ok
              ? `<button class="lgbtn primary" id="gatego">进入房间 ${code}</button>`
              : `<button class="lgbtn primary" id="gatebuild">去构建卡组</button>
                 <div class="gatelabel">或者直接用一套预设卡组开局（导入后自动设为对战卡组）</div>
                 ${presets}`
          }
          ${fromRoom ? '<button class="lgbtn" id="gateback">回大厅</button>' : ''}
        </div>
      </div>
    </div>`;
  const q = <T extends HTMLElement>(sel: string): T | null => app.querySelector<T>(sel);
  q<HTMLButtonElement>('#gatego')?.addEventListener('click', () => proceed(code, fromRoom));
  q<HTMLButtonElement>('#gatebuild')?.addEventListener('click', () => openDeckManager());
  q<HTMLButtonElement>('#gateback')?.addEventListener('click', () => {
    window.clearInterval(gateTimer);
    gateTimer = 0;
    location.href = location.pathname;
  });
  app.querySelectorAll<HTMLButtonElement>('.gatepreset').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (importPresetDeck(btn.dataset.preset ?? '')) proceed(code, fromRoom);
      else renderGate(code, fromRoom);
    });
  });
}

function lobby(): void {
  const app = document.getElementById('app')!;
  app.innerHTML = `
    <div class="lobbybg">
      <div class="lobbypanel">
        <h1 class="lgtitle">异人杀</h1>
        <div class="lgsub">云海之上 · 论剑仙宫</div>
        <div class="lgcol">
          <button class="lgbtn primary" id="create">创建房间</button>
          <div class="lgrow">
            <input id="code" class="lginput" placeholder="房间码（4 位）" maxlength="8" />
            <button class="lgbtn" id="join">加入</button>
          </div>
          <button class="lgbtn" id="mydecks">我的卡组</button>
          <button class="lgbtn" id="rules">游戏规则</button>
        </div>
      </div>
    </div>`;
  app.querySelector<HTMLButtonElement>('#create')!.onclick = () => enterRoom(genRoom(), false);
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
else lobby();
