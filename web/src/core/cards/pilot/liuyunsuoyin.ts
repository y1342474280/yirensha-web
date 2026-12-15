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
        for (let i = 0; i < 4; i++) {
          const c = st.p[q].deck.shift();
          if (c == null) break;
          if (st.category(c) === 'spell') spells += 1;
          st.toGrave(c);
        }
      }
      healPlayer(st, p, spells);
      st.say(`【流云索阴】双方各送墓 4 张，其中法术 ${spells} 张 → 恢复 ${spells} 点生命`);
    },
  },
});
