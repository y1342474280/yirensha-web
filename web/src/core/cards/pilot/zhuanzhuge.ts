/**
 * 【转珠舸】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main + keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.转珠舸。
 */

import type { PlayerId } from '../../types';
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
        title: '【转珠舸】选择两张状态牌交换位置（需敌我各一张）',
        cards: pool,
        labels: pool.map((c) => `P${st.cards[c].zoneOwner}【${st.name(c)}】`),
        min: 2,
        max: 2,
        optional: false,
      });
      const [a, b] = picked.length >= 2 ? picked : pool.slice(0, 2);
      if (a === b) return;
      const pa = st.cards[a].zoneOwner;
      const pb = st.cards[b].zoneOwner;
      if (pa === pb) {
        // 卡面写「敌我场上的两张」：同一方两张牌"换位置"没有可观察结果。
        st.say(`【转珠舸】两张牌都在 P${pa} 场上，不是「敌我」各一张，效果不成立`);
        return;
      }
      /*
       * 交换位置 = 两张牌都**没有离开场上**（zone 仍是 field），只是控制权
       * 互换，所以不跑 `onLeave`（那会把"状态消失"类效果误触发）。
       *
       * 但也不能像以前那样只改 `zoneOwner`：那绕开了入场钩子、槽位规则，
       * 并且让【冰蟾毒息】这类"持续减益"留在原玩家身上。改走 `placeToField`
       * 后，有效灵能上限等"按场上状态派生"的效果会随控制权重新计算。
       *
       * 交换必须是**一次原子移动**：两次 `placeToField` 的中间态会各结算一次
       * 上限下降（两张【冰蟾毒息】互换时 P0 先被扣 1、P1 再被扣 1），交换完
       * 净上限没变、灵能却少了 1。所以先记下交换前的灵能与上限，落位后只按
       * **净变化**重算一次 —— 规则与 placeToField 的单次钳位一致：上限降了
       * 只扣"原本在上限里的那一级"，超额灵能与上限回升都不动。
       */
      const before = ([0, 1] as PlayerId[]).map((q) => ({
        energy: st.p[q].energy,
        max: st.effectiveEnergyMax(q),
      }));
      st.placeToField(a, pb);
      st.placeToField(b, pa);
      for (const q of [0, 1] as PlayerId[]) {
        const was = before[q];
        const nowMax = st.effectiveEnergyMax(q);
        if (nowMax >= was.max) {
          st.p[q].energy = was.energy; // 上限没降：撤销中间态造成的扣减
          continue;
        }
        const excess = Math.max(0, was.energy - was.max);
        st.p[q].energy = Math.min(was.energy, nowMax + excess);
      }
      st.say(`【转珠舸】交换【${st.name(a)}】（→ P${pb}）与【${st.name(b)}】（→ P${pa}）`);
    },
  },
});
