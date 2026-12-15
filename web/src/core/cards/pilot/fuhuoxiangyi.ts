/**
 * 【福祸相依】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main + keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.福祸相依。
 */

import { rollFortune } from '../../fortune';
import { defineCard } from '../spec';

export const fuHuoXiangYi = defineCard({
  name: '福祸相依',
  clauses: [
    { text: '瞬发', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：本回合第一张免费' },
    { text: '将自己一张牌送去墓地', status: 'implemented', mount: 'main' },
    { text: '运势4：抽两张牌', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      // "将自己一张牌"没限定区域 —— 手牌和场上都能送，问玩家
      const pool = [...st.p[p].hand, ...st.p[p].field];
      if (pool.length === 0) {
        st.say('【福祸相依】自己没有可送去墓地的牌');
      } else {
        const picked = await io.askPick(p, {
          title: '【福祸相依】将自己一张牌送去墓地',
          cards: pool,
          labels: pool.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? pool[0];
        st.toGrave(c);
        st.say(`【福祸相依】【${st.name(c)}】送去墓地`);
      }
      const r = await rollFortune(st, io, p, 4, { label: '福祸相依' });
      if (r.success) {
        st.draw(p, 2);
        st.say('【福祸相依】抽 2 张牌');
      }
    },
  },
});
