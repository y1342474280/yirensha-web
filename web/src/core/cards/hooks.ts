/**
 * 引擎调用卡模块的唯一入口（离场 / 攻击后被动 / 宣告预估伤害）。
 *
 * 这些钩子在引擎的同步流程里被调用，拿不到 `EngineIO`；模块实现必须
 * 保持"不做提问"（原实现也没有问）。
 */

import type { CardId } from '../types';
import type { GameState } from '../state';
import { CARD_MODULES } from './index';
import type { AttackResolvedCtx, EnterFieldCtx, LeaveCtx } from './spec';

/** 离场触发（原 state.onLeave 的卡名分支）：按卡名找模块，命中才结算 */
export function runLeaveHooks(a: LeaveCtx): void {
  const m = CARD_MODULES.find((x) => x.name === a.st.name(a.card));
  const hook = m?.leave;
  if (!hook) return;
  if (a.to !== 'grave') return;
  if (hook.when && !hook.when(a)) return;
  hook.run(a);
}

/** 上场触发（原 state.placeToField 的卡名分支）：任何进场路径都会走到 */
export function runEnterFieldHooks(a: EnterFieldCtx): void {
  const m = CARD_MODULES.find((x) => x.name === a.st.name(a.card));
  m?.timing?.enterField?.(a);
}

/** 攻击伤害结算后的被动（原 rules.resolveAttack 的 wNames 分支） */
export function invokeAttackPassives(a: AttackResolvedCtx): void {
  for (const m of CARD_MODULES) m.passive?.onAttackResolved?.(a);
}

/**
 * 场上持续修正：灵能上限（`GameState.energyMaxMod` 的数据来源）。
 *
 * 过滤（无效/免疫）由 `GameState` 统一做，这里只把这张牌模块里声明的
 * 修正值交出来 —— 模块没声明就是 0。
 */
export function passiveEnergyMaxMod(st: GameState, card: CardId): number {
  const m = CARD_MODULES.find((x) => x.name === st.name(card));
  return m?.passive?.energyMaxMod?.(st, card) ?? 0;
}

/** 宣告时是否必须先选伤害目标（原 rules.PRE_DECLARED_DAMAGE） */
export function modulePreDeclaredDamage(name: string): boolean {
  return CARD_MODULES.some((m) => m.name === name && m.main?.preDeclaredDamage === true);
}

/** 宣告提示里的预估伤害（原 rules.ts 的 `name === "星陨"` 特判） */
export function moduleDamagePreview(
  st: GameState,
  name: string,
  card: CardId,
): number | undefined {
  return CARD_MODULES.find((m) => m.name === name)?.main?.previewDamage?.(st, card);
}
