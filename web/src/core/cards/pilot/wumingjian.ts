/**
 * 【无名剑】—— 装备 / 武器 / 一阶。
 *
 * 覆盖挂载点：main（卡面只有风味文字，声明为 none）。
 * 迁移前位置：`effects.ts` EFFECTS.无名剑。
 */

import { defineCard } from '../spec';

export const wuMingJian = defineCard({
  name: '无名剑',
  clauses: [
    {
      text: '“似乎藏着秘密的宝剑，锋利异常”',
      status: 'none',
      note: '风味文字，无规则效果；main 只保留上场说明日志',
    },
  ],

  main: {
    async run({ st }) {
      st.say('【无名剑】5/2 白板武器，无附加效果');
    },
  },
});
