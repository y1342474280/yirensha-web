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
 *
 * ⚠ 重建说明（2026-12-02）：本文件在诊断事故中被误清空，已从当日构建的未压缩
 * bundle（esbuild 非压缩输出、注释保留）逐行恢复，import 块与文件头注释按转录
 * 存档的原版恢复。逻辑与恢复前一致（1328 条规则断言 + 200 局 fuzz 验证）；
 * 部分类型标注为恢复时补写，行为语义以测试为准。
 */

import { CARDS } from '../../data/cards';
import { dealDamage, grantArmor, healPlayer } from './combat';
import { invokeAttackPassives, moduleDamagePreview, modulePreDeclaredDamage } from './cards/hooks';
import { isYuanman } from './cards/helpers';
import { banStatus, hasBanWaiver } from './bans';
import { ACTIVES, EFFECTS, PREVENTS, TRIGGERS, damageTargets, resolveDamageTarget, recomputeAuras } from './effects';
import { ongoingTurnEnd, ongoingTurnStart, rollFortune, scry } from './fortune';
import { EngineIO, NullIO, ResonCtx as IoResonCtx, ResponseOption, hiddenHandLabels } from './io';
import { checkRequirement } from './requires';
import { RESONANCE, ResonCtx, ResonDef, ResonEvent, resonanceTierOk } from './resonance';
import { EMBER, EmberDef } from './ember';
import { DeckSpec, specToNames } from './deck';
import { hasField } from './fields';
import {
  heroAfterDraw,
  heroChainResolve,
  heroChainResponses,
  heroDamaged,
  heroDanjinAsk,
  heroEndTurn,
  heroExtraUpgrade,
  heroGainedCard,
  heroPlayStart,
  heroPlayed,
  heroPostEnergy,
  heroPrePlay,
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
  effectKindsFor,
  isLinkPoint,
  isMirrorPoint,
  isPhasePoint,
  isPrimaryPoint,
  timingAllowsPoint,
  timingNamesPoint,
  timingOf,
  wanbaofuModeAsResponse,
} from './timing';
import { heroDef, isHero } from './heroes';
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

/**
 * 升阶弹窗说明文案（wiki 5.2.3）。可升 = 等阶并列最低且未满 3 阶的类别；
 * 高于最低的点名挡住，已满 3 阶的单独说明（区分"满"与"高于最低"）。
 * 断言被 tests/run.ts 锁定（2/1/1 / 1/1/1 / 3/3/3 / 3/1/1 四组文案）。
 */
export function upgradeNote(t: Tiers): string {
  const min = tierMin(t);
  const cats: [string, number][] = [
    ["法术", t.spell],
    ["装备", t.equip],
    ["状态", t.status],
  ];
  const open: string[] = [];
  const blocked: string[] = [];
  const full: string[] = [];
  for (const [name, tier] of cats) {
    if (tier >= 3) full.push(name);
    else if (tier > min) blocked.push(`${name} ${tier} 阶高于最低 ${min} 阶`);
    else open.push(name);
  }
  const parts: string[] = [];
  if (open.length === 3) parts.push("三类等阶并列最低，任选其一");
  else if (open.length > 1) parts.push(`可升：${open.join("/")}（并列最低 ${min} 阶，任选其一）`);
  else if (open.length === 1) parts.push(`可升：${open[0]}（最低 ${min} 阶）`);
  parts.push(...blocked, ...full.map((n) => `${n}已满 3 阶`));
  return parts.join("；") || "已满 3 阶";
}

/** playCard 的可选参数（联机 intent 与内部调用共用） */
interface PlayOpts {  /** 发动者（时点窗口里可能是非回合玩家） */
  actor?: PlayerId;
  /** 时点询问的时点 id */
  window?: TimingPoint;
  /** 时点询问的上下文 */
  pointCtx?: PointCtx;
  /** 聚神：额外 1 点灵能发动聚神 */
  jushen?: boolean;
  /** 万宝符等"当作哪张牌用"的模式 */
  mode?: string;
  /** 指定目标（万宝符等需要目标的牌） */
  target?: Target | null;
}

/** attack 的可选参数 */
interface AttackOpts {
  /** 攻击者（默认回合玩家；借机攻击等场景由调用方给） */
  attacker?: PlayerId;
  /** 免费攻击（不耗灵能、不记次数的场合由调用方说明） */
  free?: boolean;
  /** 额外加成（英雄技能等） */
  extra?: number;
}

/** 规则引擎写入连锁载荷的已知字段；其余卡牌自定义字段仍允许存在。 */
interface ChainPayload extends Record<string, unknown> {
  chainDepth?: number;
  category?: Category;
  jushen?: boolean;
  /** 出牌时冻结的连击判据：出牌者自己本回合此前是否出过牌 */
  combo?: boolean;
  mode?: string;
  placeTo?: PlayerId;
  isResonance?: boolean;
  resonSelf?: CardId;
  resonDetail?: ResonCtx['detail'];
  isEmber?: boolean;
  emberSelf?: CardId;
  emberDetail?: ResonCtx['detail'];
  /**
   * 叫醒余烬的那次事件的**主角**（`heal` 时是接受治疗的一方）。
   * 不能拿 `link.caster` 顶替：caster 是余烬卡的拥有者（受害者），
   * 读错的余烬会作用到自己头上（【不可大意】曾因此扣自己的血）。
   */
  emberActor?: PlayerId;
  isAttack?: boolean;
  weapon?: CardId | null;
  extra?: number;
  heroSkill?: string;
}

function playerIdOf(value: unknown): PlayerId | undefined {
  return value === 0 || value === 1 ? value : undefined;
}

function cardIdOf(value: unknown): CardId | undefined {
  return typeof value === "number" ? value : undefined;
}

const CATEGORY_CN: Record<Category, string> = { spell: "法术", equip: "装备", status: "状态" };
const CATEGORIES: Category[] = ["spell", "equip", "status"];
function speedOf(st: GameState, card: CardId, player: PlayerId = st.cards[card].owner): Speed {
  if (st.name(card) === "炎龙纵" && st.playedThisTurnBy[player].length > 0) return 3;
  if (st.name(card) === "潇湘八剑" && st.p[player].hp <= 10) return 3;
  if (st.name(card) === "潇湘水云" && st.p[player].hp <= 10) return 3;
  const sub = st.sub(card);
  if (sub === "速攻") return 2;
  if (sub === "反制") return 3;
  return 0;
}
function responseSpeed(st: GameState, card: CardId, last: ChainLink): Speed {
  if (st.name(card) === "万宝符") {
    const mode = wanbaofuModeAsResponse(st, last);
    if (mode === "神风") return 2;
    if (mode === "卸力") return 3;
  }
  return speedOf(st, card);
}
const COST_RULES: Record<string, (st: GameState, p: PlayerId) => { cost: number; reason: string } | null> = {
  潇湘水云: (st: GameState, p: PlayerId) => st.p[p].hp <= 20 ? { cost: 0, reason: "生命 ≤ 20：此牌发动不消耗灵能" } : null,
  潇湘八剑: (st: GameState, p: PlayerId) => st.p[p].hp <= 20 ? { cost: 0, reason: "生命 ≤ 20：此牌发动不消耗灵能" } : null,
  // "展示此牌，其使用不消耗灵能" —— 自身免费
  神之一手: () => ({ cost: 0, reason: "展示此牌：使用不消耗灵能" })
};
function costOf(st: GameState, p: PlayerId, card: CardId, jushen = false) {
  const ps = st.p[p];
  if (ps.freeCastTurn === st.turn) {
    return { cost: 0, reason: "督山点灵令：本回合使用不消耗灵能" };
  }
  if (st.cards[card].freeCastTurn === st.turn) {
    return { cost: 0, reason: "月华流照：本回合不消耗灵能" };
  }
  if (st.cards[card].xiayuFreeTurn === st.turn) {
    return { cost: 0, reason: "霞羽客：这张牌不消耗灵能" };
  }
  const special = COST_RULES[st.name(card)]?.(st, p);
  if (special) return special;
  if (st.hasKw(card, "瞬发") && st.fieldHas(p, "神速")) {
    return { cost: 0, reason: "神速：瞬发牌不消耗灵能" };
  }
  if (st.hasKw(card, "瞬发") && !ps.instantUsedThisTurn) {
    return { cost: 0, reason: "瞬发：本回合第一张免费" };
  }
  if (st.category(card) === "equip" && st.fieldHas(p, "无限武装") && ps.equipFreeTurn !== st.turn) {
    return { cost: 0, reason: "无限武装：本回合第一张装备牌免费" };
  }
  if (st.hasKw(card, "压轴") && ps.energy === 0 && !ps.lastwordUsedThisTurn) {
    return { cost: 0, reason: "压轴：灵能为 0 时免费（每回合 1 次）" };
  }
  if (jushen) return { cost: 1 + 1, reason: "聚神：额外消耗 1 点" };
  return { cost: 1, reason: "" };
}
function isInterrupt(st: GameState, card: CardId) {
  if (st.category(card) !== "spell") return false;
  const sub = st.def(card).sub;
  return sub === "速攻" || sub === "反制";
}
function canPlay(st: GameState, p: PlayerId, card: CardId) {
  if (st.gameOver != null) return { ok: false, why: "对局已结束" };
  const cat = st.category(card);
  if (st.phase !== "play") return { ok: false, why: "不在出牌阶段" };
  const xiayuFree = st.cards[card].xiayuFreeTurn === st.turn;
  if (st.active !== p && !xiayuFree) return { ok: false, why: "不是你的回合" };
  if (st.p[p].noPlayTurn === st.turn) return { ok: false, why: "本回合跳过出牌阶段" };
  if (st.fieldHas(p, "抱石眠")) {
    return { ok: false, why: "抱石眠：无法打出手牌" };
  }
  if (cat === "spell" && st.def(card).sub === "吟唱") {
    if (st.fieldHas(p, "禁言")) {
      return { ok: false, why: "禁言：不得发动吟唱类法术" };
    }
    if (st.fieldHas(p, "狂暴")) {
      return { ok: false, why: "狂暴：禁制，无法发动吟唱类法术" };
    }
  }
  if (cat === "spell" && st.p[p].noSpellTurn === st.turn) {
    return { ok: false, why: "本回合已不能再打出法术牌（万法归流）" };
  }
  if (cat === "status" && st.fieldHas(p, "毒燠苦")) {
    return { ok: false, why: "毒燠苦：无法打出状态牌" };
  }
  if (cat === "status" && st.p[p].noStatusTurn === st.turn) {
    return { ok: false, why: "本回合无法打出状态牌" };
  }
  if (st.cards[card].zone !== "hand" || st.cards[card].zoneOwner !== p) {
    return { ok: false, why: "不在你的手牌" };
  }
  if (isNameBanned(st, p, st.name(card))) {
    return { ok: false, why: "本回合已被禁止发动同名牌（落宝金钱）" };
  }
  const prevent = PREVENTS[st.name(card)];
  if (prevent != null && !prevent.field) {
    return { ok: false, why: "只能在受到伤害时发动（免疫窗口）" };
  }
  const timing = canPlayProactive(st.name(card));
  if (!timing.ok) return { ok: false, why: timing.why };
  let t = st.effectiveTier(card);
  if (st.name(card) === "松上雪" && st.p[0].field.length + st.p[1].field.length >= 3) {
    t = Math.max(1, t - 1);
  }
  const effTiers = st.p[p].tierBoost > 0 ? { ...st.p[p].tiers, [cat]: Math.min(3, st.p[p].tiers[cat] + st.p[p].tierBoost) } : st.p[p].tiers;
  if (!canPlayTier(t, effTiers, cat) && !heroIgnoreTier(st, p, card)) {
    const boost = st.p[p].tierBoost > 0 ? `（含临时 +${st.p[p].tierBoost}）` : "";
    return { ok: false, why: `${cat === "spell" ? "法术" : cat === "equip" ? "装备" : "状态"}等阶不足（需 ${t}，你 ${st.p[p].tiers[cat]}${boost}）` };
  }
  const req = checkRequirement(st, p, card);
  if (st.fieldHas(p, "拒岭中") && st.category(card) === "spell") {
    const sub = st.sub(card);
    if (sub === "吟唱" || sub === "反制") {
      return { ok: false, why: "【拒岭中】在场：不可发动吟唱类、反制类法术" };
    }
  }
  const ban = banStatus({ st, p, card, req });
  if (ban.blocked) {
    if (st.p[p].river.some((c2) => st.name(c2) === "百无禁忌")) {
      return { ok: true, why: `${ban.why}（可用【百无禁忌】共鸣无视）` };
    }
    return { ok: false, why: ban.why };
  }
  if (!req.ok && ban.waived === "none") return { ok: false, why: req.why };
  const c = costOf(st, p, card);
  if (st.p[p].energy < c.cost) {
    return { ok: false, why: `灵能不足（需 ${c.cost}，有 ${st.p[p].energy}）` };
  }
  if (st.p[p].noStatusForever && cat === "status") {
    return { ok: false, why: "【众妙之门\xB7玉中人】已发动：不再能发动状态牌" };
  }
  if (!st.allowUnimplemented && EFFECTS[st.name(card)] === void 0 && ACTIVES[st.name(card)] === void 0) {
    return { ok: false, why: "这张牌的效果尚未实现" };
  }
  return { ok: true, why: "" };
}
function canUseActive(st: GameState, p: PlayerId, card: CardId, src: string | null = null) {
  if (st.gameOver != null) return { ok: false, why: "对局已结束" };
  const c = st.cards[card];
  if (c.zone !== "field" || c.controller !== p) return { ok: false, why: "不在你的装备区" };
  if (st.chain.length > 0) return { ok: false, why: "连锁结算中不能发动主动技" };
  if (st.phase !== "play") return { ok: false, why: "只能在主要阶段（出牌阶段）发动" };
  if (st.p[p].noPlayTurn === st.turn) return { ok: false, why: "本回合跳过出牌阶段" };
  const names = st.fusionSources(card).filter((n: string) => ACTIVES[n] != null);
  if (names.length === 0) return { ok: false, why: "这张牌没有主动技" };
  const targets = src != null ? names.filter((n: string) => n === src) : names;
  if (targets.length === 0) return { ok: false, why: "这张牌没有主动技" };
  let last = { ok: false, why: "这张牌没有主动技" };
  for (const n of targets) {
    const def = ACTIVES[n];
    if (def.when === "own" && st.active !== p) {
      last = { ok: false, why: "只能在自己回合发动" };
      continue;
    }
    const used = n === st.name(card) ? c.activeTurn : c.fusedActTurn[n];
    if (!def.repeatable && used === st.turn) {
      last = { ok: false, why: "本回合已经发动过（一回合一次）" };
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
    return { ok: true, why: "" };
  }
  return last;
}
function isNameBanned(st: GameState, p: PlayerId, name: string) {
  return st.p[p].bannedThisTurn.some((b) => b.turn === st.turn && b.name === name);
}
function canUseTrigger(st: GameState, p: PlayerId, card: CardId, point: TimingPoint, ctx: PointCtx, src: string | null = null) {
  if (st.gameOver != null && point !== "fatal") return { ok: false, why: "对局已结束" };
  const c = st.cards[card];
  if (c.zone !== "field" || c.controller !== p) return { ok: false, why: "不在你的装备区" };
  const names = st.fusionSources(card).filter((n: string) => TRIGGERS[n] != null);
  if (names.length === 0) return { ok: false, why: "这张牌没有触发式响应" };
  const targets = src != null ? names.filter((n: string) => n === src) : names;
  if (targets.length === 0) return { ok: false, why: "这张牌没有触发式响应" };
  let last = { ok: false, why: "这张牌没有触发式响应" };
  for (const n of targets) {
    const def = TRIGGERS[n];
    if (def.once) {
      const used = n === st.name(card) ? c.triggerTurn : c.fusedTrigTurn[n];
      if (used === st.turn) {
        last = { ok: false, why: "本回合已经发动过（一回合一次）" };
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
    return { ok: true, why: "" };
  }
  return last;
}
function canPlayAtPoint(st: GameState, p: PlayerId, card: CardId, point: TimingPoint, ctx: PointCtx = { actor: st.active }) {
  if (st.gameOver != null && point !== "fatal") return { ok: false, hint: "对局已结束" };
  if (!isInterrupt(st, card) && timingOf(st.name(card)).at == null) {
    return { ok: false, hint: "只有速攻/反制法术能在时点发动" };
  }
  if (st.cards[card].zone !== "hand" || st.cards[card].zoneOwner !== p) {
    return { ok: false, hint: "不在你的手牌" };
  }
  if (isNameBanned(st, p, st.name(card))) {
    return { ok: false, hint: "本回合已被禁止发动同名牌（落宝金钱）" };
  }
  const tm = timingOf(st.name(card));
  if (!timingAllowsPoint(tm, st, p, point, ctx)) return { ok: false, hint: tm.why ?? "这个时点不能发动" };
  const cat = st.category(card);
  const effTiers = st.p[p].tierBoost > 0 ? { ...st.p[p].tiers, [cat]: Math.min(3, st.p[p].tiers[cat] + st.p[p].tierBoost) } : st.p[p].tiers;
  if (!canPlayTier(st.effectiveTier(card), effTiers, cat) && !heroIgnoreTier(st, p, card)) {
    return { ok: false, hint: "等阶不足" };
  }
  const req = checkRequirement(st, p, card);
  if (st.fieldHas(p, "拒岭中") && st.category(card) === "spell") {
    const sub = st.sub(card);
    if (sub === "吟唱" || sub === "反制") {
      return { ok: false, hint: "【拒岭中】在场：不可发动吟唱类、反制类法术" };
    }
  }
  const ban = banStatus({ st, p, card, point, ctx, req });
  if (ban.blocked) {
    if (st.p[p].river.some((c2) => st.name(c2) === "百无禁忌")) {
      return { ok: true, hint: `${ban.why}｜可用【百无禁忌】共鸣无视` };
    }
    return { ok: false, hint: ban.why };
  }
  if (!req.ok && ban.waived === "none") return { ok: false, hint: req.why };
  const c = costOf(st, p, card);
  if (st.p[p].energy < c.cost) {
    return { ok: false, hint: `灵能不足（需 ${c.cost}，有 ${st.p[p].energy}）` };
  }
  if (!st.allowUnimplemented && EFFECTS[st.name(card)] === void 0 && ACTIVES[st.name(card)] === void 0) {
    return { ok: false, hint: "这张牌的效果尚未实现" };
  }
  if (PREVENTS[st.name(card)] != null && EFFECTS[st.name(card)] === void 0) {
    return { ok: false, hint: "只能在受到伤害时发动（免疫窗口）" };
  }
  if (PREVENTS[st.name(card)] != null && point === "damage") {
    return { ok: false, hint: "伤害方向走免疫窗口（伤害生效前询问）" };
  }
  return { ok: true, hint: `${POINT_CN[point]}可发动｜费用 ${c.cost}` };
}
/**
 * 本回合还能普通攻击几次（纯查询，界面提示与引擎结算共用这一份口径）。
 * 细风扶柳剑按融合来源判、狂暴 +1、临时加成 attackLimitBonus 都算在内。
 */
export function attackLimit(st: GameState, p: PlayerId) {
  const w = st.weaponOf(p);
  const base = w != null && st.fusionSources(w).includes("细风扶柳剑") ? 2 : 1;
  const rage = st.fieldHas(p, "狂暴") ? 1 : 0;
  return base + st.p[p].attackLimitBonus + rage;
}

/**
 * 此刻不能普通攻击的硬性原因（纯查询，界面与 `attack()` 共用一份口径）。
 *
 * 只覆盖「跟场面/状态有关、界面能看见」的三条：阶段、跳过出牌阶段（神净讨魔）、
 * 槐阴鬼。次数与灵能另由 `attackLimit` 与调用方判断 —— 那两条依赖更细的上下文。
 * 返回 null = 没有硬性阻断。
 */
export function attackBlockedReason(st: GameState, p: PlayerId): string | null {
  if (st.phase !== "play" || st.gameOver != null) return "不在出牌阶段";
  if (st.p[p].noPlayTurn === st.turn) return "本回合跳过出牌阶段，不能普通攻击";
  if (st.fieldHas(p, "槐阴鬼")) return "【槐阴鬼】在场上：持有者无法攻击";
  return null;
}

/** 此刻能否结束回合（纯查询）：出牌阶段、对局未结束、且轮到该玩家。 */
export function canEndTurn(st: GameState, p: PlayerId): boolean {
  return st.phase === "play" && st.gameOver == null && st.active === p;
}
/** 无条件型共鸣的纯状态查询；客户端掩码视图也可安全调用。 */
function freeResonanceCards(st: GameState, p: PlayerId): CardId[] {
  const out: CardId[] = [];
  for (const c of st.p[p].river) {
    if (st.cards[c].zone !== "river") continue;
    const def = RESONANCE[st.name(c)];
    if (!def?.free) continue;
    if (!resonanceTierOk(st, p, c)) continue;
    if (def.unavailable?.(st)) continue;
    if (def.when && !def.when(st, p, { actor: p })) continue;
    out.push(c);
  }
  return out;
}

/** 无条件型余烬的纯状态查询；不创建 Engine，也不安装结算回调。 */
function freeEmberCards(st: GameState, p: PlayerId): CardId[] {
  const out: CardId[] = [];
  for (const c of st.p[p].grave) {
    if (st.cards[c].zone !== "grave") continue;
    const def = EMBER[st.name(c)];
    if (!def && st.cards[c].grantedEmber) {
      out.push(c);
      continue;
    }
    if (!def?.free) continue;
    if (def.unavailable?.(st, p)) continue;
    if (def.when && !def.when(st, p, { actor: p, detail: { card: c } })) continue;
    out.push(c);
  }
  return out;
}

function attackTargets(st: GameState, p: PlayerId) {
  const opp = other(p);
  const targets: Target[] = [{ kind: "hero", player: opp }];
  const labels = [`P${opp} 英雄 (${st.p[opp].hp}HP)`];
  for (const id of st.p[opp].field) {
    if (st.sub(id) !== "宝具") continue;
    targets.push({ kind: "equip", card: id });
    labels.push(`【${st.name(id)}】宝具 耐久 ${Math.max(0, st.cards[id].dur)}`);
  }
  return { targets, labels };
}
function canAttackOutOfTurn(st: GameState, p: PlayerId) {
  if (st.phase !== "play" || st.gameOver != null) return false;
  const w = st.weaponOf(p);
  return w != null && st.name(w) === "青行灯" && st.cards[w].jushen;
}
function canRespond(st: GameState, p: PlayerId, card: CardId, last: ChainLink) {
  if (!canPlayReactive(st, p, card, last)) {
    return { ok: false, hint: timingOf(st.name(card)).why ?? "时机不对" };
  }
  const sp = responseSpeed(st, card, last);
  if (!canChain(sp, last.speed)) {
    return {
      ok: false,
      hint: sp === 0 ? "装备/状态/吟唱是速度 0，不能作为响应插入连锁" : `速度 ${sp} 无法连锁速度 ${last.speed}`
    };
  }
  const c = costOf(st, p, card);
  if (st.p[p].energy < c.cost) return { ok: false, hint: "灵能不足" };
  const cat = st.category(card);
  if (!canPlayTier(st.effectiveTier(card), st.p[p].tiers, cat) && !heroIgnoreTier(st, p, card)) {
    return { ok: false, hint: "等阶不足" };
  }
  const mode = st.name(card) === "万宝符" ? wanbaofuModeAsResponse(st, last) : void 0;
  const req = checkRequirement(st, p, card, { mode });
  if (!req.ok) return { ok: false, hint: req.why };
  if (!st.allowUnimplemented && EFFECTS[st.name(card)] === void 0 && ACTIVES[st.name(card)] === void 0) {
    return { ok: false, hint: "这张牌的效果尚未实现" };
  }
  if (PREVENTS[st.name(card)] != null) {
    return { ok: false, hint: "只能在受到伤害时发动（免疫窗口）" };
  }
  return { ok: true, hint: `速度 ${sp}｜费用 ${c.cost}` };
}
class Resonance {
  /** 挂在哪个引擎上（读 st / io 用） */
  eng: Engine;
  /** 已经"醒过来"但玩家还没点头的共鸣卡（{card, ctx}） */
  queue: { card: CardId; ctx: ResonCtx }[] = [];
  /** 正在结算共鸣 —— 此时所有新事件一律不再登记 */
  draining = false;
  /** 正在问玩家 / 正在入链结算的那张（UI 要点亮它，见 syncReady） */
  active: CardId | null = null;
  constructor(eng: Engine) {
    this.eng = eng;
    /**
     * 已经"醒过来"但玩家还没点头的共鸣卡。
     * 存 {card, ctx} 而不是 card：结算时要把触发事件交给 run()
     * （如【精心保养】需要知道刚装上场的是哪张）。
     */
    this.queue = [];
    /** 正在结算共鸣 —— 此时所有新事件一律不再登记，否则自己除外自己会无限递归 */
    this.draining = false;
    /** 正在问玩家 / 正在入链结算的那张（UI 要点亮它，见 syncReady） */
    this.active = null;
  }
  /**
   * 事件入口。
   *
   * wiki 7.4.5：结算过程中新触发的效果**不插入当前连锁**，
   * 所以这里只登记，不问玩家、不入链。真正的动作在 `flush()` 里。
   */
  emit(ev: ResonEvent, ctx: ResonCtx) {
    if (this.draining || this.eng.st.emitMuted) return;
    const st = this.eng.st;
    for (const p of [0, 1] as PlayerId[]) {
      for (const c of st.p[p].river) {
        if (st.cards[c].zone !== "river") continue;
        const def = RESONANCE[st.name(c)];
        if (!def || !def.on.includes(ev)) continue;
        if (def.when && !def.when(st, p, ctx)) continue;
        if (!this.queue.some((q) => q.card === c)) this.queue.push({ card: c, ctx });
      }
    }
    this.syncReady();
  }
  /** 已被唤醒、还没结算的共鸣卡（UI 读它点亮牌河） */
  get pending() {
    return this.queue.map((q) => q.card);
  }
  /**
   * 把"醒着的卡"同步到 `st.resonReady` 给 UI 点亮。
   *
   * 包含**正在被问 / 正在结算**的那张（`active`）—— 少了它，
   * 玩家看到共鸣条弹出、牌河里却没有一张亮着，会以为系统报错了卡名。
   */
  syncReady() {
    const st = this.eng.st;
    st.resonReady = [
      ...this.queue.map((q) => q.card),
      ...this.active != null && st.cards[this.active]?.zone === "river" ? [this.active] : []
    ];
  }
  /**
   * 等当前连锁彻底结束后调用：逐张问玩家，点头的入链结算。
   *
   * 走 `runChain + resolveChain` 是为了让**对手也能响应**这次共鸣
   * —— 共鸣是触发式效果，入连锁、速度 1（规则判定表 3.1）。
   */
  async flush() {
    const st = this.eng.st;
    if (st.gameOver != null) return;
    if (this.draining) return;
    this.emit("poll", { actor: st.active });
    this.draining = true;
    try {
      while (this.queue.length > 0 && st.gameOver == null) {
        const entry = this.queue.shift();
        if (entry == null) break;
        this.active = entry.card;
        this.syncReady();
        try {
          const self = entry.card;
          if (st.cards[self].zone !== "river") continue;
          const p = st.cards[self].owner;
          const def = RESONANCE[st.name(self)];
          if (!def) continue;
          if (!resonanceTierOk(st, p, self)) continue;
          const go = await this.eng.io.askResonance(p, {
            card: self,
            name: st.name(self),
            trigger: this.describe(self, def),
            prompt: def.prompt,
            owner: p
          });
          if (!go) continue;
          st.chain.push({
            id: st.nextLinkId++,
            caster: p,
            card: self,
            name: `共鸣\xB7${st.name(self)}`,
            speed: 1,
            negateTarget: null,
            target: null,
            negated: false,
            payload: { isResonance: true, resonSelf: self, resonDetail: entry.ctx.detail }
          });
          await this.eng.announceActivation(p, self);
          st.emitMuted = true;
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
  describe(_self: CardId, def: ResonDef) {
    return def.prompt;
  }
};
/**
 * 宣告时即需要单体伤害目标的牌。
 * 不包含：自伤/反弹、全体或双方伤害、清场后才产生伤害、延迟伤害、
 * 以及是否造成伤害需等结算才能确定的条件效果。
 */
const PRE_DECLARED_DAMAGE: ReadonlySet<string> = new Set([
  // 已迁移的卡（main.preDeclaredDamage）由 cards/hooks 汇总：
  // 星陨、轻雷落、浮光掠影、剔骨、馈赠、以守为攻、乌从欲、
  // 枯荣乙木神光、一瞬焚心·鹤冲天。
  '惊风刃', '损魂烧命', '风卷残云', '卸甲强袭', '烬火燎原',
  '狐火', '斛量灾', '飞星传恨', '出千',
  '饮民血', '折光逆剑',
  '焚心断念', '万法归流·恨江去', '香俱沉', '靖平敕', '炎龙纵',
  '痛觉残留', '潇湘八剑', '拨素弦', '烬彩鎏金',
  '代行世变·大灾星',
]);

export class Engine {
  /** 鲁班·开物②：本次法术临时吃到的武器攻击力加成（结算完撤掉） */
  pendingKaiwu: { p: PlayerId; bonus: number; weapon: string } | null = null;
  /** 余烬事件队列：被事件吵醒、还没问玩家的墓地卡（{card, ev, ctx}） */
  emberQueue: { card: CardId; ev: ResonEvent; ctx: ResonCtx }[] = [];
  /** 正在结算余烬 —— 期间不再登记新事件 */
  emberDraining = false;
  /** 正在问玩家 / 正在结算的那张（UI 要点亮它） */
  emberActive: CardId | null = null;
  /** 事件时点队列 */
  pointQueue: { point: TimingPoint; ctx: PointCtx }[] = [];
  /** 正在问时点 —— 期间新登记的事件排队，不递归 */
  pointsDraining = false;
  /** 时点窗口刚问过的（连锁项 id → 座位 → 手牌），去重用 */
  windowCovered: Map<number, Map<number, Set<CardId>>> = new Map();
  /** 引擎持有的对局状态 */
  st!: GameState;
  /** 玩家交互通道（提问 / 刷新视图） */
  io!: EngineIO;
  /** 共鸣系统 */
  resonance!: Resonance;
  constructor(seed: number, io: EngineIO, decks?: (DeckSpec | null)[] | null) {
    /**
     * 鲁班·开物②：本次法术临时吃到的武器攻击力加成。
     * 伤害结算完（`heroPlayed`）要撤掉 —— 否则会变成永久法术强度。
     */
    this.pendingKaiwu = null;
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
    this.emberQueue = [];
    /** 正在结算余烬 —— 期间不再登记新事件，否则自己除外自己会无限递归 */
    this.emberDraining = false;
    /** 正在问玩家 / 正在结算的那张（UI 要点亮它） */
    this.emberActive = null;
    // -------------------------------------------------------------- 事件时点
    /**
     * 事件时点队列。
     *
     * 事件是**同步**发出来的（`dealDamage` 里一句 `st.fire('damage')`），
     * 而"问玩家要不要发动"是异步的，所以事件时点只能记下来，等当前这段
     * 结算跑完再问 —— 这与 wiki 7.4.5「结算中触发的效果不插入当前连锁」
     * 是同一套道理（共鸣/余烬也是这么做的，见 `Resonance.emit`）。
     */
    this.pointQueue = [];
    /** 正在问时点 —— 期间新登记的事件排队，不递归 */
    this.pointsDraining = false;
    /**
     * 时点窗口刚问过的（连锁项 → 座位 → 手牌），和连锁响应去重用。
     *
     * 用户 2026-10-22：同一响应机会每人只问一遍。发动/攻击那一刻，时点窗口会把
     * 「时点牌 ∪ 连锁响应牌」一次递全；随后 `runChain` 对**同一条**连锁项不再递
     * 已经递过的手牌（牌河/墓地的响应型共鸣·余烬不走窗口，照常递）。
     * 按连锁项 id 记账，`finalizeLink` 结清时销账。
     */
    this.windowCovered = /* @__PURE__ */ new Map();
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
  static fromState(st: GameState, io: EngineIO) {
    const e = Object.create(Engine.prototype);
    e.st = st;
    e.boot(io);
    return e;
  }
  /** 装回调与共鸣系统。构造与恢复共用；不建立牌堆。 */
  boot(io: EngineIO) {
    this.io = io;
    const st = this.st;
    this.resonance = new Resonance(this);
    st.interceptDamage = (victim, amount, opts, attacker) => this.tryIntercept(victim, amount, opts, attacker);
    st.interceptEquipDamage = (owner, card, amount, opts, attacker) => this.tryInterceptEquip(owner, card, amount, opts, attacker);
    st.damageRedirect = (attacker, victim, amount, opts) => this.tryRedirectDamage(attacker, victim, amount, opts);
    st.fortuneDamageMod = (roller, mode, amount) => this.tryFortuneDamageMod(roller, mode, amount);
    st.afterHeroDamage = (victim, amount, kind, attacker) => heroDamaged(this, victim, amount, kind, attacker);
    st.onGainByOpp = (owner, card) => heroGainedCard(this.st, owner, card);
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
  emitResonance(ev: ResonEvent, ctx: ResonCtx) {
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
  freeResonance(p: PlayerId) {
    return freeResonanceCards(this.st, p);
  }
  /** 牌河里有哪些共鸣卡因为数据缺失而不可用，以及为什么（给 UI 悬停） */
  unavailableResonance(p: PlayerId) {
    const st = this.st;
    const out = [];
    for (const c of st.p[p].river) {
      if (st.cards[c].zone !== "river") continue;
      const def = RESONANCE[st.name(c)];
      if (!resonanceTierOk(st, p, c)) continue;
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
  async activateResonance(card: CardId) {
    const st = this.st;
    if (st.gameOver != null) return false;
    const p = st.cards[card].owner;
    const def = RESONANCE[st.name(card)];
    if (!def?.free) {
      st.say(`【${st.name(card)}】不是可主动发动的共鸣`);
      return false;
    }
    if (st.cards[card].zone !== "river") return false;
    if (!resonanceTierOk(st, p, card)) return false;
    if (st.active !== p || st.phase !== "play") {
      st.say(`共鸣只能在自己的出牌阶段发动`);
      return false;
    }
    if (def.when && !def.when(st, p, { actor: p })) {
      st.say(`【共鸣\xB7${st.name(card)}】当前条件不满足`);
      return false;
    }
    const yes = await this.io.askChoice(p, {
      title: `发动共鸣 \xB7 【${st.name(card)}】`,
      options: ["发动", "取消"],
      hints: [def.prompt, "保持不变，留在牌河里"],
      note: "此卡在牌河中。发动后此卡将被除外（永久离开本局）。"
    });
    if (yes !== 0) return false;
    st.chain.push({
      id: st.nextLinkId++,
      caster: p,
      card,
      name: `共鸣\xB7${st.name(card)}`,
      speed: 1,
      negateTarget: null,
      target: null,
      negated: false,
      payload: { isResonance: true, resonSelf: card }
    });
    await this.announceActivation(p, card);
    await this.runChainFor(p);
    await this.resolveChainFor();
    await this.flushPoints();
    return true;
  }
  /**
   * 无条件型余烬：此刻墓地里**可以被玩家主动点**的卡。
   *
   * 与 `st.emberReady`（条件型被事件吵醒）分工同共鸣：
   * 两批都让墓地亮起，但只有本函数返回的能点。
   */
  freeEmber(p: PlayerId) {
    return freeEmberCards(this.st, p);
  }
  /** 墓地亮起但效果还没实现的卡（给 UI 挂 ⚠，点下去明说） */
  unimplementedEmber(p: PlayerId) {
    const st = this.st;
    const out = [];
    for (const c of st.p[p].grave) {
      if (st.cards[c].zone !== "grave") continue;
      const def = EMBER[st.name(c)];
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
  emitEmber(ev: ResonEvent, ctx: ResonCtx) {
    if (this.emberDraining) return;
    if (this.st.emitMuted) return;
    const st = this.st;
    for (const p of [0, 1] as PlayerId[]) {
      for (const c of st.p[p].grave) {
        if (st.cards[c].zone !== "grave") continue;
        const def = EMBER[st.name(c)];
        if (!def || def.free) continue;
        if (!def.on.includes(ev)) continue;
        if (def.when && !def.when(st, p, ctx)) continue;
        if (!this.emberQueue.some((q) => q.card === c))
          this.emberQueue.push({ card: c, ev, ctx });
      }
    }
    this.syncEmberReady();
  }
  /** 把"醒着的余烬"同步到 `st.emberReady` 给 UI 点亮墓地 */
  syncEmberReady() {
    const st = this.st;
    st.emberReady = [
      ...this.emberQueue.map((q) => q.card),
      ...this.emberActive != null && st.cards[this.emberActive]?.zone === "grave" ? [this.emberActive] : []
    ];
  }
  /**
   * 等当前连锁彻底结束后调用：逐张问玩家，点头的入链结算。
   *
   * 走 `runChain + resolveChain` 是为了让**对手也能响应**这次余烬
   * —— 余烬入连锁、速度 1（规则判定表 3.1）。
   */
  async flushEmber() {
    const st = this.st;
    if (this.emberDraining) return;
    this.emitEmber("poll", { actor: st.active });
    this.emberDraining = true;
    try {
      while (this.emberQueue.length > 0) {
        const entry = this.emberQueue.shift();
        if (entry == null) break;
        if (st.gameOver != null && entry.ev !== "fatal") continue;
        const self = entry.card;
        if (st.cards[self].zone !== "grave") continue;
        const p = st.cards[self].owner;
        const def = EMBER[st.name(self)];
        if (!def) continue;
        this.emberActive = self;
        this.syncEmberReady();
        try {
          const go = await this.io.askResonance(p, {
            card: self,
            name: `余烬\xB7${st.name(self)}`,
            trigger: def.prompt,
            prompt: def.prompt,
            owner: p,
            kind: "ember"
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
    await this.flushPoints();
    this.announceGameOver();
  }
  /**
   * 终局播报。只播一次。
   *
   * 有余烬救命牌还没问（fatal 队列非空）时不播 —— 播早了，
   * 玩家会看到"对局结束"紧接着"致命伤害被替代，对局继续"。
   */
  announceGameOver() {
    const st = this.st;
    if (st.gameOver == null || st.gameOverAnnounced) return;
    if (this.emberQueue.some((q) => q.ev === "fatal")) return;
    st.gameOverAnnounced = true;
    st.say(`
=== 对局结束：P${st.gameOver} 获胜 ===`);
  }
  /**
   * 玩家点了墓地里那张余烬卡：确认后入链结算。
   *
   * wiki 8.2.3：余烬是主动发动的能力，"墓地亮了"由控制者自行决定。
   * 确认弹窗不能省 —— 代价几乎都是"此卡除外"，误点一次永久损失。
   */
  async activateEmber(card: CardId) {
    const st = this.st;
    if (st.gameOver != null) return false;
    const p = st.cards[card].owner;
    const def = EMBER[st.name(card)];
    if (!def) {
      if (st.cards[card].grantedEmber) {
        if (st.cards[card].zone !== "grave") return false;
        if (st.active !== p || st.phase !== "play") {
          st.say("余烬只能在自己的出牌阶段发动");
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
    if (st.cards[card].zone !== "grave") return false;
    if (!def.free) {
      st.say(`【余烬\xB7${st.name(card)}】是条件型余烬，只能在条件成立时发动`);
      return false;
    }
    if (st.active !== p || st.phase !== "play") {
      st.say(`余烬只能在自己的出牌阶段发动`);
      return false;
    }
    if (def.unavailable?.(st, p)) {
      st.say(`【余烬\xB7${st.name(card)}】${def.unavailable(st, p)}`);
      return false;
    }
    if (def.when && !def.when(st, p, { actor: p, detail: { card } })) {
      st.say(`【余烬\xB7${st.name(card)}】当前条件不满足`);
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
  async doEmber(card: CardId, ctx: ResonCtx) {
    const st = this.st;
    const p = st.cards[card].owner;
    const def = EMBER[st.name(card)];
    if (!def || st.cards[card].zone !== "grave") return false;
    const confirm = await this.io.askChoice(p, {
      title: `发动余烬 \xB7 【${st.name(card)}】`,
      options: ["发动", "取消"],
      hints: [def.prompt, "保持不变，留在墓地里"],
      note: def.cost ? `此卡在墓地中。代价：${def.cost}。` : "此卡在墓地中。"
    });
    if (confirm !== 0) return false;
    if (def.implemented === false) {
      st.say(`⚠【余烬\xB7${st.name(card)}】的效果尚未实现`);
      return false;
    }
    st.chain.push({
      id: st.nextLinkId++,
      caster: p,
      card,
      name: `余烬\xB7${st.name(card)}`,
      speed: 1,
      negateTarget: null,
      target: null,
      negated: false,
      payload: { isEmber: true, emberSelf: card, emberDetail: ctx.detail, emberActor: ctx.actor }
    });
    await this.announceActivation(p, card);
    st.emitMuted = true;
    await this.runChainFor(p);
    await this.resolveChainFor();
    st.emitMuted = false;
    await this.flushPoints();
    return true;
  }
  // -------------------------------------------------------------- 初始化
  setup(custom: (DeckSpec | null)[] | null) {
    const st = this.st;
    const DECK: [string, number][] = [
      ["星陨", 5],
      ["神风", 2],
      ["无效无效", 1],
      ["星尘祈愿", 2],
      ["破魔封禁", 1],
      ["百辟刀", 1],
      ["饮血剑", 2],
      ["生生流转", 2],
      ["巫毒娃娃", 1],
      ["惊风刃", 3],
      ["细风扶柳剑", 1],
      ["天佑", 2],
      ["损魂烧命", 2],
      ["反复", 1],
      ["长考", 2],
      ["安如山", 2],
      ["空城计", 1],
      ["万宝符", 1],
      ["偷梁换柱", 1],
      ["净化", 2],
      ["卸力", 1],
      ["造器鬼斧", 2],
      ["流风回雪", 1],
      // 共鸣批（第二十一轮实现）
      ["潜能爆发", 1],
      ["损魂烧命", 1],
      ["焚心断念", 1],
      ["靖平敕", 1],
      ["收之桑榆", 1],
      ["武装解除", 1],
      ["天人五衰", 1],
      ["瞳瞳鬼眸", 1],
      ["占星宝珠", 1],
      ["定风珠", 1],
      ["君韬危", 1],
      ["精心保养", 1],
      ["百辟刀", 1],
      ["同花顺", 0],
      // 场上交互批（第十七轮实现）
      ["风卷残云", 1],
      ["同花顺", 1],
      ["卸甲强袭", 2],
      ["燕筑垒", 1],
      ["潇湘水云", 1],
      ["饮鸩", 1]
    ];
    const RIVER = ["损魂烧命", "潜能爆发", "瞳瞳鬼眸"];
    const FULL_POOL = true;
    for (const p of [0, 1] as PlayerId[]) {
      const spec = custom?.[p] ?? null;
      st.assignHero(p, spec?.hero);
      if (spec) {
        const names = specToNames(spec);
        for (const name of names.deck) {
          const id = st.makeCard(name, p);
          st.place(id, "deck", p);
        }
        st.rng.shuffle(st.p[p].deck);
        for (const name of names.river) {
          const id = st.makeCard(name, p);
          st.place(id, "river", p);
        }
      } else {
        if (FULL_POOL) {
          for (const def of CARDS) {
            const id = st.makeCard(def.name, p);
            st.place(id, "deck", p);
          }
        } else {
          for (const [name, n] of DECK) {
            for (let i = 0; i < n; i++) {
              const id = st.makeCard(name, p);
              st.place(id, "deck", p);
            }
          }
        }
        for (const name of RIVER) {
          const id = st.makeCard(name, p);
          st.place(id, "river", p);
        }
        st.rng.shuffle(st.p[p].deck);
        st.rng.shuffle(st.p[p].river);
      }
      heroSetup(this, p);
      st.draw(p, 4);
      if (st.p[p].deck.some((c) => st.name(c) === "没有你的未来\xB7不是我要的未来")) {
        st.futureMark = st.p[p].deck[st.p[p].deck.length - 1];
        st.say("【没有你的未来】牌底 1 张牌被添加「未来的你」标记");
      }
      const mz = st.p[p].deck.find((c) => st.name(c) === "魔种");
      if (mz != null) {
        st.place(mz, "deck", other(p));
        st.rng.shuffle(st.p[other(p)].deck);
        st.say(`【魔种】洗入了 P${other(p)} 的牌堆`);
      }
      if (st.p[p].river.some((c) => st.name(c) === "天命之子")) {
        st.draw(p, 1);
        st.say(`【天命之子】游戏开始时额外获得 1 张起始手牌`);
      }
      const chs = st.p[p].river.filter((c) => st.name(c) === "慈航屠刀");
      for (const ch of chs) {
        const inDeck = (pred: (c: CardId) => boolean) => [...st.p[p].deck, ...st.p[p].river].some(pred);
        const hasWeapon = inDeck((c: CardId) => st.category(c) === "equip" && st.sub(c) === "武器");
        const hasTreasure = inDeck((c: CardId) => st.category(c) === "equip" && st.sub(c) === "宝具");
        if (!hasWeapon) {
          st.p[p].baseAtk += 1;
          st.say(`【慈航屠刀】套牌内没有武器，攻击力永久 +1 → ${st.p[p].baseAtk}`);
        }
        if (!hasTreasure) {
          st.place(ch, "hand", p);
          st.say(`【慈航屠刀】套牌内没有宝具，此牌加入手卡`);
        }
      }
    }
    if (st.p[0].river.some((c) => st.name(c) === "波动命运") || st.p[1].river.some((c) => st.name(c) === "波动命运")) {
      const n = Math.min(5, st.p[0].deck.length, st.p[1].deck.length);
      for (let i = 0; i < n; i++) {
        const a = st.p[0].deck[i];
        const b = st.p[1].deck[i];
        st.p[0].deck[i] = b;
        st.p[1].deck[i] = a;
        const swaps: [CardId, PlayerId][] = [
          [a, 1],
          [b, 0]
        ];
        for (const [card, to] of swaps) {
          st.cards[card].owner = to;
          st.cards[card].controller = to;
          st.cards[card].zoneOwner = to;
        }
      }
      st.say(`【波动命运】游戏开始时，双方互换牌顶 ${n} 张牌`);
    }
    st.say("=== 对局开始 ===");
    st.say(
      `P0 ${st.p[0].hp}HP / P1 ${st.p[1].hp}HP｜初始等阶 ${tierLabel(st.p[0].tiers)}（先手第一回合不能造成伤害）`
    );
    this.io.refresh();
  }
  /** 【百彩青髓·五仙蛊】"无法升阶"在场上就全局生效 */
  wuxianGuOn() {
    const st = this.st;
    return st.fieldHas(0, "百彩青髓\xB7五仙蛊") || st.fieldHas(1, "百彩青髓\xB7五仙蛊");
  }
  // -------------------------------------------------------------- 回合
  async beginTurn(): Promise<void> {
    const st = this.st;
    if (st.gameOver != null) return;
    st.turn += 1;
    st.active = st.turn % 2 === 1 ? 0 : 1;
    const p = st.active;
    st.turnsStarted[p] += 1;
    st.phase = "turnStart";
    st.priority = p;
    if (st.p[p].skipPlayTurn) {
      st.p[p].skipPlayTurn = false;
      st.p[p].noPlayTurn = st.turn;
      st.say(`P${p} 跳过本次出牌阶段（不能主动出牌）`);
    }
    if (st.p[p].skipNextTurn) {
      st.p[p].skipNextTurn = false;
      st.say(`
─── 第 ${st.turn} 回合 \xB7 P${p} ───`);
      st.say(`P${p} 因【蓄谋】跳过本回合（不抽牌 / 不回灵能 / 不弃牌）`);
      this.io.refresh();
      return this.beginTurn();
    }
    st.say(`
─── 第 ${st.turn} 回合 \xB7 P${p} ───`);
    if (st.turn === 1) {
      for (const q2 of [0, 1] as PlayerId[]) {
        const dp = st.p[q2].river.find((c) => st.name(c) === "底牌" && st.cards[c].counter === 0);
        if (dp == null) continue;
        const yes = await this.io.askChoice(q2, {
          title: "【底牌】游戏开始时：展示此卡并置于牌组底部，此卡等阶 -1？",
          options: ["不发动", "展示并置于牌组底部（等阶 -1）"]
        });
        if (yes === 1) {
          st.say(`【底牌】P${q2} 展示了【底牌】，将其置于牌组底部，等阶 -1`);
          st.place(dp, "deck", q2);
          st.cards[dp].tierMod -= 1;
          st.cards[dp].counter = 2;
        } else {
          st.cards[dp].counter = 1;
        }
      }
    }
    this.emitResonance("turnStart", { actor: p, detail: { n: st.turn } });
    if (st.p[p].nextTurnTierBoost > 0) {
      st.p[p].tierBoost += st.p[p].nextTurnTierBoost;
      st.p[p].nextTurnTierBoost = 0;
      st.say(`临时等阶 +${st.p[p].tierBoost}（月华流照）`);
    }
    st.refillEnergy(p);
    await heroTurnStart(this, p);
    if (st.p[p].nextTurnEnergyGain > 0) {
      st.gainEnergy(p, st.p[p].nextTurnEnergyGain);
      st.p[p].nextTurnEnergyGain = 0;
      st.say(`下回合获得的灵能到账 → ${st.p[p].energy}/${st.effectiveEnergyMax(p)}`);
    }
    if (st.p[p].nextTurnDraw > 0) {
      st.draw(p, st.p[p].nextTurnDraw);
      st.p[p].nextTurnDraw = 0;
    }
    await ongoingTurnStart(st, this.io);
    st.p[p].attacksUsed = 0;
    st.p[p].attackLimitBonus = 0;
    st.p[p].lastwordUsedThisTurn = false;
    st.p[p].instantUsedThisTurn = false;
    st.playedThisTurnBy = [[], []];
    st.gravedThisTurn = 0;
    for (const q2 of [0, 1] as PlayerId[]) {
      for (const c of st.p[q2].field) {
        if (st.cards[c].mutedTurns > 0) st.cards[c].mutedTurns -= 1;
      }
    }
    // dmgTakenLast 已在该玩家自己的回合结束时按 turnDmgTaken 冻结。
    st.p[p].stats.dmgTaken = 0;
    // “本回合自己受到伤害”按当前回合分段，而不是按受害者自己的回合分段。
    st.turnDmgTaken = [0, 0];
    st.p[p].stats.draws = 0;
    st.p[p].stats.lost = 0;
    st.p[p].stats.lostBy = newLostBy();
    for (const w of [0, 1] as PlayerId[]) {
      st.p[w].discardedLast = st.p[w].stats.discarded;
      st.p[w].stats.discarded = [];
    }
    st.p[p].stats.dmgDealt = 0;
    st.p[p].stats.spells = 0;
    st.scryCountThisTurn = [0, 0];
    for (const q2 of [0, 1] as PlayerId[]) {
      // 装备在场上时也要清零；只扫墓地会让跨回合计数错误累计。
      for (const c of [...st.p[q2].field, ...st.p[q2].grave]) {
        if (st.name(c) === "生死簿" && st.cards[c].counter > 0) {
          st.cards[c].counter = 0;
          st.say(`【生死簿】新回合开始，连续触发计数清零`);
        }
      }
    }
    st.say(`灵能回满 → ${st.p[p].energy}/${st.effectiveEnergyMax(p)}`);
    const due = st.delayedToHand.filter((e) => e.p === p && e.atTurn <= st.turn);
    if (due.length > 0) {
      st.delayedToHand = st.delayedToHand.filter((e) => !due.includes(e));
      for (const e of due) {
        st.place(e.card, "hand", e.p);
        st.say(`【${st.name(e.card)}】按【寒香扇】余烬的效果加入手牌`);
      }
    }
    const dueFx = st.delayed.filter(
      (d) => d.atTurn <= st.turn && d.kind === "win"
    );
    if (dueFx.length > 0) {
      st.delayed = st.delayed.filter((d) => !dueFx.includes(d));
      for (const d of dueFx) {
        if (d.kind !== "win") continue;
        st.gameOver = d.p;
        st.say(`=== P${d.p} 因【我视我图\xB7天下覆】获得游戏胜利 ===`);
      }
    }
    this.io.refresh();
    await this.phasePoint("turnStart");
    st.phase = "draw";
    await this.phasePoint("drawStart");
    if (st.fieldHas(p, "兵粮寸断")) {
      st.say("【兵粮寸断】跳过抽牌阶段");
    } else if (st.p[p].skipDrawTurn === st.turn) {
      st.say("【预支未来】跳过抽牌阶段");
    } else if (st.fieldHas(0, "交换人生") || st.fieldHas(1, "交换人生")) {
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
        heroDrawBonus(st, p) > 0 ? `抽 ${n} 张（基础 2 + 技能 ${heroDrawBonus(st, p)}）` : "抽 2 张"
      );
    }
    await heroAfterDraw(this, p);
    const moonW = st.weaponOf(p);
    if (moonW != null && st.name(moonW) === "月下美人" && st.cards[moonW].moonPhase === 1) {
      if (st.p[p].hand.length <= 4) {
        st.draw(p, 2);
        st.say("【月下美人\xB7弦月】手牌 ≤4，额外抽 2 张");
      } else {
        const hand = [...st.p[p].hand];
        const picked = await this.io.askPick(p, {
          title: "【月下美人\xB7弦月】手牌 >4：弃置一张牌",
          cards: hand,
          labels: hand.map((c2) => st.name(c2)),
          min: 1,
          max: 1,
          optional: false
        });
        const c = picked[0] ?? hand[0];
        st.toGrave(c);
        st.say(`【月下美人\xB7弦月】弃置【${st.name(c)}】`);
      }
    }
    const t = st.p[p].tiers;
    const opts = [];
    const hints = [];
    for (const c of CATEGORIES) {
      const next = this.wuxianGuOn() ? null : upgradeTier(t, c);
      const label = c === "spell" ? "法术" : c === "equip" ? "装备" : "状态";
      if (next) {
        opts.push(`升阶：${label} ${t[c]} → ${t[c] + 1}`);
        hints.push(`升完变成 ${tierLabel(next)}`);
      }
    }
    if (st.p[p].river.length > 0) {
      opts.push(`从牌河取 1 张（剩 ${st.p[p].river.length}）`);
      hints.push(`牌河顶：${st.p[p].river.map((c) => st.name(c)).join("、")}`);
    }
    if (opts.length > 0) {
      const pick = await this.io.askChoice(p, {
        // 用户 2026-10-22：标题只留"抽牌后"，等阶状态由界面用徽章展示
        title: "抽牌后 \xB7 升阶或取牌",
        options: opts,
        hints
      });
      const idx = Math.max(0, Math.min(opts.length - 1, pick));
      if (opts[idx].startsWith("升阶")) {
        const cats = CATEGORIES.filter((c2) => upgradeTier(t, c2) != null);
        const c = cats[Math.min(idx, cats.length - 1)];
        const next = upgradeTier(t, c);
        if (next) {
          st.p[p].tiers = next;
          st.say(`升阶 → ${tierLabel(next)}`);
          if (heroExtraUpgrade(st, p)) {
            const t2 = st.p[p].tiers;
            const cats2 = CATEGORIES.filter(
              (c2) => upgradeTier(t2, c2) != null
            );
            if (cats2.length > 0) {
              const pick2 = await this.io.askChoice(p, {
                title: "【巧慧】额外升一阶",
                options: cats2.map((c22) => `${c22 === "spell" ? "法术" : c22 === "equip" ? "装备" : "状态"} ${t2[c22]} → ${t2[c22] + 1}`)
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
        const c = st.p[p].river.shift();
        if (c != null) {
          st.place(c, "hand", p);
          st.say(`从牌河取【${st.name(c)}】`);
        }
      }
    }
    await this.phasePoint("drawEnd");
    st.phase = "play";
    await this.phasePoint("playStart");
    await heroPlayStart(this, p);
    const q = other(p);
    if (st.fieldHas(q, "霞羽客") && st.p[q].discardedLast.length > 0) {
      const pool = st.p[q].discardedLast.filter((c) => st.cards[c].zone === "grave");
      if (pool.length > 0) {
        const picked = await this.io.askPick(q, {
          title: "【霞羽客】可从上回合自己弃置的牌中选一张，本回合不消耗灵能发动",
          cards: pool,
          labels: pool.map((c2) => st.name(c2)),
          min: 1,
          max: 1,
          optional: true
        });
        const c = picked[0];
        if (c != null) {
          st.place(c, "hand", q);
          st.cards[c].xiayuFreeTurn = st.turn;
          st.say(`【霞羽客】【${st.name(c)}】加入手牌：P${q} 本回合（对方回合）可不消耗灵能发动它`);
        }
      }
    }
    this.emitResonance("poll", { actor: p });
    this.io.refresh();
    await this.resonance.flush();
    await this.flushEmber();
    await this.flushPoints();
  }
  async endTurn() {
    const st = this.st;
    const p = st.active;
    await this.phasePoint("playEnd");
    st.phase = "discard";
    await this.phasePoint("discardStart");
    if (st.p[p].skipDiscardTurn === st.turn) {
      st.say(`【藏纳宫】余烬生效，跳过弃牌阶段`);
    } else if (heroSkipDiscard(st, p)) {
      st.say("【控局】本回合跳过弃牌阶段");
    } else if (st.p[p].attacksUsed === 0 && st.fieldHas(p, "藏纳宫")) {
      st.say("【藏纳宫】本回合没有攻击，跳过弃牌阶段");
    } else {
      const penalty = st.fieldCount(p, "兵粮寸断");
      const shu = st.p[p].handLimitPenaltyTurn === st.turn ? st.p[p].handLimitPenalty : 0;
      const dushan = st.fieldHas(p, "督山点灵令") ? 2 : 0;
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
          labels: hand.map((c2) => st.name(c2)),
          min: 1,
          max: 1,
          optional: false
        });
        const c = picked[0] ?? hand[0];
        st.toGrave(c);
        st.say(`弃置【${st.name(c)}】`);
      }
    }
    await this.phasePoint("discardEnd");
    st.phase = "end";
    await this.phasePoint("endStart");
    await heroEndTurn(this, p);
    await ongoingTurnEnd(st, this.io);
    if (st.sneakReturn.length > 0) {
      for (const e of st.sneakReturn) {
        if (st.cards[e.card].zone !== "hand") continue;
        if (e.from === "river") {
          st.place(e.card, "river", e.owner, { index: 0 });
          st.say(`【随风潜夜】【${st.name(e.card)}】返回 P${e.owner} 的牌河`);
        } else {
          st.place(e.card, "deck", e.owner, { top: true });
          st.say(`【随风潜夜】【${st.name(e.card)}】返回 P${e.owner} 的牌堆顶`);
        }
      }
      st.sneakReturn = [];
    }
    for (const q of [0, 1] as PlayerId[]) {
      if (st.gameOver != null) break;
      const mz = st.p[q].hand.find((c) => st.name(c) === "魔种");
      if (mz == null) continue;
      const playable = st.p[q].energy >= costOf(st, q, mz).cost && canPlayTier(st.effectiveTier(mz), st.p[q].tiers, st.category(mz));
      if (playable) {
        st.say("【魔种】回合结束仍握在手中 → 受到 8 点伤害");
        await dealDamage(st, this.io, null, { kind: "hero", player: q }, 8, { kind: "status" });
      }
    }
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
    for (const c of [...st.p[p].field]) {
      const cat = st.category(c);
      if (cat !== "status") continue;
      st.cards[c].dur -= 1;
      if (st.cards[c].dur <= 0) {
        st.say(`【${st.name(c)}】持续回合归零，送入墓地`);
        st.toGrave(c, false, false, "expire");
      }
    }
    const dueFx = st.delayed.filter((d) => {
      if (d.atTurn > st.turn) return false;
      if (d.kind === "heal") return st.active === d.p;
      return true;
    });
    if (dueFx.length > 0) {
      st.delayed = st.delayed.filter((d) => !dueFx.includes(d));
      for (const d of dueFx) {
        if (d.kind === "heal") {
          healPlayer(st, d.p, d.amount);
          st.say(`延迟效果：P${d.p} 回合结束恢复 ${d.amount} 点生命`);
        } else if (d.kind === "toRiver") {
          if (st.cards[d.card].zone === "hand") {
            st.place(d.card, "river", st.cards[d.card].owner);
            st.say(`【${st.name(d.card)}】回合结束返回牌河`);
          }
        } else if (d.kind === "shuffleHand") {
          const available = d.cards.filter((c) => st.cards[c].zone === "banished");
          st.rng.shuffle(available);
          const total = available.length;
          // 旧存档无 counts 时按双方各半兼容；新记录使用本次各方被选数量。
          const counts = d.counts ?? [Math.floor(total / 2), total - Math.floor(total / 2)];
          let cursor = 0;
          for (const q of [0, 1] as PlayerId[]) {
            const n = Math.max(0, Math.min(counts[q], total - cursor));
            for (const c of available.slice(cursor, cursor + n)) {
              st.place(c, "hand", q);
              st.say(`【袖里乾坤】混洗后返回 P${q} 手中（拥有者仍为 P${st.cards[c].owner}）`);
            }
            cursor += n;
          }
          // 数量字段异常时不能让剩余牌凭空留在除外区。
          for (const c of available.slice(cursor)) {
            st.place(c, "hand", st.cards[c].owner);
          }
        } else if (d.kind === "potReturn") {
          const held = [...st.cards[d.card].linked];
          st.cards[d.card].linked = [];
          for (const c of held) {
            if (st.cards[c].zone !== "banished") continue;
            st.place(c, "hand", st.cards[c].owner);
          }
          if (held.length > 0) st.say(`【上相壶】收纳到期，${held.length} 张牌回到对方手中`);
        }
      }
    }
    await this.phasePoint("endEnd");
    st.p[p].leftoverEnergy = st.p[p].energy;
    st.p[p].energy = 0;
    if (st.fieldHas(p, "婆娑酒杯")) {
      st.refillEnergy(p);
      st.say(`【婆娑酒杯】回合结束恢复所有灵能 → ${st.p[p].energy}/${st.effectiveEnergyMax(p)}`);
    }
    heroPostEnergy(this, p);
    const vulnForever = ([0, 1] as PlayerId[]).some(
      (q) => st.fieldHas(q, "南疆毒囊")
    );
    if (vulnForever) {
      if (st.p[p].vuln > 0) st.say(`【南疆毒囊】易伤永久，P${p} 的 ${st.p[p].vuln} 点保留`);
    } else if (st.vulnKeepTurn === st.turn) {
      if (st.p[p].vuln > 0) st.say(`【南疆毒囊\xB7共鸣】易伤层数本回合不移除，P${p} 的 ${st.p[p].vuln} 点保留`);
    } else if (st.p[p].vuln > 0) {
      st.say(`P${p} 的易伤 ${st.p[p].vuln} 未触发，回合结束清空`);
      st.p[p].vuln = 0;
    }
    for (const side of [0, 1] as PlayerId[]) {
      if (st.p[side].dmgBoostTurn === st.turn) {
        st.p[side].dmgBoostTurn = -1;
      }
    }
    for (const side of [0, 1] as PlayerId[]) {
      st.hpLowStreak[side] = st.p[side].hp <= 15 ? st.hpLowStreak[side] + 1 : 0;
    }
    if (st.p[p].tierBoost > 0) {
      st.p[p].tierBoost = 0;
      recomputeAuras(st);
    }
    if (st.p[p].careTurn === st.turn) {
      st.p[p].careTurn = -1;
      if (st.p[p].attacksUsed === 0) {
        st.p[p].baseAtk += 2;
        st.say(`【精心保养】本回合没有攻击，攻击力 +2 → ${st.p[p].baseAtk}`);
      } else {
        st.say("【精心保养】本回合攻击过，不再提升攻击力");
      }
    }
    recomputeAuras(st);
    st.say(`P${p} 回合结束`);
    this.emitResonance("turnEnd", { actor: p });
    this.emitResonance("poll", { actor: p });
    this.io.refresh();
    await this.resonance.flush();
    await this.flushEmber();
    await this.flushPoints();
    // 按全局回合冻结“上个回合”的受伤量，供痛觉残留 reads；
    // 不能等到受害者自己的下一次 beginTurn，否则施法者会晚一个完整回合读到。
    st.p[p].stats.dmgTakenLast = st.turnDmgTaken[p] ?? 0;
    // 我视我图·天下覆：当前自己的回合结束即计数；第 5 次立刻获胜。
    if (st.gameOver == null && st.worldEndCount[p] >= 0) {
      st.worldEndCount[p] += 1;
      const n = st.worldEndCount[p];
      if (n >= 5) {
        st.worldEndCount[p] = 5;
        st.gameOver = p;
        st.say(`=== P${p} 的第 5 次自己的回合结束：【我视我图·天下覆】获得游戏胜利 ===`);
        this.announceGameOver();
      } else {
        st.say(`【我视我图·天下覆】P${p} 的回合结束计数 ${n}/5`);
      }
      this.io.refresh();
    }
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
  async playCard(card: CardId, opts: PlayOpts | null = null) {
    const st = this.st;
    const p = opts?.actor ?? (st.cards[card].xiayuFreeTurn === st.turn ? st.cards[card].zoneOwner : st.active);
    let guanshanAttack = false;
    const check = opts?.window ? canPlayAtPoint(st, p, card, opts.window, opts.pointCtx) : canPlay(st, p, card);
    if (!check.ok) {
      const why = "why" in check ? check.why : check.hint;
      st.say(`无法打出【${st.name(card)}】：${why}`);
      this.io.refresh();
      return false;
    }
    const ban = banStatus({ st, p, card, point: opts?.window, ctx: opts?.pointCtx });
    if (ban.blocked) {
      const bwz = st.p[p].river.find((c: CardId) => st.name(c) === "百无禁忌");
      if (bwz == null) {
        st.say(`无法打出【${st.name(card)}】：${ban.why}`);
        this.io.refresh();
        return false;
      }
      const yes = await this.io.askChoice(p, {
        title: `【${st.name(card)}】被禁制（${ban.why}）：除外牌河的【百无禁忌】无视其禁制？`,
        options: ["除外百无禁忌并打出", "放弃"]
      });
      if (yes !== 0) {
        st.say(`放弃【百无禁忌】共鸣，【${st.name(card)}】未能打出`);
        return false;
      }
      st.toBanished(bwz);
      st.say(`【共鸣\xB7百无禁忌】除外自身，无视【${st.name(card)}】的禁制`);
    }
    let jushen = opts?.jushen === true && st.hasKw(card, "聚神");
    if (!jushen && st.hasKw(card, "聚神")) {
      const base2 = costOf(st, p, card, false).cost;
      if (st.p[p].energy >= base2 + 1) {
        const answer = await this.io.askChoice(p, {
          title: `聚神：额外消耗 1 点灵能，发动【${st.name(card)}】的聚神效果？`,
          options: ["消耗 1 点灵能发动聚神", "不发动聚神"]
        });
        jushen = answer === 0;
      }
    }
    const danjin = await heroDanjinAsk(this, p, card, costOf(st, p, card, jushen).cost);
    const base = costOf(st, p, card, jushen);
    const cost = danjin ? { cost: base.cost + 1, reason: base.reason ? `${base.reason}＋殚精 1` : "殚精：额外 1 点" } : base;
    if (st.p[p].energy < cost.cost) {
      st.say(`灵能不足`);
      return false;
    }
    st.p[p].energy -= cost.cost;
    st.cards[card].xiayuFreeTurn = -1;
    if (st.category(card) === "equip") st.p[p].equipFreeTurn = st.turn;
    if (heroIgnoreTier(st, p, card)) markTierFreeUsed(st, p, card);
    await heroPrePlay(this, p, card);
    if (opts?.window != null) {
      st.lastPointCtx = { point: opts.window, ctx: opts.pointCtx ?? { actor: p } };
    }
    if (st.fieldHas(other(p), "脱煞胎")) {
      st.grantVuln(p, 2, '脱煞胎');
    }
    if (cost.cost === 0) {
      if (st.hasKw(card, "瞬发")) st.p[p].instantUsedThisTurn = true;
      if (st.hasKw(card, "压轴")) st.p[p].lastwordUsedThisTurn = true;
    }
    const name = st.name(card);
    const cat = st.category(card);
    /*
     * 连击的唯一权威记录是 playedThisTurnBy[p]（按出牌者分桶）。这里在压栈前
     * 取快照并冻结进 link.payload.combo：连锁里可能还有后续出牌，结算时再读
     * 状态会读到别人的/更晚的牌。全局 comboBefore* 快照已删除。
     */
    const combo = st.playedThisTurnBy[p].length > 0;
    const speed = speedOf(st, card, p);
    st.playedThisTurnBy[p].push(name);
    // R-46：最近三次打出的牌包含双方与回合外响应，保存实例等阶快照。
    st.recentPlayed.push({ card, name, caster: p, turn: st.turn, tier: st.effectiveTier(card) });
    if (st.recentPlayed.length > 12) st.recentPlayed.splice(0, st.recentPlayed.length - 12);
    if (cat === "spell") st.lastSpellBy[p] = { name, turn: st.turn };
    if (cat === "spell") st.p[p].stats.spells += 1;
    if (st.hasKw(card, "禁制")) {
      st.forbiddenTriggered += 1;
      if (st.p[p].forbidPayback) {
        st.say("【百无禁忌】使用了禁制牌，对对方造成 3 点伤害");
        await dealDamage(st, this.io, p, { kind: "hero", player: other(p) }, 3, {
          kind: "spell",
          source: card
        });
      }
    }
    if (cat === "spell") {
      const aura = [...st.p[0].field, ...st.p[1].field].find(
        (c) => st.name(c) === "交相辉映" && st.cards[c].counter > 0
      );
      if (aura != null) {
        st.restoreEnergy(other(p), 1);
        st.say(`【交相辉映】聚神：P${other(p)} 恢复 1 点灵能 → ${st.p[other(p)].energy}`);
      }
    }
    if (cat === "spell" && st.p[p].stats.spells % 2 === 0 && st.fieldHas(p, "狂潮")) {
      st.p[p].spellPower += 1;
      st.say(`【狂潮】已使用 ${st.p[p].stats.spells} 张法术 → 法术强度 +1（现 ${st.p[p].spellPower}）`);
    }
    if (cat === "spell" && st.sub(card) === "速攻") {
      const jl = st.fieldFind(p, "拒岭中");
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
          st.say("【拒岭中】本回合已触发 5 次，不再抽牌");
        }
      }
    }
    const tierNow = st.effectiveTier(card);
    const prevTier = st.lastPlayedTier[p];
    st.lastPlayedTier[p] = tierNow;
    if (prevTier != null && tierNow !== prevTier && st.fieldHas(p, "观山听潮")) {
      st.gainEnergy(p, 1);
      st.draw(p, 1);
      st.say(
        `【观山听潮】使用牌阶数 ${prevTier} → ${tierNow}（严格${tierNow > prevTier ? "递增" : "递减"}）→ 恢复 1 点灵能、抽 1 张牌，连锁结束后进行一次不消耗灵能的攻击`
      );
      guanshanAttack = true;
    }
    if (st.fieldHas(p, "锁清秋")) {
      const before = st.p[p].tiers[cat];
      st.p[p].tiers[cat] = Math.max(0, before - 1);
      st.say(`【锁清秋】${CATEGORY_CN[cat]}等阶 ${before} → ${st.p[p].tiers[cat]}`);
    }
    const fumo = st.fieldFind(p, "伏魔金钵");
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
    let mode = opts?.mode;
    if (name === "万宝符" && !mode) {
      const idx = await this.io.askChoice(p, {
        title: "【万宝符】当作哪张牌使用？",
        options: ["神风（无效对方的法术）", "净化（破坏状态牌，回 4）", "卸力（免疫一次攻击）"]
      });
      mode = ["神风", "净化", "卸力"][Math.max(0, Math.min(2, idx))];
    }
    st.place(card, "chain", st.cards[card].owner);
    let placeTo: PlayerId | undefined;
    if (cat === "status") {
      const sub = st.def(card).sub;
      if (sub === "中性") {
        const idx = await this.io.askChoice(p, {
          title: `【${name}】放在谁的场上？`,
          options: ["自己场上", "对方场上"]
        });
        placeTo = idx === 1 ? other(p) : p;
      }
    }
    if (cat === "equip" && name === "百彩青髓\xB7五仙蛊") {
      const idx = await this.io.askChoice(p, {
        title: "【五仙蛊】装备给谁？",
        options: ["自己", "对手"]
      });
      placeTo = idx === 1 ? other(p) : p;
    }
    const NEGATE_BY_POINT = /* @__PURE__ */ new Set([
      "神风",
      "无效无效",
      "卸力",
      "奇异飓风",
      "武装解除",
      "秘血汞",
      "料敌先机",
      "迟徘徊"
    ]);
    const negateAtPoint = opts?.window != null && NEGATE_BY_POINT.has(name) && st.chain.length > 0 ? st.chain[st.chain.length - 1].id : null;
    let target = opts?.target ?? null;
    if (target == null && (PRE_DECLARED_DAMAGE.has(name) || modulePreDeclaredDamage(name))) {
      const damagePreview = moduleDamagePreview(st, name, card);
      target = await resolveDamageTarget(st, this.io, p, null, `【${name}】选择伤害目标`, damagePreview);
    }
    // R-46：在本牌入栈/结算前冻结最近三次实际打出的牌（含双方）。
    const recentBefore = st.recentPlayed.slice(0, -1).slice(-3).map((r) => ({ ...r }));
    const link: ChainLink = {
      id: st.nextLinkId++,
      caster: p,
      card,
      name,
      speed,
      negateTarget: negateAtPoint,
      effectKinds: effectKindsFor(name, negateAtPoint),
      target,
      negated: false,
      payload: { jushen, mode, combo, chainDepth: 1, category: cat, placeTo, recentBefore }
    };
    st.chain.push(link);
    st.say(`
P${p} 打出【${name}】${cost.cost === 0 ? `（${cost.reason}）` : ""}`);
    this.markPoint("activated", { actor: p, detail: { card, name } });
    if (cat === "spell") st.fire("spellCast", { actor: p, detail: { card, name } });
    this.io.refresh();
    await this.flushPoints();
    const heroOpener = st.timingMode === "off" ? null : await heroChainResponses(this, p, card);
    await this.runChain(heroOpener ?? p);
    await this.resolveChain();
    await this.resonance.flush();
    await this.flushEmber();
    await this.flushPoints();
    if (guanshanAttack && st.phase === "play" && st.gameOver == null) {
      st.say("【观山听潮】进行一次不消耗灵能的攻击");
      await this.attack({ kind: "hero", player: other(p) }, { attacker: p, free: true });
    }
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
  async useHeroSkill(p: PlayerId, skill: string) {
    const prevActor = this.st.effectActor;
    this.st.effectActor = p;
    try {
      return await useHeroSkillImpl(this, p, skill);
    } finally {
      this.st.effectActor = prevActor;
    }
  }
  /**
   * 发动装备的主动技（点卡）。
   *
   * 与 playCard 的区别：牌已经在场上，不产生连锁、不进墓地，
   * 只结算一次技能并把 `activeTurn` 记到本回合。
   */
  async useActive(card: CardId) {
    const st = this.st;
    const p = st.cards[card].controller;
    const names = st.fusionSources(card).filter((n) => ACTIVES[n] != null);
    let src = names[0];
    if (names.length > 1) {
      const usable = names.filter((n) => canUseActive(st, p, card, n).ok);
      if (usable.length > 1) {
        const pick = await this.io.askChoice(p, {
          title: `【${st.name(card)}】发动哪个主动技？`,
          options: usable.map((n) => `【${n}】`),
          hints: usable.map((n) => ACTIVES[n].label)
        });
        src = usable[pick] ?? usable[0];
      } else if (usable.length === 1) {
        src = usable[0];
      }
    }
    const def = src != null ? ACTIVES[src] : void 0;
    const chk = canUseActive(st, p, card, src);
    if (!chk.ok || !def) {
      st.say(`无法发动【${st.name(card)}】：${chk.why}`);
      this.io.refresh();
      return false;
    }
    if (def.cost?.hp != null) {
      st.p[p].hp -= def.cost.hp;
      st.say(`P${p} 支付 ${def.cost.hp} 点生命 → ${st.p[p].hp}`);
    }
    if (def.cost?.energy != null) {
      st.p[p].energy -= def.cost.energy;
    }
    if (!def.repeatable) {
      if (src === st.name(card)) st.cards[card].activeTurn = st.turn;
      else st.cards[card].fusedActTurn[src] = st.turn;
    }
    st.say(`
P${p} 发动【${src}】主动技：${def.label}`);
    const backToTop = (c: CardId) => {
      st.place(c, "deck", p);
      const i = st.p[p].deck.indexOf(c);
      if (i > 0) {
        st.p[p].deck.splice(i, 1);
        st.p[p].deck.unshift(c);
      }
    };
    const castFree = async (c: CardId) => {
      const fromDeck = st.cards[c].zone === "deck";
      if (fromDeck) st.place(c, "hand", p);
      if (!canPlay(st, p, c).ok) {
        if (fromDeck) backToTop(c);
        return false;
      }
      st.cards[c].freeCastTurn = st.turn;
      const played = await this.playCard(c);
      if (!played && fromDeck) backToTop(c);
      return played;
    };
    const attackAs = (t: Target, extra: number) => this.attack(t, { attacker: p, free: true, extra });
    const prevActor = st.effectActor;
    st.effectActor = p;
    try {
      await def.run({ st, io: this.io, p, card, castFree, attackAs });
    } finally {
      st.effectActor = prevActor;
    }
    await this.flushPoints();
    await this.resonance.flush();
    await this.flushEmber();
    await this.flushPoints();
    return true;
  }
  // -------------------------------------------------------------- 连锁推进
  /** 测试用：公开 buildResponseOptions，断言"连锁里该出现哪些选项" */
  buildResponseOptionsPublic(p: PlayerId, last: ChainLink) {
    return this.buildResponseOptions(p, last);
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
  async phasePoint(point: TimingPoint, ctx?: PointCtx) {
    await this.flushPoints();
    await this.askAtPoint(point, ctx ?? { actor: this.st.active });
  }
  async askAtPoint(point: TimingPoint, ctx: PointCtx) {
    const st = this.st;
    if (st.gameOver != null && point !== "fatal") return;
    if (isLinkPoint(point)) {
      const subjectCard = ctx.detail?.card;
      const stale = point === "attack" || point === "attacked" ? !st.chain.some((l) => l.payload.isAttack === true) : subjectCard != null && !st.chain.some((l) => l.card === subjectCard);
      if (stale) return;
    }
    if (!this.shouldAskPoint(point, ctx)) return;
    st.priority = st.active;
    let passes = 0;
    const usedTriggers = new Set<CardId>();
    for (let guard = 0; guard < 16 && passes < 2; guard++) {
      if (st.gameOver != null && point !== "fatal") return;
      const seat = st.priority;
      const top = isLinkPoint(point) && st.chain.length > 0 ? st.chain[st.chain.length - 1] : null;
      const onlyNamed = seat === st.active && isPhasePoint(point);
      void onlyNamed;
      const options = this.buildPointOptions(seat, point, ctx, onlyNamed, usedTriggers);
      if (options.length === 0) {
        passes += 1;
        st.priority = other(seat);
        continue;
      }
      if (top) {
        for (const o of options) {
          if ((o.source ?? "hand") === "hand") this.noteWindowAsk(top.id, seat, o.card);
        }
      }
      const choice = await this.io.askResponse(seat, {
        targetSpeed: top ? top.speed : 1,
        stack: top ? st.chain.map((l) => `${l.name}（速度${l.speed}）`) : [],
        options,
        window: { id: point, label: POINT_CN[point] }
      });
      const picked = options.find((o) => o.card === choice);
      if (choice == null || picked == null) {
        passes += 1;
        st.priority = other(seat);
        continue;
      }
      const asChain = top != null && picked.source === "hand" && canPlayReactive(st, seat, choice, top);
      const acted = picked.source === "field" ? await this.useTrigger(choice, point, ctx) : asChain && top != null ? await this.chainRespond(seat, choice, top) : await this.playCard(choice, { actor: seat, window: point, pointCtx: ctx });
      if (picked.source === "field") usedTriggers.add(choice);
      if (!acted) {
        passes += 1;
        st.priority = other(seat);
        continue;
      }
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
  async useTrigger(card: CardId, point: TimingPoint, ctx: PointCtx) {
    const st = this.st;
    const p = st.cards[card].controller;
    const names = st.fusionSources(card).filter((n) => TRIGGERS[n] != null);
    let src = names[0];
    if (names.length > 1) {
      const usable = names.filter((n) => canUseTrigger(st, p, card, point, ctx, n).ok);
      if (usable.length === 0) {
        const chk2 = canUseTrigger(st, p, card, point, ctx);
        st.say(`无法发动【${st.name(card)}】：${chk2.why}`);
        this.io.refresh();
        return false;
      }
      if (usable.length > 1) {
        const pick = await this.io.askChoice(p, {
          title: `【${st.name(card)}】发动哪个触发式响应？`,
          options: usable.map((n) => `【${n}】`),
          hints: usable.map((n) => TRIGGERS[n].label)
        });
        src = usable[pick] ?? usable[0];
      } else {
        src = usable[0];
      }
    }
    const def = src != null ? TRIGGERS[src] : void 0;
    const chk = canUseTrigger(st, p, card, point, ctx, src);
    if (!chk.ok || !def) {
      st.say(`无法发动【${st.name(card)}】：${chk.why}`);
      this.io.refresh();
      return false;
    }
    if (src === st.name(card)) st.cards[card].triggerTurn = st.turn;
    else st.cards[card].fusedTrigTurn[src] = st.turn;
    st.say(`
P${p} 发动【${src}】（触发式响应）：${def.label}`);
    this.io.refresh();
    const prevActor = st.effectActor;
    st.effectActor = p;
    try {
      await def.run({ st, io: this.io, p, card, point, ctx });
    } finally {
      st.effectActor = prevActor;
    }
    recomputeAuras(st);
    this.io.refresh();
    await this.flushPoints();
    await this.resonance.flush();
    await this.flushEmber();
    await this.flushPoints();
    return true;
  }
  /** 测试用：把攒下的事件时点问掉（正常流程由引擎在结算边界调用） */
  async flushPointsPublic() {
    await this.flushPoints();
  }
  /** 测试用：公开时点选项，断言"这个时点该亮哪些牌" */
  buildPointOptionsPublic(p: PlayerId, point: TimingPoint, ctx: PointCtx = { actor: p }, onlyNamed = false) {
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
  shouldAskPoint(point: TimingPoint, ctx: PointCtx) {
    const st = this.st;
    if (st.timingMode === "off") return false;
    if (st.timingMode === "manual") return true;
    if (POINT_AUTO[point]) return true;
    return this.buildPointOptions(st.active, point, ctx, true).length > 0 || this.buildPointOptions(other(st.active), point, ctx, true).length > 0;
  }
  buildPointOptions(p: PlayerId, point: TimingPoint, ctx: PointCtx, onlyNamed: boolean, usedTriggers = /* @__PURE__ */ new Set<CardId>()): ResponseOption[] {
    const st = this.st;
    const out: ResponseOption[] = [];
    const top = isLinkPoint(point) && st.chain.length > 0 ? st.chain[st.chain.length - 1] : null;
    for (const card of st.p[p].hand) {
      const tm = timingOf(st.name(card));
      const free = tm.at == null && tm.proactive;
      if (free && !onlyNamed && st.timingMode === "auto" && !POINT_FREE[point]) continue;
      if (onlyNamed && !timingNamesPoint(tm, point)) continue;
      const viaPoint = canPlayAtPoint(st, p, card, point, ctx);
      if (isMirrorPoint(point) && top != null && canPlayReactive(st, p, card, top)) continue;
      let r = viaPoint;
      if (!r.ok && !onlyNamed && top != null && isPrimaryPoint(point) && top.caster !== p) {
        const rc = canRespond(st, p, card, top);
        if (rc.ok) r = { ok: true, hint: rc.hint };
      }
      if (!r.ok) continue;
      out.push({ card, name: st.name(card), speed: speedOf(st, card), hint: r.hint, source: "hand" });
    }
    for (const card of st.p[p].field) {
      if (usedTriggers.has(card)) continue;
      const defs = st.fusionSources(card).map((n) => TRIGGERS[n]).filter((d) => d != null);
      if (defs.length === 0) continue;
      const r = canUseTrigger(st, p, card, point, ctx);
      if (!r.ok) continue;
      out.push({
        card,
        name: st.name(card),
        speed: 1,
        hint: defs.map((d) => d.label).join("；") + (defs.some((d) => d.once) ? "（一回合一次）" : ""),
        source: "field"
      });
    }
    return out;
  }
  noteWindowAsk(linkId: number, seat: PlayerId, card: CardId) {
    let bySeat = this.windowCovered.get(linkId);
    if (!bySeat) this.windowCovered.set(linkId, bySeat = /* @__PURE__ */ new Map());
    let set = bySeat.get(seat);
    if (!set) bySeat.set(seat, set = /* @__PURE__ */ new Set());
    set.add(card);
  }
  /**
   * 登记一个事件时点（同步调用，不询问）。
   *
   * **不受 `emitMuted` 影响**：那个开关是给共鸣/余烬防自触发用的，
   * 而"某张牌被送去墓地了"这件事在共鸣结算途中也确实发生了，时点照开（R-71）。
   */
  markPoint(point: TimingPoint, ctx: PointCtx) {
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
  mapEventToPoint(ev: ResonEvent, ctx: ResonCtx) {
    switch (ev) {
      case "gain":
        this.markPoint("gain", ctx);
        break;
      case "heal":
        this.markPoint("heal", ctx);
        break;
      case "equip":
        this.markPoint("equip", ctx);
        break;
      case "spellCast":
        this.markPoint("spellCast", ctx);
        break;
      case "toGrave":
        this.markPoint("toGrave", ctx);
        break;
      case "negated":
        this.markPoint("negated", ctx);
        break;
      case "wornOut":
        this.markPoint("wornOut", ctx);
        break;
      case "vuln":
        this.markPoint("vuln", ctx);
        break;
      case "chain":
        this.markPoint("chain", ctx);
        break;
      case "fatal":
        this.markPoint("fatal", ctx);
        break;
      case "damage":
        this.markPoint("damage", ctx);
        if (ctx.detail?.by != null) {
          this.markPoint("damageDealt", { actor: ctx.detail.by, detail: ctx.detail });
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
  async flushPoints() {
    if (this.pointsDraining) return;
    const st = this.st;
    this.pointsDraining = true;
    try {
      while (st.pendingLumpDamage.length > 0) {
        const e = st.pendingLumpDamage.shift();
        if (e == null) break;
        st.say(`【${e.label ?? "不动明王"}】一次性结算累计的 ${e.amount} 点伤害`);
        await dealDamage(st, this.io, null, { kind: "hero", player: e.victim }, e.amount, {
          kind: "status",
          source: e.source
        });
      }
      while (st.pendingNonUseBurn.length > 0) {
        const owner = st.pendingNonUseBurn.shift();
        if (owner == null) break;
        const opp = other(owner);
        const n = st.p[opp].hand.length * 2;
        if (n > 0) {
          st.say(`【烬彩鎏金】对方手牌 ${st.p[opp].hand.length} 张 → ${n} 点伤害`);
          await dealDamage(st, this.io, owner, { kind: "hero", player: opp }, n, { kind: "spell" });
        } else {
          st.say("【烬彩鎏金】对方没有手牌，伤害为 0");
        }
      }
      while (st.pendingDestroyPick.length > 0) {
        const entry = st.pendingDestroyPick.shift();
        if (entry == null) break;
        const { owner } = entry;
        const opp = other(owner);
        const pool = st.p[opp].field.length > 0 ? [...st.p[opp].field] : [...st.p[owner].field];
        if (pool.length === 0) {
          st.say("【魔气腾腾】场上没有牌可破坏");
          continue;
        }
        const picked = await this.io.askPick(owner, {
          title: "【魔气腾腾】这张牌不是通过使用送去墓地：选择破坏场上一张牌",
          cards: pool,
          labels: pool.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false
        });
        const target = picked[0] ?? pool[0];
        st.say(`【魔气腾腾】破坏【${st.name(target)}】`);
        st.toGrave(target);
      }
      while (st.pendingLuocha.length > 0) {
        const c = st.pendingLuocha.shift();
        if (c == null) break;
        const fn = EFFECTS["罗刹念"];
        if (fn && st.cards[c].zone === "hand") {
          st.say(`
【罗刹念】抽到，释放！`);
          await fn({
            st,
            io: this.io,
            link: {
              // 罗刹念不进入连锁，id 也不被该效果读取；不要消耗下一个真实连锁编号。
              id: -1,
              caster: st.cards[c].owner,
              card: c,
              name: "罗刹念",
              speed: 1,
              negateTarget: null,
              target: null,
              negated: false,
              payload: {}
            }
          });
        }
      }
      while (st.pendingForcedPlay.length > 0) {
        const e = st.pendingForcedPlay.shift();
        if (e == null) break;
        st.say(`【邀战】P${e.actor} 立刻打出【${st.name(e.card)}】`);
        const savedActive = st.active;
        st.active = e.actor;
        let did;
        try {
          did = await this.playCard(e.card, { actor: e.actor });
        } finally {
          st.active = savedActive;
        }
        if (!did) {
          st.say(`【邀战】P${e.actor} 未能打出 → 受到 8 点伤害`);
          await dealDamage(st, this.io, e.by, { kind: "hero", player: e.actor }, 8, {
            kind: "spell"
          });
        }
      }
      if (st.forceEndTurn != null && st.forceEndTurn === st.active && st.phase === "play" && st.gameOver == null) {
        st.forceEndTurn = null;
        st.say(`【底牌】P${st.active} 立刻结束回合`);
        await this.endTurn();
      }
      while (this.pointQueue.length > 0) {
        const e = this.pointQueue.shift();
        if (e == null) break;
        if (st.gameOver != null && e.point !== "fatal") continue;
        await this.askAtPoint(e.point, e.ctx);
      }
    } finally {
      this.pointsDraining = false;
    }
  }
  buildResponseOptions(p: PlayerId, last: ChainLink): ResponseOption[] {
    const st = this.st;
    const out: ResponseOption[] = [];
    for (const card of st.p[p].hand) {
      const r = canRespond(st, p, card, last);
      if (!r.ok) continue;
      out.push({ card, name: st.name(card), speed: responseSpeed(st, card, last), hint: r.hint });
    }
    for (const card of st.p[p].river) {
      if (st.cards[card].zone !== "river") continue;
      const def = RESONANCE[st.name(card)];
      if (!def?.respondTo) continue;
      if (!resonanceTierOk(st, p, card)) continue;
      if (def.unavailable?.(st)) continue;
      const r = def.respondTo(st, p, last);
      if (!r) continue;
      out.push({ card, name: `共鸣\xB7${st.name(card)}`, speed: 1, hint: r.hint });
    }
    for (const card of st.p[p].grave) {
      if (st.cards[card].zone !== "grave") continue;
      const def = EMBER[st.name(card)];
      if (!def?.respondTo) continue;
      if (def.unavailable?.(st, p)) continue;
      const r = def.respondTo(st, p, last);
      if (!r) continue;
      out.push({ card, name: `余烬\xB7${st.name(card)}`, speed: 1, hint: r.hint });
    }
    return out;
  }
  /** 公开版 runChain：共鸣结算时要复用它，让对手能响应共鸣 */
  async runChainFor(opener: PlayerId) {
    return this.runChain(opener);
  }
  /**
   * 共鸣 / 余烬入链 = 一次"卡牌发动"（R-71）。
   *
   * 它们不是从手牌打出的，所以不走 `playCard`，但**本质上就是发动一张牌的效果**：
   * 入链这一刻必须开 `activated` 时点，让对手有机会插一手（【奇异飓风】这类
   * "对方发动效果时可以发动"的牌就靠它）。登记完立刻问，顺序与出牌一致。
   */
  async announceActivation(caster: PlayerId, card: CardId | null) {
    this.markPoint("activated", { actor: caster, detail: { card: card ?? void 0 } });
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
  async runChain(opener: PlayerId) {
    const st = this.st;
    if (st.timingMode === "off") return;
    st.priority = other(opener);
    for (let guard = 0; guard < 32; guard++) {
      if (st.chain.length === 0 || st.gameOver != null) break;
      const last = st.chain[st.chain.length - 1];
      const responder = st.priority;
      let options = this.buildResponseOptions(responder, last);
      const covered = this.windowCovered.get(last.id)?.get(responder);
      if (covered && covered.size > 0) options = options.filter((o) => !covered.has(o.card));
      if (options.length === 0) break;
      const choice = await this.io.askResponse(responder, {
        targetSpeed: last.speed,
        stack: st.chain.map((l) => `${l.name}（速度${l.speed}）`),
        options
      });
      if (choice == null) break;
      if (!options.some((o) => o.card === choice)) break;
      const ok2 = await this.chainRespond(responder, choice, last);
      if (!ok2) break;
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
  async chainRespond(responder: PlayerId, card: CardId, last: ChainLink) {
    const st = this.st;
    const fromRiver = st.cards[card].zone === "river";
    const emberRespond = st.cards[card].zone === "grave" && EMBER[st.name(card)]?.respondTo != null;
    let cost = costOf(st, responder, card);
    if (fromRiver) cost = { cost: 0, reason: "共鸣" };
    if (emberRespond) cost = { cost: 0, reason: "余烬" };
    let jushen = false;
    if (st.hasKw(card, "聚神") && !fromRiver && !emberRespond && st.p[responder].energy >= cost.cost + 1) {
      const answer = await this.io.askChoice(responder, {
        title: `聚神：额外消耗 1 点灵能，发动【${st.name(card)}】的聚神效果？`,
        options: ["消耗 1 点灵能发动聚神", "不发动聚神"]
      });
      if (answer === 0) {
        jushen = true;
        cost = costOf(st, responder, card, true);
      }
    }
    if (st.p[responder].energy < cost.cost) return false;
    st.p[responder].energy -= cost.cost;
    if (cost.cost === 0) {
      if (st.hasKw(card, "瞬发")) st.p[responder].instantUsedThisTurn = true;
      if (st.hasKw(card, "压轴")) st.p[responder].lastwordUsedThisTurn = true;
    }
    const nm = st.name(card);
    let negateTarget = null;
    let speed = speedOf(st, card, responder);
    if (nm === "炎龙纵") speed = st.playedThisTurnBy[responder].length > 0 ? 3 : 2;
    const payload: ChainPayload = {
      chainDepth: st.chain.length + 1,
      category: st.category(card),
      combo: st.playedThisTurnBy[responder].length > 0,
      jushen
    };
    // 响应出牌也算"出牌者自己本回合此前出过牌"；共鸣/余烬发动不算使用牌。
    if (!fromRiver && !emberRespond) st.playedThisTurnBy[responder].push(nm);
    if (fromRiver) {
      negateTarget = last.id;
      speed = 1;
      payload.isResonance = true;
      payload.resonSelf = card;
    } else if (emberRespond) {
      negateTarget = last.id;
      speed = 1;
      payload.isEmber = true;
      payload.emberSelf = card;
    } else if (nm === "神风" || nm === "无效无效" || nm === "卸力" || nm === "奇异飓风" || nm === "武装解除" || nm === "秘血汞" || nm === "料敌先机" || nm === "迟徘徊") {
      negateTarget = last.id;
    } else if (nm === "万宝符") {
      const mode = wanbaofuModeAsResponse(st, last);
      payload.mode = mode;
      if (mode === "神风") {
        speed = 2;
        negateTarget = last.id;
      } else if (mode === "卸力") {
        speed = 3;
        negateTarget = last.id;
      }
      st.say(`【万宝符】当作【${mode}】使用`);
    }
    st.place(card, "chain", st.cards[card].owner);
    st.chain.push({
      id: st.nextLinkId++,
      caster: responder,
      card,
      name: fromRiver ? `共鸣\xB7${nm}` : emberRespond ? `余烬\xB7${nm}` : nm,
      speed,
      negateTarget,
      target: null,
      negated: false,
      payload
    });
    st.say(`P${responder} 连锁【${fromRiver ? `共鸣\xB7${nm}` : emberRespond ? `余烬\xB7${nm}` : nm}】`);
    return true;
  }
  /** 公开版：共鸣结算时复用，好让对手响应共鸣 */
  async resolveChainFor() {
    return this.resolveChain();
  }
  async resolveChain() {
    const st = this.st;
    const snapshot = [...st.chain];
    for (let i = snapshot.length - 1; i >= 0; i--) {
      const link = snapshot[i];
      st.chain = snapshot.slice(0, i + 1);
      heroChainResolve(st, other(st.active), Number(link.payload.chainDepth ?? 1));
      if (link.negated) {
        st.say(`【${link.name}】已被无效，跳过`);
        this.finalizeLink(link);
        continue;
      }
      if (link.payload.isAttack === true) {
        await this.resolveAttack(link);
      } else if (link.payload.isResonance === true) {
        const self = cardIdOf(link.payload.resonSelf);
        const def = self != null ? RESONANCE[st.name(self)] : void 0;
        if (link.negateTarget != null) {
          const victim = st.chain.find((l) => l.id === link.negateTarget);
          if (victim && !victim.negated) {
            if (st.negateLink(victim)) {
              st.say(`【${link.name}】无效了【${victim.name}】`);
            }
          }
        }
        if (self != null && def) {
          const detail = link.payload.resonDetail as ResonCtx["detail"] | undefined;
          const prevActor = st.effectActor;
          st.effectActor = link.caster;
          try {
            await def.run(st, link.caster, self, { actor: link.caster, detail }, this.io);
          } finally {
            st.effectActor = prevActor;
          }
        } else {
          st.say(`⚠共鸣效果未实现（占位）`);
        }
      } else if (link.payload.isEmber === true) {
        const self = cardIdOf(link.payload.emberSelf);
        const def = self != null ? EMBER[st.name(self)] : void 0;
        if (link.negateTarget != null) {
          const victim = st.chain.find((l) => l.id === link.negateTarget);
          if (victim && !victim.negated) {
            if (st.negateLink(victim)) {
              st.say(`【${link.name}】无效了【${victim.name}】`);
            }
          }
        }
        if (self != null && def) {
          st.emberCount += 1;
          const detail = link.payload.emberDetail as ResonCtx["detail"] | undefined;
          // 事件主角优先（【不可大意】要扣的是**被治疗者**的血，不是持卡者自己的）
          const emberActor = playerIdOf(link.payload.emberActor) ?? link.caster;
          const prevActor = st.effectActor;
          st.effectActor = link.caster;
          try {
            await def.run(st, link.caster, self, { actor: emberActor, detail }, this.io);
          } finally {
            st.effectActor = prevActor;
          }
          if (st.fieldHas(link.caster, "靡毒")) {
            st.grantVuln(link.caster, 1, "余烬");
          }
        } else {
          st.say(`⚠余烬效果未实现（占位）`);
        }
      } else if (link.payload.heroSkill === "机巧") {
        resolveHeroLink(this, link);
      } else {
        const fn = EFFECTS[link.name];
        const isSpellLink = link.card != null && st.category(link.card) === "spell";
        let rexueSkip = false;
        if (isSpellLink) {
          const ps = st.p[link.caster];
          if (ps.rexueTurn !== st.turn) {
            ps.rexueTurn = st.turn;
            ps.rexueN = 0;
          }
          ps.rexueN += 1;
          const rexue = st.fieldHas(link.caster, "热雪");
          if (rexue && ps.rexueN === 2) {
            rexueSkip = true;
            st.say(`【热雪】第 2 张法术：效果无效`);
          }
          if (rexue && ps.rexueN === 3) {
            st.say(`【热雪】第 3 张法术：受到 10 点伤害`);
            await dealDamage(st, this.io, null, { kind: "hero", player: link.caster }, 10, {
              kind: "status"
            });
          }
        }
        if (fn && !rexueSkip) {
          const prevActor = st.effectActor;
          st.effectActor = link.caster;
          try {
            await fn({ st, io: this.io, link });
            if (isSpellLink && st.fieldHas(link.caster, "热雪") && st.p[link.caster].rexueN === 1) {
              st.say(`【热雪】第 1 张法术：效果触发两次 —— 再结算一次`);
              await fn({ st, io: this.io, link });
            }
          } finally {
            st.effectActor = prevActor;
          }
        } else if (ACTIVES[link.name]) {
          st.say(`【${link.name}】的主动技可以在场上发动（一回合一次）`);
        } else {
          st.say(`⚠【${link.name}】的效果尚未实现（占位）`);
        }
        if (link.card != null && st.category(link.card) === "spell" && link.name !== "反复") {
          st.lastSpellName = link.name;
        }
      }
      this.finalizeLink(link);
      this.markPoint("effectResolved", { actor: link.caster, detail: { name: link.name } });
      recomputeAuras(st);
      this.io.refresh();
    }
    st.chain = [];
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
  async tryIntercept(victim: PlayerId, amount: number, opts: { kind: string; source?: CardId | null }, attacker: PlayerId | null): Promise<boolean> {
    const st = this.st;
    if (st.gameOver != null) return false;
    const pool = [];
    const labels = [];
    const seen = /* @__PURE__ */ new Set();
    for (const c2 of st.p[victim].hand) {
      if (st.cards[c2].zone !== "hand" || seen.has(c2)) continue;
      const def2 = PREVENTS[st.name(c2)];
      if (!def2 || def2.field) continue;
      if (def2.usable && !def2.usable(st, victim, c2, amount, opts, attacker).ok) continue;
      const freeByYuanman = st.name(c2) === "乘风起" && isYuanman(st, victim);
      if (!def2.free && !freeByYuanman && st.p[victim].energy < costOf(st, victim, c2).cost) continue;
      seen.add(c2);
      pool.push(c2);
      labels.push(`【${st.name(c2)}】${def2.text}${freeByYuanman ? "（圆满：瞬发）" : ""}`);
    }
    for (const c2 of st.p[victim].field) {
      if (st.cards[c2].zone !== "field" || seen.has(c2)) continue;
      const def2 = PREVENTS[st.name(c2)];
      if (!def2?.field) continue;
      if (def2.once && st.cards[c2].triggerTurn === st.turn) continue;
      if (def2.usable && !def2.usable(st, victim, c2, amount, opts, attacker).ok) continue;
      seen.add(c2);
      pool.push(c2);
      labels.push(`【${st.name(c2)}】${def2.text}`);
    }
    if (pool.length === 0) return false;
    // 连击判据在"选牌那一刻"冻结，和 link.payload.combo 同口径；
    // 伤害结算期间可能有同连锁的后续出牌，实时读会白给贯通/加伤。
    const combo = st.playedThisTurnBy[victim].length > 0;
    const picked = await this.io.askPick(victim, {
      title: `P${victim} 将受到 ${amount} 点伤害，可以发动免疫`,
      cards: pool,
      labels,
      min: 1,
      max: 1,
      optional: true
    });
    const c = picked[0];
    if (c == null) return false;
    const def = PREVENTS[st.name(c)];
    if (!def) return false;
    const yuanmanFree = st.name(c) === "乘风起" && isYuanman(st, victim);
    const fromHand = st.cards[c].zone === "hand";
    if (def.once) st.cards[c].triggerTurn = st.turn;
    let jushen = false;
    if (fromHand && st.hasKw(c, "聚神")) {
      const base = def.free ? 0 : costOf(st, victim, c).cost;
      if (st.p[victim].energy >= base + 1) {
        const idx = await this.io.askChoice(victim, {
          title: `【${st.name(c)}】聚神：额外消耗 1 点灵能，效果数值翻倍？`,
          options: ["不发动聚神", "发动聚神（额外 1 灵能）"]
        });
        jushen = idx === 1;
        if (jushen) st.p[victim].energy -= 1;
      }
    }
    if (fromHand) {
      if (!def.free && !yuanmanFree) st.p[victim].energy -= costOf(st, victim, c).cost;
      st.place(c, "chain", victim);
    }
    st.say(`P${victim} 发动【${st.name(c)}】试图免疫 ${amount} 点伤害`);
    let canceled = false;
    try {
      canceled = await def.run({ st, io: this.io, p: victim, card: c, amount, opts, attacker, jushen, combo });
    } finally {
      if (fromHand && st.cards[c].zone === "chain") {
        if (st.hasKw(c, "回响") && !st.cards[c].echoUsed) {
          st.cards[c].echoUsed = true;
          st.place(c, "hand", victim);
          st.say(`回响：【${st.name(c)}】回到手牌（该实例失去回响）`);
        } else {
          st.toGrave(c);
        }
      }
    }
    if (canceled && st.statusesOf(victim).some((x) => st.name(x) === "巫毒娃娃")) {
      const r = await rollFortune(st, this.io, victim, 3, { label: "巫毒娃娃" });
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
  async tryInterceptEquip(owner: PlayerId, card: CardId, amount: number, opts: { kind: string; source?: CardId | null }, attacker: PlayerId | null): Promise<boolean> {
    const st = this.st;
    if (st.gameOver != null || amount <= 0) return false;
    const inst = st.cards[card];
    if (inst.zone !== "field") return false;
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
      optional: true
    });
    if (picked[0] == null) return false;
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
  async tryRedirectDamage(attacker: PlayerId, _victim: PlayerId, amount: number, _opts: Record<string, unknown> | null) {
    const st = this.st;
    if (st.gameOver != null) return false;
    if (!st.fieldHas(attacker, "瑞气云")) return false;
    const yes = await this.io.askChoice(attacker, {
      title: `【瑞气云】将这 ${amount} 点伤害转化为对自己的治疗？`,
      options: ["转化为治疗", "照常造成伤害"],
      hints: [`治疗 ${amount} 点，并运势 ${amount} 换护甲`, "不转化"]
    });
    if (yes !== 0) return false;
    healPlayer(st, attacker, amount);
    st.say(`【瑞气云】对对方的 ${amount} 点伤害转化为对自己的治疗`);
    const r = await rollFortune(st, this.io, attacker, amount, { label: "瑞气云" });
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
  async tryFortuneDamageMod(roller: PlayerId, mode: 'deal' | 'take', _amount: number): Promise<number> {
    const r = await rollFortune(this.st, this.io, roller, 1, { label: "风不定" });
    return mode === "deal" ? r.final : -r.final;
  }
  /** 结算完一张卡的去向 */
  finalizeLink(link: ChainLink) {
    this.windowCovered.delete(link.id);
    const st = this.st;
    st.fire("chain", { actor: link.caster });
    for (const q of [0, 1] as PlayerId[]) {
      if (st.p[q].river.some((c) => st.name(c) === "拨素弦")) {
        const healed = healPlayer(st, q, 2);
        st.say(`【拨素弦】连锁结算完毕，P${q} 恢复 ${healed} 点生命`);
      }
    }
    const card = link.card;
    if (card == null) return;
    if (st.cards[card].zone !== "chain") return;
    if (link.payload.heroSkill != null) {
      st.toGrave(card, true, false, link.negated ? "negated" : void 0);
      return;
    }
    if (st.hasKw(card, "回响") && !st.cards[card].echoUsed) {
      st.cards[card].echoUsed = true;
      st.place(card, "hand", st.cards[card].owner);
      st.say(`回响：【${link.name}】回到手牌（该实例失去回响）`);
      return;
    }
    const cat = st.category(card);
    if (!link.negated && cat === "equip") {
      this.placeToField(card, playerIdOf(link.payload.placeTo) ?? link.caster);
      if (link.payload.jushen) {
        st.cards[card].jushen = true;
        st.say(`【${st.name(card)}】聚神：装备期间保留聚神效果`);
      }
      return;
    }
    if (!link.negated && cat === "status") {
      const sub = st.def(card).sub;
      const to = sub === "减益" ? other(link.caster) : sub === "中性" ? playerIdOf(link.payload.placeTo) ?? link.caster : link.caster;
      this.placeToField(card, to);
      return;
    }
    st.toGrave(card, true, false, link.negated ? "negated" : void 0);
  }
  /** 装备/状态上场，处理槽位替换（6.5.4） */
  placeToField(card: CardId, p: PlayerId) {
    const st = this.st;
    const before = st.p[p].field.length;
    st.placeToField(card, p);
    if (st.cards[card].zone === "field") {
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
  async attack(target: Target, opts: AttackOpts | null = null) {
    const st = this.st;
    const p = opts?.attacker ?? st.active;
    const free = opts?.free === true;
    if (st.phase !== "play" || st.gameOver != null) return false;
    if (!free && st.p[p].noPlayTurn === st.turn) {
      st.say(`【神净讨魔】P${p} 本回合跳过出牌阶段，不能普通攻击`);
      return false;
    }
    if (st.fieldHas(p, "槐阴鬼")) {
      st.say("【槐阴鬼】P" + p + " 无法攻击");
      return false;
    }
    const w = st.weaponOf(p);
    if (!free && st.p[p].attacksUsed >= attackLimit(st, p)) {
      st.say("本回合攻击次数已用完");
      return false;
    }
    const swiftWeapon = w != null && this.weaponHasKw(st, w, "迅捷");
    const hpFree = heroAttackFree(st, p);
    if (!free && !hpFree && !st.p[p].swiftCharge && !swiftWeapon && st.p[p].energy < 1) {
      st.say("灵能不足，无法攻击");
      return false;
    }
    if (!free) {
      if (swiftWeapon) {
      } else if (hpFree) {
        st.say("【浴血】生命不足 10 点，攻击不消耗灵能");
      } else if (st.p[p].swiftCharge) {
        st.p[p].swiftCharge = false;
      } else {
        st.p[p].energy -= 1;
      }
      if (!st.p[p].warTechFree) st.p[p].attacksUsed += 1;
    }
    if (w != null && !free) {
      const durBefore = st.cards[w].dur;
      st.cards[w].dur -= 1;
      st.say(`【${st.name(w)}】耐久 ${durBefore} → ${Math.max(0, st.cards[w].dur)}（宣告攻击，先扣）`);
      if (st.cards[w].dur <= 0) {
        if (st.fieldHas(p, "守成墨印")) {
          st.cards[w].atk = 0;
          st.say(`【守成墨印】耐久归零：【${st.name(w)}】攻击力变为 0，继续装备`);
        } else {
          st.say(`【${st.name(w)}】耐久归零，送入墓地（本次攻击仍然结算）`);
          st.toGrave(w);
          this.emitResonance("wornOut", { actor: p, detail: { card: w } });
        }
      }
    }
    const link: ChainLink = {
      id: st.nextLinkId++,
      caster: p,
      card: w,
      name: w != null ? `攻击（${st.name(w)}）` : `攻击（${st.p[p].hero}\xB7普通攻击）`,
      // 攻击宣言 = 速度 0 主动动作（2026-10-20 裁定）：不能插别人的连锁，
      // 但这个连锁项可以被响应（卸力/迟徘徊/万宝符当卸力用）
      speed: 0,
      negateTarget: null,
      target,
      negated: false,
      payload: { isAttack: true, weapon: w, chainDepth: 1, extra: opts?.extra ?? 0 }
    };
    st.chain.push(link);
    this.emitResonance("attack", { actor: p, detail: {} });
    this.markPoint("attack", { actor: p });
    if (target.kind === "hero") this.markPoint("attacked", { actor: target.player, detail: { by: p } });
    await this.flushPoints();
    st.say(
      `
P${p} ${w != null ? `用【${st.name(w)}】` : `以【${st.p[p].hero}】本体`}发起攻击`
    );
    this.io.refresh();
    await this.runChain(p);
    await this.resolveChain();
    await this.resonance.flush();
    await this.flushEmber();
    await this.flushPoints();
    st.p[p].warTechDmg = 0;
    st.p[p].warTechFree = false;
    st.p[p].warTechDouble = false;
    st.p[p].warTechWeapon = "";
    if (st.forceEndTurn === st.active && st.phase === "play" && st.gameOver == null) {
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
  weaponHasKw(st: GameState, w: CardId, kw: string) {
    const n = st.name(w);
    if (n === "月下美人") {
      const ph = st.cards[w].moonPhase;
      if (kw === "迅捷" || kw === "腐蚀") return ph === 0;
      if (kw === "贯通") return ph === 2;
      return false;
    }
    if (kw === "迅捷" && (n === "干将" || n === "莫邪")) {
      return st.cards[w].equipTurn === st.turn;
    }
    return st.hasKw(w, kw);
  }
  async resolveAttack(link: ChainLink) {
    const st = this.st;
    const w = link.payload.weapon == null ? null : Number(link.payload.weapon);
    const attacker = link.caster;
    const wName = w != null ? st.name(w) : "";
    const wNames = w != null ? st.fusionSources(w) : [wName];
    const hAtk = heroAtkBonus(st, attacker);
    const wAtk = w != null ? st.cards[w].atk : 0;
    let dmg = st.p[attacker].baseAtk + hAtk + wAtk;
    if (hAtk > 0) st.say(`【浴血】损失生命 → 基础攻击力 +${hAtk}`);
    if (wAtk > 0) {
      st.say(`总攻击力 = 基础 ${st.p[attacker].baseAtk}${hAtk ? ` + 浴血 ${hAtk}` : ""} + 武器 ${wAtk} = ${dmg}`);
    }
    const tech = st.p[attacker];
    if (tech.warTechDouble) {
      dmg *= 2;
      st.say(`战技：武器攻击力翻倍 → ${dmg}`);
    }
    if (tech.warTechDmg > 0) {
      dmg += tech.warTechDmg;
      st.say(`战技：本次攻击 +${tech.warTechDmg} → ${dmg}`);
    }
    if (tech.warTechWeapon) {
      if (!wNames.includes(tech.warTechWeapon)) wNames.push(tech.warTechWeapon);
      st.say(`战技：本次攻击附带【${tech.warTechWeapon}】的攻击时效果`);
    }
    const extraDmg = Number(link.payload.extra ?? 0);
    if (extraDmg > 0) {
      dmg += extraDmg;
      st.say(`【奇袭鬼刺】本次攻击额外 +${extraDmg}`);
    }
    if (st.fieldHas(attacker, "狂暴")) {
      dmg += 3;
      st.say("【狂暴】攻击 +3");
    }
    if (st.fieldHas(attacker, "清且苦")) {
      const diff = Math.abs(st.p[0].field.length - st.p[1].field.length) * 2;
      if (diff > 0) {
        dmg += diff;
        st.say(`【清且苦】双方场上牌数差 → 攻击 +${diff}`);
      }
    }
    if (wNames.includes("细风扶柳剑")) {
      const r = await rollFortune(st, this.io, attacker, 4, { label: "细风扶柳剑" });
      if (r.success) {
        const extra = r.final * 2;
        dmg += extra;
        st.say(`细风扶柳剑 运势 ${r.final} ≥ 4，额外 +${extra}`);
      } else {
        st.say(`细风扶柳剑 运势 ${r.final} < 4，无追加`);
      }
      dmg = Math.ceil(dmg * 0.5);
    }
    if (wNames.includes("制蛮斧")) {
      const opp = other(attacker);
      const hasOther = st.p[opp].field.some(
        (c) => st.category(c) === "status" || st.sub(c) === "武器" || st.sub(c) === "宝具"
      );
      if (!hasOther) {
        dmg += 2;
        st.say("【制蛮斧】对方场上没有状态与装备，额外 +2 伤害");
      }
    }
    const t = link.target ?? { kind: "hero", player: other(attacker) };
    if (w != null && wNames.includes("月下美人") && st.cards[w].moonPhase === 2) {
      dmg *= 2;
      st.say(`【月下美人\xB7满月】战技：攻击伤害翻倍 → ${dmg}`);
    }
    let canghangPrevent = false;
    if (wNames.includes("慈航屠刀") && dmg >= 8) {
      const opp = other(attacker);
      const yes = await this.io.askChoice(attacker, {
        title: `【慈航屠刀】本次攻击伤害 ${dmg}（≥8）：防止此伤害，改为除外对方两张手牌和墓地一张牌？`,
        options: ["防止伤害并除外", "照常造成伤害"]
      });
      if (yes === 0) {
        canghangPrevent = true;
        const hand = [...st.p[opp].hand];
        if (hand.length > 0) {
          const picked = await this.io.askPick(attacker, {
            title: "【慈航屠刀】除外对方两张手牌",
            cards: hand,
            // 对手手牌保密（用户 2026-10-22）：盲选，看不到牌名
            labels: hiddenHandLabels(hand.length),
            min: 1,
            max: Math.min(2, hand.length),
            optional: false
          });
          for (const c of picked.slice(0, 2)) {
            st.say("【慈航屠刀】除外了对方一张手牌");
            st.toBanished(c);
          }
        }
        const gy = [...st.p[opp].grave];
        if (gy.length > 0) {
          const picked = await this.io.askPick(attacker, {
            title: "【慈航屠刀】除外对方墓地一张牌",
            cards: gy,
            labels: gy.map((c2) => st.name(c2)),
            min: 1,
            max: 1,
            optional: false
          });
          const c = picked[0] ?? gy[0];
          st.say(`【慈航屠刀】除外了对方墓地的【${st.name(c)}】`);
          st.toBanished(c);
        }
      }
    }
    const res = canghangPrevent ? { dealt: 0, absorbed: 0, destroyed: false, lethal: false } : await dealDamage(st, this.io, attacker, t, dmg, {
      kind: "attack",
      source: w,
      // 破甲（武器关键词）：干将"攻击时获得破甲"等 —— 跳过护甲
      pierce: w != null && this.weaponHasKw(st, w, "破甲"),
      // 贯通（武器关键词）：月下美人满月等 —— 对宝具溢出 ×2 打英雄
      trample: w != null && this.weaponHasKw(st, w, "贯通"),
      // 腐蚀：武器自带的关键词，命中宝具时直接破坏（此前只有卡面文字，没有落地）
      corrode: w != null && this.weaponHasKw(st, w, "腐蚀")
    });
    if (st.fieldHas(attacker, "青行灯")) {
      const opp = other(attacker);
      if (st.p[opp].energy > 0) {
        st.p[opp].energy -= 1;
        st.gainEnergy(attacker, 1);
        st.say(`【青行灯】窃取 P${opp} 1 点灵能 → P${opp} ${st.p[opp].energy}，P${attacker} ${st.p[attacker].energy}`);
        if (st.p[opp].energy > 0 && st.p[opp].hand.length > 0) {
          const c = st.p[opp].hand[0];
          st.toGrave(c, false, false, "destroy");
          st.say(`【青行灯】P${opp} 仍有灵能，破坏其一张手牌`);
        }
      } else {
        st.say(`【青行灯】P${opp} 灵能为 0，无法窃取`);
      }
    }
    if (st.fieldHas(attacker, "狂暴")) {
      st.gainEnergy(attacker, 1);
      st.say(`【狂暴】攻击后获得 1 点灵能 → ${st.p[attacker].energy}`);
    }
    if (st.fieldHas(attacker, "清且苦")) {
      st.restoreEnergy(attacker, 1);
      st.say(`【清且苦】攻击后恢复 1 点灵能 → ${st.p[attacker].energy}`);
    }
    if (w == null) return;
    // 攻击后被动（原 `wNames.includes("饮血剑")` 特判已迁入 cards/pilot/yinxuejian.ts）
    invokeAttackPassives({ st, attacker, weapon: w, weaponNames: wNames, dealt: res.dealt, target: t });
    if (wNames.includes("干将") && res.dealt > 0) {
      const victim = other(attacker);
      const before = st.p[victim].maxHp;
      st.p[victim].maxHp = Math.max(1, before - res.dealt);
      st.p[victim].hp = Math.min(st.p[victim].hp, st.p[victim].maxHp);
      st.say(`【干将】减少对方 ${res.dealt} 点生命上限（${before} → ${st.p[victim].maxHp}）`);
    }
    if (wNames.includes("龙鳞刀") && res.dealt > 0) {
      st.p[other(attacker)].sealSkillTurn = st.turn;
      st.say(`【龙鳞刀】封印对手技能，直到对手回合结束`);
    }
    if (wNames.includes("聚能法杖")) {
      st.p[attacker].cardDmgBonus += 2;
      st.say(`【聚能法杖】攻击后累积：卡牌伤害 +2（当前累积 +${st.p[attacker].cardDmgBonus}）`);
    }
    if (wNames.includes("月下美人") && st.cards[w].moonPhase === 0 && res.dealt > 0) {
      healPlayer(st, attacker, 6);
      st.say("【月下美人\xB7新月】攻击后恢复 6 点生命");
    }
    if (wNames.includes("百辟刀")) {
      const mine = st.statusesOf(attacker);
      if (mine.length > 0) {
        for (const c of [...mine]) st.toGrave(c);
        st.say(`百辟刀：破坏 ${mine.length} 张状态牌`);
        healPlayer(st, attacker, 4 * mine.length);
      }
    }
    if (wNames.includes("寒香扇")) {
      const pool = [...st.p[0].grave, ...st.p[1].grave];
      if (pool.length > 0) {
        const picked = await this.io.askPick(attacker, {
          title: "【寒香扇】可将双方墓地一张牌洗回拥有者牌堆",
          cards: pool,
          labels: pool.map((c2) => `P${st.cards[c2].owner}【${st.name(c2)}】`),
          min: 1,
          max: 1,
          optional: true
        });
        const c = picked[0];
        if (c != null) {
          const owner = st.cards[c].owner;
          st.place(c, "deck", owner);
          st.rng.shuffle(st.p[owner].deck);
          st.say(`【寒香扇】将【${st.name(c)}】洗回 P${owner} 的牌堆`);
        }
      }
    }
    if (wNames.includes("藏祸心") && res.dealt > 0) {
      st.grantVuln(other(attacker), res.dealt, '藏祸心');
    }
    if (wNames.includes("万宝槌") && st.p[attacker].hand.length > 0) {
      const handCount = st.p[attacker].hand.length;
      const use = await this.io.askChoice(attacker, {
        title: "【万宝槌】是否将所有手牌洗入牌堆并抽等量牌？",
        options: [`洗入 ${handCount} 张并抽 ${handCount} 张`, "不发动"],
      });
      if (use === 0) {
        const hand = [...st.p[attacker].hand];
        // 拥有者不同的手牌按各自拥有者洗回，避免改变卡牌所有权。
        for (const c of hand) st.place(c, "deck", st.cards[c].owner);
        for (const q of [0, 1] as PlayerId[]) {
          if (hand.some((c) => st.cards[c].owner === q)) st.rng.shuffle(st.p[q].deck);
        }
        st.draw(attacker, hand.length);
        st.say(`【万宝槌】${hand.length} 张手牌洗入牌堆，抽等量`);
      } else {
        st.say("【万宝槌】选择不发动");
      }
    }
    if (wNames.includes("赶山覆海法剑")) {
      const r = await scry(st, this.io, attacker, 1, { label: "赶山覆海法剑", reveal: true });
      const c = r.viewed[0];
      if (c != null) {
        const tier = st.effectiveTier(c);
        const cat = st.category(c);
        if (cat === "spell") {
          await dealDamage(st, this.io, attacker, t, tier, { kind: "spell", source: w });
          st.say(`【赶山覆海法剑】占卜到法术牌，附加 ${tier} 点法术伤害`);
        } else if (cat === "status") {
          st.cards[w].atk += 1;
          st.cards[w].dur += 1;
          st.say("【赶山覆海法剑】占卜到状态牌，武器 +1/+1");
        } else {
          st.draw(attacker, 2);
          st.say("【赶山覆海法剑】占卜到装备牌，抽 2 张");
        }
      }
    }
    if (wNames.includes("骤雨梨花枪") && st.p[attacker].hand.length > 0 && st.p[attacker].deck.length > 0) {
      const top = st.p[attacker].deck[0];
      const hand = [...st.p[attacker].hand];
      const picked = await this.io.askPick(attacker, {
        title: "【骤雨梨花枪】选择一张手牌与牌堆顶一张送去墓地",
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false
      });
      const h = picked[0] ?? hand[0];
      const sameType = st.category(h) === st.category(top);
      const sameTier = st.effectiveTier(h) === st.effectiveTier(top);
      st.say(`【骤雨梨花枪】送去墓地：【${st.name(h)}】与【${st.name(top)}】`);
      st.toGrave(h);
      st.toGrave(top);
      if (sameType) {
        await dealDamage(st, this.io, attacker, t, 6, { kind: "attack", source: w });
        st.say("【骤雨梨花枪】类型相同，追加 6 点伤害");
      }
      if (sameType && sameTier) {
        st.draw(attacker, 2);
        st.say("【骤雨梨花枪】阶数也相同，抽 2 张");
      }
    }
  }
  // -------------------------------------------------------------- 查询
  phase() {
    return this.st.phase;
  }
};

export {
  speedOf,
  responseSpeed,
  costOf,
  canPlay,
  canPlayAtPoint,
  canUseActive,
  attackTargets,
  freeResonanceCards,
  freeEmberCards,
  canAttackOutOfTurn,
  isYuanman as yuanmanOf,
};
