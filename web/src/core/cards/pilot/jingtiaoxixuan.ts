/**
 * 【精挑细选】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.精挑细选。
 */

import { defineCard } from '../spec';

export const jingTiaoXiXuan = defineCard({
  name: '精挑细选',
  clauses: [
    { text: '将两张牌洗回牌堆，抽取三张牌', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      const hand = [...st.p[p].hand];
      if (hand.length > 0) {
        const n = Math.min(2, hand.length);
        const picked = await io.askPick(p, {
          title: `【精挑细选】选择 ${n} 张洗回牌堆`,
          cards: hand,
          labels: hand.map((c) => st.name(c)),
          min: n,
          max: n,
          optional: false,
        });
        const back = picked.length > 0 ? picked : hand.slice(0, n);
        for (const c of back) st.place(c, 'deck', p);
        st.rng.shuffle(st.p[p].deck);
        st.say(`【精挑细选】${back.length} 张洗回牌堆`);
      }
      st.draw(p, 3);
      st.say('【精挑细选】抽 3 张牌');
    },
  },
});
