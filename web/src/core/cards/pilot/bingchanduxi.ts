/**
 * 【冰蟾毒息】—— 状态 / 减益 / 一阶。
 *
 * 覆盖挂载点：passive（按场上状态派生）+ main（场上说明占位）。
 * 迁移前位置：`effects.ts` EFFECTS.冰蟾毒息。
 *
 * 卡面只有一句「灵能上限减1」，没有"永久"二字 —— 它是一个**持续**减益：
 * 状态在谁的场上，就扣谁的有效上限；离场、耐久归零、被【转珠舸】换到
 * 对面，减益都跟着走。
 *
 * 以前是发动时一次性 `energyMax -= 1` 写死，于是上面三种情况都不回收
 * （换到对面后原玩家的上限永远少 1）。现在改成派生：
 * 本模块 `passive.energyMaxMod` 声明 −1，`GameState.effectiveEnergyMax(p)`
 * 把 `p` 场上所有"生效中"的状态牌的修正累加起来（被【百辟刀】无效、
 * 被【玉中人】免疫的都跳过）。`energyMax` 只保留"永久改变上限"的卡
 * （【万里挑一·天灵根】）写下的基础值。
 */

import { defineCard } from '../spec';

export const bingChanDuXi = defineCard({
  name: '冰蟾毒息',
  clauses: [{ text: '灵能上限减1', status: 'implemented', mount: 'passive' }],

  // 场上说明占位：真正的减益由 effectiveEnergyMax 按场上状态派生。
  main: {
    async run({ st, link }) {
      st.say('【冰蟾毒息】落在目标场上：持有者灵能上限 −1（状态离场即失效）');
      void link;
    },
  },

  passive: {
    text: '在场上：持有者有效灵能上限 −1',
    /** 卡面「灵能上限减1」：每张在场上就 −1，叠加；离场/被无效/免疫自动失效 */
    energyMaxMod: () => -1,
  },
});
