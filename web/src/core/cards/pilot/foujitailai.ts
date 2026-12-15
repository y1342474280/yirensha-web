/**
 * 【否极泰来】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main + keyword（压轴/回响，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.否极泰来。
 */

import { dealDamage, healPlayer } from '../../combat';
import { rollFortune } from '../../fortune';
import { defineCard } from '../spec';

export const fouJiTaiLai = defineCard({
  name: '否极泰来',
  clauses: [
    {
      text: '压轴，回响',
      status: 'implemented',
      mount: 'keyword',
      note: 'rules.ts 统一实现：压轴灵能为 0 时免费；回响结算后回手',
    },
    { text: '受到5点伤害并恢复1点灵能', status: 'implemented', mount: 'main' },
    { text: '运势6：改为恢复15点生命值并抽2张牌', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      const r = await rollFortune(st, io, p, 6, { label: '否极泰来' });
      if (r.success) {
        healPlayer(st, p, 15);
        st.draw(p, 2);
        st.say('【否极泰来】运势 6：改为恢复 15 点生命并抽 2 张牌');
        return;
      }
      await dealDamage(st, io, p, { kind: 'hero', player: p }, 5, {
        kind: 'spell',
        source: link.card ?? undefined,
      });
      // 卡面「恢复1点灵能」= 恢复语义：截断到有效上限。
      // 用 gainEnergy 会在满灵能时溢出成 4/2 之类卡面没写的状态。
      st.restoreEnergy(p, 1);
      st.say('【否极泰来】受到 5 点伤害并恢复 1 点灵能');
    },
  },
});
