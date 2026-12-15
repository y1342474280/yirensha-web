/**
 * 【剔骨】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）。
 * 迁移前位置：`effects.ts` EFFECTS.剔骨 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { defineCard } from '../spec';

export const tiGu = defineCard({
  name: '剔骨',
  clauses: [
    { text: '对对方造成5点伤害，连击：额外造成2点伤害', status: 'implemented', mount: 'main' },
    { text: '聚神：额外再造成2点伤害', status: 'implemented', mount: 'main' },
  ],

  main: {
    preDeclaredDamage: true,
    async run({ st, io, link }) {
      const p = link.caster;
      let dmg = 5;
      if (st.playedThisTurn.length > 1) {
        dmg += 2;
        st.say('【剔骨】连击：伤害 +2');
      }
      if (link.payload.jushen) {
        dmg += 2;
        st.say('【剔骨】聚神：伤害再 +2');
      }
      const t = await linkedDamageTarget(st, io, link);
      await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card });
    },
  },
});
