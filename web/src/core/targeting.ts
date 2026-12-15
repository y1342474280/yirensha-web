/**
 * 法术/状态伤害的目标选择（从 effects.ts 原样抽出）。
 *
 * 抽出的原因不是"想拆文件"，而是为了让 `cards/` 下的卡模块能调用
 * `linkedDamageTarget` 而不 import `effects.ts` —— 适配器
 * `effects.ts` 要 import `cards/index.ts` 汇总注册表，反过来再 import
 * 就会成环。目标选择只依赖 state/types，是天然的叶子模块。
 */

import type { EngineIO } from './io';
import type { GameState } from './state';
import type { ChainLink, PlayerId, Target } from './types';
import { other } from './types';

/**
 * 法术/状态伤害可选的目标 = 对方英雄 + 对方的**宝具**。
 *
 * ⚠ 武器不在其中（R-56，2026-10-19 用户修订）：
 *   武器的耐久只能通过「被攻击」消耗 1 点来降低，不能成为法术的对象。
 *   所以法术目标与攻击目标**不是同一个集合** —— 攻击可以打武器，法术不行。
 */
export function damageTargets(st: GameState, caster: PlayerId): { targets: Target[]; labels: string[] } {
  const opp = other(caster);
  const targets: Target[] = [{ kind: 'hero', player: opp }];
  const labels = [`P${opp} 英雄 (${st.p[opp].hp}HP)`];
  for (const id of st.p[opp].field) {
    if (st.sub(id) !== '宝具') continue;
    // 帷幕（2026-12-02 补齐词条）：无法成为对方法术牌目标 ——
    // 这里列出的本来就是对方的宝具、施法者是对方视角，命中即过滤
    if (st.hasKw(id, '帷幕')) continue;
    targets.push({ kind: 'equip', card: id });
    labels.push(`【${st.name(id)}】宝具 耐久 ${Math.max(0, st.cards[id].dur)}`);
  }
  return { targets, labels };
}

export async function askDamageTarget(
  st: GameState,
  io: EngineIO,
  caster: PlayerId,
  title: string,
  damage?: number,
): Promise<Target> {
  const { targets, labels } = damageTargets(st, caster);
  const picked = await io.askTarget(caster, { title, targets, labels, optional: false, damage });
  return picked != null && targets.some((t) => sameDamageTarget(t, picked)) ? picked : targets[0];
}

function sameDamageTarget(a: Target, b: Target): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'hero' && b.kind === 'hero') return a.player === b.player;
  return a.kind === 'equip' && b.kind === 'equip' && a.card === b.card;
}

/** 目标可能在连锁响应中离场；失效后必须重新选择，不能结算到墓地实例上。 */
export async function resolveDamageTarget(
  st: GameState,
  io: EngineIO,
  caster: PlayerId,
  target: Target | null | undefined,
  title: string,
  damage?: number,
): Promise<Target> {
  const { targets } = damageTargets(st, caster);
  if (target != null && targets.some((t) => sameDamageTarget(t, target))) return target;
  return askDamageTarget(st, io, caster, title, damage);
}

export async function linkedDamageTarget(
  st: GameState,
  io: EngineIO,
  link: ChainLink,
  damage?: number,
): Promise<Target> {
  const target = await resolveDamageTarget(st, io, link.caster, link.target, `【${link.name}】选择伤害目标`, damage);
  // 多段伤害共用目标；若下一段前目标离场，下一次调用会重新询问并覆盖。
  link.target = target;
  return target;
}
