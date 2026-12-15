/**
 * 【开悟禅杖】—— 装备 / 武器 / 二阶。
 *
 * 覆盖挂载点：timing.enterField（装备时抽2张牌）+ keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.开悟禅杖。
 *
 * 卡面「装备时抽2张牌」说的是**进场这一刻**，不是"从手牌打出"：
 * 只挂 `main` 时，被【调杼柚】从手牌/除外区换上场就不抽牌（main 不结算）。
 * 挂到 `placeToField` 的入场钩子后，手牌打出、调杼柚换上场、融合/复制
 * 等所有进场路径都会结算；被无效的装备不会进场，因此也不会抽牌。
 */

import { defineCard } from '../spec';

export const kaiWuChanZhang = defineCard({
  name: '开悟禅杖',
  clauses: [
    { text: '瞬发', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：本回合第一张免费' },
    { text: '装备时抽2张牌', status: 'implemented', mount: 'timing' },
  ],

  // 装备牌"打出"本身没有额外结算：抽牌挂在进场钩子上。
  main: { async run() {} },

  timing: {
    enterField: ({ st, card }) => {
      const owner = st.cards[card].controller;
      st.draw(owner, 2);
      st.say('【开悟禅杖】装备时抽 2 张牌');
    },
  },
});
