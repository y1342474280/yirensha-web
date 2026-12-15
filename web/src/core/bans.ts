/**
 * 禁制（BAN）—— 判定与「无视禁制」的豁免策略。
 *
 * ## 禁制是什么
 *
 * 带【禁制】词条的牌，卡面多写一条**发动条件**：
 *
 * - 【绝处逢生】"禁制：受到 ≥12 点伤害"
 * - 【不可大意】"禁制：对方恢复生命时才能发动"
 * - 【笼鸟勿飞】"禁制：对方回合结束时才能发动"
 * - 【同花顺】"禁制：对方场上的牌不少于 3 张"
 * - 【百无禁忌】"禁制：本局对战触发禁制效果 > 3"
 *
 * 还有一类把禁制写成**代价/副作用**（【离烬不息】"禁制：将自己所有手牌破坏"、
 * 【众妙之门】"禁制：发动后，自身不再能发动任何状态牌"）。那不是门槛，
 * 由各自的卡效结算 —— 本文件只判"能不能发动"。
 *
 * ## 条件写在哪
 *
 * 两类，别重复实现：
 *
 * | 类型 | 例子 | 住在 |
 * |---|---|---|
 * | 可量化条件（墓地张数、手牌数、生命值、计数） | 同花顺 / 变废为宝 / 百无禁忌 | `requires.ts` |
 * | **时点**条件（"对方恢复生命时""受到 ≥12 伤害"） | 不可大意 / 笼鸟勿飞 / 绝处逢生 | 本文件的 `BANS` |
 *
 * ## 为什么要单独一层
 *
 * 因为禁制**可以被无视**，而且来源不止一种：
 *
 * | 来源 | 例子 | 语义 |
 * |---|---|---|
 * | 场上牌 | 百无禁忌 | 本局自己无视禁制 |
 * | 玩家标记 | 英雄技能 | 注册一条策略即可，**不用改 canPlay** |
 *
 * 英雄技能只要在 `setup()` 里 `registerBanWaiver(st, {...})`，所有禁制牌
 * 立刻对它放行；`all` 管整局、`once` 管单次。
 *
 * ⚠ 聚神与禁制**无关**（2026-10-20 用户裁定，【绝处逢生】删去了
 * "聚神：无视禁制"词条）：聚神只是"多付 1 点灵能换额外效果"的询问，
 * 由 `playCard` 的询问流程处理，不经过这一层。
 */

import { GameState, heroSk } from './state';
import { CardId, PlayerId } from './types';
import { PointCtx, TimingPoint } from './timing';

/** 禁制判定的上下文（`point` 为空表示"主动出牌"） */
export interface BanArgs {
  st: GameState;
  p: PlayerId;
  card: CardId;
  /** 从时点通道发动时是那个时点；主动出牌时为空 */
  point?: TimingPoint;
  ctx?: PointCtx;
  /** `checkRequirement` 的结果（禁制条件大多住在那儿） */
  req?: { ok: boolean; why: string };
}

/** 时点型禁制：`ok()` 为真表示"这一刻的禁制成立，可以发动" */
export interface BanDef {
  /** 卡面那句话（去掉"禁制："前缀），界面与日志直接显示 */
  label: string;
  ok: (a: BanArgs) => boolean;
}

/**
 * 豁免策略。
 *
 * - `all`  本局无视**全部**禁制（百无禁忌 / 英雄技能）
 * - `once` 这一次发动无视（更精细的英雄技能、一次性道具）
 */
export interface BanWaiver {
  id: string;
  all?: (st: GameState, p: PlayerId) => boolean;
  once?: (st: GameState, p: PlayerId, card: CardId, ctx?: PointCtx) => boolean;
}

const OK_BAN = { blocked: false, why: '', waived: 'none' } as const;
type Waived = 'none' | 'global' | 'skill';

/**
 * 注册一条豁免策略（英雄技能、装备、规则扩展都走这里）。
 *
 * 存在**对局状态**上而不是模块级数组：模块级会被下一局继承 ——
 * 上一把选了"无视禁制"的英雄，下一把换成别人还照样无视，是很难发现的脏状态。
 */
export function registerBanWaiver(st: GameState, w: BanWaiver): void {
  const i = st.banWaivers.findIndex((x) => x.id === w.id);
  if (i >= 0) st.banWaivers[i] = w;
  else st.banWaivers.push(w);
}

/** 撤掉一条（换英雄/测试收尾时用） */
export function unregisterBanWaiver(st: GameState, id: string): void {
  const i = st.banWaivers.findIndex((x) => x.id === id);
  if (i >= 0) st.banWaivers.splice(i, 1);
}

/**
 * 这张卡此刻有没有生效的"无视禁制"豁免（百无禁忌 / 英雄技能）。
 * 【编织命运】的连锁准入读它（2026-10-20 用户裁定：默认不能进连锁，
 * 触发了无视禁制才能进）。
 */
export function hasBanWaiver(st: GameState, p: PlayerId, card: CardId): boolean {
  return waiverFor({ st, p, card }).kind !== 'none';
}

export function banWaiverIds(st: GameState): string[] {
  return st.banWaivers.map((w) => w.id);
}

/**
 * 这次发动能不能无视禁制。
 *
 * 顺序：
 *  ① 玩家身上的"本局无视"（`ps.ignoreBans` —— 百无禁忌/英雄技能都落这里）
 *  ② 场上牌给的无视（【百无禁忌】在场）
 *  ③ 注册进来的策略（英雄技能）
 */
function waiverFor(a: BanArgs): { kind: 'none' | 'global' | 'skill'; why: string } {
  const { st, p, card, ctx } = a;
  if (st.p[p].ignoreBans) return { kind: 'global', why: '本局无视禁制（百无禁忌/技能）' };
  if (st.fieldHas(p, '百无禁忌')) {
    return { kind: 'global', why: '【百无禁忌】在场上，本局无视禁制' };
  }
  // 心灯状态是可序列化的规则事实；不能依赖 JSON 存档后丢失的闭包。
  const xindeng = heroSk(st, p);
  const xindengActive = xindeng.xindengCats.length > 0
    && (xindeng.xindengRevertTurn > st.turn
      // 旧存档使用 +1：不能在对手回合提前失效。
      || (xindeng.xindengRevertTurn === st.turn && st.active !== p));
  if (xindengActive && xindeng.xindengCats.includes(st.category(card))) {
    return { kind: 'skill', why: '本次无视禁制（红拂女·心灯）' };
  }
  for (const w of st.banWaivers) {
    if (w.all?.(st, p)) return { kind: 'global', why: `无视禁制（${w.id}）` };
    if (w.once?.(st, p, card, ctx)) return { kind: 'skill', why: `本次无视禁制（${w.id}）` };
  }
  return { kind: 'none', why: '' };
}

/**
 * 这张牌此刻的禁制状态。
 */
export function banStatus(a: BanArgs): {
  blocked: boolean;
  why: string;
  waived: Waived;
} {
  const { st, card } = a;
  /*
   * 【百无禁忌】"双方所有牌增加禁制：只能在自己主要阶段发动"（2026-10-20 批次）。
   * 发动后连**没有禁制词条**的牌也多出这条禁制 —— kw 闸门要为它让路。
   * 但 `req`（requires.ts 的量化条件）仍然只对带【禁制】词条的牌生效：
   * 否则"无视禁制"的豁免会把普通牌的**常规条件**（占卜没牌之类的硬前置）也豁免掉。
   */
  const isBanCard = st.hasKw(card, '禁制');
  const globalPhase = st.allCardsForbidden === true;
  if (!isBanCard && !globalPhase) return OK_BAN;

  const timeGate = BANS[st.name(card)];
  const reqFail = isBanCard && a.req != null && !a.req.ok ? a.req.why : null;
  const pointFail = timeGate != null && !timeGate.ok(a) ? `禁制不成立：${timeGate.label}` : null;
  const phaseFail = globalPhase && st.active !== a.p ? '禁制：只能在自己主要阶段发动' : null;
  // 条件成立（或这张卡的禁制条件住在 requires.ts 且已满足）
  const why = reqFail ?? pointFail ?? phaseFail;
  if (why == null) return OK_BAN;

  const w = waiverFor(a);
  if (w.kind !== 'none') {
    return { blocked: false, why: w.why, waived: w.kind };
  }
  return { blocked: true, why, waived: 'none' };
}

/**
 * 时点型禁制（键 = 卡名）。
 *
 * 只登记"条件是一个时刻"的那些；能用量化条件表达的都在 `requires.ts`。
 * 没登记的禁制牌 = 条件在 `requires.ts`。
 */
export const BANS: Record<string, BanDef> = {
  /** 「禁制：对方恢复生命时才能发动」 */
  不可大意: {
    label: '对方恢复生命时',
    ok: ({ p, point, ctx }) => point === 'heal' && ctx?.actor != null && ctx.actor !== p,
  },

  /** 「禁制：对方回合结束时才能发动」 */
  笼鸟勿飞: {
    label: '对方回合结束时',
    ok: ({ st, p, point, ctx }) => point === 'endStart' && (ctx?.actor ?? st.active) !== p,
  },

  /** 「禁制：受到 ≥12 点伤害」—— 这一击发生的那一刻才能发动 */
  绝处逢生: {
    label: '受到 12 点以上的伤害',
    ok: ({ p, point, ctx }) =>
      point === 'damage' && ctx?.actor === p && (ctx?.detail?.amount ?? 0) >= 12,
  },

  /**
   * 「禁制：辎重状态下才能发动」。
   * 辎重 = **宝具槽满即自动进入**（装备了 3 个宝具，用户 2026-10-20 规则原文）。
   * 可推导状态，不需要生命周期钩子 —— 拆掉一件宝具自动退出。
   */
  诸武百炼·镂金石: {
    label: '处于辎重状态（宝具槽满）',
    ok: ({ st, p }) => st.inBaggage(p),
  },
};
