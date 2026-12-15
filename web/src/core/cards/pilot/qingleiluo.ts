/**
 * 【轻雷落】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）。
 * 迁移前位置：`effects.ts` EFFECTS.轻雷落 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { defineCard } from '../spec';

export const qingLeiLuo = defineCard({
  name: '轻雷落',
  clauses: [
    { text: '造成8点伤害，连击：恢复1点灵能', status: 'implemented', mount: 'main' },
  ],

  main: {
    preDeclaredDamage: true,
    async run({ st, io, link }) {
      const p = link.caster;
      const t = await linkedDamageTarget(st, io, link);
      await dealDamage(st, io, p, t, 8, { kind: 'spell', source: link.card });
      if (st.playedThisTurn.length > 1) {
        st.restoreEnergy(p, 1); // 恢复（截断）
        st.say(`【轻雷落】连击：恢复 1 点灵能 → ${st.p[p].energy}`);
      }
    },
  },
});
