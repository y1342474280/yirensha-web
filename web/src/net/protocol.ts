/**
 * 联机协议（客户端 ⇄ 服务器共用类型）。
 *
 * 结构只有四类消息：
 *  - hello / welcome：进门领座位
 *  - state：服务器下发"你能看到的世界"（掩码视图）
 *  - ask / answer：引擎的提问定向发给某个玩家，玩家答回来
 *  - intent：玩家主动动作（出牌/攻击/主动技/共鸣/余烬/结束回合）
 *
 * 设计约束：Target、ResponseOption、DiceInfo 等上下文都是纯 JSON ——
 * 引擎的提问上下文原样过网，客户端复用同一套弹窗代码。
 */

import type { CardId, PlayerId, Target } from '../core/types';
import type { ChoiceCtx, DiceInfo, PickCtx, ResponseCtx, ResonCtx, ScryAnswer, ScryCtx, TargetCtx } from '../core/io';

/** 引擎向某个玩家发起的提问类型（与 EngineIO 的六个 ask* 一一对应） */
export type AskKind = 'response' | 'resonance' | 'target' | 'pick' | 'choice' | 'scry';

/** 各提问类型对应的回答形状 */
export type AnswerValue =
  | CardId | null // response
  | boolean // resonance
  | Target | null // target
  | CardId[] // pick
  | number // choice
  | ScryAnswer; // scry

/** 玩家主动动作。`hero` = 发动英雄主动技（2026-10-21 英雄系统） */
export type IntentAction =
  | 'play'
  | 'attack'
  | 'active'
  | 'resonance'
  | 'ember'
  | 'hero'
  | 'timing'
  | 'endTurn';

// ---------------------------------------------------------------- 客户端 → 服务器

export type ClientMsg =
  /**
   * deck = 该玩家的「对战卡组码」（可选，见 core/deck.ts）。
   * 开局时双方各用自己的卡组；缺失/非法 → 服务器回 error 并用默认牌池。
   */
  | { type: 'hello'; playerKey: string; name?: string; deck?: string }
  | { type: 'answer'; qid: number; value: AnswerValue }
  /**
   * `card` 给 play / active / resonance / ember 用（卡实例 id）；
   * `skill` 给 hero 用（技能名 —— 英雄技能没有卡实例，界面只能按名字调）。
   */
  | { type: 'intent'; action: IntentAction; card?: CardId; skill?: string }
  | { type: 'rematch' }
  /**
   * 心跳（用户 2026-10-25：电脑端 3 分钟不操作就断线）。
   *
   * 对局里双方都不动时链路上完全没有流量，Cloudflare 边缘会按空闲
   * 超时掐断 WebSocket。25 秒一次 ping 只为保活，**不算玩家操作**，
   * 不影响 20 分钟无操作踢人。
   */
  | { type: 'ping' };

// ---------------------------------------------------------------- 服务器 → 客户端

export type ServerMsg =
  /** 进门：发座位与身份令牌（重连凭据） */
  | { type: 'welcome'; seat: PlayerId; playerKey: string; room: string; resumed: boolean; name: string }
  /** 房间满员（两人已在座） */
  | { type: 'roomfull' }
  /** 掩码视图。seq 单调递增，客户端丢弃旧序。 */
  | {
      type: 'state';
      seq: number;
      view: Record<string, unknown>;
      logTotal: number;
      gameOver: PlayerId | null;
      ended: boolean;
      /**
       * 此刻正被引擎提问的座位（null = 没人）。
       *
       * 用户 2026-10-22：对方思考"要不要响应"时，我方界面要常驻「对方思考中」，
       * 直到对方作答（放弃/响应）才消失 —— 否则界面静止像卡死。
       * 被问者自己靠 `ask` 消息弹响应条，这个字段是给**旁观那一方**看的。
       */
      thinking?: PlayerId | null;
    }
  /** 引擎提问：只发给被问的那个玩家 */
  | { type: 'ask'; qid: number; kind: AskKind; p: PlayerId; ctx: ResponseCtx | ResonCtx | TargetCtx | PickCtx | ChoiceCtx | ScryCtx }
  /** 运势判定动画（公开信息） */
  | { type: 'dice'; info: DiceInfo }
  | { type: 'gameOver'; winner: PlayerId }
  /** 房间不可恢复（服务器重启发生在结算中途） */
  | { type: 'dead'; msg: string }
  | { type: 'error'; msg: string }
  /** 对手上线/掉线 */
  | { type: 'opp'; online: boolean; name: string }
  /** 心跳回执（只用于保活，界面忽略） */
  | { type: 'pong' };

export function isAskKind(k: string): k is AskKind {
  return ['response', 'resonance', 'target', 'pick', 'choice', 'scry'].includes(k);
}
