/**
 * 【提萃】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.提萃。
 */

import { defineCard } from '../spec';

export const tiCui = defineCard({
  name: '提萃',
  clauses: [
    { text: '查看牌顶三张牌，选择一张加入，其余送去墓地', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      const n = Math.min(3, st.p[p].deck.length);
      if (n === 0) {
        st.say('【提萃】牌堆为空');
        return;
      }
      const viewed = st.p[p].deck.splice(0, n);
      const picked = await io.askPick(p, {
        title: '【提萃】选择 1 张加入手牌',
        cards: viewed,
        labels: viewed.map((c) => `${st.name(c)}（${st.effectiveTier(c)} 阶）`),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? viewed[0];
      st.place(c, 'hand', p);
      for (const x of viewed) if (x !== c) st.toGrave(x);
      st.say(`【提萃】将【${st.name(c)}】加入手牌，其余 ${viewed.length - 1} 张送去墓地`);
    },
  },
});
