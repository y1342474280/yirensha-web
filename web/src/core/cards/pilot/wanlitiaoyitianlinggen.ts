/**
 * 【万里挑一·天灵根】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.万里挑一·天灵根。
 */

import { defineCard } from '../spec';

export const wanLiTiaoYiTianLingGen = defineCard({
  name: '万里挑一·天灵根',
  clauses: [
    { text: '本局游戏中灵能上限永久加1，获得3点灵能', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, link }) {
      const p = link.caster;
      st.p[p].energyMax += 1;
      st.gainEnergy(p, 3);
      st.say(
        `【万里挑一·天灵根】灵能上限永久 +1（现 ${st.p[p].energyMax}），获得 3 点灵能 → ${st.p[p].energy}`,
      );
    },
  },
});
