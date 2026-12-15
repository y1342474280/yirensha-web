/**
 * 客户端联机驱动。
 *
 * 职责只有两条：
 *  1. 收 `state` → 掩码视图水合成交界面认识的 GameState 形状 → 交给 UI 渲染
 *  2. 收 `ask` → 调 UI 的弹窗/提示条 → 把回答发回服务器
 *
 * 客户端**不跑规则**：出牌合法性只是本地提示（canPlay 对着视图算），
 * 真正的判定全在服务器。发出去的是"意图"，不是"结果"。
 */

import { hydrateView } from '../core/serialize';
import type { GameState } from '../core/state';
import type { DiceInfo, ResponseCtx, ResonCtx, TargetCtx, PickCtx, ChoiceCtx, ScryCtx } from '../core/io';
import type { CardId, PlayerId } from '../core/types';
import { AskKind, AnswerValue, ClientMsg, ServerMsg, IntentAction, isAskKind } from './protocol';

export interface NetHooks {
  onWelcome(seat: PlayerId, key: string, room: string, resumed: boolean, name: string): void;
  /**
   * `thinking` = 此刻正被引擎提问的座位（null = 没人）。
   * 对方作答期间我方界面要常驻「对方思考中」（用户 2026-10-22）。
   */
  onState(view: GameState, logTotal: number, gameOver: PlayerId | null, thinking: PlayerId | null): void;
  onAsk(qid: number, kind: AskKind, p: PlayerId, ctx: unknown): void;
  onDice(info: DiceInfo): void;
  onGameOver(winner: PlayerId): void;
  onOpp(online: boolean, name: string): void;
  onError(msg: string): void;
  onDead(msg: string): void;
  /** 连接中途断开（服务器关房/网络断/20 分钟无操作被踢）—— 不是握手失败 */
  onClosed(): void;
}

export class NetClient {
  private ws: WebSocket | null = null;
  view: GameState | null = null;
  me: PlayerId = 0;
  room = '';
  key = '';
  private hooks: NetHooks = {
    onWelcome: () => {},
    onState: () => {},
    onAsk: () => {},
    onDice: () => {},
    onGameOver: () => {},
    onOpp: () => {},
    onError: () => {},
    onDead: () => {},
    onClosed: () => {},
  };
  /** 此刻正被引擎提问的座位（对方思考中提示用；null = 没人） */
  thinking: PlayerId | null = null;
  private helloResolver: (() => void) | null = null;
  private helloRejecter: ((e: Error) => void) | null = null;
  /**
   * 心跳定时器（用户 2026-10-25：电脑端 3 分钟不操作就掉线）。
   *
   * 双方都不操作时链路上没有任何流量，Cloudflare 边缘会按空闲超时断开。
   * 25 秒一次 ping 保活；`ping` 在服务器侧不计入「无操作」计时。
   */
  private hb: ReturnType<typeof setInterval> | null = null;

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.hb = setInterval(() => this.send({ type: 'ping' }), 25_000);
  }

  private stopHeartbeat(): void {
    if (this.hb == null) return;
    clearInterval(this.hb);
    this.hb = null;
  }

  /** 接线事件（UI 就绪后调用，先于 connect） */
  setHooks(h: NetHooks): void {
    this.hooks = h;
  }

  connect(origin: string, room: string, key: string, name: string, deckCode = ''): Promise<void> {
    this.room = room;
    this.key = key;
    const url = `${origin.replace(/^http/, 'ws')}/api/room/${encodeURIComponent(room)}/ws`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;
      this.helloResolver = resolve;
      this.helloRejecter = reject;
      ws.addEventListener('open', () => {
        this.startHeartbeat();
        this.send({ type: 'hello', playerKey: key, name, deck: deckCode || undefined });
      });
      ws.addEventListener('message', (ev) => {
        let msg: ServerMsg;
        try {
          msg = JSON.parse(String(ev.data)) as ServerMsg;
        } catch {
          return;
        }
        this.onMessage(msg);
      });
      ws.addEventListener('close', () => {
        this.stopHeartbeat();
        if (this.helloRejecter) {
          const r = this.helloRejecter;
          this.helloRejecter = null;
          r(new Error('无法连接服务器（房间不存在或网络不通）'));
          return;
        }
        // 握手成功之后的断连：服务器关房 / 网络断 / 无操作被踢 —— 告知界面
        this.hooks.onClosed();
      });
      ws.addEventListener('error', () => {
        /* close 事件会跟着来，reject 在那里统一处理 */
      });
    });
  }

  get online(): boolean {
    return this.ws != null && this.ws.readyState === WebSocket.OPEN;
  }

  send(msg: ClientMsg): void {
    if (this.online) this.ws!.send(JSON.stringify(msg));
  }

  /** `skill` 只给英雄主动技用（英雄技能没有卡实例，只能按名字调） */
  intent(action: IntentAction, card?: CardId, skill?: string): void {
    this.send({ type: 'intent', action, card, skill });
  }

  answer(qid: number, value: AnswerValue): void {
    this.send({ type: 'answer', qid, value });
  }

  /** 本地传输直接投递服务器消息；WebSocket 路径也复用同一套解析后处理。 */
  receiveServerMessage(msg: ServerMsg): void {
    this.onMessage(msg);
  }

  /** 单机房间使用固定的本地座位令牌，不应覆盖联机重连凭据。 */
  protected shouldPersistWelcome(): boolean {
    return true;
  }

  private onMessage(msg: ServerMsg): void {
    switch (msg.type) {
      case 'welcome': {
        this.me = msg.seat;
        this.key = msg.playerKey;
        // 只采纳格式合法的房间码；异常回传不得覆盖连接时的房间
        // （历史上服务器回过字面量 'room'，污染了地址栏与凭据存储）
        if (/^[A-Z0-9]{3,8}$/.test(msg.room)) this.room = msg.room;
        // 重连凭据存本地：刷新页面自动回座；单机模式没有远端房间，不写该键。
        if (this.shouldPersistWelcome()) {
          try {
            localStorage.setItem(`kapaiKey:${this.room}`, msg.playerKey);
          } catch { /* 隐私模式忽略 */ }
        }
        const r = this.helloResolver;
        this.helloResolver = null;
        this.helloRejecter = null;
        if (r) r();
        this.hooks.onWelcome(msg.seat, msg.playerKey, msg.room, msg.resumed, msg.name);
        return;
      }
      case 'state': {
        this.view = hydrateView(msg.view as Record<string, unknown>);
        this.thinking = msg.thinking ?? null;
        this.hooks.onState(this.view, msg.logTotal, msg.gameOver, this.thinking);
        return;
      }
      case 'ask': {
        if (!isAskKind(msg.kind)) return;
        this.hooks.onAsk(msg.qid, msg.kind, msg.p, msg.ctx);
        return;
      }
      case 'dice':
        this.hooks.onDice(msg.info);
        return;
      case 'gameOver':
        this.hooks.onGameOver(msg.winner);
        return;
      case 'opp':
        this.hooks.onOpp(msg.online, msg.name);
        return;
      case 'error':
        this.hooks.onError(msg.msg);
        return;
      case 'dead':
        this.hooks.onDead(msg.msg);
        return;
      case 'roomfull':
        this.hooks.onError('房间已满（两人对坐中）');
        return;
    }
  }
}

/** 服务器提问上下文的类型窄化（协议层是联合类型，UI 侧各归各位） */
export type AskCtxByKind = {
  response: ResponseCtx;
  resonance: ResonCtx;
  target: TargetCtx;
  pick: PickCtx;
  choice: ChoiceCtx;
  scry: ScryCtx;
};
