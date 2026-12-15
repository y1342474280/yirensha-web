/**
 * 【冰蟾毒息】—— 状态 / 减益 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.冰蟾毒息。
 */

import { other } from '../../types';
import type { PlayerId } from '../../types';
import { defineCard } from '../spec';

export const bingChanDuXi = defineCard({
  name: '冰蟾毒息',
  clauses: [{ text: '灵能上限减1', status: 'implemented', mount: 'main' }],

  main: {
    async run({ st, link }) {
      /*
       * ⚠ 这是减益卡：落在**对手**状态区，扣的必须是对手的上限。
       *   早先读 `link.caster`，结果每次都是发动者自己 −1。
       */
      const p = (link.payload?.placeTo as PlayerId | undefined) ?? other(link.caster);
      st.p[p].energyMax = Math.max(0, st.p[p].energyMax - 1);
      st.p[p].energy = Math.min(st.p[p].energy, st.p[p].energyMax);
      st.say(`【冰蟾毒息】对方灵能上限 −1（现 ${st.p[p].energyMax}）`);
    },
  },
});
