/**
 * 【盛放】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main + keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.盛放。
 */

import { grantArmor } from '../../combat';
import { defineCard } from '../spec';

export const shengFang = defineCard({
  name: '盛放',
  clauses: [
    { text: '瞬发', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：本回合第一张免费' },
    { text: '抽3张牌，获得等同手牌数量的护甲', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, link }) {
      const p = link.caster;
      st.draw(p, 3);
      const n = st.p[p].hand.length;
      grantArmor(st, p, n);
      st.say(`【盛放】抽 3 张，手牌 ${n} 张 → 获得 ${n} 点护甲`);
    },
  },
});
