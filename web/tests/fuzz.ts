/**
 * 随机对局压力测试（fuzz）。
 *
 * 目的不是验证"某条规则对不对"，而是验证"怎么乱点都不会崩"。
 * 每局随机出牌、随机响应、随机选目标，跑完之后检查状态不变量。
 *
 * 共享的 RandomIO / 不变量检查在 harness.ts（全卡池压力测试也要用）。
 */

import { Engine, attackTargets, canPlay } from '../src/core/rules';
import { CardId, PlayerId } from '../src/core/types';
import { recomputeAuras } from '../src/core/effects';
import { RandomIO, checkInvariants } from './harness';
import { heroList } from '../src/core/heroes';
import { heroActives } from '../src/core/heroSkills';

declare const process: { exit(code: number): never; argv: string[] };

const GAMES = Number(process.argv?.[2] ?? 120);
const MAX_TURNS = 30;
let totalTurns = 0;
let totalActions = 0;
const problems: string[] = [];
let finished = 0;

for (let g = 0; g < GAMES; g++) {
  const io = new RandomIO(g * 7919 + 13, 0.4);
  let eng: Engine;
  try {
    eng = new Engine(g * 104729 + 7, io);
  } catch (e) {
    problems.push(`对局 ${g}: 初始化崩溃 ${(e as Error).message}`);
    continue;
  }
  // 半数局允许未实现卡：占位路径（"⚠效果尚未实现"）也要在随机对局里被踩。
  // 默认牌堆已是全卡池（setup 的 FULL_POOL），213 张未实现卡都在牌堆里。
  eng.st.allowUnimplemented = g % 2 === 0;
  /*
   * 英雄（2026-10-21）：每局给双方随机派一个英雄，让 11 个英雄的技能路径
   * 都进随机对局。不加这段的话英雄代码在 fuzz 里一行都跑不到 ——
   * "没崩"就变成了"没测"。
   */
  const hs = heroList();
  eng.st.assignHero(0, hs[g % hs.length]);
  eng.st.assignHero(1, hs[(g + 4) % hs.length]);

  try {
    for (let t = 0; t < MAX_TURNS; t++) {
      if (eng.st.gameOver != null) break;
      await eng.beginTurn();
      totalTurns++;

      // 出牌阶段：随机动作，直到灵能耗尽或随机放弃
      let guard = 0;
      while (eng.st.phase === 'play' && eng.st.gameOver == null && guard++ < 40) {
        const p = eng.st.active;
        const playable = eng.st.p[p].hand.filter((c) => canPlay(eng.st, p, c).ok);
        const roll = io.rng.range(100);
        totalActions++;

        if (roll < 70 && playable.length > 0) {
          const c = playable[io.rng.range(playable.length)];
          await eng.playCard(c);
        } else if (roll < 88) {
          const w = eng.st.weaponOf(p);
          if (w != null) {
            const { targets } = attackTargets(eng.st, p);
            await eng.attack(targets[io.rng.range(targets.length)]);
          } else break;
        } else if (roll < 94) {
          // 英雄主动技：随机点一个当前可用的
          const acts = heroActives(eng.st, p).filter((a) => a.ok);
          if (acts.length === 0) break;
          await eng.useHeroSkill(p, acts[io.rng.range(acts.length)].name);
        } else {
          break;
        }
        if (eng.st.p[p].energy <= 0 && !eng.st.p[p].swiftCharge) break;
      }

      if (eng.st.gameOver != null) break;
      if (eng.st.phase === 'play') await eng.endTurn();
      recomputeAuras(eng.st);

      const bad = checkInvariants(eng, `局${g} 回合${t}`);
      if (bad.length) {
        problems.push(...bad.slice(0, 3));
        break;
      }
    }
    if (eng.st.gameOver != null) finished++;
  } catch (e) {
    const err = e as Error;
    // 打印 4 层栈：只打 1 层时错误都停在 GameState.name，看不出是谁调的
    const frames = (err.stack ?? '').split('\n').slice(1, 5).join('\n   ');
    problems.push(`对局 ${g} 崩溃：${err.message}\n   ${frames}`);
  }
}

console.log(`跑了 ${GAMES} 局，共 ${totalTurns} 回合、${totalActions} 次操作`);
console.log(`分出胜负 ${finished} 局`);
if (problems.length === 0) {
  console.log('\n✓ 没有崩溃，所有状态不变量成立');
} else {
  console.log(`\n✗ 发现 ${problems.length} 个问题：`);
  for (const p of problems.slice(0, 20)) console.log('  - ' + p);
  process.exit(1);
}
