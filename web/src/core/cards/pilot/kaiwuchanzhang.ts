/**
 * 【开悟禅杖】—— 装备 / 一阶。
 *
 * 覆盖挂载点：main + keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.开悟禅杖。
 */

import { defineCard } from '../spec';

export const kaiWuChanZhang = defineCard({
  name: '开悟禅杖',
  clauses: [
    { text: '瞬发', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：本回合第一张免费' },
    { text: '装备时抽2张牌', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, link }) {
      st.draw(link.caster, 2);
      st.say('【开悟禅杖】装备时抽 2 张牌');
    },
  },
});
