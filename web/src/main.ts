/**
 * 入口。?room=CODE 走联机；否则进大厅（创建房间 / 加入房间 / 我的卡组）。
 *
 * 2026-10-22：同屏热座模式已删除（用户决定，减少双模式维护负担）——
 * 这一层从此只有"大厅"和"联机对局"两种状态。
 */
import { UI } from './ui/app';
import { NetClient } from './net/client';
import { battleDeckCode, openDeckManager } from './ui/decks';
import { openRulebook } from './ui/rules';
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
  app.querySelector<HTMLButtonElement>('#create')!.onclick = () => {
    location.href = `${location.pathname}?room=${genRoom()}`;
  };
  const join = () => {
    const v = app.querySelector<HTMLInputElement>('#code')!.value.trim().toUpperCase();
    if (v.length >= 3) location.href = `${location.pathname}?room=${v}`;
  };
  app.querySelector<HTMLButtonElement>('#join')!.onclick = join;
  app.querySelector<HTMLInputElement>('#code')!.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') join();
  });
  app.querySelector<HTMLButtonElement>('#mydecks')!.onclick = () => openDeckManager();
  app.querySelector<HTMLButtonElement>('#rules')!.onclick = () => openRulebook();
}

if (room) bootNet(room);
else lobby();
