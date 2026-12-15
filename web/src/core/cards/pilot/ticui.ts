/**
 * 【提萃】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.提萃。
 *
 * 未决（设计口径，本轮不动）：本卡没有走 `fortune.scry` 管线，因此
 * "查看牌顶三张"不触发占卜关键词（【如重浊】禁占卜、【心狩眼明·百目鬼】
 * 占卜计数、【斛量灾】占卜数量 +1、【靡毒】占卜易伤）与 7.8.4 发现效果。
 * 卡面只写"查看"没写"占卜"；`docs/rules/裁决表.md` Q-B 把它归为
 * "普通占卜类（只暴露 3 张）"，但那是暴露口径、不是占卜口径。
 * 若裁定走 scry，还需要解决"牌顶三张里被 scry 放到牌堆底的牌算不算
 * 「其余送去墓地」"—— 直接套用 scry 会让玩家把牌藏到牌堆底躲开墓地，
 * 与卡面"其余送去墓地"冲突。因此保留现实现，待设计裁定。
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
      /*
       * 先 `slice` 查看而不是 `splice` 摘走：
       * 「其余送去墓地」要靠 `toGrave` 结算，而有的牌**拒绝被破坏**
       * （【伏魔金钵】"这张牌无法被破坏"）。以前先 splice 再 toGrave，
       * 被拒绝的牌就悬空成 "zone=deck 但不在牌堆数组里" 的孤儿。
       * 现在牌留在原处，送不走的就继续躺在牌堆顶。
       */
      const viewed = st.p[p].deck.slice(0, n);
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
