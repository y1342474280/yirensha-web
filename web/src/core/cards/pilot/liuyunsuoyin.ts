/**
 * 【流云索阴】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.流云索阴。
 */

import { healPlayer } from '../../combat';
import type { PlayerId } from '../../types';
import { defineCard } from '../spec';

export const liuYunSuoYin = defineCard({
  name: '流云索阴',
  clauses: [
    {
      text: '双方各自将牌顶4张牌送去墓地，自己恢复法术牌数量之和的生命值',
      status: 'implemented',
      mount: 'main',
    },
  ],

  main: {
    async run({ st, link }) {
      const p = link.caster;
      let spells = 0;
      for (const q of [0, 1] as PlayerId[]) {
        /*
         * 用 `slice` 取牌顶 4 张、交给 `toGrave` 逐张结算，而不是先 `shift`：
         * 「无法被破坏」的牌（【伏魔金钵】）会被 `toGrave` 拒绝，先摘走就会
         * 变成不在牌堆数组里的孤儿。送不走的牌留在原处，也不计入恢复量
         * （它没有被送去墓地）。
         */
        for (const c of st.p[q].deck.slice(0, 4)) {
          const isSpell = st.category(c) === 'spell';
          st.toGrave(c);
          if (isSpell && st.cards[c].zone !== 'deck') spells += 1;
        }
      }
      healPlayer(st, p, spells);
      st.say(`【流云索阴】双方各送墓 4 张，其中法术 ${spells} 张 → 恢复 ${spells} 点生命`);
    },
  },
});
