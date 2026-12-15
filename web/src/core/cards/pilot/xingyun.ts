/**
 * 【星陨】—— 法术 / 吟唱 / 一阶。
 *
 * 覆盖挂载点：main（含宣告预估伤害）。
 * 迁移前散落位置：`effects.ts` EFFECTS.星陨 + `rules.ts` 的
 * `name === "星陨"` 预估伤害特判 + `PRE_DECLARED_DAMAGE` 名单。
 */

import { dealDamage } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { defineCard } from '../spec';

export const xingYun = defineCard({
  name: '星陨',
  clauses: [{ text: '对对方造成6伤害', status: 'implemented', mount: 'main' }],
  main: {
    preDeclaredDamage: true,
    // 【共鸣·星尘祈愿】给这张星陨实例的 counter 永久 +4，预估伤害要算进去。
    previewDamage: (st, card) => 6 + st.cards[card].counter,
    async run({ st, io, link }) {
      const boost = link.card != null ? st.cards[link.card].counter : 0;
      const damage = 6 + boost;
      const t = await linkedDamageTarget(st, io, link, damage);
      await dealDamage(st, io, link.caster, t, damage, { kind: 'spell', source: link.card });
    },
  },
});
