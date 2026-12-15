/**
 * 【地巫祝】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.地巫祝。
 */

import { healPlayer } from '../../combat';
import type { PlayerId } from '../../types';
import { isYuanman } from '../helpers';
import { defineCard } from '../spec';

export const diWuZhu = defineCard({
  name: '地巫祝',
  clauses: [
    { text: '双方恢复6点生命', status: 'implemented', mount: 'main' },
    { text: '超出上限的恢复改为增加等量易伤', status: 'implemented', mount: 'main' },
    { text: '圆满：效果翻倍', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, link }) {
      const p = link.caster;
      const amount = isYuanman(st, p) ? 12 : 6;
      if (amount === 12) st.say('【地巫祝·圆满】效果翻倍（各恢复 12）');
      for (const q of [0, 1] as PlayerId[]) {
        const healed = healPlayer(st, q, amount);
        const over = amount - healed;
        if (over > 0) {
          st.grantVuln(q, over, '地巫祝');
        }
      }
    },
  },
});
