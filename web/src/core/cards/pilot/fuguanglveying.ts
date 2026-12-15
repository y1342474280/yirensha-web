/**
 * 【浮光掠影】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）。
 * 迁移前位置：`effects.ts` EFFECTS.浮光掠影 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { defineCard } from '../spec';

export const fuGuangLveYing = defineCard({
  name: '浮光掠影',
  clauses: [
    { text: '抽一张牌，造成5点伤害', status: 'implemented', mount: 'main' },
    { text: '连击：恢复所有灵能', status: 'implemented', mount: 'main' },
  ],

  main: {
    preDeclaredDamage: true,
    async run({ st, io, link }) {
      const p = link.caster;
      st.draw(p, 1);
      const t = await linkedDamageTarget(st, io, link, 5);
      await dealDamage(st, io, p, t, 5, { kind: 'spell', source: link.card });
      if (st.playedThisTurn.length > 1) {
        st.refillEnergy(p);
        st.say(`【浮光掠影】连击：恢复所有灵能 → ${st.p[p].energy}`);
      }
    },
  },
});
