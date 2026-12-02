/**
 * 英雄技能里**只读的派生数值**与技能归属表。
 *
 * ## 为什么从 heroSkills.ts 拆出来
 *
 * `combat.ts` 要读"浴血的基础攻击加成""攀龙的 +50%""文心的封顶"，
 * 而 `heroSkills.ts` 又要 `import { dealDamage } from './combat'`。
 * 放在同一个文件里就是运行时循环依赖 —— esbuild 打成 IIFE 时会不会
 * 炸取决于模块初始化顺序，属于"今天能跑、明天加一行就白屏"的地雷。
 *
 * 拆成这个文件后依赖是单向的：
 *   heroes.ts ← heroMods.ts ← combat.ts
 *                           ← heroSkills.ts（再 ← rules.ts）
 * 这里只允许 `state.ts` / `heroes.ts` / `types.ts` 三个依赖。
 */

import { HEROES } from './heroes';
import { heroSk, type GameState } from './state';
import { CardId, Category, PlayerId, Tiers, ceilInt } from './types';

// ---------------------------------------------------------------- 技能归属

/** 技能 → 拥有者英雄（由 heroes.ts 的数据生成，加英雄不用改这里） */
const SKILL_OWNER: Record<string, string> = buildSkillOwner();
function buildSkillOwner(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [hero, def] of Object.entries(HEROES)) {
    for (const s of def.skills) out[s.name] = hero;
  }
  return out;
}

export function heroOf(st: GameState, p: PlayerId): string {
  return st.p[p].hero;
}

/** 这个座位有没有某个技能 */
export function hasHeroSkill(st: GameState, p: PlayerId, skill: string): boolean {
  return SKILL_OWNER[skill] === st.p[p].hero;
}

/** 一回合一次的技能：本回合用过了吗 */
export function usedThisTurn(st: GameState, p: PlayerId, skill: string): boolean {
  return heroSk(st, p).used[skill] === st.turn;
}

export function markUsed(st: GameState, p: PlayerId, skill: string): void {
  heroSk(st, p).used[skill] = st.turn;
}

/**
 * 玩家等阶的直接改写（下限 **0**，不是 `types.modifyTier` 的 1）。
 *
 * `modifyTier` 是给"卡实例等阶修正"用的（effectiveTier 下限 1），
 * 玩家等阶从 0 起，直接套会把心灯的 -2 变成"1 阶掉到 1 阶"= 无效。
 */
export function bumpTier(t: Tiers, c: Category, d: number): Tiers {
  return { ...t, [c]: Math.max(0, Math.min(3, t[c] + d)) };
}

// ---------------------------------------------------------------- 派生数值

/** 白起·浴血：每损失 5 点生命，基础攻击 +1 */
export function heroAtkBonus(st: GameState, p: PlayerId): number {
  if (!hasHeroSkill(st, p, '浴血')) return 0;
  const ps = st.p[p];
  return Math.floor(Math.max(0, ps.maxHp - ps.hp) / 5);
}

/** 白起·浴血：每损失 10 点生命，法术伤害 +1 */
export function heroSpellBonus(st: GameState, p: PlayerId): number {
  if (!hasHeroSkill(st, p, '浴血')) return 0;
  const ps = st.p[p];
  return Math.floor(Math.max(0, ps.maxHp - ps.hp) / 10);
}

/** 白起·浴血：生命 <10 时攻击不耗灵能 */
export function heroAttackFree(st: GameState, p: PlayerId): boolean {
  return hasHeroSkill(st, p, '浴血') && st.p[p].hp < 10;
}

/** 晏婴·怀柔：本轮有效的交牌数（摸牌数 / 灵能 +n） */
export function heroHuairouN(st: GameState, p: PlayerId): number {
  if (!hasHeroSkill(st, p, '怀柔')) return 0;
  const sk = heroSk(st, p);
  return sk.huairouUntilTurn >= st.turn ? sk.huairouN : 0;
}

/** 抽牌阶段的额外摸牌：萧何·攀龙 +1，晏婴·怀柔 +n */
export function heroDrawBonus(st: GameState, p: PlayerId): number {
  let n = 0;
  if (hasHeroSkill(st, p, '攀龙')) n += 1;
  n += heroHuairouN(st, p);
  return n;
}

/** 鲁班·机巧：每装备一件，手牌上限 +1（按场上装备数派生） */
export function heroHandLimitBonus(st: GameState, p: PlayerId): number {
  if (!hasHeroSkill(st, p, '机巧')) return 0;
  return st.p[p].field.filter((c) => st.category(c) === 'equip').length;
}

/**
 * 无视阶数限制（罪资 3 阶 / 女书「笺等阶全同」）。
 * 返回 true = 这张牌不受等阶门槛限制。
 */
export function heroIgnoreTier(st: GameState, p: PlayerId, card: CardId): boolean {
  const sk = heroSk(st, p);
  if (sk.ignoreTierTurn !== st.turn) return false;
  // 罪资："每种类型限一张" —— 用 used 记这一回合已经免过哪几类
  if (sk.used[`罪资·免阶·${st.category(card)}`] === st.turn) return false;
  return true;
}

/** 罪资免阶用掉一次（打出时登记，同一类型本回合只能免一张） */
export function markTierFreeUsed(st: GameState, p: PlayerId, card: CardId): void {
  heroSk(st, p).used[`罪资·免阶·${st.category(card)}`] = st.turn;
}

/** 萧何·攀龙「本回合造成伤害 +50%（向上取整）」 */
export function heroDamageMul(st: GameState, attacker: PlayerId | null, x: number): number {
  if (attacker == null) return x;
  const sk = heroSk(st, attacker);
  if (!hasHeroSkill(st, attacker, '攀龙') || sk.dmgUpTurn !== st.turn) return x;
  const add = ceilInt(x * 0.5);
  st.say(`【攀龙】本回合造成伤害 +50% → ${x + add}`);
  return x + add;
}

/**
 * 萧何·文心：一回合内造成 / 受到的伤害累计 ≥18 时固定至 18。
 *
 * `dir` = 'dealt' 看"本回合造成的伤害"，'taken' 看"本回合受到的伤害"。
 * 用户 2026-10-21 确认「本回合累计封顶 18」，所以截断到"刚好凑满 18"。
 */
export function heroDamageCap(
  st: GameState,
  p: PlayerId,
  x: number,
  dir: 'dealt' | 'taken',
): number {
  if (!hasHeroSkill(st, p, '文心')) return x;
  const ps = st.p[p];
  const acc = dir === 'dealt' ? ps.stats.dmgDealt : ps.stats.dmgTaken;
  const cap = 18;
  if (acc >= cap) {
    st.say(`【文心】本回合${dir === 'dealt' ? '造成' : '受到'}的伤害已达 ${cap}，本次归零`);
    return 0;
  }
  if (acc + x <= cap) return x;
  const cut = cap - acc;
  st.say(`【文心】累计${dir === 'dealt' ? '造成' : '受到'}伤害封顶 ${cap}：${x} → ${cut}`);
  return cut;
}

/** 文心触发（累计刚好到 18）：回 1 灵能 + 抽 1 张，每回合一次 */
export function heroWenxinTrigger(st: GameState, p: PlayerId): void {
  if (!hasHeroSkill(st, p, '文心')) return;
  const sk = heroSk(st, p);
  const ps = st.p[p];
  if (ps.stats.dmgDealt < 18 && ps.stats.dmgTaken < 18) return;
  if (sk.wenxinTurn === st.turn) return;
  sk.wenxinTurn = st.turn;
  st.restoreEnergy(p, 1);
  st.draw(p, 1);
  st.say('【文心】本回合伤害累计达到 18 → 恢复 1 灵能并抽 1 张');
}
