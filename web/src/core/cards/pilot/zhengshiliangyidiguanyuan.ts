/**
 * 【正始两仪·帝观元】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.正始两仪·帝观元。
 */

import { other } from '../../types';
import { defineCard } from '../spec';

export const zhengShiLiangYiDiGuanYuan = defineCard({
  name: '正始两仪·帝观元',
  clauses: [
    {
      text: '将所有手牌交给对手，然后对手暗置任意数量的手牌，你选择一项：1.获得其暗置的手牌',
      status: 'implemented',
      mount: 'main',
    },
    { text: '2.获得其未暗置的手牌', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      const opp = other(p);
      const myHand = [...st.p[p].hand];
      for (const c of myHand) st.place(c, 'hand', opp);
      st.say(`【帝观元】P${p} 的 ${myHand.length} 张手牌全部交给对手`);
      const oppHand = [...st.p[opp].hand];
      if (oppHand.length === 0) {
        st.say('【帝观元】对手没有手牌，效果结束');
        return;
      }
      const picked = await io.askPick(opp, {
        title: '【帝观元】暗置任意数量的手牌（不公开）',
        cards: oppHand,
        labels: oppHand.map((c) => st.name(c)),
        min: 0,
        max: oppHand.length,
        optional: true,
      });
      const hidden = new Set(picked);
      const idx = await io.askChoice(p, {
        title: '【帝观元】获得哪一部分？',
        options: [`获得暗置的手牌（${hidden.size} 张）`, `获得未暗置的手牌（${oppHand.length - hidden.size} 张）`],
      });
      const targets = oppHand.filter((c) => (idx === 0) === hidden.has(c));
      for (const c of targets) st.place(c, 'hand', p);
      st.say(`【帝观元】P${p} 获得了 ${targets.length} 张手牌`);
    },
  },
});
