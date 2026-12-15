/**
 * 【转珠舸】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main + keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.转珠舸。
 */

import { defineCard } from '../spec';

export const zhuanZhuGe = defineCard({
  name: '转珠舸',
  clauses: [
    { text: '瞬发', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：本回合第一张免费' },
    { text: '选择敌我场上的两张状态牌，交换它们的位置', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const pool = [...st.statusesOf(0), ...st.statusesOf(1)];
      if (pool.length < 2) {
        st.say('【转珠舸】场上状态牌不足 2 张，效果不成立');
        return;
      }
      const picked = await io.askPick(link.caster, {
        title: '【转珠舸】选择两张状态牌交换位置',
        cards: pool,
        labels: pool.map((c) => `P${st.cards[c].zoneOwner}【${st.name(c)}】`),
        min: 2,
        max: 2,
        optional: false,
      });
      const [a, b] = picked.length >= 2 ? picked : pool.slice(0, 2);
      const pa = st.cards[a].zoneOwner;
      const pb = st.cards[b].zoneOwner;
      st.place(a, 'field', pb);
      st.place(b, 'field', pa);
      st.say(`【转珠舸】交换【${st.name(a)}】（→ P${pb}）与【${st.name(b)}】（→ P${pa}）`);
    },
  },
});
