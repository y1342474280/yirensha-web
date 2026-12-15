/**
 * 【乌从欲】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）。
 * 迁移前位置：`effects.ts` EFFECTS.乌从欲 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { defineCard } from '../spec';

export const wuCongYu = defineCard({
  name: '乌从欲',
  clauses: [
    { text: '造成3+攻击力的伤害，抽取实际伤害值/5的牌', status: 'implemented', mount: 'main' },
  ],

  main: {
    preDeclaredDamage: true,
    async run({ st, io, link }) {
      const p = link.caster;
      const w = st.weaponOf(p);
      const atk = w != null ? st.cards[w].atk : st.p[p].baseAtk;
      const dmg = 3 + atk;
      st.say(`【乌从欲】3 + 攻击力 ${atk} → ${dmg} 点伤害`);
      const t = await linkedDamageTarget(st, io, link);
      const res = await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card });
      const drawN = Math.floor(res.dealt / 5);
      if (drawN > 0) {
        st.draw(p, drawN);
        st.say(`【乌从欲】实际伤害 ${res.dealt} → 抽 ${drawN} 张牌`);
      }
    },
  },
});
