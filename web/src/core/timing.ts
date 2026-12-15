/**
 * 发动时机（Timing）。
 *
 * 有些卡写了「当……时才能发动」，这类卡**不能在出牌阶段主动打出**，
 * 只能在条件成立的那一刻作为连锁响应。
 *
 * 这和「连锁速度」是两件事：
 *  - 速度决定"能不能接在这个连锁后面"（数值比较）
 *  - 时机决定"这张卡是不是只在某种场合才合法"（语义条件）
 * 两者必须同时满足。
 *
 * 例：【卸力】是反制（速度 3），速度上什么都能接；
 *      但卡面写「当自己受到攻击伤害时才能发动」，
 *      所以没有攻击在连锁里时，它根本不该出现在选项里。
 */

import { GameState } from './state';
import { ChainLink, PlayerId } from './types';
import { hasBanWaiver } from './bans';
import { MODULE_TIMING } from './cards';

/**
 * 时点（Timing Point）。
 *
 * 这是"什么时候可以插一手"的统一表。三维度：
 *  ① **阶段时点** —— 每个阶段的开始/结束前各一个（9 个）
 *  ② **事件时点** —— 某件事发生的瞬间（卡发动、效果处理完、攻击、伤害、治疗、
 *     进墓地、装备上场……）
 *  ③ **连锁响应** —— 已经有连锁，只看速度能不能接（`respond`）
 *
 * 前两者走"时点询问"（`askAtPoint`），第三者走出牌/响应，最后都并入同一条连锁。
 *
 * ## 与游戏王的关系（只作参考，不照搬）
 *
 * 游戏王的时点表按"阶段 → 步骤 → 处理"排得很细（准备阶段/主要阶段 1/战斗阶段
 * 的伤害步骤有五小步/主要阶段 2/结束阶段），并配"优先权"决定谁先行动。
 * 本游戏没有召唤、没有战斗阶段（攻击是一次性宣告），所以：
 *  - 保留"阶段开始/结束前各一个时点"的对称结构（玩家可预期）
 *  - 把战斗阶段那一大坨压成两个事件时点：`attack`（宣告攻击）
 *    与 `damage`（伤害实际发生）
 *  - 增加本游戏特有的时点：余烬/共鸣入链（`activated`）、效果处理完
 *    （`effectResolved`）—— 本游戏"无效"类卡靠它认时机
 *  - 没有"优先权"轮转：时点到了按「回合玩家 → 对手」顺序各问一次，简单可预期
 */
export type PhasePoint =
  | 'turnStart'
  | 'drawStart'
  | 'drawEnd'
  | 'playStart'
  | 'playEnd'
  | 'discardStart'
  | 'discardEnd'
  | 'endStart'
  | 'endEnd';

export type EventPoint =
  /** 某张牌发动（入链那一刻：出牌 / 攻击宣告 / 共鸣 / 余烬） */
  | 'activated'
  /** 某个效果处理完毕（结算完一条连锁） */
  | 'effectResolved'
  /** 法术牌发动（卡面写"对方使用法术牌"的牌听这个） */
  | 'spellCast'
  /** 攻击宣言 */
  | 'attack'
  /** 成为攻击目标 */
  | 'attacked'
  /** 受到伤害（`actor` = 挨打的人） */
  | 'damage'
  /** 造成伤害（`actor` = 打人的一方） */
  | 'damageDealt'
  /** 受到致命伤害 */
  | 'fatal'
  /** 恢复生命 */
  | 'heal'
  /** 有牌加入手牌（抽牌也走这条） */
  | 'gain'
  /** 某张牌送去墓地 */
  | 'toGrave'
  /** 装备卡上场 */
  | 'equip'
  /** 装备耐久归零进墓地 */
  | 'wornOut'
  /**
   * 某张牌的效果被无效（`actor` = 被无效那张牌的拥有者）。
   *
   * 与 `effectResolved` 分开：那张牌根本没结算，说"效果处理完毕"是错的。
   * 装备触发式响应【伤心奇花】听的正是"自己牌效果被无效的场合"。
   */
  | 'negated'
  /** 某方获得易伤（`actor` = 获得者，detail.amount = 点数；唯一入口 grantVuln 发出） */
  | 'vuln'
  /** 一条连锁项结算完毕（拨素弦"每结算一次连锁"听它） */
  | 'chain';

export type TimingPoint = PhasePoint | EventPoint;

/** 圆满：三类等阶全满 3 阶（含临时提升）。timing.ts 里捕风捉影的圆满分支用 */
function yuanman(st: import('./state').GameState, p: import('./types').PlayerId): boolean {
  const ps = st.p[p];
  return ps.tiers.spell + ps.tierBoost >= 3 && ps.tiers.equip + ps.tierBoost >= 3 && ps.tiers.status + ps.tierBoost >= 3;
}

export const POINT_CN: Record<TimingPoint, string> = {
  turnStart: '回合开始时',
  drawStart: '抽牌阶段开始时',
  drawEnd: '抽牌阶段结束前',
  playStart: '出牌阶段开始时',
  playEnd: '出牌阶段结束前',
  discardStart: '弃牌阶段开始时',
  discardEnd: '弃牌阶段结束前',
  endStart: '回合结束阶段开始时',
  endEnd: '回合结束阶段结束前',
  activated: '卡牌发动时',
  effectResolved: '效果处理完毕',
  spellCast: '法术发动时',
  attack: '攻击宣言时',
  attacked: '受到攻击时',
  damage: '受到伤害时',
  damageDealt: '造成伤害时',
  fatal: '受到致命伤害时',
  heal: '恢复生命时',
  gain: '获得牌时',
  toGrave: '牌送去墓地时',
  equip: '装备上场时',
  wornOut: '装备耐久耗尽时',
  negated: '牌效果被无效时',
  vuln: '获得易伤时',
  chain: '连锁结算完毕时',
};

/**
 * 自动模式（默认）下，**没有任何卡面点名**时也要开窗的时点。
 *
 * 用户 2026-10-22 定稿：自动模式只在「发动时刻」开窗 ——
 * 对方/己方打出一张卡、发动一个效果（余烬/共鸣入链）、发起攻击（攻击本身就是
 * 一条可响应的连锁项）。抽牌、进墓地、阶段开始/结束这些"簿记时刻"一律不开窗，
 * 否则手里捏一张自由牌会被问一整局。
 *
 * 不开窗 ≠ 问不到：卡面点名了某个时点的牌（无畏/万法归流这类）由
 * `shouldAskPoint` 的点名兜底开窗，只要发动条件成立就会被问。
 *
 * 两个镜像时点（`spellCast`/`attacked`）故意留 false：它们和主时点
 * （`activated`/`attack`）在同一瞬间先后开窗，同一张牌在主时点已经问过一遍，
 * 镜像时点再递就是同一机会问两遍。点名了镜像时点的牌（奇异飓风听"对方发动
 * 法术"）也不靠这里 —— 它们写了自己的 `respond`，由连锁响应兜住。
 */
export const POINT_AUTO: Record<TimingPoint, boolean> = {
  turnStart: false,
  drawStart: false,
  drawEnd: false,
  playStart: false,
  playEnd: false,
  discardStart: false,
  discardEnd: false,
  endStart: false,
  endEnd: false,
  // 「发动时刻」双主时点：出牌/效果发动（含余烬/共鸣）与攻击宣言
  activated: true,
  attack: true,
  // 镜像时点与其余事件时点：只给点名了它们的牌（见上）
  effectResolved: false,
  spellCast: false,
  attacked: false,
  damage: false,
  damageDealt: false,
  fatal: false,
  heal: false,
  gain: false,
  toGrave: false,
  equip: false,
  wornOut: false,
  negated: false,
  vuln: false,
  chain: false,
};

/**
 * 这个时点要不要把"没有时点条件的速攻/反制"（净化、惊风刃这类自由牌）也递上来。
 *
 * 自动模式下自由牌只在「发动时刻」递（用户 2026-10-22 定稿）：
 *  - 发动时刻（`activated`/`attack`）→ 问 —— 对方/己方发动卡、效果、攻击
 *  - 簿记时刻（抽牌/进墓地/阶段前后/伤害/治疗…）→ 不问 —— 手里捏一张自由牌
 *    不该在每个时点被打扰，这些时刻留给点名了它们的牌
 *  - 镜像时点（`spellCast`/`attacked`）→ 不问 —— 与主时点同一瞬间，免得问两遍
 *
 * 手动模式下这个表不生效：玩家自己要求全时点，就把自由牌也一起递上来。
 */
export const POINT_FREE: Record<TimingPoint, boolean> = {
  activated: true,
  attack: true,
  turnStart: false,
  playStart: false,
  playEnd: false,
  attacked: false,
  fatal: false,
  drawStart: false,
  drawEnd: false,
  discardStart: false,
  discardEnd: false,
  endStart: false,
  endEnd: false,
  effectResolved: false,
  spellCast: false,
  damageDealt: false,
  damage: false,
  heal: false,
  gain: false,
  toGrave: false,
  equip: false,
  wornOut: false,
  negated: false,
  vuln: false,
  chain: false,
};

/**
 * 「发动时刻」的主时点：一次发动/攻击在这两个时点开窗（镜像时点紧随其后）。
 * 与 `LINK_POINTS` 的区别：镜像时点只给装备触发式响应和"没有 respond 的点名牌"留门，
 * 手牌一律在主时点问完（见 `buildPointOptions`）。
 */
export function isPrimaryPoint(point: TimingPoint): boolean {
  return point === 'activated' || point === 'attack';
}

/** 镜像时点：和主时点同一瞬间先后开窗（spellCast 跟着 activated，attacked 跟着 attack） */
export function isMirrorPoint(point: TimingPoint): boolean {
  return point === 'spellCast' || point === 'attacked';
}

/** 与某条连锁项直接挂钩的时点（发动/攻击），窗口里要按"对这条连锁项的响应"去重 */
export function isLinkPoint(point: TimingPoint): boolean {
  return isPrimaryPoint(point) || isMirrorPoint(point);
}

export interface Timing {
  /** 出牌阶段、没有连锁时，能否主动打出 */
  proactive: boolean;
  /** 不能主动打出时的说明（鼠标悬停会看到） */
  why?: string;
  /** 作为连锁响应时的合法条件；不写 = 没有 `at` 时按"自由牌"放行、有 `at` 时拒绝 */
  respond?: (st: GameState, p: PlayerId, last: ChainLink, card?: number) => boolean;
  /**
   * 卡面把发动限定在某些时点（"只能在回合开始时发动"）。
   * 不写 = 不受时点限制（主动型在任意时点都能发动；非主动型 = 只能靠连锁响应）。
   *
   * 函数形式能读到事件上下文（谁挨打了、谁在治疗），事件型时机都靠它。
   */
  at?: TimingPoint[] | ((st: GameState, p: PlayerId, point: TimingPoint, ctx: PointCtx) => boolean);
}

/** 阶段时点 vs 事件时点：阶段时点错过还能补（出牌阶段自己点），事件时点错过就没了 */
export const PHASE_POINTS: readonly TimingPoint[] = [
  'turnStart',
  'drawStart',
  'drawEnd',
  'playStart',
  'playEnd',
  'discardStart',
  'discardEnd',
  'endStart',
  'endEnd',
];

export function isPhasePoint(point: TimingPoint): point is PhasePoint {
  return (PHASE_POINTS as readonly string[]).includes(point);
}

/** 事件时点的上下文：`actor` 是这件事的"主角"（被打的人 / 被治疗的人） */
export interface PointCtx {
  actor: PlayerId;
  detail?: {
    name?: string;
    card?: number;
    amount?: number;
    victim?: PlayerId;
    by?: PlayerId;
    n?: number;
    kind?: string;
    /**
     * `toGrave`：这张牌**从哪个区域**送去墓地（离开前的区域）。
     *
     * 为什么要记：时点是在事件发生后才问的，那时牌已经躺在墓地里，
     * `cards[card].zone` 回答不了"是不是从手牌弃掉的"。
     * 【节制】"自己弃置手牌时"、【朽木】"不是从牌堆送去墓地"都要读它。
     */
    from?: string;
    /**
     * `heal`：这次治疗是哪张牌造成的。
     *
     * 用来避免自触发：【蕴宝瓶】自己额外恢复的 3 点不该再叫醒自己。
     */
    src?: number;
  };
}

const isSpellLink = (st: GameState, last: ChainLink): boolean =>
  last.card != null && st.category(last.card) === 'spell';

const isAttackLink = (last: ChainLink): boolean => last.payload.isAttack === true;

/** 【无效无效】：对方发动的无效牌或破坏牌（含附带破坏的伤害牌）。 */
export function isNegateOrDestroyLink(last: ChainLink): boolean {
  return last.negateTarget != null || (last.effectKinds?.includes('destroy') ?? false);
}

const DESTROY_EFFECTS: ReadonlySet<string> = new Set([
  '神风', '净化', '不可大意', '惊风刃', '造器鬼斧', '奇异飓风', '武装解除',
  '风卷残云', '同花顺', '激流葬', '离烬不息·朝天阙', '下下签', '松上雪',
  '潇湘水云', '妙手空空', '饮鸩', '百辟刀', '青行灯', '拒岭中', '定风珠',
  '落宝金钱', '魔气腾腾', '命运预兆',
]);

export function effectKindsFor(name: string, negateTarget: number | null): ('negate' | 'destroy')[] {
  const kinds: ('negate' | 'destroy')[] = [];
  if (negateTarget != null) kinds.push('negate');
  if (DESTROY_EFFECTS.has(name)) kinds.push('destroy');
  return kinds;
}

/** 卡名 → 时机。表里没有的卡默认"随时可主动打出"。 */
/** 【适配器】旧时点表 —— 未迁移的卡继续住在这里 */
export const LEGACY_TIMING: Record<string, Timing> = {
  神风: {
    proactive: false,
    why: '只能在对方使用法术牌时发动',
    respond: (st, _p, last) => isSpellLink(st, last),
  },
  无效无效: {
    proactive: false,
    why: '只能在对方发动「无效」或「破坏」效果时发动',
    respond: (_st, _p, last) => isNegateOrDestroyLink(last),
  },
  卸力: {
    proactive: false,
    why: '只能在自己受到攻击伤害时发动',
    respond: (_st, _p, last) => isAttackLink(last),
  },
  // 万宝符是复合卡：主动打出只能当【净化】，响应时才能当【神风】或【卸力】
  万宝符: {
    proactive: true,
    respond: (st, _p, last) => isAttackLink(last) || isSpellLink(st, last),
  },

  /* ------------------------------------------------ 卡面限定时点的牌 */
  // 「禁制：只能在回合开始时发动」
  '万法归流·恨江去': {
    proactive: false,
    why: '只能在回合开始时发动',
    at: ['turnStart'],
  },
  /* 「禁制：主要阶段才能发动」—— 出牌阶段内随时可打，时点上只认这一阶段的开始/结束。
   * 连锁准入（2026-10-20 用户裁定）：它是吟唱（速度 0）本就不能插连锁；
   * 禁制"只能在主要阶段"也不构成连锁时机 —— 默认拒绝，
   * 只有触发了"无视禁制"（百无禁忌/英雄技能）才放行进连锁。 */
  编织命运: {
    proactive: true,
    at: ['playStart', 'playEnd'],
    respond: (st, p, _last, card) => hasBanWaiver(st, p, card!),
  },
  // 「对方回合结束时才能发动」
  其人之道: {
    proactive: false,
    why: '只能在对方回合结束时发动',
    at: (st, p, point) => point === 'endStart' && st.active !== p,
  },
  // 【笼鸟勿飞】带禁制（"对方回合结束时才能发动"）—— 时点只管"回合结束这一刻"，
  // "谁的回合"是禁制条件，归 bans.ts（这样"无视禁制"才有机会放行）
  笼鸟勿飞: {
    proactive: false,
    why: '只能在回合结束时发动',
    at: (_st, _p, point) => point === 'endStart',
  },

  /* ------------------------------------------------------------------
   * 事件型时机：条件发生在"某件事"上。
   *
   * 必须显式登记 `proactive: false`：不登记的话默认是"随时可主动打出"，
   * 这些牌就会被当成自由牌在任意时点递上来 —— 正是 R-51 要拦的假选项。
   *
   * `at` 里的 `ctx.actor` 是这件事的"主角"：
   *   受到伤害 → victim；造成伤害 → 打人的一方；治疗 → 被治疗的人。
   * ------------------------------------------------------------------ */
  // 「自己受到伤害 / 对方受到治疗才能发动」
  斗转星移: {
    proactive: false,
    why: '只能在自己受到伤害或对方受到治疗时发动',
    at: (st, p, point, ctx) =>
      (point === 'damage' && ctx.actor === p) || (point === 'heal' && ctx.actor !== p),
  },
  // 「对方恢复生命才能发动」
  // 伏兵没有【禁制】词条 → 条件留在时点里；
  // 不可大意带【禁制】 → "对方"归 bans.ts（这样"无视禁制"才有机会放行）
  伏兵: { proactive: false, why: '只能在对方恢复生命时发动', at: (_s, p, pt, c) => pt === 'heal' && c.actor !== p },
  不可大意: { proactive: false, why: '只能在恢复生命时发动', at: (_s, _p, pt) => pt === 'heal' },
  // 「受到攻击伤害才能发动」
  借力打力: {
    proactive: false,
    why: '只能在受到攻击伤害时发动',
    respond: (_st, _p, last) => isAttackLink(last),
    at: (_s, p, pt, c) => pt === 'damage' && c.actor === p && c.detail?.kind === 'attack',
  },
  // 「受到伤害才能发动」
  // 无畏已迁至 cards/pilot/wuwei.ts（timing.profile）
  /*
   * 【慈悲渡魂灵刃】压轴/瞬发："对方回合自己受到伤害时，这张装备牌可以在对面回合装备"。
   *
   * `proactive: true` —— 它首先是件正常装备，自己回合想出就出；
   * 额外给一个 `at`，让它在"自己受到伤害"那个时点也能从手牌装备上去。
   * 这是目前唯一一张"非速攻/反制、却能在时点打出"的牌（见 rules.canPlayAtPoint）。
   */
  慈悲渡魂灵刃: {
    proactive: true,
    why: '只能在受到伤害时从手牌装备',
    at: (_s, p, pt, c) => pt === 'damage' && c.actor === p,
  },
  // 「对方发动法术牌的效果可以发动」—— 听 `spellCast` 而不是 `activated`：
  // 后者连装备/状态发动都会响，而"无效场上牌"的对象必须是**法术**
  奇异飓风: {
    proactive: false,
    why: '只能在对方发动法术牌的效果时发动',
    // 弃一张手牌是代价（2026-12-02）：没手牌就不亮
    respond: (st, p, last) => isSpellLink(st, last) && st.p[p].hand.length > 0,
    at: (st, p, pt, c) => pt === 'spellCast' && c.actor !== p && st.p[p].hand.length > 0,
  },
  // 「对方发动法术牌的效果可以发动，使该牌无效并除外」
  秘血汞: {
    proactive: false,
    why: '只能在对方发动法术牌的效果时发动',
    respond: (st, _p, last) => isSpellLink(st, last),
    at: (_s, p, pt, c) => pt === 'spellCast' && c.actor !== p,
  },
  // 「禁制：受到 ≥12 点伤害」—— 时点只管"受伤这一刻"；≥12 的门槛在 bans.ts，
  // 这样"聚神无视禁制"才能在 <12 的伤害上放行（分层：时点管何时、禁制管条件）
  绝处逢生: {
    proactive: false,
    why: '只能在受到伤害时发动',
    at: (_s, p, pt, c) => pt === 'damage' && c.actor === p,
  },
  // 「对方回合结束时才能发动」
  有福同享: {
    proactive: false,
    why: '只能在对方回合结束时发动',
    at: (st, p, pt) => pt === 'endStart' && st.active !== p,
  },
  // 「自己回合结束时才能发动」
  有难同当: {
    proactive: false,
    why: '只能在自己回合结束时发动',
    at: (st, p, pt) => pt === 'endStart' && st.active === p,
  },
  // 「对方使用装备牌或者发动装备的效果可以发动」
  // 连锁语义（Q5 原则）：连锁顶 = 对方打出的装备牌 ↔ 卡面前半句，放行；
  // "发动装备的效果"那半句由 equip 事件时点兜（at）。
  武装解除: {
    proactive: false,
    why: '只能在对方使用装备牌或发动装备效果时发动',
    respond: (st, p, last) => last.card != null && st.category(last.card) === 'equip' && last.caster !== p,
    at: (_s, p, pt, c) => pt === 'equip' && c.actor !== p,
  },
  // 「对方在回合外抽牌时才能发动」—— 回合外 = 不是抽牌的人的回合。
  // 只登记 at（不写 respond）→ 连锁响应通道默认拒绝（canPlayReactive 系统性规则，
  // 用户 2026-10-20 实测抓到的 bug：之前它能挂到任意连锁上），只能走 gain 时点窗口。
  捕风捉影: {
    proactive: false,
    why: '只能在对方于回合外抽牌时发动',
    // 圆满（2026-12-02 补齐）："取消回合外限制" —— 对方回合内的抽牌也能响应
    at: (st, p, pt, c) =>
      pt === 'gain' &&
      c.actor !== p &&
      (c.actor !== st.active || yuanman(st, p)),
  },
  // 「受到致命伤害时才能发动」
  底牌: { proactive: false, why: '只能在受到致命伤害时发动', at: (_s, p, pt, c) => pt === 'fatal' && c.actor === p },
  // 「压轴。对方发动牌时可以发动」—— 引渡 1，类型一致则无效并除外
  料敌先机: {
    proactive: false,
    why: '只能在对方发动牌时发动',
    respond: (_st, _p, last) => last.card != null,
    at: (_s, p, pt, c) => pt === 'activated' && c.actor !== p,
  },
  // 「对方发起攻击时可以发动」
  迟徘徊: {
    proactive: false,
    why: '只能在对方发起攻击时发动',
    respond: (_st, _p, last) => isAttackLink(last),
    at: (_s, p, pt, c) => (pt === 'attack' || pt === 'attacked') && c.actor !== p,
  },
};

/** 时点总表 = 旧表 + 卡模块（模块优先） */
export const TIMING: Record<string, Timing> = { ...LEGACY_TIMING, ...MODULE_TIMING };

/**
 * 这个时点能不能发动这张卡（只看时点，不看费用/等阶/对象）。
 *
 * 三种情况：
 *  - 写了 `at` → 必须在列出的时点（或函数判定通过）
 *  - 没写 `at` 且 `proactive` → 任意时点都行（净化、反复这类没有时间条件的速攻/反制）
 *  - 没写 `at` 且非 `proactive` → 时间条件来自连锁（神风要看连锁顶是不是法术），
 *    时点里永远不亮（R-51）
 */
export function timingAllowsPoint(t: Timing, st: GameState, p: PlayerId, point: TimingPoint, ctx: PointCtx): boolean {
  if (t.at == null) return t.proactive;
  return typeof t.at === 'function' ? t.at(st, p, point, ctx) : t.at.includes(point);
}

/** 这张卡是否"点名"了这个时点（自动模式判断某个冷门时点是否值得问） */
export function timingNamesPoint(t: Timing, point: TimingPoint): boolean {
  if (t.at == null) return false;
  return typeof t.at === 'function' ? true : t.at.includes(point);
}

export function timingOf(name: string): Timing {
  return TIMING[name] ?? { proactive: true };
}

/** 这张卡能否在出牌阶段主动打出 */
export function canPlayProactive(name: string): { ok: boolean; why: string } {
  const t = timingOf(name);
  if (!t.proactive) return { ok: false, why: t.why ?? '只能在特定时机发动' };
  return { ok: true, why: '' };
}

/**
 * 这张卡能否作为对 `last` 的连锁响应。
 *
 * 没登记 `respond` 的卡分两类（2026-10-20 用户裁定 + 捕风捉影实测 bug）：
 *  - **完全没登记时点**（自由牌：净化/神风这类）→ 速度够就能接
 *  - **只登记了 `at`**（事件/阶段时点）→ 它的法定时机是**时点窗口**，
 *    不是连锁顶 —— 一律不放行。否则"对方在回合外抽牌时才能发动"的
 *    【捕风捉影】能挂到任意连锁上；万法归流（只能回合开始）、
 *    其人之道/有福同享/有难同当（回合结束）、绝处逢生（受伤时）、
 *    武装解除（对方用装备）同理全部封死。
 *    例外：卡面时机恰好对应连锁顶的（秘血汞/奇异飓风"对方发动法术时"）
 *    都显式写了 `respond`，走自己的条件。
 */
export function canPlayReactive(st: GameState, p: PlayerId, card: number, last: ChainLink): boolean {
  const t = timingOf(st.name(card));
  return t.respond ? t.respond(st, p, last, card) : t.at == null;
}

/** 【万宝符】在响应时应该变成哪张卡 */
export function wanbaofuModeAsResponse(st: GameState, last: ChainLink): '神风' | '卸力' | '净化' {
  if (isAttackLink(last)) return '卸力';
  if (isSpellLink(st, last)) return '神风';
  return '净化';
}
