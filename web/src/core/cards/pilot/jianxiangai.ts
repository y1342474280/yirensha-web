/**
 * 【兼相爱】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main + keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.兼相爱。
 */

import { healPlayer } from '../../combat';
import { rollFortune } from '../../fortune';
import type { PlayerId } from '../../types';
import { defineCard } from '../spec';

export const jianXiangAi = defineCard({
  name: '兼相爱',
  clauses: [
    { text: '瞬发', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：本回合第一张免费' },
    { text: '双方抽一张牌，恢复4点生命值', status: 'implemented', mount: 'main' },
    { text: '运势5，自己额外抽一张牌并获得1点灵能', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      for (const q of [0, 1] as PlayerId[]) st.draw(q, 1);
      st.say('【兼相爱】双方各抽 1 张牌');
      for (const q of [0, 1] as PlayerId[]) healPlayer(st, q, 4);
      st.say('【兼相爱】双方各恢复 4 点生命');
      const r = await rollFortune(st, io, p, 5, { label: '兼相爱' });
      if (r.success) {
        st.draw(p, 1);
        st.gainEnergy(p, 1);
        st.say('【兼相爱】运势 ≥5：自己额外抽 1 张并获得 1 点灵能');
      }
    },
  },
});
