/** 大厅 / 备战拦截 / 等待 / 断线 / 竖屏提示：页面级视图。 */

import { esc, ICON } from './format';

export function renderLobby(): string {
  return `<div class="lobbybg">
    <div class="lobby-shell">
      <div class="brand-block">
        <div class="brand-seal">异</div>
        <h1 class="brand-title">异人杀</h1>
        <p class="brand-sub">云海之上 · 论剑仙宫</p>
        <ul class="brand-facts">
          <li><b>2</b><span>人对局</span></li>
          <li><b>30</b><span>张主牌</span></li>
          <li><b>5</b><span>张牌河</span></li>
        </ul>
      </div>
      <div class="lobby-panel lobbypanel">
        <button class="lgbtn primary" id="create"><b>创建房间</b><small>生成邀请链接，等对手入座</small></button>
        <button class="lgbtn" id="solo"><b>单人挑战</b><small>对战玄机 AI</small></button>
        <div class="lgrow">
          <input id="code" class="lginput" inputmode="latin" autocomplete="off" placeholder="房间码" maxlength="8" aria-label="房间码" />
          <button class="lgbtn" id="join">加入</button>
        </div>
        <div class="lgfoot">
          <button class="lgbtn subtle" id="mydecks">我的卡组</button>
          <button class="lgbtn subtle" id="rules">游戏规则</button>
        </div>
      </div>
    </div>
  </div>`;
}

export interface GateOptions {
  ok: boolean;
  why: string;
  code: string;
  solo: boolean;
  fromRoom: boolean;
  presets: { id: string; name: string; hero: string; style: string }[];
}

export function renderGate(o: GateOptions): string {
  const where = o.solo ? '单人挑战' : `房间 ${esc(o.code)}`;
  return `<div class="lobbybg">
    <div class="lobby-shell gate-shell">
      <div class="brand-block compact">
        <div class="brand-seal">异</div>
        <h1 class="brand-title">异人杀</h1>
      </div>
      <div class="lobby-panel gatepanel">
        <h2 class="lgtitle">${o.ok ? '卡组就绪' : '先备一副卡组'}</h2>
        <p class="lgsub">${o.ok ? `对战卡组已通过校验，可以进入${where}` : '牌堆 30 张 + 牌河 5 张，并绑定一位英雄'}</p>
        <div class="gatemsg ${o.ok ? 'ok' : 'bad'}">${o.ok ? '✓ 已设为对战卡组' : `! ${esc(o.why)}`}</div>
        <div class="lgcol">
          ${
            o.ok
              ? `<button class="lgbtn primary" id="gatego">${o.solo ? '开始单人挑战' : `进入房间 ${esc(o.code)}`}</button>`
              : `<button class="lgbtn primary" id="gatebuild">去构建卡组</button>
                 <div class="gatelabel">或直接用预设开局</div>
                 <div class="gatepresets">${o.presets
                   .map(
                     (p) =>
                       `<button class="lgbtn gatepreset" data-preset="${p.id}"><span><b>${esc(p.name)}</b><small>${esc(
                         p.hero,
                       )}</small></span><em>${esc(p.style)}</em></button>`,
                   )
                   .join('')}</div>`
          }
          ${o.fromRoom || o.solo ? '<button class="lgbtn subtle" id="gateback">回大厅</button>' : ''}
        </div>
      </div>
    </div>
  </div>`;
}

export function renderWaiting(opts: { code: string; link: string }): string {
  return `<div class="waiting">
    <div class="wcard">
      <div class="whero">异 人 杀</div>
      <h1 class="wtitle">${opts.link ? '等待对手加入' : '正在连接'}</h1>
      <p class="wsub2">${opts.link ? '把邀请链接发给朋友，两人到齐自动开局' : '正在接入对局服务器'}</p>
      ${opts.code ? `<div class="wcode">${esc(opts.code)}</div><div class="wcodehint">房 间 码</div>` : ''}
      ${opts.link ? `<div class="wlink"><code>${esc(opts.link)}</code><button class="btn ghost" id="wcopy">复制链接</button></div>` : ''}
      <div class="wdots"><i></i><i></i><i></i></div>
      <button class="btn ghost" id="whome">返回大厅</button>
    </div>
  </div>`;
}

export interface DisconnectedOptions {
  /** 房间码：重连后仍坐原座位，必须让玩家看见自己断在哪一间 */
  code?: string;
  detail?: string;
  /** 自动重连倒计时（秒） */
  seconds?: number;
}

export function renderDisconnected(opts: DisconnectedOptions | string = {}): string {
  const o = typeof opts === 'string' ? { detail: opts } : opts;
  const seconds = Math.max(1, Math.round(o.seconds ?? 30));
  const detail = o.detail ?? '服务器关闭、网络中断，或长时间未操作被移出。重连会回到原座位。';
  return `<div class="waiting disconnect">
    <div class="wcard">
      <div class="wseal" aria-hidden="true">断</div>
      <h1 class="wtitle">连接已断开</h1>
      <p class="wsub2">${esc(detail)}</p>
      ${
        o.code
          ? `<div class="wcode">${esc(o.code)}</div><div class="wcodehint">房 间 码 · 座位凭据保存在本机</div>`
          : ''
      }
      <div class="wcount" role="timer" aria-live="polite">将在 <b data-reconnect-sec>${seconds}</b> 秒后自动重连</div>
      <div class="wactions">
        <button class="btn primary" id="ncreconnect">立即重连</button>
        <button class="btn ghost" id="nchome">返回大厅</button>
      </div>
    </div>
  </div>`;
}

/**
 * 断线页倒计时。返回清理函数；到 0 调用 onTimeout（默认刷新回原座位）。
 * 放在视图层是为了断线页只有一份（app.ts 与 main.ts 都用它）。
 */
export function startReconnectCountdown(
  root: HTMLElement,
  seconds: number,
  onTimeout: () => void,
): () => void {
  const el = root.querySelector<HTMLElement>('[data-reconnect-sec]');
  let left = Math.max(1, Math.round(seconds));
  if (el) el.textContent = String(left);
  const timer = window.setInterval(() => {
    left -= 1;
    if (el) el.textContent = String(Math.max(0, left));
    if (left <= 0) {
      window.clearInterval(timer);
      onTimeout();
    }
  }, 1000);
  return () => window.clearInterval(timer);
}

/** 竖屏闸门：只盖一层提示，不销毁页面与连接。 */
export function orientationGateHtml(): string {
  return `<div class="orientation-inner">
    <span class="orientation-icon">${ICON.rotate}</span>
    <h2>请旋转至横屏</h2>
    <p>横屏后即可继续对局</p>
  </div>`;
}
