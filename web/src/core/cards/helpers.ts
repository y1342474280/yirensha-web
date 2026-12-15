/**
 * 卡模块共用的小工具（从 ember.ts 原样抽出）。
 *
 * 只有真正的"跨卡重复"才放这里；卡自己的语义必须留在卡模块里，
 * 否则又变成新的集中式分支。
 */

import type { EngineIO } from '../io';
import { hiddenHandLabels } from '../io';
import { heroAtkBonus } from '../heroMods';
import type { GameState } from '../state';
import type { CardId, PlayerId } from '../types';

/** 某方墓地里的牌 */
export const graveOf = (st: GameState, p: PlayerId): CardId[] =>
  st.p[p].grave.filter((c) => st.cards[c].zone === 'grave');

/**
 * 总攻击力 = 基础攻击力 + 浴血 + 武器攻击力（docs/rules/英雄.md）。
 * 乌从欲、借力打力等所有读"攻击力"的卡共用这一处，不再各写一份。
 */
export function attackPower(st: GameState, p: PlayerId): number {
  const w = st.weaponOf(p);
  return st.p[p].baseAtk + heroAtkBonus(st, p) + (w != null ? st.cards[w].atk : 0);
}

/** 圆满：三类等阶全满 3 阶，**计入临时提升**（潜能爆发那类，v2.3 明确） */
export function isYuanman(st: GameState, p: PlayerId): boolean {
  const t = st.p[p].tiers;
  const b = st.p[p].tierBoost;
  return t.spell + b >= 3 && t.equip + b >= 3 && t.status + b >= 3;
}

/** 从一组卡里问玩家选一张 */
export async function pickOne(
  st: GameState,
  io: EngineIO,
  p: PlayerId,
  title: string,
  pool: CardId[],
  /** 对手手牌保密（用户 2026-10-22）：标签换成"保密，当前不可见"，盲选 */
  hidden = false,
): Promise<CardId | null> {
  if (pool.length === 0) return null;
  const picked = await io.askPick(p, {
    title,
    cards: [...pool],
    labels: hidden ? hiddenHandLabels(pool.length) : pool.map((c) => st.name(c)),
    min: 1,
    max: 1,
    optional: false,
  });
  return picked[0] ?? pool[0];
}
