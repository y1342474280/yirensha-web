/**
 * 规则引擎。
 *
 * 这个文件是异人杀电子化的**真正难点**，不是 UI。
 *
 * 核心模型：连锁（chain）是一个栈，效果不递归。
 *   出牌 → 压入栈 → 问对手要不要响应 → 对手可能再压入 → … → 双方放弃 → 从栈顶倒序结算
 *
 * 为什么不能递归：如果 A 的效果在递归到一半时被 B 无效，递归栈退不回来。
 * 用队列，A 只是被标记 negated，轮到它时跳过即可。这就是 7.6.5「无效的无效」能工作的原因。
 */

import { CARDS } from '../../data/cards';
import { dealDamage, grantArmor, healPlayer } from './combat';
import { banStatus } from './bans';
import { ACTIVES, EFFECTS, PREVENTS, TRIGGERS, recomputeAuras } from './effects';
import { ongoingTurnEnd, ongoingTurnStart, rollFortune, scry } from './fortune';
import { EngineIO, HIDDEN_HAND_LABEL, ResonCtx as IoResonCtx, ResponseOption, hiddenHandLabels } from './io';
import { checkRequirement } from './requires';
import { RESONANCE, ResonCtx, ResonDef, ResonEvent, ChainLinkLike, resonanceTierOk } from './resonance';
import { EMBER, EmberDef } from './ember';
import { DeckSpec, specToNames } from './deck';
import {
  heroAfterDraw,
  heroChainResponses,
  heroChainResolve,
  heroDamaged,
  heroEndTurn,
  heroExtraUpgrade,
  heroGainedCard,
  heroPlayStart,
  heroPlayed,
  heroPrePlay,
  heroDanjinAsk,
  heroDanjinApply,
  heroPostEnergy,
  heroSetup,
  heroSkipDiscard,
  heroTurnStart,
  resolveHeroLink,
  useHeroSkill as useHeroSkillImpl,
} from './heroSkills';
import {
  heroAtkBonus,
  heroAttackFree,
  heroDamageCap,
  heroDamageMul,
  heroDrawBonus,
  heroHandLimitBonus,
  heroIgnoreTier,
  markTierFreeUsed,
} from './heroMods';
import { GameState, newLostBy } from './state';
import {
  EventPoint,
  POINT_AUTO,
  POINT_CN,
  POINT_FREE,
  PhasePoint,
  PointCtx,
  TimingPoint,
  canPlayProactive,
  canPlayReactive,
  isLinkPoint,
  isMirrorPoint,
  isPhasePoint,
  isPrimaryPoint,
  timingAllowsPoint,
  timingNamesPoint,
  timingOf,
  wanbaofuModeAsResponse,
} from './timing';
import {
  CardId,
  Category,
  ChainLink,
  Phase,
  PlayerId,
  Speed,
  Target,
  Tiers,
  canChain,
  canPlayTier,
  other,
  tierLabel,
  tierMaxed,
  tierMin,
  upgradeTier,
} from './types';

// ---------------------------------------------------------------- 基础查询

const CATEGORY_CN: Record<Category, string> = { spell: '法术', equip: '装备', status: '状态' };

/**
 * 升阶弹窗的补充说明：把「被规则挡掉的类别」明写出来。
 *
 * 只靠选项数量表达限制是不够的。玩家看到从 3 项变成 2 项，
 * 第一反应是"少了一项 = bug"，不会想到是 5.2.3 在起作用。
 * 2026-10-19 的真实反馈就是这个（用户以为可以任意三选一）。
 */
export function upgradeNote(t: Tiers): string {
  if (tierMaxed(t)) return '等阶已满 3/3/3，本轮无法再升阶。';
  const min = tierMin(t);
  const blocked = (['spell', 'equip', 'status'] as Category[])
    .filter((c) => upgradeTier(t, c) === null)
    .map((c) =>
      t[c] >= 3
        ? `${CATEGORY_CN[c]}已满 3 阶`
        : `${CATEGORY_CN[c]} ${t[c]} 阶高于最低的 ${min} 阶`,
    );
  if (blocked.length === 0) {
    return `规则 5.2.3：只能升「最低」的类别。当前三项都是 ${min} 阶，任选其一。`;
  }
  return `规则 5.2.3：只能升「最低」的类别（当前最低 ${min} 阶）→ ${blocked.join('；')}，本轮不能升。`;
}

/**
 * 连锁速度：速攻=2，反制=3，诱发类（触发响应/余烬/共鸣的连锁项）=1，
 * **其余主动动作（吟唱/装备/状态）=0**（2026-10-20 用户裁定：速度 0
 * 不能作为响应插入连锁，只能在主要阶段主动发起）。
 */
/** 圆满：三类等阶全满 3 阶（含临时提升，与 effects.isYuanman 同口径） */
function yuanmanOf(st: GameState, p: PlayerId): boolean {
  const ps = st.p[p];
  return (
    ps.tiers.spell + ps.tierBoost >= 3 &&
    ps.tiers.equip + ps.tierBoost >= 3 &&
    ps.tiers.status + ps.tierBoost >= 3
  );
}

export function speedOf(st: GameState, card: CardId): Speed {
  // 【炎龙纵】连击：此牌改为"反制"（速度 3）
  // ⚠ playCard 结算路径本牌已压入 playedThisTurn，那里的连击口径由
  //   comboBeforePush 快照修正（见 playCard）；这里的 `> 0` 供 canPlay /
  //   响应选项等"本牌未压栈"的路径用。
  if (st.name(card) === '炎龙纵' && st.playedThisTurn.length > 0) return 3;
  // 【潇湘八剑】生命 ≤10：获得破甲并改为"反制"
  if (st.name(card) === '潇湘八剑' && st.p[st.cards[card].owner].hp <= 10) return 3;
  // 【潇湘水云】生命 ≤10：变为"反制"类法术（2026-12-02 补齐，此前整段战术价值丢失）
  if (st.name(card) === '潇湘水云' && st.p[st.cards[card].owner].hp <= 10) return 3;
  const sub = st.sub(card);
  if (sub === '速攻') return 2;
  if (sub === '反制') return 3;
  return 0;
}

/**
 * 作为响应时的有效速度。
 *
 * 【万宝符】是「视为」类卡（8.3.1 只替换效果文本，不改类型与等阶）。
 * 但它当作【神风】用时，执行的是速攻效果；当作【卸力】用时，执行的是反制效果。
 * 连锁速度描述的是"效果的速度"，所以这里按被模仿的卡计算。
 *
 * ⚠ 这是 8.3.1（本身标了【暂定】）的延伸解释，已记入《裁决表》R-56 待确认。
 */
export function responseSpeed(st: GameState, card: CardId, last: ChainLink): Speed {
  if (st.name(card) === '万宝符') {
    const mode = wanbaofuModeAsResponse(st, last);
    if (mode === '神风') return 2;
    if (mode === '卸力') return 3;
  }
  return speedOf(st, card);
}

export interface CostInfo {
  cost: number;
  reason: string;
}

/**
 * 单卡特例的费用修正。
 *
 * 为什么不用关键词系统：关键词是**通用机制**（瞬发/压轴/聚神对一批卡生效），
 * 而这里全是单卡独有的条件（"生命≤20 时免费"），放进关键词表会污染概念。
 */
const COST_RULES: Record<string, (st: GameState, p: PlayerId) => CostInfo | null> = {
  潇湘水云: (st, p) =>
    st.p[p].hp <= 20 ? { cost: 0, reason: '生命 ≤ 20：此牌发动不消耗灵能' } : null,
  潇湘八剑: (st, p) =>
    st.p[p].hp <= 20 ? { cost: 0, reason: '生命 ≤ 20：此牌发动不消耗灵能' } : null,
  // "展示此牌，其使用不消耗灵能" —— 自身免费
  神之一手: () => ({ cost: 0, reason: '展示此牌：使用不消耗灵能' }),
};

/**
 * 费用计算（6.1 / 5.1.5）。
 * 默认每张卡 1 点；瞬发、压轴可以降到 0；聚神反过来 +1。
 */
export function costOf(st: GameState, p: PlayerId, card: CardId, jushen = false): CostInfo {
  const ps = st.p[p];
  // 【余烬·督山点灵令】"本回合使用不消耗灵能" —— 压过一切费用规则
  if (ps.freeCastTurn === st.turn) {
    return { cost: 0, reason: '督山点灵令：本回合使用不消耗灵能' };
  }
  // 【月华流照】占卜选中的牌"不消耗灵能"——同一张实例级的免费，同样压过关键词
  if (st.cards[card].freeCastTurn === st.turn) {
    return { cost: 0, reason: '月华流照：本回合不消耗灵能' };
  }
  // 【霞羽客】"选一张不消耗灵能发动" —— 同为实例级免费
  if (st.cards[card].xiayuFreeTurn === st.turn) {
    return { cost: 0, reason: '霞羽客：这张牌不消耗灵能' };
  }
  // 卡面自带的免费条件优先于关键词
  const special = COST_RULES[st.name(card)]?.(st, p);
  if (special) return special;
  // 【神速】"瞬发牌不消耗灵能"（场上有神速时，所有瞬发牌永久免费）
  if (st.hasKw(card, '瞬发') && st.fieldHas(p, '神速')) {
    return { cost: 0, reason: '神速：瞬发牌不消耗灵能' };
  }
  if (st.hasKw(card, '瞬发') && !ps.instantUsedThisTurn) {
    return { cost: 0, reason: '瞬发：本回合第一张免费' };
  }
  // 【无限武装】"每回合第一张装备牌不消耗灵能"（付完费后 playCard 登记 equipFreeTurn）
  if (
    st.category(card) === 'equip' &&
    st.fieldHas(p, '无限武装') &&
    ps.equipFreeTurn !== st.turn
  ) {
    return { cost: 0, reason: '无限武装：本回合第一张装备牌免费' };
  }
  if (st.hasKw(card, '压轴') && ps.energy === 0 && !ps.lastwordUsedThisTurn) {
    return { cost: 0, reason: '压轴：灵能为 0 时免费（每回合 1 次）' };
  }
  if (jushen) return { cost: 1 + 1, reason: '聚神：额外消耗 1 点' };
  return { cost: 1, reason: '' };
}

/** 速攻/反制法术 —— 只有这一类卡能"在别人的回合里"被递到玩家面前 */
export function isInterrupt(st: GameState, card: CardId): boolean {
  if (st.category(card) !== 'spell') return false;
  const sub = st.def(card).sub;
  return sub === '速攻' || sub === '反制';
}

/** 这张卡现在能不能打（不含费用，费用单独判） */
export function canPlay(st: GameState, p: PlayerId, card: CardId): { ok: boolean; why: string } {
  if (st.gameOver != null) return { ok: false, why: '对局已结束' };
  const cat = st.category(card);
  /*
   * 出牌阶段这条路径只看"自己回合 + 出牌阶段 + 卡面允许主动打出"。
   * 速攻/反制在**别人的回合**或**别的阶段**打出，不走这里 —— 走时点询问
   * （`canPlayAtWindow`，见下），因为那条路径要先看卡面的时间条件
   * （神风必须等对方用出法术，R-51）。把它放在这里放宽会让不合时机的卡
   * 变成"能点但没效果"。
   */
  if (st.phase !== 'play') return { ok: false, why: '不在出牌阶段' };
  // 【霞羽客】"对方回合自己能从上回合自己弃置的牌中选一张不消耗灵能发动"：
  // 被选中的牌（xiayuFreeTurn = 本回合）在**对方回合**的出牌阶段也能打出
  const xiayuFree = st.cards[card].xiayuFreeTurn === st.turn;
  if (st.active !== p && !xiayuFree) return { ok: false, why: '不是你的回合' };
  // 【神净讨魔】把整个出牌阶段跳掉了：阶段还在，但不能主动出牌
  if (st.p[p].noPlayTurn === st.turn) return { ok: false, why: '本回合跳过出牌阶段' };
  // 【抱石眠】"+禁制：无法打出手牌"（自己场上，持续期内）
  if (st.fieldHas(p, '抱石眠')) {
    return { ok: false, why: '抱石眠：无法打出手牌' };
  }
  // 【禁言】不得发动吟唱类法术；【狂暴】禁制"无法发动吟唱类"
  if (cat === 'spell' && st.def(card).sub === '吟唱') {
    if (st.fieldHas(p, '禁言')) {
      return { ok: false, why: '禁言：不得发动吟唱类法术' };
    }
    if (st.fieldHas(p, '狂暴')) {
      return { ok: false, why: '狂暴：禁制，无法发动吟唱类法术' };
    }
  }
  if (cat === 'spell' && st.p[p].noSpellTurn === st.turn) {
    return { ok: false, why: '本回合已不能再打出法术牌（万法归流）' };
  }
  // 【毒燠苦】无法打出状态牌
  if (cat === 'status' && st.fieldHas(p, '毒燠苦')) {
    return { ok: false, why: '毒燠苦：无法打出状态牌' };
  }
  if (cat === 'status' && st.p[p].noStatusTurn === st.turn) {
    return { ok: false, why: '本回合无法打出状态牌' };
  }
  if (st.cards[card].zone !== 'hand' || st.cards[card].zoneOwner !== p) {
    return { ok: false, why: '不在你的手牌' };
  }
  // 【落宝金钱】本回合禁掉了这个卡名
  if (isNameBanned(st, p, st.name(card))) {
    return { ok: false, why: '本回合已被禁止发动同名牌（落宝金钱）' };
  }
  // 免疫类（无畏/乘风起/还施彼身…）只能走"伤害生效前"那个窗口
  const prevent = PREVENTS[st.name(card)];
  if (prevent != null && !prevent.field) {
    return { ok: false, why: '只能在受到伤害时发动（免疫窗口）' };
  }
  const timing = canPlayProactive(st.name(card));
  if (!timing.ok) return { ok: false, why: timing.why };
  let t = st.effectiveTier(card);
  // 【松上雪】"双方场上牌数量 ≥3 的场合，这张牌的等阶减一"
  if (st.name(card) === '松上雪' && st.p[0].field.length + st.p[1].field.length >= 3) {
    t = Math.max(1, t - 1);
  }
  // 共鸣·潜能爆发的临时等阶：只影响本回合，不改 tiers 本体
  const effTiers: Tiers =
    st.p[p].tierBoost > 0
      ? { ...st.p[p].tiers, [cat]: Math.min(3, st.p[p].tiers[cat] + st.p[p].tierBoost) }
      : st.p[p].tiers;
  // 英雄技能可以无视阶数门槛（罪资 3 阶 / 女书「笺等阶全同」）
  if (!canPlayTier(t, effTiers, cat) && !heroIgnoreTier(st, p, card)) {
    const boost = st.p[p].tierBoost > 0 ? `（含临时 +${st.p[p].tierBoost}）` : '';
    return { ok: false, why: `${cat === 'spell' ? '法术' : cat === 'equip' ? '装备' : '状态'}等阶不足（需 ${t}，你 ${st.p[p].tiers[cat]}${boost}）` };
  }
  /*
   * 前置条件 + 禁制。禁制条件大多就写在 `requires.ts` 里（"禁制：手牌>4"这类），
   * 所以先跑前置条件，再让 `bans` 判断"这一条能不能被无视"：
   *   - 卡上没有【禁制】词条 → 前置条件不满足就是不能打
   *   - 有【禁制】但豁免成立（聚神/百无禁忌/英雄技能）→ 放行，聚神还要多付 1 点
   */
  const req = checkRequirement(st, p, card);
  // 【拒岭中】自己场上：不可发动吟唱类、反制类法术（持续效果，先于禁制层）
  if (st.fieldHas(p, '拒岭中') && st.category(card) === 'spell') {
    const sub = st.sub(card);
    if (sub === '吟唱' || sub === '反制') {
      return { ok: false, why: '【拒岭中】在场：不可发动吟唱类、反制类法术' };
    }
  }
  const ban = banStatus({ st, p, card, req });
  if (ban.blocked) {
    // 【共鸣·百无禁忌】同样放行（代价在 playCard 里问）
    if (st.p[p].river.some((c) => st.name(c) === '百无禁忌')) {
      return { ok: true, why: `${ban.why}（可用【百无禁忌】共鸣无视）` };
    }
    return { ok: false, why: ban.why };
  }
  if (!req.ok && ban.waived === 'none') return { ok: false, why: req.why };
  const c = costOf(st, p, card);
  if (st.p[p].energy < c.cost) {
    return { ok: false, why: `灵能不足（需 ${c.cost}，有 ${st.p[p].energy}）` };
  }
  // 【众妙之门·玉中人】"发动后，自身不再能发动任何状态牌"（代价写在卡效里，永久）
  if (st.p[p].noStatusForever && cat === 'status') {
    return { ok: false, why: '【众妙之门·玉中人】已发动：不再能发动状态牌' };
  }
  // 效果尚未实现的卡默认不可打（可在调试模式放开）
  // 装备主动技没有 EFFECTS 条目，但有 ACTIVES —— 不能因此被拦
  if (
    !st.allowUnimplemented &&
    EFFECTS[st.name(card)] === undefined &&
    ACTIVES[st.name(card)] === undefined
  ) {
    return { ok: false, why: '这张牌的效果尚未实现' };
  }
  return { ok: true, why: '' };
}

/**
 * 装备主动技（点卡发动）的判定。
 *
 * 「一回合一次」按**回合**计：`activeTurn === st.turn` 即本回合用过。
 * 由于 `st.turn` 每换一次行动方 +1，同一张装备在自己回合用一次、
 * 在对方回合再用一次是允许的 —— 一轮两次（用户 2026-10-20 明确）。
 */
export function canUseActive(
  st: GameState,
  p: PlayerId,
  card: CardId,
  /** 指定融合来源（【镂金石】的某个材料的主动技）；缺省 = 任一来源可用即通过 */
  src?: string,
): { ok: boolean; why: string } {
  if (st.gameOver != null) return { ok: false, why: '对局已结束' };
  const c = st.cards[card];
  if (c.zone !== 'field' || c.controller !== p) return { ok: false, why: '不在你的装备区' };
  if (st.chain.length > 0) return { ok: false, why: '连锁结算中不能发动主动技' };
  if (st.phase !== 'play') return { ok: false, why: '只能在主要阶段（出牌阶段）发动' };
  const names = st.fusionSources(card).filter((n) => ACTIVES[n] != null);
  if (names.length === 0) return { ok: false, why: '这张牌没有主动技' };
  const targets = src != null ? names.filter((n) => n === src) : names;
  if (targets.length === 0) return { ok: false, why: '这张牌没有主动技' };
  let last = { ok: false, why: '这张牌没有主动技' };
  for (const n of targets) {
    const def = ACTIVES[n];
    if (def.when === 'own' && st.active !== p) {
      last = { ok: false, why: '只能在自己回合发动' };
      continue;
    }
    // 「一回合一次」各自记各自的：本体 activeTurn，融合来源 fusedActTurn
    const used = n === st.name(card) ? c.activeTurn : c.fusedActTurn[n];
    if (used === st.turn) {
      last = { ok: false, why: '本回合已经发动过（一回合一次）' };
      continue;
    }
    if (def.cost?.energy != null && st.p[p].energy < def.cost.energy) {
      last = { ok: false, why: `灵能不足（需 ${def.cost.energy}）` };
      continue;
    }
    if (def.cost?.hp != null && st.p[p].hp <= def.cost.hp) {
      last = { ok: false, why: `生命不足，无法支付 ${def.cost.hp} 点` };
      continue;
    }
    if (def.usable) {
      const u = def.usable(st, p, card);
      if (!u.ok) {
        last = u;
        continue;
      }
    }
    return { ok: true, why: '' };
  }
  return last;
}

/**
 * 【落宝金钱】"对方本回合不可再发动同名牌"。
 *
 * 两个入口（主动出牌 / 时点响应）都要查 —— 只堵一条等于没堵
 * （R-54 的教训：两条路径的关卡必须一致）。
 */
export function isNameBanned(st: GameState, p: PlayerId, name: string): boolean {
  return st.p[p].bannedThisTurn.some((b) => b.turn === st.turn && b.name === name);
}

/**
 * 装备触发式响应的判定（场上装备，事件时点上）。
 *
 * 与 `canUseActive` 的分工：主动技由玩家在出牌阶段点，受"主要阶段"限制；
 * 触发式响应由**事件**叫醒，可以发生在任何阶段、任何人的回合，
 * 所以它没有阶段门槛，只有三关：在不在场、卡面条件成立、一回合一次。
 *
 * 费用：触发式响应不付灵能（卡面没有费用），只有卡面明写"支付 N 生命"的
 * （督山点灵令）在各自的 `usable` 里判。
 */
export function canUseTrigger(
  st: GameState,
  p: PlayerId,
  card: CardId,
  point: TimingPoint,
  ctx: PointCtx,
  /** 指定融合来源（【镂金石】的某个材料的触发式响应）；缺省 = 任一来源可用即通过 */
  src?: string,
): { ok: boolean; why: string } {
  // 致命伤害是死亡替代窗口，判负之后也要放行（同 PREVENTS / 余烬）
  if (st.gameOver != null && point !== 'fatal') return { ok: false, why: '对局已结束' };
  const c = st.cards[card];
  if (c.zone !== 'field' || c.controller !== p) return { ok: false, why: '不在你的装备区' };
  const names = st.fusionSources(card).filter((n) => TRIGGERS[n] != null);
  if (names.length === 0) return { ok: false, why: '这张牌没有触发式响应' };
  const targets = src != null ? names.filter((n) => n === src) : names;
  if (targets.length === 0) return { ok: false, why: '这张牌没有触发式响应' };
  let last = { ok: false, why: '这张牌没有触发式响应' };
  for (const n of targets) {
    const def = TRIGGERS[n];
    if (def.once) {
      // 「一回合一次」各自记各自的：本体 triggerTurn，融合来源 fusedTrigTurn
      const used = n === st.name(card) ? c.triggerTurn : c.fusedTrigTurn[n];
      if (used === st.turn) {
        last = { ok: false, why: '本回合已经发动过（一回合一次）' };
        continue;
      }
    }
    if (def.usable) {
      const u = def.usable({ st, p, card, point, ctx });
      if (!u.ok) {
        last = u;
        continue;
      }
    }
    return { ok: true, why: '' };
  }
  return last;
}

/**
 * 时点判定：这个时点上，这张卡能不能发动？
 *
 * 判定顺序（顺序不能换，否则会给出"费用够但时机不对"的假选项）：
 *   ① 卡的类型 —— 只有速攻/反制法术会在这个通道里被问
 *   ② 卡面的时点条件 —— 阶段时点（回合开始时）或事件时点（受到伤害时）
 *   ③ 等阶、费用、对象
 *
 * 与 `canPlay` 的分工：`canPlay` 管"自己回合出牌阶段点手牌"，
 * 本函数管"时点到了，问双方要不要发动"。两条路径的关卡必须一致（R-54 的教训）。
 */
export function canPlayAtPoint(
  st: GameState,
  p: PlayerId,
  card: CardId,
  point: TimingPoint,
  ctx: PointCtx = { actor: st.active },
): { ok: boolean; hint: string } {
  // 「受到致命伤害时」是规则给的最后一次机会，对局已判负时也要放行（同余烬的死亡替代窗口）
  if (st.gameOver != null && point !== 'fatal') return { ok: false, hint: '对局已结束' };
  /*
   * 时点里能打的牌：速攻/反制法术，以及**卡面自己点名了时点**的牌。
   *
   * 后者是为【慈悲渡魂灵刃】开的（压轴/瞬发："对方回合自己受到伤害时，
   * 这张装备牌可以在对面回合装备"）。它要过 `timingAllowsPoint` 那一关，
   * 所以放开这一行不会让别的牌混进来 —— `at` 本身就是最严的门槛。
   */
  if (!isInterrupt(st, card) && timingOf(st.name(card)).at == null) {
    return { ok: false, hint: '只有速攻/反制法术能在时点发动' };
  }
  if (st.cards[card].zone !== 'hand' || st.cards[card].zoneOwner !== p) {
    return { ok: false, hint: '不在你的手牌' };
  }
  // 【落宝金钱】的禁名：时点通道也要拦（两条路径关卡一致）
  if (isNameBanned(st, p, st.name(card))) {
    return { ok: false, hint: '本回合已被禁止发动同名牌（落宝金钱）' };
  }
  const tm = timingOf(st.name(card));
  if (!timingAllowsPoint(tm, st, p, point, ctx)) return { ok: false, hint: tm.why ?? '这个时点不能发动' };
  const cat = st.category(card);
  const effTiers: Tiers =
    st.p[p].tierBoost > 0
      ? { ...st.p[p].tiers, [cat]: Math.min(3, st.p[p].tiers[cat] + st.p[p].tierBoost) }
      : st.p[p].tiers;
  if (!canPlayTier(st.effectiveTier(card), effTiers, cat) && !heroIgnoreTier(st, p, card)) {
    return { ok: false, hint: '等阶不足' };
  }
  /*
   * 前置条件 + 禁制：时点通道与主动出牌走同一套判定。
   * 禁制牌（【不可大意】"对方恢复生命时"、【笼鸟勿飞】"对方回合结束时"）
   * 的条件既有时点型（bans.BANS）也有量化型（requires.ts），两条都在这里收口。
   */
  const req = checkRequirement(st, p, card);
  // 【拒岭中】自己场上：不可发动吟唱类、反制类法术（与 canPlay 同一口径）
  if (st.fieldHas(p, '拒岭中') && st.category(card) === 'spell') {
    const sub = st.sub(card);
    if (sub === '吟唱' || sub === '反制') {
      return { ok: false, hint: '【拒岭中】在场：不可发动吟唱类、反制类法术' };
    }
  }
  const ban = banStatus({ st, p, card, point, ctx, req });
  if (ban.blocked) {
    // 【共鸣·百无禁忌】"发动禁制卡时，可以将此牌除外，无视其禁制"：
    // 牌河里有它就放行（真正"除外"的询问与代价在 playCard 里结算）
    if (st.p[p].river.some((c) => st.name(c) === '百无禁忌')) {
      return { ok: true, hint: `${ban.why}｜可用【百无禁忌】共鸣无视` };
    }
    return { ok: false, hint: ban.why };
  }
  if (!req.ok && ban.waived === 'none') return { ok: false, hint: req.why };
  const c = costOf(st, p, card);
  if (st.p[p].energy < c.cost) {
    return { ok: false, hint: `灵能不足（需 ${c.cost}，有 ${st.p[p].energy}）` };
  }
  if (
    !st.allowUnimplemented &&
    EFFECTS[st.name(card)] === undefined &&
    ACTIVES[st.name(card)] === undefined
  ) {
    return { ok: false, hint: '这张牌的效果尚未实现' };
  }
  // 免疫类只走"伤害生效前"的窗口，不在时点里递牌。
  // 例外：同时登记了 EFFECTS 的双方向卡（【斗转星移】"对方受到治疗→伤害"）
  // —— 它的伤害方向仍走免疫窗口，治疗方向从这里入连锁。
  if (PREVENTS[st.name(card)] != null && EFFECTS[st.name(card)] === undefined) {
    return { ok: false, hint: '只能在受到伤害时发动（免疫窗口）' };
  }
  if (PREVENTS[st.name(card)] != null && point === 'damage') {
    return { ok: false, hint: '伤害方向走免疫窗口（伤害生效前询问）' };
  }
  return { ok: true, hint: `${POINT_CN[point]}可发动｜费用 ${c.cost}` };
}

/** 每回合攻击次数上限：细风扶柳剑可以打两次；【鬼面】本回合 +1 */
export function attackLimit(st: GameState, p: PlayerId): number {
  const w = st.weaponOf(p);
  const base = w != null && st.fusionSources(w).includes('细风扶柳剑') ? 2 : 1;
  // 【狂暴】"每回合可以额外攻击一次"
  const rage = st.fieldHas(p, '狂暴') ? 1 : 0;
  return base + st.p[p].attackLimitBonus + rage;
}

/**
 * 攻击可选目标：对方英雄 + 对方**宝具**。
 *
 * ⚠ 武器不在其中。这是 2026-10-19 用户两次修订后的必然结论：
 *   ① 武器耐久"只能通过发起攻击消耗 1 点来降低"（R-56 第一次修订）
 *   ② 且这 -1 发生在**武器主人宣告攻击时**，不是被打时（R-61）
 *   两条合起来 ⇒ 打对方的武器**不会产生任何效果**。
 *   一个点了没反应的目标就是假选项，不该出现在界面上。
 *
 * 于是攻击目标集合 = 法术目标集合 = 英雄 + 宝具，武器只能靠卡效破坏
 * （【造器鬼斧】【同花顺】等）。护主在场且对方无宝具时，本回合打不出去。
 */
export function attackTargets(st: GameState, p: PlayerId): { targets: Target[]; labels: string[] } {
  const opp = other(p);
  const targets: Target[] = [{ kind: 'hero', player: opp }];
  const labels = [`P${opp} 英雄 (${st.p[opp].hp}HP)`];
  for (const id of st.p[opp].field) {
    if (st.sub(id) !== '宝具') continue;
    targets.push({ kind: 'equip', card: id });
    labels.push(`【${st.name(id)}】宝具 耐久 ${Math.max(0, st.cards[id].dur)}`);
  }
  return { targets, labels };
}

/**
 * 【青行灯】聚神：装备期间可以在对方主要阶段进行攻击。
 *
 * 判定读实例上的 `jushen`（装备上场时记的），不是卡面关键词 ——
 * 没付聚神就只有普通效果。攻击次数/灵能/耐久仍由 `attack()` 把关。
 */
export function canAttackOutOfTurn(st: GameState, p: PlayerId): boolean {
  if (st.phase !== 'play' || st.gameOver != null) return false;
  const w = st.weaponOf(p);
  return w != null && st.name(w) === '青行灯' && st.cards[w].jushen;
}

// ---------------------------------------------------------------- 响应条件

/**
 * 能否作为连锁响应。
 * 四道关：① 发动时机 ② 连锁速度 ③ 费用与等阶 ④ 目标存在性
 * 顺序不能换：先判时机，再判速度 —— 否则会给出"速度够但时机不对"的假选项。
 *
 * ⚠ 2026-10-19 用户实测抓到的 bug：这里原来只有前三关，漏了第 ④ 关。
 *   结果双方场上都空着，却能连锁【造器鬼斧】（需要对方有装备）、
 *   【净化】（需要场上有状态牌）。点了会发现效果不成立，白花灵能。
 *   主动出牌走的是 `canPlay`（四关齐全），响应走的是这里 —— 两条路径
 *   必须用同一套关卡，否则修了主线还会在连锁里复发。
 */
function canRespond(st: GameState, p: PlayerId, card: CardId, last: ChainLink): { ok: boolean; hint: string } {
  // ① 发动时机
  if (!canPlayReactive(st, p, card, last)) {
    return { ok: false, hint: timingOf(st.name(card)).why ?? '时机不对' };
  }
  // ② 连锁速度
  const sp = responseSpeed(st, card, last);
  if (!canChain(sp, last.speed)) {
    return {
      ok: false,
      hint:
        sp === 0
          ? '装备/状态/吟唱是速度 0，不能作为响应插入连锁'
          : `速度 ${sp} 无法连锁速度 ${last.speed}`,
    };
  }
  // ③ 费用与等阶
  const c = costOf(st, p, card);
  if (st.p[p].energy < c.cost) return { ok: false, hint: '灵能不足' };
  const cat = st.category(card);
  if (!canPlayTier(st.effectiveTier(card), st.p[p].tiers, cat) && !heroIgnoreTier(st, p, card)) {
    return { ok: false, hint: '等阶不足' };
  }
  // ④ 目标存在性：没有合法对象就不该出现在连锁选项里（R-54）
  // 【万宝符】要告诉它这次会变成谁，否则会拿【净化】的要求去卡【卸力】
  const mode = st.name(card) === '万宝符' ? wanbaofuModeAsResponse(st, last) : undefined;
  const req = checkRequirement(st, p, card, { mode });
  if (!req.ok) return { ok: false, hint: req.why };
  // ⑤ 效果未实现：跟主动出牌保持一致，避免"打出去什么都不发生"
  if (
    !st.allowUnimplemented &&
    EFFECTS[st.name(card)] === undefined &&
    ACTIVES[st.name(card)] === undefined
  ) {
    return { ok: false, hint: '这张牌的效果尚未实现' };
  }
  // 免疫类不进连锁（它的时机是"伤害已经算出来、还没扣血"）
  if (PREVENTS[st.name(card)] != null) {
    return { ok: false, hint: '只能在受到伤害时发动（免疫窗口）' };
  }
  return { ok: true, hint: `速度 ${sp}｜费用 ${c.cost}` };
}

// ---------------------------------------------------------------- 共鸣

/**
 * 共鸣的引擎侧逻辑。
 *
 * 因为放在 rules.ts 里而不是 resonance.ts：它要调用 `io.askResonance`、
 * 要把效果压进连锁、要跑 `runChain` —— 都是引擎的职责。
 * resonance.ts 保持纯数据（哪些卡听哪些事件、门槛是什么、效果做什么），
 * 这样单测不必启动整个引擎就能测共鸣表本身。
 */
export class Resonance {
  /**
   * 已经"醒过来"但玩家还没点头的共鸣卡。
   * 存 {card, ctx} 而不是 card：结算时要把触发事件交给 run()
   * （如【精心保养】需要知道刚装上场的是哪张）。
   */
  private queue: { card: CardId; ctx: ResonCtx }[] = [];
  /** 正在结算共鸣 —— 此时所有新事件一律不再登记，否则自己除外自己会无限递归 */
  private draining = false;
  /** 正在问玩家 / 正在入链结算的那张（UI 要点亮它，见 syncReady） */
  private active: CardId | null = null;

  constructor(private eng: Engine) {}

  /**
   * 事件入口。
   *
   * wiki 7.4.5：结算过程中新触发的效果**不插入当前连锁**，
   * 所以这里只登记，不问玩家、不入链。真正的动作在 `flush()` 里。
   */
  emit(ev: ResonEvent, ctx: ResonCtx): void {
    // 静默期（自己或余烬正在结算）不登记新共鸣，防止"自己除外自己"无限递归。
    // 注意：这条只管共鸣，不影响时点 —— 时点由 `Engine.markPoint` 独立登记。
    if (this.draining || this.eng.st.emitMuted) return;
    const st = this.eng.st;
    for (const p of [0, 1] as PlayerId[]) {
      for (const c of st.p[p].river) {
        // 牌可能刚被移走，zone 检查是必须的
        if (st.cards[c].zone !== 'river') continue;
        const def: ResonDef | undefined = RESONANCE[st.name(c)];
        if (!def || !def.on.includes(ev)) continue;
        if (def.when && !def.when(st, p, ctx)) continue;
        if (!this.queue.some((q) => q.card === c)) this.queue.push({ card: c, ctx });
      }
    }
    this.syncReady();
  }

  /** 已被唤醒、还没结算的共鸣卡（UI 读它点亮牌河） */
  get pending(): CardId[] {
    return this.queue.map((q) => q.card);
  }

  /**
   * 把"醒着的卡"同步到 `st.resonReady` 给 UI 点亮。
   *
   * 包含**正在被问 / 正在结算**的那张（`active`）—— 少了它，
   * 玩家看到共鸣条弹出、牌河里却没有一张亮着，会以为系统报错了卡名。
   */
  private syncReady(): void {
    const st = this.eng.st;
    st.resonReady = [
      ...this.queue.map((q) => q.card),
      ...(this.active != null && st.cards[this.active]?.zone === 'river' ? [this.active] : []),
    ];
  }

  /**
   * 等当前连锁彻底结束后调用：逐张问玩家，点头的入链结算。
   *
   * 走 `runChain + resolveChain` 是为了让**对手也能响应**这次共鸣
   * —— 共鸣是触发式效果，入连锁、速度 1（规则判定表 3.1）。
   */
  async flush(): Promise<void> {
    const st = this.eng.st;
    if (st.gameOver != null) return;
    /*
     * 重入保护：`flush()` 现在会经由时点询问 → `playCard` → `flush()` 绕回来
     * （共鸣入链开时点，玩家在那时打出一张牌，出牌结束又要冲共鸣）。
     * 直接返回是安全的 —— 队列还留着，外层的 while 会继续捞。
     */
    if (this.draining) return;
    /*
     * 每次准备处理共鸣前，先广播一次兜底事件 `poll`。
     *
     * 放在这里而不是各调用点：纯状态型条件（生命≤20、手牌只剩 1 张、
     * 场上有减益）没有明确的"触发时刻"，只能靠这种机会式轮询。
     * 放在 flush 开头 = "每个连锁结束时问一次"，时点统一、不会漏。
     *
     * ⚠ 必须在 `draining = true` **之前**发 —— 否则这一发会被自己挡掉，
     *   所有纯状态型共鸣（潜能爆发/君韬危/武装解除…）永远醒不过来。
     *   这个顺序 bug 是单测抓出来的。
     */
    this.emit('poll', { actor: st.active });
    /*
     * draining 只管"结算期间不再登记新事件"（防止共鸣自己除外自己导致
     * 无限递归）。emit 已经完成，现在设标志是安全的。
     */
    this.draining = true;
    try {
      // 一次 flush 处理所有已登记的；结算中可能又醒来新的，循环会继续捞
      while (this.queue.length > 0 && st.gameOver == null) {
        const entry = this.queue.shift()!;
        this.active = entry.card;
        this.syncReady();
        try {
          const self = entry.card;
          if (st.cards[self].zone !== 'river') continue; // 期间被别的效果移走了
          const p = st.cards[self].owner;
          const def = RESONANCE[st.name(self)];
          if (!def) continue;
          // 等阶门禁：卡面带「游戏开始时」豁免，其余需达到该共鸣牌自身等阶
          if (!resonanceTierOk(st, p, self)) continue;

          const go = await this.eng.io.askResonance(p, {
            card: self,
            name: st.name(self),
            trigger: this.describe(self, def),
            prompt: def.prompt,
            owner: p,
          });
          if (!go) continue;

          // 共鸣本身也入连锁：对手可以连锁它（【神风】等）
          st.chain.push({
            id: st.nextLinkId++,
            caster: p,
            card: self,
            name: `共鸣·${st.name(self)}`,
            speed: 1,
            negateTarget: null,
            target: null,
            negated: false,
            payload: { isResonance: true, resonSelf: self, resonDetail: entry.ctx.detail },
          });
          /*
           * 共鸣也是"发动卡的效果"（R-71）：入链这一刻开 `activated` 时点。
           * 放在 `emitMuted = true` 之前：静默是防自触发的内部措施，
           * 不应该把玩家"此刻能不能插一手"的机会一起吞掉。
           */
          await this.eng.announceActivation(p, self);
          st.emitMuted = true; // 结算期间不登记新的共鸣/余烬，防止自触发
          await this.eng.runChainFor(p);
          await this.eng.resolveChainFor();
          st.emitMuted = false;
        } finally {
          this.active = null;
          this.syncReady();
        }
      }
    } finally {
      this.draining = false;
      st.emitMuted = false;
      st.resonReady = [];
    }
  }

  /** 触发描述：告诉玩家「是什么事把它吵醒的」 */
  private describe(_self: CardId, def: ResonDef): string {
    return def.prompt;
  }
}

// ---------------------------------------------------------------- 引擎

export class Engine {
  st: GameState;
  io!: EngineIO;
  /** 共鸣系统：负责事件广播与“醒来”队列（见 Resonance） */
  resonance!: Resonance;
  /**
   * 鲁班·开物②：本次法术临时吃到的武器攻击力加成。
   * 伤害结算完（`heroPlayed`）要撤掉 —— 否则会变成永久法术强度。
   */
  pendingKaiwu: { p: PlayerId; bonus: number; weapon: string } | null = null;

  constructor(seed: number, io: EngineIO, decks?: [DeckSpec | null, DeckSpec | null]) {
    this.st = new GameState(seed);
    this.boot(io);
    this.setup(decks ?? null);
  }

  /**
   * 从**已存在的状态**挂载引擎（联机恢复对局用）。
   *
   * 与构造器的区别：不跑 `setup()`（牌堆已在状态里），只重装回调 ——
   * 状态序列化时回调函数（onEvent / 伤害窗口）被剥掉，恢复时由这里补上。
   * 客户端渲染视图也用它：`Engine.fromState(view, NullIO)` 让界面能调
   * `freeResonance` 这类只读的 Engine 方法，而不会重发一套牌。
   */
  static fromState(st: GameState, io: EngineIO): Engine {
    const e = Object.create(Engine.prototype) as Engine;
    e.st = st;
    e.boot(io);
    return e;
  }

  /** 装回调与共鸣系统。构造与恢复共用；不建立牌堆。 */
  private boot(io: EngineIO): void {
    this.io = io;
    const st = this.st;
    this.resonance = new Resonance(this);
    // 免疫窗口：伤害算完、扣血之前问一次防守方（combat 不认识 Engine，走这个回调）
    st.interceptDamage = (victim, amount, opts, attacker) =>
      this.tryIntercept(victim, amount, opts, attacker);
    // 宝具管线的免疫窗口：护主迫使对手攻击宝具，【福星】必须在这里触发
    st.interceptEquipDamage = (owner, card, amount, opts, attacker) =>
      this.tryInterceptEquip(owner, card, amount, opts, attacker);
    // 伤害转治疗窗口：【瑞气云】由进攻方选择（同样 combat 不认识 Engine）
    st.damageRedirect = (attacker, victim, amount, opts) =>
      this.tryRedirectDamage(attacker, victim, amount, opts);
    // 运势修伤窗口：【风不定】造成/受到伤害时的运势判定（combat 不认识 fortune）
    st.fortuneDamageMod = (roller, mode, amount) =>
      this.tryFortuneDamageMod(roller, mode, amount);
    /*
     * 英雄技能的两个窗口（同样因为 combat 不能反向 import Engine）：
     *  - 受到伤害之后：怀柔 / 十离 / 文心
     *  - 对方获得你的牌：罪资（由 place() 同步回调）
     */
    st.afterHeroDamage = (victim, amount, kind, attacker) =>
      heroDamaged(this, victim, amount, kind, attacker);
    st.onGainByOpp = (owner, card) => heroGainedCard(this.st, owner, card);
    // 共鸣 + 余烬 + 事件时点：装监听器（恢复对局时同样必须补上 ——
    // 否则恢复后的第一张牌进墓地把共鸣系统整个跳过）
    st.onEvent = (ev, ctx) => {
      this.emitResonance(ev, ctx);
      this.emitEmber(ev, ctx);
      this.mapEventToPoint(ev, ctx);
    };
  }

  /**
   * 事件广播给共鸣系统。
   * 由 state.fire() 调用，也可以由引擎自己调（发法术/运势/回合节点）。
   */
  emitResonance(ev: ResonEvent, ctx: ResonCtx): void {
    this.resonance.emit(ev, ctx);
  }

  /**
   * 无条件型共鸣：此刻牌河里**可以被玩家主动点**的卡。
   *
   * 与 `resonReady` 的分工：
   *  - `st.resonReady` = "被事件吵醒、等玩家裁决"（条件型）
   *  - 这里          = "没条件，玩家想什么时候发动都行"（无条件型）
   * 两批都会让牌河亮起，但只有第二批能点。
   */
  freeResonance(p: PlayerId): CardId[] {
    const st = this.st;
    const out: CardId[] = [];
    for (const c of st.p[p].river) {
      if (st.cards[c].zone !== 'river') continue;
      const def: ResonDef | undefined = RESONANCE[st.name(c)];
      if (!def?.free) continue;
      if (!resonanceTierOk(st, p, c)) continue; // 等阶不够：不亮、不暴露
      if (def.unavailable?.(st)) continue; // 数据缺失，亮出来也是骗人
      if (def.when && !def.when(st, p, { actor: p })) continue;
      out.push(c);
    }
    return out;
  }

  /** 牌河里有哪些共鸣卡因为数据缺失而不可用，以及为什么（给 UI 悬停） */
  unavailableResonance(p: PlayerId): { card: CardId; name: string; reason: string }[] {
    const st = this.st;
    const out: { card: CardId; name: string; reason: string }[] = [];
    for (const c of st.p[p].river) {
      if (st.cards[c].zone !== 'river') continue;
      const def: ResonDef | undefined = RESONANCE[st.name(c)];
      if (!resonanceTierOk(st, p, c)) continue; // 等阶不够：静默，不列入清单
      const reason = def?.unavailable?.(st);
      if (!reason) continue;
      out.push({ card: c, name: st.name(c), reason });
    }
    return out;
  }

  /**
   * 玩家点了牌河里那张共鸣卡：确认后入链结算（wiki 8.2.3 同余烬精神）。
   *
   * 确认弹窗不能省 —— 这些牌的成本全是"此卡除外"，误点一次永久损失。
   */
  async activateResonance(card: CardId): Promise<boolean> {
    const st = this.st;
    if (st.gameOver != null) return false;
    const p = st.cards[card].owner;
    const def: ResonDef | undefined = RESONANCE[st.name(card)];
    if (!def?.free) {
      st.say(`【${st.name(card)}】不是可主动发动的共鸣`);
      return false;
    }
    if (st.cards[card].zone !== 'river') return false;
    // 等阶门禁：达不到该共鸣牌自身等阶时，点了也不该弹确认框
    if (!resonanceTierOk(st, p, card)) return false;
    // 发动时机 = 自己的出牌阶段（启动式效果不能盖在对手回合上）
    if (st.active !== p || st.phase !== 'play') {
      st.say(`共鸣只能在自己的出牌阶段发动`);
      return false;
    }
    if (def.when && !def.when(st, p, { actor: p })) {
      st.say(`【共鸣·${st.name(card)}】当前条件不满足`);
      return false;
    }

    const yes = await this.io.askChoice(p, {
      title: `发动共鸣 · 【${st.name(card)}】`,
      options: ['发动', '取消'],
      hints: [def.prompt, '保持不变，留在牌河里'],
      note: '此卡在牌河中。发动后此卡将被除外（永久离开本局）。',
    });
    if (yes !== 0) return false;

    st.chain.push({
      id: st.nextLinkId++,
      caster: p,
      card,
      name: `共鸣·${st.name(card)}`,
      speed: 1,
      negateTarget: null,
      target: null,
      negated: false,
      payload: { isResonance: true, resonSelf: card },
    });
    // 共鸣入链 = 卡牌发动（R-71）：对手可以在这一刻插一手
    await this.announceActivation(p, card);
    await this.runChainFor(p);
    await this.resolveChainFor();
    // 共鸣结算里产生的伤害/治疗等事件时点
    await this.flushPoints();
    return true;
  }

  // -------------------------------------------------------------- 余烬

  /**
   * 余烬事件队列：被事件吵醒、还没问玩家的墓地卡。
   *
   * 与共鸣（`resonance.emit/flush`）同一套节奏，区别只在住在墓地：
   * 事件只**登记**，真正的询问与入链发生在当前连锁结束后的 `flushEmber()`。
   *
   * `ev` 记下是被什么事件吵醒的 —— 死亡替代窗口要靠它区分
   * 「救命用的余烬」（fatal，gameOver 后照样问）和
   * 「锦上添花的余烬」（poll 等，对局都结束了不问）。
   */
  private emberQueue: { card: CardId; ev: ResonEvent; ctx: ResonCtx }[] = [];
  /** 正在结算余烬 —— 期间不再登记新事件，否则自己除外自己会无限递归 */
  private emberDraining = false;
  /** 正在问玩家 / 正在结算的那张（UI 要点亮它） */
  private emberActive: CardId | null = null;

  /**
   * 无条件型余烬：此刻墓地里**可以被玩家主动点**的卡。
   *
   * 与 `st.emberReady`（条件型被事件吵醒）分工同共鸣：
   * 两批都让墓地亮起，但只有本函数返回的能点。
   */
  freeEmber(p: PlayerId): CardId[] {
    const st = this.st;
    const out: CardId[] = [];
    for (const c of st.p[p].grave) {
      if (st.cards[c].zone !== 'grave') continue;
      const def: EmberDef | undefined = EMBER[st.name(c)];
      // 【朝天阙】挂了通用余烬的牌：没有 EMBER 定义也亮
      if (!def && st.cards[c].grantedEmber) {
        out.push(c);
        continue;
      }
      if (!def?.free) continue;
      if (def.unavailable?.(st, p)) continue;
      // detail.card = 这张卡自己 —— "墓地里有没有**另一张**X"这类门槛要用
      if (def.when && !def.when(st, p, { actor: p, detail: { card: c } })) continue;
      out.push(c);
    }
    return out;
  }

  /** 墓地亮起但效果还没实现的卡（给 UI 挂 ⚠，点下去明说） */
  unimplementedEmber(p: PlayerId): { card: CardId; name: string }[] {
    const st = this.st;
    const out: { card: CardId; name: string }[] = [];
    for (const c of st.p[p].grave) {
      if (st.cards[c].zone !== 'grave') continue;
      const def: EmberDef | undefined = EMBER[st.name(c)];
      if (!def || def.implemented !== false) continue;
      out.push({ card: c, name: st.name(c) });
    }
    return out;
  }

  /**
   * 事件入口（余烬版）。由 `st.onEvent` 在广播共鸣之后调用。
   *
   * 只收**条件型**（`on` 非空、不是 `free`）且 `when()` 通过的墓地卡。
   * 无条件型不靠事件唤醒 —— 它们一直在墓地里亮着，等玩家点。
   */
  emitEmber(ev: ResonEvent, ctx: ResonCtx): void {
    if (this.emberDraining) return;
    if (this.st.emitMuted) return;
    const st = this.st;
    for (const p of [0, 1] as PlayerId[]) {
      for (const c of st.p[p].grave) {
        if (st.cards[c].zone !== 'grave') continue;
        const def: EmberDef | undefined = EMBER[st.name(c)];
        if (!def || def.free) continue; // 无条件型不吃事件
        if (!def.on.includes(ev)) continue;
        if (def.when && !def.when(st, p, ctx)) continue;
        if (!this.emberQueue.some((q) => q.card === c))
          this.emberQueue.push({ card: c, ev, ctx });
      }
    }
    this.syncEmberReady();
  }

  /** 把"醒着的余烬"同步到 `st.emberReady` 给 UI 点亮墓地 */
  private syncEmberReady(): void {
    const st = this.st;
    st.emberReady = [
      ...this.emberQueue.map((q) => q.card),
      ...(this.emberActive != null && st.cards[this.emberActive]?.zone === 'grave'
        ? [this.emberActive]
        : []),
    ];
  }

  /**
   * 等当前连锁彻底结束后调用：逐张问玩家，点头的入链结算。
   *
   * 走 `runChain + resolveChain` 是为了让**对手也能响应**这次余烬
   * —— 余烬入连锁、速度 1（规则判定表 3.1）。
   */
  async flushEmber(): Promise<void> {
    const st = this.st;
    // 重入保护：余烬入链会开时点，玩家在那时打牌 → 出牌结束又冲余烬。
    // 返回是安全的：队列留着，外层 while 会继续捞。
    if (this.emberDraining) return;
    // 死亡替代窗口（wiki 9.6）：致命伤害在 combat 里已经判过负，但
    // 「转为治疗 / 免疫」类余烬（生死簿）是规则给的最后一次机会 —— 照样问。
    // 其余余烬在 gameOver 后不再问：对局都结束了，问"要不要抽一张"没有意义，
    // 只会让玩家在结束画面前再多点一次。用 ev 区分，见 emberQueue 注释。
    // 兜底轮询：纯状态型条件（生命≤15 等）没有明确触发时刻
    this.emitEmber('poll', { actor: st.active });
    this.emberDraining = true;
    try {
      while (this.emberQueue.length > 0) {
        const entry = this.emberQueue.shift()!;
        if (st.gameOver != null && entry.ev !== 'fatal') continue;
        const self = entry.card;
        if (st.cards[self].zone !== 'grave') continue;
        const p = st.cards[self].owner;
        const def: EmberDef | undefined = EMBER[st.name(self)];
        if (!def) continue;

        this.emberActive = self;
        this.syncEmberReady();
        try {
          const go = await this.io.askResonance(p, {
            card: self,
            name: `余烬·${st.name(self)}`,
            trigger: def.prompt,
            prompt: def.prompt,
            owner: p,
            kind: 'ember',
          });
          if (!go) continue;
          await this.doEmber(self, entry.ctx);
        } finally {
          this.emberActive = null;
          this.syncEmberReady();
        }
      }
    } finally {
      this.emberDraining = false;
      st.emberReady = [];
    }
    // 余烬结算途中攒下的伤害/进墓地等时点（现在照常登记，见 state.fire 的说明）
    await this.flushPoints();
    // 死亡替代窗口走完还是负 → 这才算真的终局（消息延迟到这里播，
    // 否则"对局结束"会打在救命牌生效之前，日志自己打自己脸）
    this.announceGameOver();
  }

  /**
   * 终局播报。只播一次。
   *
   * 有余烬救命牌还没问（fatal 队列非空）时不播 —— 播早了，
   * 玩家会看到"对局结束"紧接着"致命伤害被替代，对局继续"。
   */
  private announceGameOver(): void {
    const st = this.st;
    if (st.gameOver == null || st.gameOverAnnounced) return;
    if (this.emberQueue.some((q) => q.ev === 'fatal')) return;
    st.gameOverAnnounced = true;
    st.say(`\n=== 对局结束：P${st.gameOver} 获胜 ===`);
  }

  /**
   * 玩家点了墓地里那张余烬卡：确认后入链结算。
   *
   * wiki 8.2.3：余烬是主动发动的能力，"墓地亮了"由控制者自行决定。
   * 确认弹窗不能省 —— 代价几乎都是"此卡除外"，误点一次永久损失。
   */
  async activateEmber(card: CardId): Promise<boolean> {
    const st = this.st;
    if (st.gameOver != null) return false;
    const p = st.cards[card].owner;
    const def: EmberDef | undefined = EMBER[st.name(card)];
    if (!def) {
      // 【朝天阙】通用余烬：「除外此牌，抽一张牌」—— 没有专属定义也照常点
      if (st.cards[card].grantedEmber) {
        if (st.cards[card].zone !== 'grave') return false;
        if (st.active !== p || st.phase !== 'play') {
          st.say('余烬只能在自己的出牌阶段发动');
          return false;
        }
        st.toBanished(card);
        st.draw(p, 1);
        st.say(`【余烬】除外【${st.name(card)}】，抽 1 张牌`);
        await this.flushPoints();
        await this.flushEmber();
        return true;
      }
      st.say(`【${st.name(card)}】没有登记的余烬效果`);
      return false;
    }
    if (st.cards[card].zone !== 'grave') return false;
    /*
     * 只有无条件型（卡面写「可以…」）能点。条件型（「当…时」）只认事件唤醒 ——
     * 它醒着的那一刻引擎会问，不需要也不应该由玩家在墓地里翻出来发动。
     * UI 已经不给条件型挂点击（freeEmber 过滤），这里是兜底：
     * 第 4 轮修复的教训——UI 变灰是给玩家看的，引擎层那道才是可靠的。
     */
    if (!def.free) {
      st.say(`【余烬·${st.name(card)}】是条件型余烬，只能在条件成立时发动`);
      return false;
    }
    if (st.active !== p || st.phase !== 'play') {
      st.say(`余烬只能在自己的出牌阶段发动`);
      return false;
    }
    if (def.unavailable?.(st, p)) {
      st.say(`【余烬·${st.name(card)}】${def.unavailable(st, p)}`);
      return false;
    }
    if (def.when && !def.when(st, p, { actor: p, detail: { card } })) {
      st.say(`【余烬·${st.name(card)}】当前条件不满足`);
      return false;
    }
    return this.doEmber(card, { actor: p });
  }

  /**
   * 余烬的统一结算入口：确认 → 入链 → 结算。
   *
   * 两条路都走这里：
   *  - 玩家点墓地（`activateEmber`）
   *  - 事件唤醒后引擎问（`flushEmber`）
   * 确认弹窗放在这里而不是各调用点，避免"点一次弹两次窗"。
   */
  private async doEmber(card: CardId, ctx: ResonCtx): Promise<boolean> {
    const st = this.st;
    const p = st.cards[card].owner;
    const def: EmberDef | undefined = EMBER[st.name(card)];
    if (!def || st.cards[card].zone !== 'grave') return false;

    const confirm = await this.io.askChoice(p, {
      title: `发动余烬 · 【${st.name(card)}】`,
      options: ['发动', '取消'],
      hints: [def.prompt, '保持不变，留在墓地里'],
      note: def.cost ? `此卡在墓地中。代价：${def.cost}。` : '此卡在墓地中。',
    });
    if (confirm !== 0) return false;

    if (def.implemented === false) {
      // 项目铁律：没实现就不许静默假装成功
      st.say(`⚠【余烬·${st.name(card)}】的效果尚未实现`);
      return false;
    }

    st.chain.push({
      id: st.nextLinkId++,
      caster: p,
      card,
      name: `余烬·${st.name(card)}`,
      speed: 1,
      negateTarget: null,
      target: null,
      negated: false,
      payload: { isEmber: true, emberSelf: card, emberDetail: ctx.detail },
    });
    /*
     * 余烬也是"发动卡的效果"（R-71）：入链这一刻就是一个 `activated` 时点，
     * 对手可以在这里插一手（【奇异飓风】这类）。必须在 `emitMuted` 之前问 ——
     * 静默期是给共鸣/余烬防自触发用的，不该顺带把玩家的操作机会也静音。
     */
    await this.announceActivation(p, card);
    st.emitMuted = true; // 结算期间不登记新的共鸣/余烬，防止自触发
    await this.runChainFor(p);
    await this.resolveChainFor();
    st.emitMuted = false;
    // 结算途中攒下的伤害/进墓地等时点（现在照常登记，见 state.fire 的说明）
    await this.flushPoints();
    return true;
  }

  // -------------------------------------------------------------- 初始化

  private setup(custom: [DeckSpec | null, DeckSpec | null] | null): void {
    const st = this.st;
    const DECK: [string, number][] = [
      ['星陨', 5], ['神风', 2], ['无效无效', 1], ['星尘祈愿', 2], ['破魔封禁', 1],
      ['百辟刀', 1], ['饮血剑', 2], ['生生流转', 2], ['巫毒娃娃', 1], ['惊风刃', 3],
      ['细风扶柳剑', 1], ['天佑', 2], ['损魂烧命', 2], ['反复', 1], ['长考', 2],
      ['安如山', 2], ['空城计', 1], ['万宝符', 1], ['偷梁换柱', 1], ['净化', 2], ['卸力', 1],
      ['造器鬼斧', 2], ['流风回雪', 1],
      // 共鸣批（第二十一轮实现）
      ['潜能爆发', 1], ['损魂烧命', 1], ['焚心断念', 1], ['靖平敕', 1],
      ['收之桑榆', 1], ['武装解除', 1], ['天人五衰', 1],
      ['瞳瞳鬼眸', 1], ['占星宝珠', 1], ['定风珠', 1], ['君韬危', 1],
      ['精心保养', 1], ['百辟刀', 1], ['同花顺', 0],
      // 场上交互批（第十七轮实现）
      ['风卷残云', 1], ['同花顺', 1], ['卸甲强袭', 2], ['燕筑垒', 1],
      ['潇湘水云', 1], ['饮鸩', 1],
    ];
    // 默认牌河：三张都是"不自动弹问"的共鸣 —— 损魂烧命只听治疗，
    // 潜能爆发/瞳瞳鬼眸是无条件型（玩家主动点，引擎永不自动问）。
    // ⚠ 别把条件型共鸣（星尘祈愿/偷梁换柱/君韬危…）放进来：
    //   它们会事件唤醒，把双方弹问弹到烦，也污染计数类测试。
    const RIVER = ['损魂烧命', '潜能爆发', '瞳瞳鬼眸'];

    /*
     * 全卡池配置（2026-10-20 用户要求）：双方牌堆 = **全部 264 张卡各一张**。
     *
     * 目的不是平衡，是压力——任何卡在任何组合下都会在真实对局里被踩到。
     * 精选牌池的 DECK 列表保留在下面，把 FULL_POOL 改成 false 即可回去。
     */
    const FULL_POOL = true;

    for (const p of [0, 1] as PlayerId[]) {
      const spec = custom?.[p] ?? null;
      // 英雄：卡组绑的那个；没绑/非法 → 默认英雄（面板/生命上限/宝具槽由它决定）
      st.assignHero(p, spec?.hero);
      if (spec) {
        /*
         * 自定义卡组（玩家构筑，2026-10-21）：
         *  - 牌堆无序 → 照常洗
         *  - 牌河有序 → 按构筑顺序摆放，**不洗**（顺序是构筑的一部分）
         */
        const names = specToNames(spec);
        for (const name of names.deck) {
          const id = st.makeCard(name, p);
          st.place(id, 'deck', p);
        }
        st.rng.shuffle(st.p[p].deck);
        for (const name of names.river) {
          const id = st.makeCard(name, p);
          st.place(id, 'river', p);
        }
      } else {
        if (FULL_POOL) {
          for (const def of CARDS) {
            const id = st.makeCard(def.name, p);
            st.place(id, 'deck', p);
          }
        } else {
          for (const [name, n] of DECK) {
            for (let i = 0; i < n; i++) {
              const id = st.makeCard(name, p);
              st.place(id, 'deck', p);
            }
          }
        }
        for (const name of RIVER) {
          const id = st.makeCard(name, p);
          st.place(id, 'river', p);
        }
        st.rng.shuffle(st.p[p].deck);
        st.rng.shuffle(st.p[p].river);
      }
      /*
       * 3.3 初始：抽 4，等阶 0/0/0。
       *
       * 用户 2026-10-22 定稿：**不再免费升一阶**（旧版开局 1/0/0）。
       * 开局第一等阶要从「抽牌后 · 升阶或取牌」的抉择里自己挣，
       * 和"先手第一回合不能造成伤害"配套 —— 开局那回合是布局不是抢血。
       * 英雄的"游戏开始时"技能（祖冲之·九玄）必须在**初始抽 4 之前**（用户 Q3）。
       */
      heroSetup(this, p);
      st.draw(p, 4);
      // 【没有你的未来·不是我要的未来】游戏开始时为牌底 1 张牌添加「未来的你」标记
      if (st.p[p].deck.some((c) => st.name(c) === '没有你的未来·不是我要的未来')) {
        st.futureMark = st.p[p].deck[st.p[p].deck.length - 1];
        st.say('【没有你的未来】牌底 1 张牌被添加「未来的你」标记');
      }
      // 【魔种】"游戏开始时将此牌洗入对方牌堆"
      const mz = st.p[p].deck.find((c) => st.name(c) === '魔种');
      if (mz != null) {
        st.place(mz, 'deck', other(p));
        st.rng.shuffle(st.p[other(p)].deck);
        st.say(`【魔种】洗入了 P${other(p)} 的牌堆`);
      }

      // 【天命之子】"共鸣：游戏开始时，额外获得 1 张起始手牌"（2026-12-02 补齐）
      if (st.p[p].river.some((c) => st.name(c) === '天命之子')) {
        st.draw(p, 1);
        st.say(`【天命之子】游戏开始时额外获得 1 张起始手牌`);
      }

      /*
       * 【慈航屠刀】"共鸣：游戏开始时，若套牌内没有武器则人物攻击力永久+1；
       * 若套牌内没有宝具，则此牌加入手卡"（2026-12-02 补齐）。
       * "套牌内"按 牌堆+牌河 合并检查。
       */
      const chs = st.p[p].river.filter((c) => st.name(c) === '慈航屠刀');
      for (const ch of chs) {
        const inDeck = (pred: (c: CardId) => boolean) =>
          [...st.p[p].deck, ...st.p[p].river].some(pred);
        const hasWeapon = inDeck((c) => st.category(c) === 'equip' && st.sub(c) === '武器');
        const hasTreasure = inDeck((c) => st.category(c) === 'equip' && st.sub(c) === '宝具');
        if (!hasWeapon) {
          st.p[p].baseAtk += 1;
          st.say(`【慈航屠刀】套牌内没有武器，攻击力永久 +1 → ${st.p[p].baseAtk}`);
        }
        if (!hasTreasure) {
          st.place(ch, 'hand', p);
          st.say(`【慈航屠刀】套牌内没有宝具，此牌加入手卡`);
        }
      }

      /*
       * 【底牌】"游戏开始时，可展示此卡并将其置于牌组底部……"
       * setup 是同步的（构造器路径），问不了 —— 挪到第 1 回合开始补问
       * （见 beginTurn 的 turn === 1 分支）。
       */
    }

    // 【波动命运】"共鸣：游戏开始时，双方互换牌顶 5 张牌"（2026-12-02 补齐）
    if (
      st.p[0].river.some((c) => st.name(c) === '波动命运') ||
      st.p[1].river.some((c) => st.name(c) === '波动命运')
    ) {
      const n = Math.min(5, st.p[0].deck.length, st.p[1].deck.length);
      for (let i = 0; i < n; i++) {
        const a = st.p[0].deck[i];
        const b = st.p[1].deck[i];
        st.p[0].deck[i] = b;
        st.p[1].deck[i] = a;
        for (const [card, to] of [
          [a, 1],
          [b, 0],
        ] as [CardId, PlayerId][]) {
          st.cards[card].owner = to;
          st.cards[card].controller = to;
          st.cards[card].zoneOwner = to;
        }
      }
      st.say(`【波动命运】游戏开始时，双方互换牌顶 ${n} 张牌`);
    }
    st.say('=== 对局开始 ===');
    st.say(
      `P0 ${st.p[0].hp}HP / P1 ${st.p[1].hp}HP｜初始等阶 ${tierLabel(st.p[0].tiers)}（先手第一回合不能造成伤害）`,
    );
    this.io.refresh();
    // 共鸣/余烬/时点监听器已由 boot() 装好（构造与恢复共用一条路径）
  }

  /** 【百彩青髓·五仙蛊】"无法升阶"在场上就全局生效 */
  private wuxianGuOn(): boolean {
    const st = this.st;
    return (
      st.fieldHas(0, '百彩青髓·五仙蛊') ||
      st.fieldHas(1, '百彩青髓·五仙蛊')
    );
  }

  // -------------------------------------------------------------- 回合

  async beginTurn(): Promise<void> {
    const st = this.st;
    if (st.gameOver != null) return;
    st.turn += 1;
    st.active = st.turn % 2 === 1 ? 0 : 1;
    const p = st.active;
    st.phase = 'turnStart';
    // 回合玩家先拿优先权（时点一开也由它起步，见 askAtPoint）
    st.priority = p;
    /*
     * 【神净讨魔】"跳过下一次出牌阶段"在这里兑现。
     * 实现方式是"本回合不能主动出牌"而不是"阶段直接跳过"：
     * 出牌阶段的**时点**（开始/结束）照常开，只是不能主动打牌 ——
     * 这样对手在时点上插牌的规则不受影响，也不会把 beginTurn/endTurn 的
     * 流程掰成两半。
     */
    if (st.p[p].skipPlayTurn) {
      st.p[p].skipPlayTurn = false;
      st.p[p].noPlayTurn = st.turn;
      st.say(`P${p} 跳过本次出牌阶段（不能主动出牌）`);
    }

    // 【蓄谋】完全跳过自己下个回合：不抽牌、不回灵能、不弃牌，直接进对方回合
    if (st.p[p].skipNextTurn) {
      st.p[p].skipNextTurn = false;
      st.say(`\n─── 第 ${st.turn} 回合 · P${p} ───`);
      st.say(`P${p} 因【蓄谋】跳过本回合（不抽牌 / 不回灵能 / 不弃牌）`);
      this.io.refresh();
      return this.beginTurn();
    }

    st.say(`\n─── 第 ${st.turn} 回合 · P${p} ───`);

    // 【底牌】"游戏开始时……"：setup 同步问不了，第 1 回合开始补问一次
    // （counter 0=未决 / 1=已放弃 / 2=已发动）
    if (st.turn === 1) {
      for (const q of [0, 1] as PlayerId[]) {
        const dp = st.p[q].river.find((c) => st.name(c) === '底牌' && st.cards[c].counter === 0);
        if (dp == null) continue;
        const yes = await this.io.askChoice(q, {
          title: '【底牌】游戏开始时：展示此卡并置于牌组底部，此卡等阶 -1？',
          options: ['不发动', '展示并置于牌组底部（等阶 -1）'],
        });
        if (yes === 1) {
          st.say(`【底牌】P${q} 展示了【底牌】，将其置于牌组底部，等阶 -1`);
          st.place(dp, 'deck', q);
          st.cards[dp].tierMod -= 1;
          st.cards[dp].counter = 2;
        } else {
          st.cards[dp].counter = 1;
        }
      }
    }

    this.emitResonance('turnStart', { actor: p, detail: { n: st.turn } });

    // 月华流照：上回合结束攒下的"下回合临时 +1 等阶"在这里折进 tierBoost
    if (st.p[p].nextTurnTierBoost > 0) {
      st.p[p].tierBoost += st.p[p].nextTurnTierBoost;
      st.p[p].nextTurnTierBoost = 0;
      st.say(`临时等阶 +${st.p[p].tierBoost}（月华流照）`);
    }

    // 4.2 回合开始：灵能回满（恢复语义——上回合超额攒的到此为止）
    st.refillEnergy(p);
    /*
     * 英雄技能：回合开始（心灯还原 / 怀柔交牌 / 九玄交换）。
     * 放在回满**之后**：怀柔的"灵能 +n"是"获得"语义，回满会把它盖掉。
     */
    await heroTurnStart(this, p);
    // 下回合开始获得灵能（彼竭我盈/万全之策）—— 回满之后再 gain，可超额
    if (st.p[p].nextTurnEnergyGain > 0) {
      st.gainEnergy(p, st.p[p].nextTurnEnergyGain);
      st.p[p].nextTurnEnergyGain = 0;
      st.say(`下回合获得的灵能到账 → ${st.p[p].energy}/${st.p[p].energyMax}`);
    }
    // 下回合开始抽牌（万全之策）
    if (st.p[p].nextTurnDraw > 0) {
      st.draw(p, st.p[p].nextTurnDraw);
      st.p[p].nextTurnDraw = 0;
    }
    // 场上牌的回合开始效果（天命之子恢复/抽牌、小周天运转获得 1 灵能）。
    // 必须放在回满**之后**——小周天运转是"获得"语义，不能被回满盖掉。
    await ongoingTurnStart(st, this.io);
    st.p[p].attacksUsed = 0;
    st.p[p].attackLimitBonus = 0; // 【鬼面】的攻击次数加成只活本回合
    st.p[p].lastwordUsedThisTurn = false;
    st.p[p].instantUsedThisTurn = false;
    st.playedThisTurn = [];
    st.gravedThisTurn = 0;
    /*
     * 【共鸣·百辟刀】"无效一回合"到期：双方场上所有牌的失效回合数 -1。
     * 放在双方共用的位置而不是只算回合玩家 —— 减益挂在谁场上都可能，
     * 且"一回合"按"设置后经过一次回合开始"解账最直白。
     */
    for (const q of [0, 1] as PlayerId[]) {
      for (const c of st.p[q].field) {
        if (st.cards[c].mutedTurns > 0) st.cards[c].mutedTurns -= 1;
      }
    }
    // 回合统计归档：【痛觉残留】读"上回合受到的伤害"，其余读本回合计数
    st.p[p].stats.dmgTakenLast = st.p[p].stats.dmgTaken;
    st.p[p].stats.dmgTaken = 0;
    st.p[p].stats.draws = 0;
    st.p[p].stats.lost = 0;
    st.p[p].stats.lostBy = newLostBy();
    // 上回合弃置的牌归档（【霞羽客】后半句读它）—— **双方**统一在回合边界结转：
    // 被弃置的牌记在牌的主人头上，"上回合自己弃置的"从主人视角读
    for (const w of [0, 1] as PlayerId[]) {
      st.p[w].discardedLast = st.p[w].stats.discarded;
      st.p[w].stats.discarded = [];
    }
    // 【心腹之患】拦截是**永久**的（用户 2026-12-02 裁决），不到期
    st.p[p].stats.dmgDealt = 0;
    st.p[p].stats.spells = 0;
    st.scryCountThisTurn = [0, 0]; // 【飞星传恨】"若本回合占卜过"
    // 【生死簿】"一回合连续触发 3 次则直接死亡"—— counter 每回合开始清零
    // （2026-12-02 修复：之前从不清零，变成"本局累计 3 次"判负）。
    // 同【不动明王】的清零先例（state.beginTurn）。
    for (const q of [0, 1] as PlayerId[]) {
      for (const g of st.p[q].grave) {
        if (st.name(g) === '生死簿' && st.cards[g].counter > 0) {
          st.cards[g].counter = 0;
          st.say(`【生死簿】新回合开始，连续触发计数清零`);
        }
      }
    }
    st.say(`灵能回满 → ${st.p[p].energy}/${st.p[p].energyMax}`);

    // 【余烬·寒香扇】"下回合加入手牌" —— 到期的先落位，再进抽牌阶段
    const due = st.delayedToHand.filter((e) => e.p === p && e.atTurn <= st.turn);
    if (due.length > 0) {
      st.delayedToHand = st.delayedToHand.filter((e) => !due.includes(e));
      for (const e of due) {
        st.place(e.card, 'hand', e.p);
        st.say(`【${st.name(e.card)}】按【寒香扇】余烬的效果加入手牌`);
      }
    }
    /*
     * 延迟效果到期（枯荣乙木神光 / 急急如律 / 袖里乾坤 / 我视我图）。
     * 只结算「本回合该结算的部分」：需要指定玩家回合的（heal）按 p 过滤，
     * 结算过的从表里删掉，不重复触发。
     */
    const dueFx = st.delayed.filter(
      (d) => d.atTurn <= st.turn && d.kind === 'win',
    );
    if (dueFx.length > 0) {
      st.delayed = st.delayed.filter((d) => !dueFx.includes(d));
      for (const d of dueFx) {
        st.gameOver = (d as { p: PlayerId }).p;
        st.say(`=== P${(d as { p: PlayerId }).p} 因【我视我图·天下覆】获得游戏胜利 ===`);
      }
    }
    this.io.refresh();

    // 时点：回合开始时（放在回合开始的处理之后 —— 灵能已经回满，
    // 否则这个时点上谁的牌都付不起，时点等于摆设）
    await this.phasePoint('turnStart');

    // 4.3 抽牌阶段
    st.phase = 'draw';
    await this.phasePoint('drawStart');
    /*
     * 【兵粮寸断】"回合开始时，跳过抽牌阶段"。
     * 与【如重浊】一样扫场判断：牌在持有者场上，持有者就是回合玩家。
     */
    if (st.fieldHas(p, '兵粮寸断')) {
      st.say('【兵粮寸断】跳过抽牌阶段');
    } else if (st.p[p].skipDrawTurn === st.turn) {
      st.say('【预支未来】跳过抽牌阶段');
    } else if (
      st.fieldHas(0, '交换人生') ||
      st.fieldHas(1, '交换人生')
    ) {
      // 【交换人生】"双方抽牌阶段改为从对方牌顶抽牌"—— 换牌堆引用抽完换回，
      // 这样 st.draw 的"牌堆空判负/对手代抽"等逻辑原样生效
      const mine = st.p[p].deck;
      const theirs = st.p[other(p)].deck;
      st.p[p].deck = theirs;
      st.p[other(p)].deck = mine;
      st.draw(p, 2 + heroDrawBonus(st, p));
      st.p[p].deck = mine;
      st.p[other(p)].deck = theirs;
      st.say(`抽 ${2 + heroDrawBonus(st, p)} 张（交换人生：从对方牌顶抽）`);
    } else {
      const n = 2 + heroDrawBonus(st, p);
      st.draw(p, n);
      st.say(
        heroDrawBonus(st, p) > 0 ? `抽 ${n} 张（基础 2 + 技能 ${heroDrawBonus(st, p)}）` : '抽 2 张',
      );
    }

    // 英雄技能：摸牌结束后（萧何·攀龙弃牌增伤）
    await heroAfterDraw(this, p);

    /*
     * 【月下美人】弦月：抽牌结束时若手牌 ≤4，额外抽 2 张；否则弃置一张牌。
     *
     * 用户 2026-10-22 裁定：**升阶必须是抽牌阶段最后发生的事**。
     * 所以把「抽牌结束时」的额外抽牌/弃牌提到升阶询问之前 —— 玩家先看全
     * 这一回合抽到的牌，再决定升哪一阶；也避免"从牌河取 1 张"改变手牌数，
     * 反过来影响弦月是否触发。
     */
    const moonW = st.weaponOf(p);
    if (moonW != null && st.name(moonW) === '月下美人' && st.cards[moonW].moonPhase === 1) {
      if (st.p[p].hand.length <= 4) {
        st.draw(p, 2);
        st.say('【月下美人·弦月】手牌 ≤4，额外抽 2 张');
      } else {
        const hand = [...st.p[p].hand];
        const picked = await this.io.askPick(p, {
          title: '【月下美人·弦月】手牌 >4：弃置一张牌',
          cards: hand,
          labels: hand.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? hand[0];
        st.toGrave(c);
        st.say(`【月下美人·弦月】弃置【${st.name(c)}】`);
      }
    }

    // 4.3.1 二选一：升阶 或 从牌河取 1（抽牌已全部结束）
    // 【百彩青髓·五仙蛊】"无法升阶"—— 升阶选项全部隐藏（牌河照常可取）
    const t = st.p[p].tiers;
    const opts: string[] = [];
    const hints: string[] = [];
    for (const c of ['spell', 'equip', 'status'] as Category[]) {
      const next = this.wuxianGuOn() ? null : upgradeTier(t, c);
      const label = c === 'spell' ? '法术' : c === 'equip' ? '装备' : '状态';
      if (next) {
        opts.push(`升阶：${label} ${t[c]} → ${t[c] + 1}`);
        hints.push(`升完变成 ${tierLabel(next)}`);
      }
    }
    if (st.p[p].river.length > 0) {
      opts.push(`从牌河取 1 张（剩 ${st.p[p].river.length}）`);
      hints.push(`牌河顶：${st.p[p].river.map((c) => st.name(c)).join('、')}`);
    }
    if (opts.length > 0) {
      const pick = await this.io.askChoice(p, {
        // 用户 2026-10-22：标题只留"抽牌后"，等阶状态由界面用徽章展示
        title: '抽牌后 · 升阶或取牌',
        options: opts,
        hints,
      });
      const idx = Math.max(0, Math.min(opts.length - 1, pick));
      if (opts[idx].startsWith('升阶')) {
        const cats = (['spell', 'equip', 'status'] as Category[]).filter((c) => upgradeTier(t, c));
        const c = cats[Math.min(idx, cats.length - 1)];
        const next = upgradeTier(t, c);
        if (next) {
          st.p[p].tiers = next;
          st.say(`升阶 → ${tierLabel(next)}`);
          /*
           * 红拂女·巧慧："首次升阶时可额外升阶一次"。
           * 额外的那次仍然遵守「最低优先」（升阶动作的性质没变，只是多了次数），
           * 所以走同一套 upgradeTier，不另开一条绕过规则的通道。
           */
          if (heroExtraUpgrade(st, p)) {
            const t2 = st.p[p].tiers;
            const cats2 = (['spell', 'equip', 'status'] as Category[]).filter((c2) =>
              upgradeTier(t2, c2),
            );
            if (cats2.length > 0) {
              const pick2 = await this.io.askChoice(p, {
                title: '【巧慧】额外升一阶',
                options: cats2.map((c2) => `${c2 === 'spell' ? '法术' : c2 === 'equip' ? '装备' : '状态'} ${t2[c2]} → ${t2[c2] + 1}`),
              });
              const c2 = cats2[Math.max(0, Math.min(cats2.length - 1, pick2))];
              const next2 = upgradeTier(t2, c2);
              if (next2) {
                st.p[p].tiers = next2;
                st.say(`【巧慧】额外升阶 → ${tierLabel(next2)}`);
              }
            }
          }
        }
      } else {
        const c = st.p[p].river.shift()!;
        st.place(c, 'hand', p);
        st.say(`从牌河取【${st.name(c)}】`);
      }
    }

    // 时点：抽牌阶段结束前（升阶/取牌已经结算完）
    await this.phasePoint('drawEnd');

    st.phase = 'play';
    // 时点：出牌阶段开始时
    await this.phasePoint('playStart');
    // 英雄技能：出牌阶段开始（谢道韫·采音①）
    await heroPlayStart(this, p);

    // 【霞羽客】后半句（2026-12-02 补齐）："若如此做（弃了牌），对方回合自己
    // 能从上回合自己弃置的牌中选一张不消耗灵能发动（需满足发动条件）"。
    // 问的人是**非行动方**（霞羽客主），问的时点是对方回合的出牌阶段开始。
    const q = other(p);
    if (st.fieldHas(q, '霞羽客') && st.p[q].discardedLast.length > 0) {
      const pool = st.p[q].discardedLast.filter((c) => st.cards[c].zone === 'grave');
      if (pool.length > 0) {
        const picked = await this.io.askPick(q, {
          title: '【霞羽客】可从上回合自己弃置的牌中选一张，本回合不消耗灵能发动',
          cards: pool,
          labels: pool.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: true,
        });
        const c = picked[0];
        if (c != null) {
          st.place(c, 'hand', q);
          st.cards[c].xiayuFreeTurn = st.turn;
          st.say(`【霞羽客】【${st.name(c)}】加入手牌：P${q} 本回合（对方回合）可不消耗灵能发动它`);
        }
      }
    }

    this.emitResonance('poll', { actor: p });
    this.io.refresh();
    await this.resonance.flush();
    await this.flushEmber();
    // 共鸣/余烬结算途中攒下的事件时点
    await this.flushPoints();
  }

  async endTurn(): Promise<void> {
    const st = this.st;
    const p = st.active;

    // 时点：出牌阶段结束前（玩家点了"结束回合"，但阶段还没切走）
    await this.phasePoint('playEnd');

    st.phase = 'discard';
    // 时点：弃牌阶段开始时
    await this.phasePoint('discardStart');

    // 弃牌阶段：手牌上限。【余烬·藏纳宫】"跳过自己的弃牌阶段"
    if (st.p[p].skipDiscardTurn === st.turn) {
      st.say(`【藏纳宫】余烬生效，跳过弃牌阶段`);
    } else if (heroSkipDiscard(st, p)) {
      // 李世民·控局第 3 条："弃置一张卡牌，重置手牌上限且本回合跳过弃牌"
      st.say('【控局】本回合跳过弃牌阶段');
    } else if (
      st.p[p].attacksUsed === 0 &&
      st.fieldHas(p, '藏纳宫')
    ) {
      st.say('【藏纳宫】本回合没有攻击，跳过弃牌阶段');
    } else {
      /*
       * 【兵粮寸断】"手牌上限减 1"：按场上张数扣，不写死 1 ——
       * 万一以后能叠两张，这里不用改。
       */
      const penalty = st.fieldCount(p, '兵粮寸断');
      // 【硕鼠】"对方本回合手牌上限减 2"（记回合数，自然过期）
      const shu = st.p[p].handLimitPenaltyTurn === st.turn ? st.p[p].handLimitPenalty : 0;
      // 【督山点灵令】"手牌上限 +2"（场上扫描，离场即失效）
      const dushan = st.fieldHas(p, '督山点灵令') ? 2 : 0;
      // 鲁班·机巧："每装备一件装备手牌上限 +1"（按场上装备数派生）
      const jq = heroHandLimitBonus(st, p);
      const limit = Math.max(1, st.p[p].handLimit + dushan + jq - penalty - shu);
      if (penalty > 0) st.say(`【兵粮寸断】手牌上限 ${st.p[p].handLimit} → ${limit}`);
      if (jq > 0) st.say(`【机巧】装备 ${jq} 件 → 手牌上限 +${jq}`);
      if (shu > 0) st.say(`【硕鼠】手牌上限 -${shu} → ${limit}`);
      if (dushan > 0) st.say(`【督山点灵令】手牌上限 +${dushan} → ${limit}`);
      while (st.p[p].hand.length > limit) {
        const hand = st.p[p].hand;
        const picked = await this.io.askPick(p, {
          title: `手牌超过上限（${limit}），弃置 ${hand.length - limit} 张`,
          cards: [...hand],
          labels: hand.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? hand[0];
        st.toGrave(c);
        st.say(`弃置【${st.name(c)}】`);
      }
    }

    // 时点：弃牌阶段结束前
    await this.phasePoint('discardEnd');

    st.phase = 'end';
    // 时点：回合结束阶段开始时（【其人之道】【笼鸟勿飞】"对方回合结束时"在这里）
    await this.phasePoint('endStart');
    /*
     * 英雄技能：回合结束阶段（谢道韫·采音② / 柳如是·托举 / 晏婴·怀柔到期 …）。
     * 放在"灵能不结转"之前 —— 采音②要恢复 1 点灵能，清零之后再加就没意义了。
     */
    await heroEndTurn(this, p);
    // 场上牌的回合结束效果（昭昭暗渡 / 月华流照的占卜）。
    // 放在状态持续回合 -1 **之前**：卡在自己持续的最后一回合依然算"在场上"，
    // 该触发的效果照常触发（结束步骤先触发、后消失）。
    await ongoingTurnEnd(st, this.io);
    // 【随风潜夜】"回合结束若它们还在你手牌则它们都返回原位"
    if (st.sneakReturn.length > 0) {
      for (const e of st.sneakReturn) {
        if (st.cards[e.card].zone !== 'hand') continue; // 已被打出/弃掉/除外 → 不归还
        if (e.from === 'river') {
          st.place(e.card, 'river', e.owner, { index: 0 });
          st.say(`【随风潜夜】【${st.name(e.card)}】返回 P${e.owner} 的牌河`);
        } else {
          st.place(e.card, 'deck', e.owner, { top: true });
          st.say(`【随风潜夜】【${st.name(e.card)}】返回 P${e.owner} 的牌堆顶`);
        }
      }
      st.sneakReturn = [];
    }

    // 【魔种】"如果此时你能打出但回合结束时此牌仍在手中，受到 8 点伤害"
    // （裁定：按回合结束这一刻判"能否打出" —— 此时 phase 已是 'end'，
    // 不能直接用 canPlay，改查能量与等阶这两道会变的门；弃牌阶段已先走，
    // 牌若被弃掉就"不在手中"，不罚）
    for (const q of [0, 1] as PlayerId[]) {
      if (st.gameOver != null) break;
      const mz = st.p[q].hand.find((c) => st.name(c) === '魔种');
      if (mz == null) continue;
      const playable =
        st.p[q].energy >= costOf(st, q, mz).cost &&
        canPlayTier(st.effectiveTier(mz), st.p[q].tiers, st.category(mz));
      if (playable) {
        st.say('【魔种】回合结束仍握在手中 → 受到 8 点伤害');
        await dealDamage(st, this.io, null, { kind: 'hero', player: q }, 8, { kind: 'status' });
      }
    }

    /*
     * 【底牌】虚假生命的存亡判定："以 1 点虚假生命存在 1 回合，
     * 若本回合内恢复过生命，复活且将生命上限变为治疗值；否则死。"
     */
    for (const q of [0, 1] as PlayerId[]) {
      if (st.p[q].fakeLifeTurn === st.turn && st.gameOver == null) {
        const healed = st.p[q].healTakenTurn === st.turn ? st.p[q].healTakenAmount : 0;
        if (healed > 0) {
          st.p[q].maxHp = healed;
          st.p[q].hp = healed;
          st.p[q].fakeLifeTurn = -1;
          st.say(`【底牌】本回合恢复了 ${healed} 点生命 → 复活，生命上限变为 ${healed}`);
        } else {
          st.p[q].hp = 0;
          st.p[q].fakeLifeTurn = -1;
          st.gameOver = other(q);
          st.say(`【底牌】1 回合内没有恢复生命 → P${q} 死亡`);
        }
      }
    }
    // 状态卡持续回合 -1
    for (const c of [...st.p[p].field]) {
      const cat = st.category(c);
      if (cat !== 'status') continue;
      st.cards[c].dur -= 1;
      if (st.cards[c].dur <= 0) {
        st.say(`【${st.name(c)}】持续回合归零，送入墓地`);
        // 显式死因 'expire'（2026-12-02）：与"被破坏"区分开 ——
        // 【终焉之刻】"不是因持续回合归零送去墓地的场合，受到 7 点伤害"读它
        st.toGrave(c, false, false, 'expire');
      }
    }
    /*
     * 延迟效果到期（2026-12-02 相位修正：卡面写"回合结束时"的**在回合结束结算**，
     * 之前全堆在 beginTurn，晚/早了半拍）：
     *  - heal（枯荣乙木）：d.p 自己的回合结束时恢复（卡面"对方回合结束时"）
     *  - toRiver（急急如律）/ shuffleHand（袖里乾坤）/ potReturn（上相壶）：本回合结束
     * 登记时的 atTurn 已按各卡面写好到账回合。
     */
    const dueFx = st.delayed.filter((d) => {
      if (d.atTurn > st.turn) return false;
      if (d.kind === 'heal') return st.active === d.p;
      return true; // toRiver / shuffleHand / potReturn
    });
    if (dueFx.length > 0) {
      st.delayed = st.delayed.filter((d) => !dueFx.includes(d));
      for (const d of dueFx) {
        if (d.kind === 'heal') {
          healPlayer(st, d.p, d.amount);
          st.say(`延迟效果：P${d.p} 回合结束恢复 ${d.amount} 点生命`);
        } else if (d.kind === 'toRiver') {
          if (st.cards[d.card].zone === 'hand') {
            st.place(d.card, 'river', st.cards[d.card].owner);
            st.say(`【${st.name(d.card)}】回合结束返回牌河`);
          }
        } else if (d.kind === 'shuffleHand') {
          for (const c of d.cards) {
            const owner: PlayerId = st.rng.range(2) === 1 ? 1 : 0;
            st.place(c, 'hand', owner);
            st.say(`【${st.name(c)}】随机返回 P${owner} 手中`);
          }
        } else if (d.kind === 'potReturn') {
          // 【上相壶】收纳到期：牌回到对方手里（壶已离场则 linked 已被清空）
          const held = [...st.cards[d.card].linked];
          st.cards[d.card].linked = [];
          for (const c of held) {
            if (st.cards[c].zone !== 'banished') continue;
            st.place(c, 'hand', st.cards[c].owner);
          }
          if (held.length > 0) st.say(`【上相壶】收纳到期，${held.length} 张牌回到对方手中`);
        }
      }
    }

    /*
     * 时点：回合结束阶段结束前。
     * 放在"灵能不结转"之前 —— 清空灵能之后这个时点上谁也发不出牌，
     * 时点等于摆设（回合开始时的时点有同样的约束，见 beginTurn）。
     */
    await this.phasePoint('endEnd');

    // 灵能不结转（记下剩余量：【不堕金云】"上回合有未使用完的灵能"）
    st.p[p].leftoverEnergy = st.p[p].energy;
    st.p[p].energy = 0;
    // 【婆娑酒杯】"回合结束后，恢复所有灵能" —— 必须在清零**之后**结算，
    // 否则当场被覆盖（与长鲸同一个位置；leftoverEnergy 记的是恢复前的真实剩余，
    // 不污染不堕金云的判定）
    if (st.fieldHas(p, '婆娑酒杯')) {
      st.refillEnergy(p);
      st.say(`【婆娑酒杯】回合结束恢复所有灵能 → ${st.p[p].energy}/${st.p[p].energyMax}`);
    }
    /*
     * 李通崖·长鲸："回合结束后恢复 1 点灵能"。
     * 必须放在清零**之后** —— 这 1 点是留着回合外出手的应急钱，
     * 放进 heroEndTurn 会被上面的清零盖掉。
     */
    heroPostEnergy(this, p);
    // 9.4.2 易伤在回合结束时清空（没用掉的作废）
    // 【南疆毒囊】"易伤效果持续时间改为永久" —— 任一方在场上都不清空
    // 【南疆毒囊】主效果："易伤效果持续时间改为永久"（宝具在场就全局生效）；
    // 【共鸣·南疆毒囊】："本回合易伤层数不会被移除"（vulnKeepTurn 记发动回合）
    const vulnForever = [0, 1].some((q) =>
      st.fieldHas(q as PlayerId, '南疆毒囊'),
    );
    if (vulnForever) {
      if (st.p[p].vuln > 0) st.say(`【南疆毒囊】易伤永久，P${p} 的 ${st.p[p].vuln} 点保留`);
    } else if (st.vulnKeepTurn === st.turn) {
      if (st.p[p].vuln > 0) st.say(`【南疆毒囊·共鸣】易伤层数本回合不移除，P${p} 的 ${st.p[p].vuln} 点保留`);
    } else if (st.p[p].vuln > 0) {
      st.say(`P${p} 的易伤 ${st.p[p].vuln} 未触发，回合结束清空`);
      st.p[p].vuln = 0;
    }
    // 【余烬·魔气腾腾】的 +50% "直到回合结束" —— 没用掉就作废（双方都查）
    for (const side of [0, 1] as PlayerId[]) {
      if (st.p[side].dmgBoostTurn === st.turn) {
        st.p[side].dmgBoostTurn = -1;
      }
    }
    // 共鸣·潞心断念：记录“生命 ≤ 15”的连续回合数
    for (const side of [0, 1] as PlayerId[]) {
      st.hpLowStreak[side] = st.p[side].hp <= 15 ? st.hpLowStreak[side] + 1 : 0;
    }
    // 共鸣·潜能爆发：临时等阶到回合结束为止
    if (st.p[p].tierBoost > 0) {
      st.p[p].tierBoost = 0;
      recomputeAuras(st);
    }
    /*
     * 【精心保养】"本回合不攻击的场合，额外提升 2 点攻击"。
     * 打出时登记回合数，这里才知道"本回合到底攻击了没有"；
     * 攻击过就作废（卡面是"不攻击的场合"）。
     */
    if (st.p[p].careTurn === st.turn) {
      st.p[p].careTurn = -1;
      if (st.p[p].attacksUsed === 0) {
        st.p[p].baseAtk += 2;
        st.say(`【精心保养】本回合没有攻击，攻击力 +2 → ${st.p[p].baseAtk}`);
      } else {
        st.say('【精心保养】本回合攻击过，不再提升攻击力');
      }
    }
    recomputeAuras(st);
    st.say(`P${p} 回合结束`);
    this.emitResonance('turnEnd', { actor: p });
    this.emitResonance('poll', { actor: p });
    this.io.refresh();
    await this.resonance.flush();
    await this.flushEmber();
    // 回合末的共鸣/余烬结算里产生的时点（例如"进墓地"被余烬自己触发）
    await this.flushPoints();
  }

  // -------------------------------------------------------------- 出牌

  /**
   * 打出一张牌。
   *
   * 两个入口共用这一个函数：
   *  - 界面点手牌 → 走 `canPlay`（自己回合出牌阶段）
   *  - 时点询问   → 传 `window`（时点 id），走 `canPlayAtPoint`；此时发动者可能是
   *                 非回合玩家（`actor`），所以不能再默认取 `st.active`
   */
  async playCard(
    card: CardId,
    opts?: {
      target?: Target;
      mode?: string;
      jushen?: boolean;
      actor?: PlayerId;
      window?: TimingPoint;
      pointCtx?: PointCtx;
    },
  ): Promise<boolean> {
    const st = this.st;
    // 默认行动方；【霞羽客】免费发动窗口例外：对方回合打出时发动者是**牌的主人**
    // （UI 点手牌不带 actor，不能默认成 st.active —— 否则"不在你的手牌"）
    const p =
      opts?.actor ??
      (st.cards[card].xiayuFreeTurn === st.turn ? st.cards[card].zoneOwner : st.active);
    // 【观山听潮】：本张牌触发了"免灵能攻击"（连锁全结算完再发起）
    let guanshanAttack = false;
    const check = opts?.window
      ? canPlayAtPoint(st, p, card, opts.window, opts.pointCtx)
      : canPlay(st, p, card);
    if (!check.ok) {
      const why = 'why' in check ? check.why : check.hint;
      st.say(`无法打出【${st.name(card)}】：${why}`);
      this.io.refresh();
      return false;
    }

    /*
     * 禁制判定：与 `canPlay` 完全一致 —— 两处口径不同就会出现
     * "界面上能点、点下去说灵能不足"。
     * （聚神与禁制无关 —— 2026-10-20 用户裁定；聚神只是费用询问。）
     */
    const ban = banStatus({ st, p, card, point: opts?.window, ctx: opts?.pointCtx });

    /*
     * 【共鸣·百无禁忌】"发动禁制卡时，可以将此牌除外，无视其禁制"。
     * canPlay/canPlayAtPoint 只放行（它问不了），真正的"除外代价"在这里结算：
     * 玩家点头 → 除外牌河里的百无禁忌，禁制照常豁免；摇头 → 打出失败。
     */
    if (ban.blocked) {
      const bwz = st.p[p].river.find((c) => st.name(c) === '百无禁忌');
      if (bwz == null) {
        st.say(`无法打出【${st.name(card)}】：${ban.why}`);
        this.io.refresh();
        return false;
      }
      const yes = await this.io.askChoice(p, {
        title: `【${st.name(card)}】被禁制（${ban.why}）：除外牌河的【百无禁忌】无视其禁制？`,
        options: ['除外百无禁忌并打出', '放弃'],
      });
      if (yes !== 0) {
        st.say(`放弃【百无禁忌】共鸣，【${st.name(card)}】未能打出`);
        return false;
      }
      st.toBanished(bwz);
      st.say(`【共鸣·百无禁忌】除外自身，无视【${st.name(card)}】的禁制`);
    }

    /*
     * 聚神（用户 2026-10-20 定稿）：带聚神的卡打出去时，
     * **先检测还付不付得起**（当前灵能 ≥ 费用 + 1），付得起就**询问玩家**
     * 是否额外消耗 1 点灵能触发聚神效果。
     *
     * - 问出来是"是" → 按聚神价付费，`payload.jushen = true`，卡效读它加成
     * - "否" → 按基础费用结算
     * - 灵能不够 +1 → 不问，直接按基础费用走
     * - 调用方显式传 `jushen: true`（脚本/旧测试）→ 跳过询问直接聚神
     */
    let jushen = opts?.jushen === true && st.hasKw(card, '聚神');
    if (!jushen && st.hasKw(card, '聚神')) {
      const base = costOf(st, p, card, false).cost;
      if (st.p[p].energy >= base + 1) {
        const answer = await this.io.askChoice(p, {
          title: `聚神：额外消耗 1 点灵能，发动【${st.name(card)}】的聚神效果？`,
          options: ['消耗 1 点灵能发动聚神', '不发动聚神'],
        });
        jushen = answer === 0;
      }
    }
    /*
     * 李通崖·殚精：额外 1 灵能换一个按类型给的效果。
     * 挂在聚神后面、同一个位置（都是"多付 1 点"的询问），费用 +1。
     */
    const danjin = await heroDanjinAsk(this, p, card, costOf(st, p, card, jushen).cost);
    const base = costOf(st, p, card, jushen);
    const cost = danjin
      ? { cost: base.cost + 1, reason: base.reason ? `${base.reason}＋殚精 1` : '殚精：额外 1 点' }
      : base;
    if (st.p[p].energy < cost.cost) {
      st.say(`灵能不足`);
      return false;
    }

    // 付费
    st.p[p].energy -= cost.cost;
    // 【霞羽客】免费发动窗口一次性：打出即失效（防止同回合被捞回手牌再免费打一次）
    st.cards[card].xiayuFreeTurn = -1;
    // 【无限武装】"每回合第一张装备牌不消耗灵能" —— 付完费登记（本回合再有装备收费）
    if (st.category(card) === 'equip') st.p[p].equipFreeTurn = st.turn;
    /*
     * 英雄技能：打出牌**之前**。
     * 鲁班·开物②要给这一张法术加武器攻击力 —— 必须在效果结算之前问，
     * 伤害已经打完再加就是回溯修改历史。
     * 等阶豁免（罪资 3 阶 / 女书）在这里消费：同一个类型本回合只能免一张。
     */
    if (heroIgnoreTier(st, p, card)) markTierFreeUsed(st, p, card);
    await heroPrePlay(this, p, card);
    /*
     * 记住"刚才那个时点"：禁制牌的效果要用它（【绝处逢生】读这一击的伤害）。
     * 只记时点通道打出的牌 —— 主动出牌没有上下文。
     */
    if (opts?.window != null) {
      st.lastPointCtx = { point: opts.window, ctx: opts.pointCtx ?? { actor: p } };
    }

    // 【脱煞胎】"对方每次使用牌获得 2 点易伤"（使用 = 从手牌打出这一路径）
    if (st.fieldHas(other(p), '脱煞胎')) {
      st.p[p].vuln += 2;
      st.say(`【脱煞胎】P${p} 使用牌 → 获得 2 点易伤（当前 ${st.p[p].vuln}）`);
    }
    if (cost.cost === 0) {
      if (st.hasKw(card, '瞬发')) st.p[p].instantUsedThisTurn = true;
      if (st.hasKw(card, '压轴')) st.p[p].lastwordUsedThisTurn = true;
    }

    const name = st.name(card);
    const cat = st.category(card);
    /*
     * `playedThisTurn` 是「本回合出过哪些牌」，连击/不语钟都读它。
     * 非回合玩家在时点里打出的牌不算进**回合玩家的**记录：否则我在你的回合
     * 里打一张速攻，你当回合的【连击】就凭空满足了。
     */
    // 连击快照（压栈**前**）：【炎龙纵】在 resolveChain 算连锁速度时，本牌已在栈里，
    // 通用 speedOf 的 `length > 0` 会恒真 —— 快照存到 st 上供那里读（2026-12-02 修复）
    const comboBeforePush = st.playedThisTurn.length > 0;
    if (p === st.active) st.playedThisTurn.push(name);
    st.comboBeforePush = comboBeforePush;

    /*
     * 两张卡的书签：
     *  - 【藏影诡谲·浮云身】要读"对手上回合最后一张法术" → 记在**每人一份**的记录里
     *  - 【百无禁忌】的禁制是"本局触发禁制 > 3" → 带【禁制】的牌成功打出就算一次
     *    （走到这里说明禁制条件已过、费用已付，是"真的触发"而不是"想触发"）
     */
    if (cat === 'spell') st.lastSpellBy[p] = { name, turn: st.turn };
    if (cat === 'spell') st.p[p].stats.spells += 1;
    if (st.hasKw(card, '禁制')) {
      st.forbiddenTriggered += 1;
      // 【百无禁忌】主效果残留：本局自己使用禁制牌后，对对方造成 3 点伤害
      if (st.p[p].forbidPayback) {
        st.say('【百无禁忌】使用了禁制牌，对对方造成 3 点伤害');
        await dealDamage(st, this.io, p, { kind: 'hero', player: other(p) }, 3, {
          kind: 'spell',
          source: card,
        });
      }
    }

    // 【交相辉映】聚神光环：双方每次打出法术后，为对方恢复 1 点灵能
    // （发动时选了聚神的交相辉映在场上，counter 标记生效中）
    if (cat === 'spell') {
      const aura = [...st.p[0].field, ...st.p[1].field].find(
        (c) => st.name(c) === '交相辉映' && st.cards[c].counter > 0,
      );
      if (aura != null) {
        // 卡面「为对方恢复 1 点灵能」→ 恢复语义，截断到上限（2026-12-02 裁决 4）
        st.restoreEnergy(other(p), 1);
        st.say(`【交相辉映】聚神：P${other(p)} 恢复 1 点灵能 → ${st.p[other(p)].energy}`);
      }
    }

    // 【狂潮】"每使用两张法术牌获得法术伤害 +1"（stats.spells = 本回合法术数）
    if (cat === 'spell' && st.p[p].stats.spells % 2 === 0 && st.fieldHas(p, '狂潮')) {
      st.p[p].spellPower += 1;
      st.say(`【狂潮】已使用 ${st.p[p].stats.spells} 张法术 → 法术强度 +1（现 ${st.p[p].spellPower}）`);
    }

    // 【拒岭中】"发动速攻类法术时立马抽一张牌，一回合最多触发 5 次"
    if (cat === 'spell' && st.sub(card) === '速攻') {
      const jl = st.fieldFind(p, '拒岭中');
      if (jl != null) {
        const inst = st.cards[jl];
        if (inst.triggerTurn !== st.turn) {
          inst.triggerTurn = st.turn;
          inst.counter = 0;
        }
        if (inst.counter < 5) {
          inst.counter += 1;
          st.draw(p, 1);
          st.say(`【拒岭中】速攻法术 → 抽 1 张（本回合 ${inst.counter}/5）`);
        } else {
          st.say('【拒岭中】本回合已触发 5 次，不再抽牌');
        }
      }
    }

    /*
     * 【观山听潮】"使用的牌的阶数与上一张严格递增/递减" → 回 1 灵能、抽 1、
     * 免灵能攻击。攻击要等连锁全部结算完才能发起（见 playCard 末尾），
     * 这里只记账。
     */
    const tierNow = st.effectiveTier(card);
    const prevTier = st.lastPlayedTier[p];
    st.lastPlayedTier[p] = tierNow;
    if (
      prevTier != null &&
      tierNow !== prevTier &&
      st.fieldHas(p, '观山听潮')
    ) {
      st.gainEnergy(p, 1);
      st.draw(p, 1);
      st.say(
        `【观山听潮】使用牌阶数 ${prevTier} → ${tierNow}（严格${tierNow > prevTier ? '递增' : '递减'}）` +
          `→ 恢复 1 点灵能、抽 1 张牌，连锁结束后进行一次不消耗灵能的攻击`,
      );
      guanshanAttack = true;
    }

    // 【锁清秋】持有者每次使用牌，其对应类别的等阶永久 -1
    if (st.fieldHas(p, '锁清秋')) {
      const before = st.p[p].tiers[cat];
      st.p[p].tiers[cat] = Math.max(0, before - 1);
      st.say(`【锁清秋】${CATEGORY_CN[cat]}等阶 ${before} → ${st.p[p].tiers[cat]}`);
    }

    // 【伏魔金钵】使用二阶牌攻击 +2；使用三阶牌耐久 +1
    const fumo = st.fieldFind(p, '伏魔金钵');
    if (fumo != null) {
      const tier = st.effectiveTier(card);
      if (tier === 2) {
        st.cards[fumo].atk += 2;
        st.say(`【伏魔金钵】使用二阶牌，攻击 +2 → ${st.cards[fumo].atk}`);
      } else if (tier === 3) {
        st.cards[fumo].dur += 1;
        st.say(`【伏魔金钵】使用三阶牌，耐久 +1 → ${st.cards[fumo].dur}`);
      }
    }

    // 万宝符要先选形态
    let mode = opts?.mode;
    if (name === '万宝符' && !mode) {
      const idx = await this.io.askChoice(p, {
        title: '【万宝符】当作哪张牌使用？',
        options: ['神风（无效对方的法术）', '净化（破坏状态牌，回 4）', '卸力（免疫一次攻击）'],
      });
      mode = ['神风', '净化', '卸力'][Math.max(0, Math.min(2, idx))];
    }

    // 移到"连锁中"
    st.place(card, 'chain', st.cards[card].owner);

    /*
     * 状态卡落点（设计师 2026-10-20 裁定）：
     *   增益 → 自己场上；减益 → 对方场上；中性 → 打出时询问玩家。
     * 装备卡仍归自己（由 finalizeLink 处理）。落点存进 payload，结算完再用。
     */
    let placeTo: PlayerId | undefined;
    if (cat === 'status') {
      const sub = st.def(card).sub;
      if (sub === '中性') {
        const idx = await this.io.askChoice(p, {
          title: `【${name}】放在谁的场上？`,
          options: ['自己场上', '对方场上'],
        });
        placeTo = idx === 1 ? other(p) : p;
      }
    }
    // 【百彩青髓·五仙蛊】"可以装备给对手" —— 装备牌的落点询问
    if (cat === 'equip' && name === '百彩青髓·五仙蛊') {
      const idx = await this.io.askChoice(p, {
        title: '【五仙蛊】装备给谁？',
        options: ['自己', '对手'],
      });
      placeTo = idx === 1 ? other(p) : p;
    }

    /*
     * 在**时点响应**（opts.window）里打出的反制，也要指到"刚才那张牌"。
     *
     * 以前只有连锁响应（runChain）会给 negateTarget 赋值，于是【奇异飓风】
     * 这类"写着可以无效"的牌从时点通道打出去时，效果里拿到的是 null，
     * 结果是"打出去了、灵能花了、什么都没发生"（2026-10-20 抓到）。
     */
    const NEGATE_BY_POINT = new Set([
      '神风',
      '无效无效',
      '卸力',
      '奇异飓风',
      '武装解除',
      '秘血汞',
      '料敌先机',
      '迟徘徊',
    ]);
    const negateAtPoint =
      opts?.window != null && NEGATE_BY_POINT.has(name) && st.chain.length > 0
        ? st.chain[st.chain.length - 1].id
        : null;

    const link: ChainLink = {
      id: st.nextLinkId++,
      caster: p,
      card,
      name,
      speed: speedOf(st, card),
      negateTarget: negateAtPoint,
      target: opts?.target ?? null,
      negated: false,
      payload: { jushen, mode, chainDepth: 1, category: cat, placeTo },
    };
    st.chain.push(link);
    st.say(`\nP${p} 打出【${name}】${cost.cost === 0 ? `（${cost.reason}）` : ''}`);
    /*
     * 时点：卡牌发动时 / 法术发动时 —— 在**问连锁之前**抖队列。
     * 放在后面就没意义了：对手的【奇异飓风】是"对方发动法术时可以发动"，
     * 效果都结算完了再递牌给他，等于把这张牌废掉。
     */
    this.markPoint('activated', { actor: p, detail: { card, name } });
    if (cat === 'spell') st.fire('spellCast', { actor: p, detail: { card, name } });
    this.io.refresh();
    await this.flushPoints();

    /*
     * 英雄的连锁响应（妙弦·神风 / 机巧）：必须夹在"牌已宣告"与"问连锁"之间。
     * 它们自己会往 st.chain 里推一项，所以 opener 换成最后推牌的那个人 ——
     * 优先权要交给**对方**，交错了对手就少一次响应机会。
     */
    // 关闭模式：英雄的连锁响应（妙弦·神风/机巧）也算"插一手"，一起静音
    const heroOpener = st.timingMode === 'off' ? null : await heroChainResponses(this, p, card);
    await this.runChain(heroOpener ?? p);
    await this.resolveChain();
    // wiki 7.4.5：连锁全结束后，才处理这一轮被唤醒的共鸣
    await this.resonance.flush();
    await this.flushEmber();
    // 连锁结算过程中攒下的事件时点（伤害/治疗/进墓地…）在这里问
    await this.flushPoints();
    // 【观山听潮】"进行一次不消耗灵能的攻击" —— 放在连锁彻底结束后，
    // 攻击自己还要开连锁/时点，不能嵌在上一轮结算中间。
    if (guanshanAttack && st.phase === 'play' && st.gameOver == null) {
      st.say('【观山听潮】进行一次不消耗灵能的攻击');
      await this.attack({ kind: 'hero', player: other(p) }, { attacker: p, free: true });
    }
    /*
     * 英雄技能：从手牌打出一张牌、且连锁全部结算完之后。
     * 放在最后（而不是压链时）—— 精算要数"手牌里还有几张"、妙弦要看
     * "只剩 1 张"，压链时那张牌还在手牌区，数出来是错的。
     */
    await heroPlayed(this, p, card);
    return true;
  }

  /**
   * 发动**英雄**主动技（点英雄头像上的技能按钮）。
   *
   * 与 `useActive`（装备主动技）分开：英雄技能没有卡实例，界面拿不到 CardId，
   * 只能按技能名调；而且它的"一回合一次"记在 `HeroState.used` 上，
   * 装备的记在 `cards[].activeTurn` 上。
   */
  async useHeroSkill(p: PlayerId, skill: string): Promise<boolean> {
    return useHeroSkillImpl(this, p, skill);
  }

  /**
   * 发动装备的主动技（点卡）。
   *
   * 与 playCard 的区别：牌已经在场上，不产生连锁、不进墓地，
   * 只结算一次技能并把 `activeTurn` 记到本回合。
   */
  async useActive(card: CardId): Promise<boolean> {
    const st = this.st;
    const p = st.cards[card].controller;
    /*
     * 【镂金石】融合武器可能带着**多个**主动技（本体 + 融合材料）。
     * 先筛出此刻可用的；不止一个就问玩家发动哪个。普通牌走单来源快路。
     */
    const names = st.fusionSources(card).filter((n) => ACTIVES[n] != null);
    let src = names[0];
    if (names.length > 1) {
      const usable = names.filter((n) => canUseActive(st, p, card, n).ok);
      if (usable.length > 1) {
        const pick = await this.io.askChoice(p, {
          title: `【${st.name(card)}】发动哪个主动技？`,
          options: usable.map((n) => `【${n}】`),
          hints: usable.map((n) => ACTIVES[n].label),
        });
        src = usable[pick] ?? usable[0];
      } else if (usable.length === 1) {
        src = usable[0];
      }
    }
    const def = src != null ? ACTIVES[src] : undefined;
    const chk = canUseActive(st, p, card, src);
    if (!chk.ok || !def) {
      st.say(`无法发动【${st.name(card)}】：${chk.why}`);
      this.io.refresh();
      return false;
    }

    // 付费（生命 / 灵能）
    if (def.cost?.hp != null) {
      st.p[p].hp -= def.cost.hp;
      st.say(`P${p} 支付 ${def.cost.hp} 点生命 → ${st.p[p].hp}`);
    }
    if (def.cost?.energy != null) {
      st.p[p].energy -= def.cost.energy;
    }
    if (src === st.name(card)) st.cards[card].activeTurn = st.turn;
    else st.cards[card].fusedActTurn[src] = st.turn;
    st.say(`\nP${p} 发动【${src}】主动技：${def.label}`);

    /*
     * castFree：免灵能打出一张牌（司天布序神卷"不需要消耗灵能依次释放"）。
     * 走的是正常 playCard，所以等阶/禁制/目标这些关卡一个都不会漏；
     * 只在打出前把这一个实例标记为"本回合免费"。
     */
    const backToTop = (c: CardId) => {
      st.place(c, 'deck', p);
      const i = st.p[p].deck.indexOf(c);
      if (i > 0) {
        st.p[p].deck.splice(i, 1);
        st.p[p].deck.unshift(c);
      }
    };
    const castFree = async (c: CardId): Promise<boolean> => {
      // 占卜看到的牌还在牌堆顶，先拿到手牌里才谈得上"使用"
      const fromDeck = st.cards[c].zone === 'deck';
      if (fromDeck) st.place(c, 'hand', p);
      if (!canPlay(st, p, c).ok) {
        if (fromDeck) backToTop(c);
        return false;
      }
      st.cards[c].freeCastTurn = st.turn;
      const played = await this.playCard(c);
      if (!played && fromDeck) backToTop(c);
      return played;
    };
    const attackAs = (t: Target, extra: number) =>
      this.attack(t, { attacker: p, free: true, extra });
    await def.run({ st, io: this.io, p, card, castFree, attackAs });
    await this.flushPoints();
    await this.resonance.flush();
    await this.flushEmber();
    await this.flushPoints();
    return true;
  }

  // -------------------------------------------------------------- 连锁推进

  /** 测试用：公开 buildResponseOptions，断言"连锁里该出现哪些选项" */
  buildResponseOptionsPublic(p: PlayerId, last: ChainLinkLike): ResponseOption[] {
    return this.buildResponseOptions(p, last as ChainLink);
  }

  /**
   * 时点询问（阶段时点与事件时点共用）。
   *
   * 时点一到：
   *  ① 问回合玩家 —— 只问"卡面点名了这个时点"的牌（万法归流只能回合开始时、
   *     编织命运只能主要阶段）。没有时点条件的牌他本来就能在出牌阶段点，
   *     每个时点再问一遍只是噪音。
   *  ② 问对手 —— "插入"通道：任何条件成立的速攻/反制都能在这里发动，
   *     包括没有时点条件的（净化）。这正是新裁定要给对手的博弈空间。
   *
   * 有才问，没有就一声不吭地过去（只有「放弃」的选项框是骚扰）。
   * 打出的牌照常入链结算 —— 所以对方还能用【神风】接这一手，两条通道是串起来的。
   */
  /**
   * 阶段时点：先抖掉攒下的事件时点，再问这个阶段时点。
   * 顺序不能反 —— 事件（例如刚刚结算完的伤害）在因果上先发生。
   */
  private async phasePoint(point: PhasePoint, ctx?: PointCtx): Promise<void> {
    await this.flushPoints();
    await this.askAtPoint(point, ctx ?? { actor: this.st.active });
  }

  private async askAtPoint(point: TimingPoint, ctx: PointCtx): Promise<void> {
    const st = this.st;
    // 致命伤害是死亡替代窗口：判负之后还要问（底牌 / 生死簿）
    if (st.gameOver != null && point !== 'fatal') return;
    /*
     * 发动/攻击的时点被结算"推迟"（窗口里有人插牌 → 整条连锁当场结算完）时，
     * 队列里给这张牌记的时点轮到时早已事过境迁 —— 再问就是马后炮，
     * 玩家会看到"卡牌发动时"弹两次（2026-10-22 与用户对齐的去重）。
     * `announceActivation` 的 card=null 查不出主体，照常问。
     */
    if (isLinkPoint(point)) {
      const subjectCard = ctx.detail?.card;
      const stale =
        point === 'attack' || point === 'attacked'
          ? !st.chain.some((l) => l.payload.isAttack === true)
          : subjectCard != null && !st.chain.some((l) => l.card === subjectCard);
      if (stale) return;
    }
    if (!this.shouldAskPoint(point, ctx)) return;

    /*
     * 严格优先权（2026-10-20）：
     *  ① 时点一开，优先权在**回合玩家**手上
     *  ② 谁发动了牌，优先权交给对方（对方的响应由 playCard 内部的 runChain 负责）
     *  ③ 一手结算完，优先权回到回合玩家，**窗口重开** —— 不是"这一手过去了"
     *  ④ 双方**连续放弃**，这个时点才关闭
     *
     * 所以一个时点里可以出现 A 发动 → 结算 → A 再发动 → B 插入 → … 这样的多张连续插入，
     * 但任何时候只有持优先权的人被询问。
     */
    st.priority = st.active;
    let passes = 0;
    /*
     * 这个时点里已经发动过的**装备触发式响应**。
     *
     * 为什么必须记：装备不换区域，问完还在场上；不挡的话
     * 「受到 5 点伤害」这一个时点里同一张【邪绝求】可以被反复发动，
     * 直到 16 次循环上限 —— 玩家看到的是"点了还能再点"。
     */
    const usedTriggers = new Set<CardId>();
    for (let guard = 0; guard < 16 && passes < 2; guard++) {
      if (st.gameOver != null && point !== 'fatal') return;
      const seat = st.priority;
      // 发动/攻击时点对应的连锁项：这轮询问就是"对它的响应"（窗口里有人插牌后换主人）
      const top = isLinkPoint(point) && st.chain.length > 0 ? st.chain[st.chain.length - 1] : null;
      /*
       * 回合玩家在**阶段时点**只被问"点名了时点"的牌 —— 自由牌他在出牌阶段自己点就行，
       * 每个阶段时点再问一遍是噪音，也不会漏（阶段时点错过还能补）。
       * **事件时点不一样**：错过就没了（共鸣发动、受到伤害这些瞬间过去就过去了），
       * 所以那里对双方一视同仁，所有合法牌都递上来。
       */
      const onlyNamed = seat === st.active && isPhasePoint(point);
      const options = this.buildPointOptions(seat, point, ctx, onlyNamed, usedTriggers);
      if (options.length === 0) {
        passes += 1;
        st.priority = other(seat);
        continue;
      }
      // 记账：这些手牌刚问过 —— 随后的连锁响应对同一条连锁项不再递第二遍
      if (top) {
        for (const o of options) {
          if ((o.source ?? 'hand') === 'hand') this.noteWindowAsk(top.id, seat, o.card);
        }
      }
      const choice = await this.io.askResponse(seat, {
        targetSpeed: top ? top.speed : 1,
        stack: top ? st.chain.map((l) => `${l.name}（速度${l.speed}）`) : [],
        options,
        window: { id: point, label: POINT_CN[point] },
      });
      const picked = options.find((o) => o.card === choice);
      if (choice == null || picked == null) {
        passes += 1;
        st.priority = other(seat);
        continue;
      }
      /*
       * 三条通道：
       *  - 发动/攻击时点的响应牌 → chainRespond（与 runChain 同一条路：链深度、
       *    无效对象才算得对 —— 窗口里"给自己的星陨接惊风刃"要吃到连锁加成）
       *  - 簿记时点的手牌 → playCard（入连锁，走完整出牌机器）
       *  - 场上装备触发 → useTrigger（原地结算）
       * 用 `source` 而不是"看牌的 zone"来分流装备 —— 时点问的是"这张牌现在能不能用"，
       * 而装备触发式响应在效果结算途中可能已经被送去墓地（例如被自己无效的那张）。
       */
      const asChain = top != null && picked.source === 'hand' && canPlayReactive(st, seat, choice, top);
      const acted =
        picked.source === 'field'
          ? await this.useTrigger(choice, point, ctx)
          : asChain && top != null
            ? await this.chainRespond(seat, choice, top)
            : await this.playCard(choice, { actor: seat, window: point, pointCtx: ctx });
      if (picked.source === 'field') usedTriggers.add(choice);
      if (!acted) {
        passes += 1;
        st.priority = other(seat);
        continue;
      }
      // 结算完：优先权回到回合玩家，连续放弃计数清零（窗口重开）
      passes = 0;
      st.priority = st.active;
    }
  }

  /**
   * 发动场上一件装备的**触发式响应**。
   *
   * 与 `playCard` 的区别（三条都要记住）：
   *  ① 牌不离开装备区 —— 所以不能进 `playCard`（那里会把它挪进 chain 再按
   *     "打出的牌"决定去向，等于把装备重新上了一次场）
   *  ② 不进连锁：它在等的事件已经发生了，效果就地结算；结算途中/之后攒下的
   *     事件时点照常 `flushPoints`，与 `useActive` 同一条通道
   *  ③ 不付灵能（卡面没有费用），只记"本回合用过了"
   */
  async useTrigger(card: CardId, point: TimingPoint, ctx: PointCtx): Promise<boolean> {
    const st = this.st;
    const p = st.cards[card].controller;
    /*
     * 【镂金石】融合武器可能带着**多个**触发式响应（本体 + 融合材料）。
     * 先筛出此刻可用的；不止一个就问玩家发动哪个。普通牌走单来源快路。
     */
    const names = st.fusionSources(card).filter((n) => TRIGGERS[n] != null);
    let src = names[0];
    if (names.length > 1) {
      const usable = names.filter((n) => canUseTrigger(st, p, card, point, ctx, n).ok);
      if (usable.length === 0) {
        const chk = canUseTrigger(st, p, card, point, ctx);
        st.say(`无法发动【${st.name(card)}】：${chk.why}`);
        this.io.refresh();
        return false;
      }
      if (usable.length > 1) {
        const pick = await this.io.askChoice(p, {
          title: `【${st.name(card)}】发动哪个触发式响应？`,
          options: usable.map((n) => `【${n}】`),
          hints: usable.map((n) => TRIGGERS[n].label),
        });
        src = usable[pick] ?? usable[0];
      } else {
        src = usable[0];
      }
    }
    const def = src != null ? TRIGGERS[src] : undefined;
    const chk = canUseTrigger(st, p, card, point, ctx, src);
    if (!chk.ok || !def) {
      st.say(`无法发动【${st.name(card)}】：${chk.why}`);
      this.io.refresh();
      return false;
    }
    if (src === st.name(card)) st.cards[card].triggerTurn = st.turn;
    else st.cards[card].fusedTrigTurn[src] = st.turn;
    st.say(`\nP${p} 发动【${src}】（触发式响应）：${def.label}`);
    this.io.refresh();
    await def.run({ st, io: this.io, p, card, point, ctx });
    recomputeAuras(st);
    this.io.refresh();
    await this.flushPoints();
    await this.resonance.flush();
    await this.flushEmber();
    await this.flushPoints();
    return true;
  }

  /** 测试用：把攒下的事件时点问掉（正常流程由引擎在结算边界调用） */
  async flushPointsPublic(): Promise<void> {
    await this.flushPoints();
  }

  /** 测试用：公开时点选项，断言"这个时点该亮哪些牌" */
  buildPointOptionsPublic(p: PlayerId, point: TimingPoint, ctx: PointCtx = { actor: p }, onlyNamed = false): ResponseOption[] {
    return this.buildPointOptions(p, point, ctx, onlyNamed);
  }

  /**
   * 这个时点要不要问。
   *
   * 三模式（`st.timingMode`，用户 2026-10-22 定稿）：
   *  - `off`   = 什么都不问（时点/连锁响应一律静音；共鸣/余烬触发、免疫窗口照常）
   *  - `manual` = 全时点都问，适合进阶玩家打精确时机
   *  - `auto`（默认）= 只在「发动时刻」开窗（出牌/效果发动/攻击，POINT_AUTO）；
   *    其余时点只给"卡面点名了它"的牌留机会 —— 否则【万法归流】这类卡在自动模式下
   *    永远发动不了，那才是真 bug；而自由牌（惊风刃/净化）只在发动时刻递
   */
  shouldAskPoint(point: TimingPoint, ctx: PointCtx): boolean {
    const st = this.st;
    if (st.timingMode === 'off') return false;
    if (st.timingMode === 'manual') return true;
    if (POINT_AUTO[point]) return true;
    // 簿记时点：只给"点名了它"的牌留机会，自由牌（净化）不打扰
    return (
      this.buildPointOptions(st.active, point, ctx, true).length > 0 ||
      this.buildPointOptions(other(st.active), point, ctx, true).length > 0
    );
  }

  private buildPointOptions(
    p: PlayerId,
    point: TimingPoint,
    ctx: PointCtx,
    onlyNamed: boolean,
    usedTriggers: ReadonlySet<CardId> = new Set<CardId>(),
  ): ResponseOption[] {
    const st = this.st;
    const out: ResponseOption[] = [];
    /*
     * 这个时点对应的连锁项：发动/攻击那一刻，连锁顶就是刚发动的那张牌 / 那次攻击。
     * 簿记时点（抽牌/伤害/进墓地…）没有对应连锁项，`top` 为 null。
     */
    const top = isLinkPoint(point) && st.chain.length > 0 ? st.chain[st.chain.length - 1] : null;
    for (const card of st.p[p].hand) {
      const tm = timingOf(st.name(card));
      /*
       * 自由牌（卡面没写时点条件）只在"发动时刻"递上来（用户 2026-10-22）：
       *  - 自动模式下由 POINT_FREE 决定（见 timing.ts 的说明）
       *  - 手动模式下一律递（玩家自己要求全时点）
       */
      const free = tm.at == null && tm.proactive;
      if (free && !onlyNamed && st.timingMode === 'auto' && !POINT_FREE[point]) continue;
      if (onlyNamed && !timingNamesPoint(tm, point)) continue;
      const viaPoint = canPlayAtPoint(st, p, card, point, ctx);
      /*
       * 与连锁响应去重（用户 2026-10-22：同一响应机会每人只问一遍）：
       *  - 镜像时点（法术发动时/受到攻击时）和主时点同一瞬间 —— 能对连锁顶
       *    响应的牌（canPlayReactive）在主时点已经递过，这里不再递。
       *  - 主时点、连锁顶是**别人的牌**：窗口把「时点牌 ∪ 连锁响应牌」一次递全，
       *    否则净化会在窗口问一遍、runChain 又问一遍。
       *  - 连锁顶是**自己的牌**：只递时点牌 —— 自由牌即"给自己的星陨接惊风刃"
       *    （Q1：双方发动都触发，吃连锁加成）；响应牌卡面写的是"对方发动…时"，
       *    对自己的牌没有合法时机。连锁长起来（别人插了一手）后连锁顶换了主人，
       *    自己也回到"响应方"，照递全量。
       */
      if (isMirrorPoint(point) && top != null && canPlayReactive(st, p, card, top)) continue;
      let r = viaPoint;
      if (!r.ok && !onlyNamed && top != null && isPrimaryPoint(point) && top.caster !== p) {
        const rc = canRespond(st, p, card, top);
        if (rc.ok) r = { ok: true, hint: rc.hint };
      }
      if (!r.ok) continue;
      out.push({ card, name: st.name(card), speed: speedOf(st, card), hint: r.hint, source: 'hand' });
    }
    /*
     * 场上的装备触发式响应（第二十七轮）。
     *
     * 不看 `onlyNamed`：TRIGGERS 的 `usable` 本身就按卡面条件判"这个时点对不对"，
     * 能通过的一律都是"点名了这个时点"的牌 —— 这正是 onlyNamed 想表达的意思。
     * 换句话说，它们不该被"自由牌降噪"那条规则筛掉。
     */
    for (const card of st.p[p].field) {
      if (usedTriggers.has(card)) continue;
      // 融合感知：镂金石融合武器带着本体 + 所有材料的触发式响应
      const defs = st
        .fusionSources(card)
        .map((n) => TRIGGERS[n])
        .filter((d): d is (typeof TRIGGERS)[string] => d != null);
      if (defs.length === 0) continue;
      const r = canUseTrigger(st, p, card, point, ctx);
      if (!r.ok) continue;
      out.push({
        card,
        name: st.name(card),
        speed: 1,
        hint:
          defs.map((d) => d.label).join('；') +
          (defs.some((d) => d.once) ? '（一回合一次）' : ''),
        source: 'field',
      });
    }
    return out;
  }

  // -------------------------------------------------------------- 事件时点

  /**
   * 事件时点队列。
   *
   * 事件是**同步**发出来的（`dealDamage` 里一句 `st.fire('damage')`），
   * 而"问玩家要不要发动"是异步的，所以事件时点只能记下来，等当前这段
   * 结算跑完再问 —— 这与 wiki 7.4.5「结算中触发的效果不插入当前连锁」
   * 是同一套道理（共鸣/余烬也是这么做的，见 `Resonance.emit`）。
   */
  private pointQueue: { point: EventPoint; ctx: PointCtx }[] = [];
  /** 正在问时点 —— 期间新登记的事件排队，不递归 */
  private pointsDraining = false;
  /**
   * 时点窗口刚问过的（连锁项 → 座位 → 手牌），和连锁响应去重用。
   *
   * 用户 2026-10-22：同一响应机会每人只问一遍。发动/攻击那一刻，时点窗口会把
   * 「时点牌 ∪ 连锁响应牌」一次递全；随后 `runChain` 对**同一条**连锁项不再递
   * 已经递过的手牌（牌河/墓地的响应型共鸣·余烬不走窗口，照常递）。
   * 按连锁项 id 记账，`finalizeLink` 结清时销账。
   */
  private windowCovered = new Map<number, Map<PlayerId, Set<CardId>>>();

  private noteWindowAsk(linkId: number, seat: PlayerId, card: CardId): void {
    let bySeat = this.windowCovered.get(linkId);
    if (!bySeat) this.windowCovered.set(linkId, (bySeat = new Map()));
    let set = bySeat.get(seat);
    if (!set) bySeat.set(seat, (set = new Set()));
    set.add(card);
  }

  /**
   * 登记一个事件时点（同步调用，不询问）。
   *
   * **不受 `emitMuted` 影响**：那个开关是给共鸣/余烬防自触发用的，
   * 而"某张牌被送去墓地了"这件事在共鸣结算途中也确实发生了，时点照开（R-71）。
   */
  markPoint(point: EventPoint, ctx: PointCtx): void {
    this.pointQueue.push({ point, ctx });
  }

  /**
   * 事件总线 → 事件时点。
   *
   * 只映射"能改变结果"的那几件事。有两条**故意不映射**：
   *  - `attack`：`attack()` 里已经直接登记（还要带上"被打的是谁"），
   *    这里再映射一遍会让玩家在攻击宣言时被问两次
   *  - `lose`：它同时表示弃置/除外/被夺走，进墓地由 `toGrave` 单独发
   *  - `poll` / `turnStart` / `turnEnd` / `fortune`：不是时点（前三个由
   *    阶段时点负责，运势是判定过程内部的事）
   */
  private mapEventToPoint(ev: ResonEvent, ctx: ResonCtx): void {
    switch (ev) {
      case 'gain':
        this.markPoint('gain', ctx);
        break;
      case 'heal':
        this.markPoint('heal', ctx);
        break;
      case 'equip':
        this.markPoint('equip', ctx);
        break;
      case 'spellCast':
        this.markPoint('spellCast', ctx);
        break;
      case 'toGrave':
        this.markPoint('toGrave', ctx);
        break;
      case 'negated':
        // 「某张牌的效果被无效」—— 装备触发式响应【伤心奇花】听它
        this.markPoint('negated', ctx);
        break;
      case 'wornOut':
        this.markPoint('wornOut', ctx);
        break;
      case 'vuln':
        // 「获得易伤时」（竹取/靡毒的共鸣听它）
        this.markPoint('vuln', ctx);
        break;
      case 'chain':
        // 「每结算一次连锁」（拨素弦听它）
        this.markPoint('chain', ctx);
        break;
      case 'fatal':
        this.markPoint('fatal', ctx);
        break;
      case 'damage':
        // 挨打的人听到"受到伤害时"，打人的一方听到"造成伤害时"
        this.markPoint('damage', ctx);
        if (ctx.detail?.by != null) {
          this.markPoint('damageDealt', { actor: ctx.detail.by, detail: ctx.detail });
        }
        break;
      default:
        break;
    }
  }

  /**
   * 把攒下的事件时点问掉。
   *
   * 调用点都是"一段结算已经跑完"的地方：一次出牌/一次攻击之后、每个阶段
   * 时点之前。不放心的可以想一下【受到伤害时】为什么能问出来 —— 伤害发生在
   * 法术效果里，效果跑完（`playCard` 返回前）才轮到玩家插牌，正好是因果顺序。
   */
  private async flushPoints(): Promise<void> {
    if (this.pointsDraining) return;
    const st = this.st;
    this.pointsDraining = true;
    try {
      /*
       * 【烬彩鎏金】"不是通过使用送去墓地的场合"那句延后结算的伤害。
       * `toGrave` 是同步的，只能记账；这里既是异步、又是所有结算的必经边界，
       * 正好把账兑掉（先兑现，再问时点 —— 顺序与"先发生再问"一致）。
       */
      // 【不动明王】状态消失时的一次性总额结账（登记于 onLeave，同步只能记账）
      while (st.pendingLumpDamage.length > 0) {
        const e = st.pendingLumpDamage.shift()!;
        st.say(`【${e.label ?? '不动明王'}】一次性结算累计的 ${e.amount} 点伤害`);
        await dealDamage(st, this.io, null, { kind: 'hero', player: e.victim }, e.amount, {
          kind: 'status',
          source: e.source,
        });
      }
      while (st.pendingNonUseBurn.length > 0) {
        const owner = st.pendingNonUseBurn.shift()!;
        const opp = other(owner);
        const n = st.p[opp].hand.length * 2;
        if (n > 0) {
          st.say(`【烬彩鎏金】对方手牌 ${st.p[opp].hand.length} 张 → ${n} 点伤害`);
          await dealDamage(st, this.io, owner, { kind: 'hero', player: opp }, n, { kind: 'spell' });
        } else {
          st.say('【烬彩鎏金】对方没有手牌，伤害为 0');
        }
      }
      // 【魔气腾腾】"不是通过使用送去墓地的场合，破坏场上一张牌"
      //（登记于 onLeave；破坏哪张由魔气腾腾的主选，池默认对方场上优先 —— 同旧口径）
      while (st.pendingDestroyPick.length > 0) {
        const { owner } = st.pendingDestroyPick.shift()!;
        const opp = other(owner);
        const pool =
          st.p[opp].field.length > 0 ? [...st.p[opp].field] : [...st.p[owner].field];
        if (pool.length === 0) {
          st.say('【魔气腾腾】场上没有牌可破坏');
          continue;
        }
        const picked = await this.io.askPick(owner, {
          title: '【魔气腾腾】这张牌不是通过使用送去墓地：选择破坏场上一张牌',
          cards: pool,
          labels: pool.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const target = picked[0] ?? pool[0];
        st.say(`【魔气腾腾】破坏【${st.name(target)}】`);
        st.toGrave(target);
      }
      // 【罗刹念】"抽到时释放"（登记于 state.draw，这里兑现三选一）
      while (st.pendingLuocha.length > 0) {
        const c = st.pendingLuocha.shift()!;
        const fn = EFFECTS['罗刹念'];
        if (fn && st.cards[c].zone === 'hand') {
          st.say(`\n【罗刹念】抽到，释放！`);
          // 罗刹念不在卡池里，没有正经连锁 link —— 造一个最小 link 结算
          await fn({
            st,
            io: this.io,
            link: {
              caster: st.cards[c].owner,
              card: c,
              name: '罗刹念',
              speed: 1,
              negateTarget: null,
              target: null,
              negated: false,
              payload: {},
            } as never,
          });
        }
      }
      // 【邀战】"对方立刻打出一张伤害牌或者受到 8 点伤害"
      // —— 效果里只问选牌，真正的打出要 playCard/引擎，在这里兑现
      while (st.pendingForcedPlay.length > 0) {
        const e = st.pendingForcedPlay.shift()!;
        st.say(`【邀战】P${e.actor} 立刻打出【${st.name(e.card)}】`);
        // "立刻打出"是强制行为，不要求是自己的回合 —— 临时换行动方过 canPlay 的回合门
        const savedActive = st.active;
        st.active = e.actor;
        let did: boolean;
        try {
          did = await this.playCard(e.card, { actor: e.actor });
        } finally {
          st.active = savedActive;
        }
        if (!did) {
          st.say(`【邀战】P${e.actor} 未能打出 → 受到 8 点伤害`);
          await dealDamage(st, this.io, e.by, { kind: 'hero', player: e.actor }, 8, {
            kind: 'spell',
          });
        }
      }
      // 【底牌】虚假生命就位后"立马结束对方回合"（迟徘徊同款，挪到这里兜底：
      // 致命伤害多半不在攻击管线里，attack() 里的消费点覆盖不到法术伤害）
      if (
        st.forceEndTurn != null &&
        st.forceEndTurn === st.active &&
        st.phase === 'play' &&
        st.gameOver == null
      ) {
        st.forceEndTurn = null;
        st.say(`【底牌】P${st.active} 立刻结束回合`);
        await this.endTurn();
      }
      while (this.pointQueue.length > 0) {
        const e = this.pointQueue.shift()!;
        // 对局结束：只有"致命伤害"这类救命时点还值得问（与余烬的死亡替代窗口同源）
        if (st.gameOver != null && e.point !== 'fatal') continue;
        await this.askAtPoint(e.point, e.ctx);
      }
    } finally {
      this.pointsDraining = false;
    }
  }

  private buildResponseOptions(p: PlayerId, last: ChainLink): ResponseOption[] {
    const st = this.st;
    const out: ResponseOption[] = [];
    for (const card of st.p[p].hand) {
      const r = canRespond(st, p, card, last);
      if (!r.ok) continue;
      out.push({ card, name: st.name(card), speed: responseSpeed(st, card, last), hint: r.hint });
    }
    // 牌河里的"连锁响应型"共鸣也并列出现（目前只有【定风珠】）
    for (const card of st.p[p].river) {
      if (st.cards[card].zone !== 'river') continue;
      const def: ResonDef | undefined = RESONANCE[st.name(card)];
      if (!def?.respondTo) continue;
      if (!resonanceTierOk(st, p, card)) continue; // 等阶不够：不提供该响应项
      if (def.unavailable?.(st)) continue;
      const r = def.respondTo(st, p, last);
      if (!r) continue;
      out.push({ card, name: `共鸣·${st.name(card)}`, speed: 1, hint: r.hint });
    }
    // 墓地里的"连锁响应型"余烬（【拒岭中】【迟徘徊】）—— 同一批可选
    for (const card of st.p[p].grave) {
      if (st.cards[card].zone !== 'grave') continue;
      const def: EmberDef | undefined = EMBER[st.name(card)];
      if (!def?.respondTo) continue;
      if (def.unavailable?.(st, p)) continue;
      const r = def.respondTo(st, p, last);
      if (!r) continue;
      out.push({ card, name: `余烬·${st.name(card)}`, speed: 1, hint: r.hint });
    }
    return out;
  }

  /** 公开版 runChain：共鸣结算时要复用它，让对手能响应共鸣 */
  async runChainFor(opener: PlayerId): Promise<void> {
    return this.runChain(opener);
  }

  /**
   * 共鸣 / 余烬入链 = 一次"卡牌发动"（R-71）。
   *
   * 它们不是从手牌打出的，所以不走 `playCard`，但**本质上就是发动一张牌的效果**：
   * 入链这一刻必须开 `activated` 时点，让对手有机会插一手（【奇异飓风】这类
   * "对方发动效果时可以发动"的牌就靠它）。登记完立刻问，顺序与出牌一致。
   */
  async announceActivation(caster: PlayerId, card: CardId | null): Promise<void> {
    this.markPoint('activated', { actor: caster, detail: { card: card ?? undefined } });
    await this.flushPoints();
  }

  /**
   * 连锁响应循环（严格优先权）。
   *
   * 规则：
   *  ① 一张牌发动后，优先权**立刻**交给对方 —— 只有持优先权的人能接这一手
   *  ② 对方接了一手，优先权再交回来（所以 A→B→A→B 交替，不会出现同一方连发两张接同一张）
   *  ③ 持优先权的一方放弃，**不再询问同一方**，连锁开始结算
   *     （对方已经没法再接了：他放弃过一次，而中间没有新牌发动改变局面）
   *  ④ 结算期间谁的优先权都不生效，任何时点都不询问（见 `resolveChain`）
   *
   * 这与游戏王的"优先权转让"同构；区别是本作没有"同一时点内多次重开"之外的
   * 特殊窗口（例如游戏王的战斗步骤细分），时点表见 timing.ts。
   */
  private async runChain(opener: PlayerId): Promise<void> {
    const st = this.st;
    // 关闭模式：连锁响应一律不问，直接进结算（共鸣/余烬触发、免疫窗口不受影响）
    if (st.timingMode === 'off') return;
    // ① 发动后优先权交给对方
    st.priority = other(opener);

    // 一条连锁最多 32 手：防止"互相无效"这类效果把栈堆到死循环
    for (let guard = 0; guard < 32; guard++) {
      if (st.chain.length === 0 || st.gameOver != null) break;
      const last = st.chain[st.chain.length - 1];
      const responder = st.priority;
      let options = this.buildResponseOptions(responder, last);
      /*
       * 与刚过去的时点窗口去重（用户 2026-10-22：同一机会每人只问一遍）：
       * 发动/攻击那一刻窗口已经把这批手牌递全（问过了、也放弃了），同一条
       * 连锁项不再递第二遍。牌河/墓地的响应型共鸣·余烬不走窗口，照常递。
       */
      const covered = this.windowCovered.get(last.id)?.get(responder);
      if (covered && covered.size > 0) options = options.filter((o) => !covered.has(o.card));
      // ③ 没有可接的牌 = 放弃，连锁结算（优先权回到回合玩家由 resolveChain 收尾）
      if (options.length === 0) break;

      const choice = await this.io.askResponse(responder, {
        targetSpeed: last.speed,
        stack: st.chain.map((l) => `${l.name}（速度${l.speed}）`),
        options,
      });
      if (choice == null) break;
      if (!options.some((o) => o.card === choice)) break;

      const ok = await this.chainRespond(responder, choice, last);
      if (!ok) break;
      // ② 接了一手，优先权交回对方
      st.priority = other(responder);
      this.io.refresh();
    }
  }

  /**
   * 把一张牌作为对 `last` 的连锁响应推进连锁：付费（含聚神）→ 记无效对象 → 入链。
   * 结算统一在 `resolveChain`。
   *
   * 时点窗口与 `runChain` 共用这一份（2026-10-22 去重重构）：窗口里点的响应牌
   * （含"给自己的牌追加连锁"）必须和连锁里点的走同一条路 —— 否则链深度算不对
   * （【惊风刃】"在连锁中 +3"），反制类也拿不到无效对象。
   * 返回 false = 灵能不够，没推进去。
   */
  private async chainRespond(responder: PlayerId, card: CardId, last: ChainLink): Promise<boolean> {
    const st = this.st;
    // 牌河里的共鸣：不花灵能（卡面未写费用），也不能按手牌那套走
    const fromRiver = st.cards[card].zone === 'river';
    // 墓地里的连锁响应型余烬：同样不花灵能，无效对象是连锁顶这一张
    const emberRespond =
      st.cards[card].zone === 'grave' && EMBER[st.name(card)]?.respondTo != null;
    let cost = costOf(st, responder, card);
    if (fromRiver) cost = { cost: 0, reason: '共鸣' };
    if (emberRespond) cost = { cost: 0, reason: '余烬' };
    /*
     * 聚神（连锁响应路径）：与主动出牌同一套询问 —— 付得起（灵能 ≥ 费用+1）
     * 就问，选"是"按聚神价付费并在 payload 上带 `jushen`。
     * 不问的话，速攻/反制的聚神（【剔骨】"聚神伤害再 +2"）就永远触发不了。
     */
    let jushen = false;
    if (st.hasKw(card, '聚神') && !fromRiver && !emberRespond && st.p[responder].energy >= cost.cost + 1) {
      const answer = await this.io.askChoice(responder, {
        title: `聚神：额外消耗 1 点灵能，发动【${st.name(card)}】的聚神效果？`,
        options: ['消耗 1 点灵能发动聚神', '不发动聚神'],
      });
      if (answer === 0) {
        jushen = true;
        cost = costOf(st, responder, card, true);
      }
    }
    if (st.p[responder].energy < cost.cost) return false;
    st.p[responder].energy -= cost.cost;
    if (cost.cost === 0) {
      if (st.hasKw(card, '瞬发')) st.p[responder].instantUsedThisTurn = true;
      if (st.hasKw(card, '压轴')) st.p[responder].lastwordUsedThisTurn = true;
    }

    // 反制类要指定无效目标；万宝符要按场合决定变成哪张卡
    const nm = st.name(card);
    let negateTarget: number | null = null;
    let speed = speedOf(st, card);
    // 【炎龙纵】"连击：此牌改为反制"—— 本牌已压栈，speedOf 的连击判据恒真；
    // 用 playCard 压栈前存下的快照修正（非连击回到速攻本身的速度 2）
    if (nm === '炎龙纵') speed = st.comboBeforePush ? 3 : 2;
    const payload: Record<string, unknown> = {
      chainDepth: st.chain.length + 1,
      category: st.category(card),
      jushen,
    };

    if (fromRiver) {
      // 连锁响应型共鸣：速度 1，无效对象就是连锁顶这一张
      negateTarget = last.id;
      speed = 1;
      payload.isResonance = true;
      payload.resonSelf = card;
    } else if (emberRespond) {
      // 连锁响应型余烬（拒岭中/迟徘徊）：同共鸣，从墓地入链，不花灵能
      negateTarget = last.id;
      speed = 1;
      payload.isEmber = true;
      payload.emberSelf = card;
    } else if (
      nm === '神风' ||
      nm === '无效无效' ||
      nm === '卸力' ||
      nm === '奇异飓风' ||
      nm === '武装解除' ||
      nm === '秘血汞' ||
      nm === '料敌先机' ||
      nm === '迟徘徊'
    ) {
      negateTarget = last.id;
    } else if (nm === '万宝符') {
      const mode = wanbaofuModeAsResponse(st, last);
      payload.mode = mode;
      if (mode === '神风') {
        speed = 2;
        negateTarget = last.id;
      } else if (mode === '卸力') {
        speed = 3;
        negateTarget = last.id;
      }
      st.say(`【万宝符】当作【${mode}】使用`);
    }

    st.place(card, 'chain', st.cards[card].owner);
    st.chain.push({
      id: st.nextLinkId++,
      caster: responder,
      card,
      name: fromRiver ? `共鸣·${nm}` : emberRespond ? `余烬·${nm}` : nm,
      speed,
      negateTarget,
      target: null,
      negated: false,
      payload,
    });
    st.say(`P${responder} 连锁【${fromRiver ? `共鸣·${nm}` : emberRespond ? `余烬·${nm}` : nm}】`);
    return true;
  }

  /** 公开版：共鸣结算时复用，好让对手响应共鸣 */
  async resolveChainFor(): Promise<void> {
    return this.resolveChain();
  }

  private async resolveChain(): Promise<void> {
    const st = this.st;
    const snapshot = [...st.chain];

    // 从栈顶倒序结算（后发先至）
    for (let i = snapshot.length - 1; i >= 0; i--) {
      const link = snapshot[i];
      st.chain = snapshot.slice(0, i + 1);

      /*
       * 英雄·李世民【绵绵】：自己回合外，连锁 1 回 1 灵能、连锁 2 抽 1 张。
       * 放在"无效判定"之前 —— 卡面写的是"当连锁 N 时"，被无效的连锁
       * 也是一个连锁（牌已经发动过），不结算它不等于它没发生。
       */
      heroChainResolve(st, other(st.active), Number(link.payload.chainDepth ?? 1));

      if (link.negated) {
        st.say(`【${link.name}】已被无效，跳过`);
        this.finalizeLink(link);
        continue;
      }

      if (link.payload.isAttack === true) {
        await this.resolveAttack(link);
      } else if (link.payload.isResonance === true) {
        const self = link.payload.resonSelf as CardId | undefined;
        const def = self != null ? RESONANCE[st.name(self)] : undefined;
        // 连锁响应型共鸣（定风珠）先标记目标无效，再结算自身去向。
        // 必须在 run() 之前：目标在连锁里位置更低，往后才会轮到它。
        if (link.negateTarget != null) {
          const victim = st.chain.find((l) => l.id === link.negateTarget);
          if (victim && !victim.negated) {
            // negateLink 返回 false = 目标"不可被无效"，不能宣布无效成功
            if (st.negateLink(victim)) {
              st.say(`【${link.name}】无效了【${victim.name}】`);
            }
          }
        }
        if (self != null && def) {
          await def.run(st, link.caster, self, {
            actor: link.caster,
            detail: link.payload.resonDetail as ResonCtx['detail'],
          }, this.io);
        } else {
          st.say(`⚠共鸣效果未实现（占位）`);
        }
      } else if (link.payload.isEmber === true) {
        const self = link.payload.emberSelf as CardId | undefined;
        const def = self != null ? EMBER[st.name(self)] : undefined;
        // 连锁响应型余烬（拒岭中/迟徘徊）：先标记目标无效，再结算自身代价。
        // 与共鸣分支同构 —— 目标在连锁里位置更低，往后才会轮到它。
        if (link.negateTarget != null) {
          const victim = st.chain.find((l) => l.id === link.negateTarget);
          if (victim && !victim.negated) {
            if (st.negateLink(victim)) {
              st.say(`【${link.name}】无效了【${victim.name}】`);
            }
          }
        }
        if (self != null && def) {
          // 余烬计数：有的卡（烬彩鎏金）按"本局发动余烬次数"算伤害
          st.emberCount += 1;
          await def.run(st, link.caster, self, {
            actor: link.caster,
            detail: link.payload.emberDetail as ResonCtx['detail'],
          }, this.io);
          // 【靡毒】"每次触发余烬时获得 1 点易伤"
          if (st.fieldHas(link.caster, '靡毒')) {
            st.grantVuln(link.caster, 1, '余烬');
          }
        } else {
          st.say(`⚠余烬效果未实现（占位）`);
        }
      } else if (link.payload.heroSkill === '机巧') {
        // 英雄技能造出来的连锁项：不是一张卡，不能查 EFFECTS
        resolveHeroLink(this, link);
      } else {
        const fn = EFFECTS[link.name];
        /*
         * 【热雪】"每回合第一张法术牌效果触发两次，第二张牌的效果无效，
         * 第三张使用后受到 10 点伤害"（以效果**结算**计数，双方各自记自己的）。
         */
        const isSpellLink = link.card != null && st.category(link.card) === 'spell';
        let rexueSkip = false;
        if (isSpellLink) {
          const ps = st.p[link.caster];
          if (ps.rexueTurn !== st.turn) {
            ps.rexueTurn = st.turn;
            ps.rexueN = 0;
          }
          ps.rexueN += 1;
          const rexue = st.fieldHas(link.caster, '热雪');
          if (rexue && ps.rexueN === 2) {
            rexueSkip = true;
            st.say(`【热雪】第 2 张法术：效果无效`);
          }
          if (rexue && ps.rexueN === 3) {
            st.say(`【热雪】第 3 张法术：受到 10 点伤害`);
            await dealDamage(st, this.io, null, { kind: 'hero', player: link.caster }, 10, {
              kind: 'status',
            });
          }
        }
        if (fn && !rexueSkip) {
          await fn({ st, io: this.io, link });
          if (isSpellLink && st.fieldHas(link.caster, '热雪') && st.p[link.caster].rexueN === 1) {
            st.say(`【热雪】第 1 张法术：效果触发两次 —— 再结算一次`);
            await fn({ st, io: this.io, link });
          }
        } else if (ACTIVES[link.name]) {
          // 装备主动技：打出时没有"效果"，只是上场，之后由玩家点它发动
          st.say(`【${link.name}】的主动技可以在场上发动（一回合一次）`);
        } else {
          st.say(`⚠【${link.name}】的效果尚未实现（占位）`);
        }
        if (link.card != null && st.category(link.card) === 'spell' && link.name !== '反复') {
          // 【反复】本身不能成为"上次法术"，否则会自我递归
          st.lastSpellName = link.name;
        }
      }
      this.finalizeLink(link);
      // 时点：效果处理完毕（"某个效果生效后"才能发动的牌听它）
      this.markPoint('effectResolved', { actor: link.caster, detail: { name: link.name } });
      recomputeAuras(st);
      this.io.refresh();
    }

    st.chain = [];
    /*
     * 连锁全部结算完 → 优先权回到**回合玩家**（游戏王"回合玩家优先权"的同一规则）。
     * 这一点很重要：结算完不是"这一手结束了"，回合玩家在同一时点上还能再起一手，
     * 对手同样能再插 —— 由 `askAtPoint` 的"双方连续放弃才关窗"负责重开。
     */
    st.priority = st.active;
    recomputeAuras(st);
    this.announceGameOver();
    this.io.refresh();
  }

  /**
   * 免疫窗口的实现：列出此刻能取消这次伤害的牌，问防守方用不用。
   *
   * 手牌（无畏/乘风起/还施彼身/借力打力/斗转星移）走正常付费；场上牌
   * （议八辟/生死簿）不付费。取消伤害的副作用由各自的 `run` 结算。
   */
  private async tryIntercept(
    victim: PlayerId,
    amount: number,
    opts: { kind: string; source?: CardId | null },
    attacker: PlayerId | null,
  ): Promise<boolean> {
    const st = this.st;
    if (st.gameOver != null) return false;
    const pool: CardId[] = [];
    const labels: string[] = [];
    /*
     * 只收「此刻真实在区内」的实例：数组里可能残留已离场的脏实例
     * （zone 已是 chain/grave/banished），那种卡界面上根本看不到，
     * 却会在这里被当成手牌递出来 —— 玩家视角就是「手里没有却被问要不要用」。
     */
    const seen = new Set<CardId>();
    for (const c of st.p[victim].hand) {
      if (st.cards[c].zone !== 'hand' || seen.has(c)) continue;
      const def = PREVENTS[st.name(c)];
      if (!def || def.field) continue;
      if (def.usable && !def.usable(st, victim, c, amount, opts, attacker).ok) continue;
      // 【乘风起】圆满："此卡获得瞬发" —— 费用按 0 算（2026-12-02 补齐）
      const freeByYuanman = st.name(c) === '乘风起' && yuanmanOf(st, victim);
      if (!def.free && !freeByYuanman && st.p[victim].energy < costOf(st, victim, c).cost) continue;
      seen.add(c);
      pool.push(c);
      labels.push(`【${st.name(c)}】${def.text}${freeByYuanman ? '（圆满：瞬发）' : ''}`);
    }
    for (const c of st.p[victim].field) {
      if (st.cards[c].zone !== 'field' || seen.has(c)) continue;
      const def = PREVENTS[st.name(c)];
      if (!def?.field) continue;
      if (def.once && st.cards[c].triggerTurn === st.turn) continue;
      if (def.usable && !def.usable(st, victim, c, amount, opts, attacker).ok) continue;
      seen.add(c);
      pool.push(c);
      labels.push(`【${st.name(c)}】${def.text}`);
    }
    if (pool.length === 0) return false;

    const picked = await this.io.askPick(victim, {
      title: `P${victim} 将受到 ${amount} 点伤害，可以发动免疫`,
      cards: pool,
      labels,
      min: 1,
      max: 1,
      optional: true,
    });
    const c = picked[0];
    if (c == null) return false;
    const def = PREVENTS[st.name(c)];
    if (!def) return false;
    // 【乘风起】圆满："此卡获得瞬发"（2026-12-02 补齐）
    const yuanmanFree = st.name(c) === '乘风起' && yuanmanOf(st, victim);

    const fromHand = st.cards[c].zone === 'hand';
    // 「一回合一次」以**用掉机会**为准：运势失败也算发动过本回合
    if (def.once) st.cards[c].triggerTurn = st.turn;
    /*
     * 聚神（【斗转星移】"转换后的数值翻倍"）：免疫窗口里也要给玩家选择。
     * 只在手牌、且付完基本费用后还剩 1 点灵能时才问 —— 问一个付不起的选项
     * 只会制造"点了却没发生"的假选项。
     */
    let jushen = false;
    if (fromHand && st.hasKw(c, '聚神')) {
      const base = def.free ? 0 : costOf(st, victim, c).cost;
      if (st.p[victim].energy >= base + 1) {
        const idx = await this.io.askChoice(victim, {
          title: `【${st.name(c)}】聚神：额外消耗 1 点灵能，效果数值翻倍？`,
          options: ['不发动聚神', '发动聚神（额外 1 灵能）'],
        });
        jushen = idx === 1;
        if (jushen) st.p[victim].energy -= 1;
      }
    }
    if (fromHand) {
      if (!def.free && !yuanmanFree) st.p[victim].energy -= costOf(st, victim, c).cost;
      st.place(c, 'chain', victim);
    }
    st.say(`P${victim} 发动【${st.name(c)}】试图免疫 ${amount} 点伤害`);

    let canceled = false;
    try {
      canceled = await def.run({ st, io: this.io, p: victim, card: c, amount, opts, attacker, jushen });
    } finally {
      if (fromHand && st.cards[c].zone === 'chain') {
        if (st.hasKw(c, '回响') && !st.cards[c].echoUsed) {
          st.cards[c].echoUsed = true;
          st.place(c, 'hand', victim);
          st.say(`回响：【${st.name(c)}】回到手牌（该实例失去回响）`);
        } else {
          st.toGrave(c);
        }
      }
    }
    // 【巫毒娃娃】"免疫伤害时，运势3：本次免疫失效"（2026-12-02 补齐 ——
    // 之前整句无实现）。免疫的副作用（如斗转星移的治疗）已经发生，
    // 这里只让伤害照常结算 —— 极端情况会"治疗了还挨打"，按卡面字面执行。
    if (canceled && st.statusesOf(victim).some((x) => st.name(x) === '巫毒娃娃')) {
      const r = await rollFortune(st, this.io, victim, 3, { label: '巫毒娃娃' });
      if (r.success) {
        st.say(`【巫毒娃娃】运势 ${r.final} ≥ 3，本次免疫失效，伤害照常结算`);
        return false;
      }
    }
    return canceled;
  }

  /**
   * 宝具挨打时的免疫窗口（combat.dealToEquip 回调）。
   *
   * 【护主】在场时英雄不是攻击的合法目标（wiki 9.3.5），攻击只能打在宝具上。
   * 【福星】"受到攻击时，运势 4：免疫本次攻击伤害"说的就是**它自己被打**——
   * 所以这条窗口只认「这张装备自己」的 PREVENTS 条目（`equip: true`），
   * 不把手上/场上的其它免疫牌扯进来（那是英雄挨打才有的选择）。
   */
  private async tryInterceptEquip(
    owner: PlayerId,
    card: CardId,
    amount: number,
    opts: { kind: string; source?: CardId | null },
    attacker: PlayerId | null,
  ): Promise<boolean> {
    const st = this.st;
    if (st.gameOver != null || amount <= 0) return false;
    const inst = st.cards[card];
    if (inst.zone !== 'field') return false;
    const def = PREVENTS[st.name(card)];
    if (!def?.equip) return false;
    if (def.once && inst.triggerTurn === st.turn) return false;
    if (def.usable && !def.usable(st, owner, card, amount, opts, attacker).ok) return false;

    const picked = await this.io.askPick(owner, {
      title: `【${st.name(card)}】将受到 ${amount} 点伤害，可以发动免疫`,
      cards: [card],
      labels: [`【${st.name(card)}】${def.text}`],
      min: 1,
      max: 1,
      optional: true,
    });
    if (picked[0] == null) return false;
    // 「一回合一次」以用掉机会为准（运势失败也算发动过）
    if (def.once) inst.triggerTurn = st.turn;
    return await def.run({ st, io: this.io, p: owner, card, amount, opts, attacker });
  }

  /**
   * 【瑞气云】伤害转治疗窗口（combat.dealToHero 在数字算完后回调这里）。
   *
   * attacker 场上有【瑞气云】且这刀打的是对方英雄时才问：转化是**进攻方**的
   * 选择。转化的收益：治疗 = 伤害值；再运势：x（x = 转化的伤害值），成功则
   * "额外增加 x 点护甲"。运势终值截断在 [1,6]，所以 x ≥ 7 时护甲部分注定
   * 不成立 —— 这是卡面数值使然，不是引擎漏判。
   */
  private async tryRedirectDamage(
    attacker: PlayerId,
    _victim: PlayerId,
    amount: number,
    _opts: { kind: string; source?: CardId | null },
  ): Promise<boolean> {
    const st = this.st;
    if (st.gameOver != null) return false;
    if (!st.fieldHas(attacker, '瑞气云')) return false;
    const yes = await this.io.askChoice(attacker, {
      title: `【瑞气云】将这 ${amount} 点伤害转化为对自己的治疗？`,
      options: ['转化为治疗', '照常造成伤害'],
      hints: [`治疗 ${amount} 点，并运势 ${amount} 换护甲`, '不转化'],
    });
    if (yes !== 0) return false;
    healPlayer(st, attacker, amount);
    st.say(`【瑞气云】对对方的 ${amount} 点伤害转化为对自己的治疗`);
    const r = await rollFortune(st, this.io, attacker, amount, { label: '瑞气云' });
    if (r.success) {
      grantArmor(st, attacker, amount);
      st.say(`【瑞气云】运势 ${r.final} ≥ ${amount}，额外增加 ${amount} 点护甲`);
    } else {
      st.say(`【瑞气云】运势 ${r.final} < ${amount}，不增加护甲`);
    }
    return true;
  }

  /**
   * 【风不定】运势修伤（combat.dealToHero 在造成/受到伤害时回调）。
   *
   * 卡面写"运势："没带阈值 —— 按任意掷骰读（need 1 恒成立），
   * 修伤量 = 运势点数（含修正与固定值，与细风扶柳剑"点数×2"同一口径）。
   * 造成伤害 +点数；受到伤害 −点数（负号在这里加，管线里只做加法）。
   */
  private async tryFortuneDamageMod(
    roller: PlayerId,
    mode: 'deal' | 'take',
    _amount: number,
  ): Promise<number> {
    const r = await rollFortune(this.st, this.io, roller, 1, { label: '风不定' });
    return mode === 'deal' ? r.final : -r.final;
  }

  /** 结算完一张卡的去向 */
  private finalizeLink(link: ChainLink): void {
    // 时点窗口的去重记账到此结清（这条连锁项不会再被响应）
    this.windowCovered.delete(link.id);
    const st = this.st;
    // 「每结算一次连锁」事件（触发式「当…时」类卡听它；目前没有，保留管线）
    st.fire('chain', { actor: link.caster });
    // 【拨素弦】"只要此牌在你的牌河中，双方每结算一次连锁，你恢复2点生命"。
    // 卡面是「只要…」的被动光环，不是「当…时」的条件型 —— 不问玩家，直接结算。
    for (const q of [0, 1] as PlayerId[]) {
      if (st.p[q].river.some((c) => st.name(c) === '拨素弦')) {
        const healed = healPlayer(st, q, 2);
        st.say(`【拨素弦】连锁结算完毕，P${q} 恢复 ${healed} 点生命`);
      }
    }
    // 共鸣链的 card 是牌河里的那张，它的去向由 run() 自己决定（除外/加入手牌）。
    const card = link.card;
    if (card == null) return;
    if (st.cards[card].zone !== 'chain') return; // 已被破坏/移动

    /*
     * 英雄技能造出来的连锁项（妙弦·神风 / 机巧）：牌是"当作法术打出"的，
     * 结算完直接进墓地 —— 不走进下面的装备上场分支（否则一张装备牌会
     * 因为被当成法术打出而跑到场上）。
     */
    if (link.payload.heroSkill != null) {
      st.toGrave(card, true, false, link.negated ? 'negated' : undefined);
      return;
    }

    // 回响：第一次回手，永久失去词条
    if (st.hasKw(card, '回响') && !st.cards[card].echoUsed) {
      st.cards[card].echoUsed = true;
      st.place(card, 'hand', st.cards[card].owner);
      st.say(`回响：【${link.name}】回到手牌（该实例失去回响）`);
      return;
    }

    const cat = st.category(card);
    if (!link.negated && cat === 'equip') {
      this.placeToField(card, (link.payload.placeTo as PlayerId | undefined) ?? link.caster);
      // 聚神是"发动时额外付费"，但某些装备的效果要求"装备期间一直有效"
      // （【青行灯】可以在对方主要阶段攻击）—— 把"付过"记到实例上。
      if (link.payload.jushen) {
        st.cards[card].jushen = true;
        st.say(`【${st.name(card)}】聚神：装备期间保留聚神效果`);
      }
      return;
    }
    if (!link.negated && cat === 'status') {
      // 增益 → 自己；减益 → 对方；中性 → playCard 询问过，取 payload.placeTo
      const sub = st.def(card).sub;
      const to: PlayerId =
        sub === '减益'
          ? other(link.caster)
          : sub === '中性'
            ? ((link.payload.placeTo as PlayerId | undefined) ?? link.caster)
            : link.caster;
      this.placeToField(card, to);
      return;
    }

    // `true` = 通过使用送去墓地的（烬彩鎏金/魔气腾腾的"非使用送墓"判据读它）。
    // 被无效的牌死因记 'negated'（收之桑榆卡面五项含"被无效"，且只计一次 ——
    // 手动 +1 的双计 bug 已随 2026-12-02 死因重构移除）。
    st.toGrave(card, true, false, link.negated ? 'negated' : undefined);
  }

  /** 装备/状态上场，处理槽位替换（6.5.4） */
  private placeToField(card: CardId, p: PlayerId): void {
    const st = this.st;
    const before = st.p[p].field.length;
    st.placeToField(card, p);
    if (st.cards[card].zone === 'field') {
      const after = st.p[p].field.length;
      if (after > before) st.say(`【${st.name(card)}】进入场上`);
    }
    recomputeAuras(st);
  }

  // -------------------------------------------------------------- 攻击

  /**
   * 发起攻击。
   *
   * opts 是给【奇袭鬼刺】这类"在对方回合发起攻击"的卡用的：
   *  - attacker：攻击者不是回合玩家（默认 st.active）
   *  - free：不耗灵能、不扣武器耐久、不占本回合攻击次数
   *  - extra：本次攻击额外伤害
   */
  async attack(
    target: Target,
    opts?: { attacker?: PlayerId; free?: boolean; extra?: number },
  ): Promise<boolean> {
    const st = this.st;
    const p = opts?.attacker ?? st.active;
    const free = opts?.free === true;
    if (st.phase !== 'play' || st.gameOver != null) return false;
    // 【槐阴鬼】"无法攻击"（减益落在持有者场上）
    if (st.fieldHas(p, '槐阴鬼')) {
      st.say('【槐阴鬼】P' + p + ' 无法攻击');
      return false;
    }
    /*
     * 没有武器也能攻击 —— 用英雄自己的攻击力（wiki 9.1「英雄普通攻击」）。
     * 2026-10-19 用户指出：这里原本要求场上有武器，等于把"普通攻击"
     * 整条规则删掉了。空手攻击的目标是英雄本体的攻击面板，不是装备。
     */
    const w = st.weaponOf(p);
    if (!free && st.p[p].attacksUsed >= attackLimit(st, p)) {
      st.say('本回合攻击次数已用完');
      return false;
    }
    /*
     * 灵能。普通攻击与武器攻击**同样消耗 1 点**（R-64，v1.3 用户确认）。
     * "空手"免的是耐久，不是钱 —— 英雄本体挥一拳也要花力气。
     * 迅捷可免掉这一次：swiftCharge 是一次性充能；武器自带【迅捷】关键词
     * （细风扶柳剑"永久迅捷"、聚能法杖"迅捷"）则装备期间每次攻击都免费。
     */
    const swiftWeapon = w != null && this.weaponHasKw(st, w, '迅捷');
    // 白起·浴血："生命不足 10 点时，攻击不消耗灵能"
    const hpFree = heroAttackFree(st, p);
    if (!free && !hpFree && !st.p[p].swiftCharge && !swiftWeapon && st.p[p].energy < 1) {
      st.say('灵能不足，无法攻击');
      return false;
    }
    if (!free) {
      if (swiftWeapon) {
        // 武器自带迅捷：不花钱，也不消费一次性充能
      } else if (hpFree) {
        st.say('【浴血】生命不足 10 点，攻击不消耗灵能');
      } else if (st.p[p].swiftCharge) {
        st.p[p].swiftCharge = false;
      } else {
        st.p[p].energy -= 1;
      }
      // 战技"本次攻击不消耗攻击次数"
      if (!st.p[p].warTechFree) st.p[p].attacksUsed += 1;
    }

    /*
     * 6.5.2 武器耐久：**宣告攻击的那一刻立即 -1**（只有装备武器时才扣）。
     *
     * 2026-10-19 用户修订：耐久代表"使用次数"，挥出去就算用掉了。
     * 攻击被【卸力】免疫、被【神风】无效、或者干脆打空 —— 都照扣。
     * 所以扣减必须发生在**压入连锁之前**，而不是结算伤害之后。
     *
     * 耐久归零 → 武器当场进墓地，但**这次攻击照常结算**：
     * 刀已经挥出去了，断了也是砍完才断。
     */
    if (w != null && !free) {
      const durBefore = st.cards[w].dur;
      st.cards[w].dur -= 1;
      st.say(`【${st.name(w)}】耐久 ${durBefore} → ${Math.max(0, st.cards[w].dur)}（宣告攻击，先扣）`);
      if (st.cards[w].dur <= 0) {
        // 【守成墨印】"武器耐久为 0 时不会送去墓地，改为攻击力 0 继续装备"
        if (st.fieldHas(p, '守成墨印')) {
          st.cards[w].atk = 0;
          st.say(`【守成墨印】耐久归零：【${st.name(w)}】攻击力变为 0，继续装备`);
        } else {
          st.say(`【${st.name(w)}】耐久归零，送入墓地（本次攻击仍然结算）`);
          st.toGrave(w);
          // 余烬【愚赶山】听这个：通过耐久 0 进墓地即获胜
          this.emitResonance('wornOut', { actor: p, detail: { card: w } });
        }
      }
    }

    const link: ChainLink = {
      id: st.nextLinkId++,
      caster: p,
      card: w,
      name: w != null ? `攻击（${st.name(w)}）` : `攻击（${st.p[p].hero}·普通攻击）`,
      // 攻击宣言 = 速度 0 主动动作（2026-10-20 裁定）：不能插别人的连锁，
      // 但这个连锁项可以被响应（卸力/迟徘徊/万宝符当卸力用）
      speed: 0,
      negateTarget: null,
      target,
      negated: false,
      payload: { isAttack: true, weapon: w, chainDepth: 1, extra: opts?.extra ?? 0 },
    };
    st.chain.push(link);
    // 余烬【迟徘徊】听这个：要取消对方一次攻击
    this.emitResonance('attack', { actor: p, detail: {} });
    /*
     * 时点：攻击宣言 / 受到攻击。
     *
     * 这里**不发 `activated`**：攻击不是"发动一张牌"。发了会让一次攻击连问两遍
     * （先"卡牌发动时"再"攻击宣言时"），而且【奇异飓风】这类"对方发动法术/效果"
     * 的牌本来就不该被普通攻击吵醒。
     * `attacked` 的 actor 是**挨打的一方**，这样【迟徘徊】只对被打的一方亮。
     */
    this.markPoint('attack', { actor: p });
    if (target.kind === 'hero') this.markPoint('attacked', { actor: target.player, detail: { by: p } });
    // 必须在"问连锁"之前问掉：攻击宣言时是最后能取消这次攻击的时机
    await this.flushPoints();
    st.say(
      `\nP${p} ${w != null ? `用【${st.name(w)}】` : `以【${st.p[p].hero}】本体`}发起攻击`,
    );
    this.io.refresh();

    await this.runChain(p);
    await this.resolveChain();
    // wiki 7.4.5：连锁全结束后，才处理这一轮被唤醒的共鸣
    await this.resonance.flush();
    await this.flushEmber();
    // 攻击结算里产生的"伤害/进墓地"事件时点
    await this.flushPoints();
    // 战技是一次性的：这一次攻击结算完就清掉（三种形态一起清）
    st.p[p].warTechDmg = 0;
    st.p[p].warTechFree = false;
    st.p[p].warTechDouble = false;
    st.p[p].warTechWeapon = '';
    // 【余烬·迟徘徊】"让对方立马结束回合" —— 连锁与余烬都走完才执行，
    // 否则会把还没结算的东西腰斩。
    if (st.forceEndTurn === st.active && st.phase === 'play' && st.gameOver == null) {
      st.forceEndTurn = null;
      st.say(`【迟徘徊】P${st.active} 立刻结束回合`);
      await this.endTurn();
    }
    return true;
  }

  /**
   * 运势掷骰统一出口在 `fortune.ts` 的 `rollFortune`（R-10 完整管线：
   * 掷骰方式 → 加算 → 固定值覆盖 → 判定 → 统计 → 事件）。
   * 这里不再保留第二份实现 —— 分叉的代码让"同步"靠记忆，而记忆必漏。
   */

  /**
   * 武器关键词判定（月相感知，2026-12-02 补齐）。
   *
   * data/cards.ts 的 kw 是"卡面含字"的检索标注（gen_cards.py 注释明说
   * "仅作检索/高亮，不影响规则"），但月下美人的三个关键词都是**按月相**
   * 生效的 —— 卡面：新月：迅捷，腐蚀。弦月：无。满月：贯通，战技翻倍。
   * 之前静态 hasKw 让弦月也白送迅捷+腐蚀、满月的贯通却没接进攻击管线。
   * 干将/莫邪的迅捷只在"装备此卡的回合"生效。
   */
  private weaponHasKw(st: GameState, w: CardId, kw: string): boolean {
    const n = st.name(w);
    if (n === '月下美人') {
      const ph = st.cards[w].moonPhase;
      if (kw === '迅捷' || kw === '腐蚀') return ph === 0;
      if (kw === '贯通') return ph === 2;
      return false;
    }
    if (kw === '迅捷' && (n === '干将' || n === '莫邪')) {
      return st.cards[w].equipTurn === st.turn;
    }
    return st.hasKw(w, kw);
  }

  private async resolveAttack(link: ChainLink): Promise<void> {
    const st = this.st;
    // weapon 为 null = 空手攻击（英雄普通攻击）
    const w: CardId | null = link.payload.weapon == null ? null : Number(link.payload.weapon);
    const attacker = link.caster;
    const wName = w != null ? st.name(w) : '';
    /*
     * 攻击钩子的"武器名"集合：【镂金石】融合武器继承材料武器的攻击钩子
     * （如饮血剑吸血、百辟刀、月下美人——月相读的是融合卡自己的 moonPhase）。
     * 普通武器集合里只有它自己，行为不变。
     */
    const wNames = w != null ? st.fusionSources(w) : [wName];

    /*
     * 总攻击力 = **基础攻击力 + 武器攻击力**（用户 2026-10-21 新裁定 R-72，
     * 取代 R-64 的"武器攻击力替换面板"）。
     *
     * 之前按替换算，于是白起装上武器后【浴血】的攻击加成凭空消失、
     * 面板上"4 攻"和实际打出的数字也对不上。现在两者相加，UI 里
     * 「攻击」一栏显示的就是这个总数。
     */
    const hAtk = heroAtkBonus(st, attacker);
    const wAtk = w != null ? st.cards[w].atk : 0;
    let dmg = st.p[attacker].baseAtk + hAtk + wAtk;
    if (hAtk > 0) st.say(`【浴血】损失生命 → 基础攻击力 +${hAtk}`);
    if (wAtk > 0) {
      st.say(`总攻击力 = 基础 ${st.p[attacker].baseAtk}${hAtk ? ` + 浴血 ${hAtk}` : ''} + 武器 ${wAtk} = ${dmg}`);
    }

    /*
     * 战技（用户：「战技可以理解为攻击特效」）——
     * **只挂在"宣告攻击"这一个动作上**，与法术伤害无关。
     * 一次性，攻击结算后清空。
     */
    const tech = st.p[attacker];
    if (tech.warTechDouble) {
      dmg *= 2;
      st.say(`战技：武器攻击力翻倍 → ${dmg}`);
    }
    if (tech.warTechDmg > 0) {
      dmg += tech.warTechDmg;
      st.say(`战技：本次攻击 +${tech.warTechDmg} → ${dmg}`);
    }
    /*
     * 战技·攻击时效果：把某个武器名挂到这次攻击上，让下面的武器钩子
     * （吸血/翻倍/制蛮…）认它 —— 鲁班【开物②】除外墓地一张武器后，
     * 下次攻击获得"该武器的攻击时战技"。
     * 这里不造虚拟武器实例：钩子只按**名字**查，攻击力早就在上面算完了。
     */
    if (tech.warTechWeapon) {
      if (!wNames.includes(tech.warTechWeapon)) wNames.push(tech.warTechWeapon);
      st.say(`战技：本次攻击附带【${tech.warTechWeapon}】的攻击时效果`);
    }

    // 【奇袭鬼刺】"对方额外受到 2 点攻击伤害"（由 attack() 的 opts.extra 带进来）
    const extraDmg = Number(link.payload.extra ?? 0);
    if (extraDmg > 0) {
      dmg += extraDmg;
      st.say(`【奇袭鬼刺】本次攻击额外 +${extraDmg}`);
    }

    // 【狂暴】攻击 +3；【清且苦】攻击力 + 双方场上牌数之差 ×2
    if (st.fieldHas(attacker, '狂暴')) {
      dmg += 3;
      st.say('【狂暴】攻击 +3');
    }
    if (st.fieldHas(attacker, '清且苦')) {
      const diff = Math.abs(st.p[0].field.length - st.p[1].field.length) * 2;
      if (diff > 0) {
        dmg += diff;
        st.say(`【清且苦】双方场上牌数差 → 攻击 +${diff}`);
      }
    }

    // 细风扶柳剑：运势 4 追加（运势点数×2），随后整体伤害 -50%（向上取整）。
    // 追加部分是"攻击伤害"，同样吃减伤 —— 必须先加完再乘 50%：
    // 基础 3 + 武器 3、运势 5 →（6 + 10）× 50% = 8。
    if (wNames.includes('细风扶柳剑')) {
      const r = await rollFortune(st, this.io, attacker, 4, { label: '细风扶柳剑' });
      if (r.success) {
        const extra = r.final * 2; // 卡面"点数×2"数的是运势点数（含修正与固定值）
        dmg += extra;
        st.say(`细风扶柳剑 运势 ${r.final} ≥ 4，额外 +${extra}`);
      } else {
        st.say(`细风扶柳剑 运势 ${r.final} < 4，无追加`);
      }
      dmg = Math.ceil(dmg * 0.5);
    }

    // 制蛮斧：攻击时若对方场上没有状态牌和装备牌，额外 +2 伤害
    if (wNames.includes('制蛮斧')) {
      const opp = other(attacker);
      const hasOther = st.p[opp].field.some(
        (c) => st.category(c) === 'status' || st.sub(c) === '武器' || st.sub(c) === '宝具',
      );
      if (!hasOther) {
        dmg += 2;
        st.say('【制蛮斧】对方场上没有状态与装备，额外 +2 伤害');
      }
    }

    const t = link.target ?? { kind: 'hero', player: other(attacker) } as Target;
    // 月下美人：满月战技 —— 攻击伤害翻倍（新月/弦月不翻；在伤害结算前改数）
    // 月相读的是**武器实例**上的状态；空手攻击时 w 为 null（战技挂名不算实例）
    if (w != null && wNames.includes('月下美人') && st.cards[w].moonPhase === 2) {
      dmg *= 2;
      st.say(`【月下美人·满月】战技：攻击伤害翻倍 → ${dmg}`);
    }

    /*
     * 慈航屠刀：造成的攻击伤害 ≥8 时，可以防止此伤害，改为除外对方两张手牌
     * 和对方墓地一张牌（共鸣半句"游戏开始时……"暂未实现）。
     */
    let canghangPrevent = false;
    if (wNames.includes('慈航屠刀') && dmg >= 8) {
      const opp = other(attacker);
      const yes = await this.io.askChoice(attacker, {
        title: `【慈航屠刀】本次攻击伤害 ${dmg}（≥8）：防止此伤害，改为除外对方两张手牌和墓地一张牌？`,
        options: ['防止伤害并除外', '照常造成伤害'],
      });
      if (yes === 0) {
        canghangPrevent = true;
        const hand = [...st.p[opp].hand];
        if (hand.length > 0) {
          const picked = await this.io.askPick(attacker, {
            title: '【慈航屠刀】除外对方两张手牌',
            cards: hand,
            // 对手手牌保密（用户 2026-10-22）：盲选，看不到牌名
            labels: hiddenHandLabels(hand.length),
            min: 1,
            max: Math.min(2, hand.length),
            optional: false,
          });
          for (const c of picked.slice(0, 2)) {
            st.say('【慈航屠刀】除外了对方一张手牌');
            st.toBanished(c);
          }
        }
        const gy = [...st.p[opp].grave];
        if (gy.length > 0) {
          const picked = await this.io.askPick(attacker, {
            title: '【慈航屠刀】除外对方墓地一张牌',
            cards: gy,
            labels: gy.map((c) => st.name(c)),
            min: 1,
            max: 1,
            optional: false,
          });
          const c = picked[0] ?? gy[0];
          st.say(`【慈航屠刀】除外了对方墓地的【${st.name(c)}】`);
          st.toBanished(c);
        }
      }
    }
    const res = canghangPrevent
      ? { dealt: 0, absorbed: 0, destroyed: false, lethal: false }
      : await dealDamage(st, this.io, attacker, t, dmg, {
          kind: 'attack',
          source: w,
          // 破甲（武器关键词）：干将"攻击时获得破甲"等 —— 跳过护甲
          pierce: w != null && this.weaponHasKw(st, w, '破甲'),
          // 贯通（武器关键词）：月下美人满月等 —— 对宝具溢出 ×2 打英雄
          trample: w != null && this.weaponHasKw(st, w, '贯通'),
          // 腐蚀：武器自带的关键词，命中宝具时直接破坏（此前只有卡面文字，没有落地）
          corrode: w != null && this.weaponHasKw(st, w, '腐蚀'),
        });

    // 青行灯（宝具，场上光环）：攻击后窃取对方 1 灵能；对方为 0 时不窃
    // （2026-10-20 裁定）。窃取成功后若对方仍有灵能，破坏其一手牌。
    if (st.fieldHas(attacker, '青行灯')) {
      const opp = other(attacker);
      if (st.p[opp].energy > 0) {
        st.p[opp].energy -= 1;
        st.gainEnergy(attacker, 1);
        st.say(`【青行灯】窃取 P${opp} 1 点灵能 → P${opp} ${st.p[opp].energy}，P${attacker} ${st.p[attacker].energy}`);
        if (st.p[opp].energy > 0 && st.p[opp].hand.length > 0) {
          const c = st.p[opp].hand[0];
          // 显式死因 'destroy'（2026-12-02 裁定）：卡面写"破坏"，
          // 手牌进墓地的默认推断是"弃置"，会误触发依赖弃置判据的卡（节制）
          st.toGrave(c, false, false, 'destroy');
          // 不透露牌名（用户 2026-10-22：对手手牌保密）
          st.say(`【青行灯】P${opp} 仍有灵能，破坏其一张手牌`);
        }
      } else {
        st.say(`【青行灯】P${opp} 灵能为 0，无法窃取`);
      }
    }

    // 【狂暴】"攻击后获得 1 点灵能"（获得语义，不截断）；
    // 【清且苦】"攻击后恢复 1 点灵能"（恢复语义，截断到上限 —— 2026-12-02 裁决 4）
    if (st.fieldHas(attacker, '狂暴')) {
      st.gainEnergy(attacker, 1);
      st.say(`【狂暴】攻击后获得 1 点灵能 → ${st.p[attacker].energy}`);
    }
    if (st.fieldHas(attacker, '清且苦')) {
      st.restoreEnergy(attacker, 1);
      st.say(`【清且苦】攻击后恢复 1 点灵能 → ${st.p[attacker].energy}`);
    }

    // 以下都是**武器专属**效果，空手攻击一律不触发
    // （wName 为空字符串，永远匹配不上；这里的注释是为了让意图显式）
    if (w == null) return;

    // 饮血剑：攻击伤害 50% 回血
    if (wNames.includes('饮血剑') && res.dealt > 0) {
      healPlayer(st, attacker, Math.floor(res.dealt * 0.5));
    }

    // 干将："攻击时，获得【破甲】并减少对方等量生命上限"
    // （破甲已接进 dealDamage 的 pierce；这里结算上限削减）
    if (wNames.includes('干将') && res.dealt > 0) {
      const victim = other(attacker);
      const before = st.p[victim].maxHp;
      st.p[victim].maxHp = Math.max(1, before - res.dealt);
      st.p[victim].hp = Math.min(st.p[victim].hp, st.p[victim].maxHp);
      st.say(`【干将】减少对方 ${res.dealt} 点生命上限（${before} → ${st.p[victim].maxHp}）`);
    }

    // 龙鳞刀：造成攻击伤害后封印对手技能直到对手回合结束
    // （封印判定已落地：heroSkills.activeCheck 读 sealSkillTurn，
    //  2026-12-02 词条补齐）
    if (wNames.includes('龙鳞刀') && res.dealt > 0) {
      st.p[other(attacker)].sealSkillTurn = st.turn;
      st.say(`【龙鳞刀】封印对手技能，直到对手回合结束`);
    }

    // 聚能法杖：攻击后获得卡牌伤害 +2，可累积；下一次卡牌伤害触发时消费
    // （消费点在 combat.dealToHero / dealToEquip 的 kind==='spell' 分支）
    if (wNames.includes('聚能法杖')) {
      st.p[attacker].cardDmgBonus += 2;
      st.say(`【聚能法杖】攻击后累积：卡牌伤害 +2（当前累积 +${st.p[attacker].cardDmgBonus}）`);
    }

    // 月下美人在新月：攻击后恢复 6 点生命
    if (wNames.includes('月下美人') && st.cards[w!].moonPhase === 0 && res.dealt > 0) {
      healPlayer(st, attacker, 6);
      st.say('【月下美人·新月】攻击后恢复 6 点生命');
    }

    // 百辟刀：攻击后破坏自己状态区所有牌，每张回 4
    if (wNames.includes('百辟刀')) {
      const mine = st.statusesOf(attacker);
      if (mine.length > 0) {
        for (const c of [...mine]) st.toGrave(c);
        st.say(`百辟刀：破坏 ${mine.length} 张状态牌`);
        healPlayer(st, attacker, 4 * mine.length);
      }
    }

    // 寒香扇：攻击后可将双方墓地一张牌洗回拥有者牌堆（"可以" → 可放弃）
    if (wNames.includes('寒香扇')) {
      const pool = [...st.p[0].grave, ...st.p[1].grave];
      if (pool.length > 0) {
        const picked = await this.io.askPick(attacker, {
          title: '【寒香扇】可将双方墓地一张牌洗回拥有者牌堆',
          cards: pool,
          labels: pool.map((c) => `P${st.cards[c].owner}【${st.name(c)}】`),
          min: 1,
          max: 1,
          optional: true,
        });
        const c = picked[0];
        if (c != null) {
          const owner = st.cards[c].owner;
          st.place(c, 'deck', owner);
          st.rng.shuffle(st.p[owner].deck);
          st.say(`【寒香扇】将【${st.name(c)}】洗回 P${owner} 的牌堆`);
        }
      }
    }

    // 藏祸心：攻击后为对手添加等同攻击伤害的易伤
    if (wNames.includes('藏祸心') && res.dealt > 0) {
      st.p[other(attacker)].vuln += res.dealt;
      st.say(`【藏祸心】给对手 ${res.dealt} 点易伤`);
    }

    // 万宝槌：攻击后可将所有手牌洗入牌堆，抽等量
    if (wNames.includes('万宝槌') && st.p[attacker].hand.length > 0) {
      const hand = [...st.p[attacker].hand];
      for (const c of hand) st.place(c, 'deck', attacker);
      st.rng.shuffle(st.p[attacker].deck);
      st.draw(attacker, hand.length);
      st.say(`【万宝槌】${hand.length} 张手牌洗入牌堆，抽等量`);
    }

    // 赶山覆海法剑：攻击时占卜 1，按类型获得额外效果
    if (wNames.includes('赶山覆海法剑')) {
      const r = await scry(st, this.io, attacker, 1, { label: '赶山覆海法剑', reveal: true });
      const c = r.viewed[0];
      if (c != null) {
        const tier = st.effectiveTier(c);
        const cat = st.category(c);
        if (cat === 'spell') {
          await dealDamage(st, this.io, attacker, t, tier, { kind: 'spell', source: w });
          st.say(`【赶山覆海法剑】占卜到法术牌，附加 ${tier} 点法术伤害`);
        } else if (cat === 'status') {
          st.cards[w].atk += 1;
          st.cards[w].dur += 1;
          st.say('【赶山覆海法剑】占卜到状态牌，武器 +1/+1');
        } else {
          st.draw(attacker, 2);
          st.say('【赶山覆海法剑】占卜到装备牌，抽 2 张');
        }
      }
    }

    // 骤雨梨花枪：攻击时将牌堆顶一张与一张手牌送墓，类型相同造成 6 伤害，阶数相同抽 2
    if (wNames.includes('骤雨梨花枪') && st.p[attacker].hand.length > 0 && st.p[attacker].deck.length > 0) {
      const top = st.p[attacker].deck[0];
      const hand = [...st.p[attacker].hand];
      const picked = await this.io.askPick(attacker, {
        title: '【骤雨梨花枪】选择一张手牌与牌堆顶一张送去墓地',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const h = picked[0] ?? hand[0];
      const sameType = st.category(h) === st.category(top);
      const sameTier = st.effectiveTier(h) === st.effectiveTier(top);
      st.say(`【骤雨梨花枪】送去墓地：【${st.name(h)}】与【${st.name(top)}】`);
      st.toGrave(h);
      st.toGrave(top);
      if (sameType) {
        await dealDamage(st, this.io, attacker, t, 6, { kind: 'attack', source: w });
        st.say('【骤雨梨花枪】类型相同，追加 6 点伤害');
      }
      if (sameType && sameTier) {
        st.draw(attacker, 2);
        st.say('【骤雨梨花枪】阶数也相同，抽 2 张');
      }
    }

    // 注意：耐久已经在 `attack()` 宣告时扣过了，这里**不能**再扣一次。
    // 之前把 -1 放在这里是错的（等于"结算成功才扣"），用户实测指出后已修正。
  }

  // -------------------------------------------------------------- 查询

  phase(): Phase {
    return this.st.phase;
  }
}
