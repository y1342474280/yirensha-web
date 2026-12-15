/**
 * 【馈赠】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）。
 * 迁移前位置：`effects.ts` EFFECTS.馈赠 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { other } from '../../types';
import { defineCard } from '../spec';

export const kuiZeng = defineCard({
  name: '馈赠',
  clauses: [
    { text: '对方抽一张牌，受到8点伤害', status: 'implemented', mount: 'main' },
    { text: '连击：此伤害获得贯通', status: 'implemented', mount: 'main' },
  ],

  main: {
    preDeclaredDamage: true,
    async run({ st, io, link }) {
      const p = link.caster;
      const opp = other(p);
      st.draw(opp, 1);
      st.say('【馈赠】对方抽 1 张牌');
      const trample = st.playedThisTurn.length > 1;
      if (trample) st.say('【馈赠】连击：此伤害获得贯通');
      const t = await linkedDamageTarget(st, io, link);
      await dealDamage(st, io, p, t, 8, { kind: 'spell', trample, source: link.card });
    },
  },
});
