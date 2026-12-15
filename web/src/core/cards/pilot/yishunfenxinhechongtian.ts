/**
 * 【一瞬焚心·鹤冲天】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）+ keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.一瞬焚心·鹤冲天 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { defineCard } from '../spec';

export const yiShunFenXinHeChongTian = defineCard({
  name: '一瞬焚心·鹤冲天',
  clauses: [
    { text: '瞬发', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：本回合第一张免费' },
    {
      text: '将墓地所有含有易伤字段的非法术牌移到场上，对对方造成当前回合数+移入数量的伤害',
      status: 'implemented',
      mount: 'main',
    },
  ],

  main: {
    preDeclaredDamage: true,
    async run({ st, io, link }) {
      const p = link.caster;
      const pool = st.p[p].grave.filter(
        (c) => st.category(c) !== 'spell' && st.def(c).text.includes('易伤'),
      );
      // 移入数量为 0 只减少额外伤害，不取消“当前回合数”的基础伤害。
      for (const c of pool) {
        st.placeToField(c, p);
        st.say(`【鹤冲天】墓地的【${st.name(c)}】移到场上`);
      }
      const dmg = st.turn + pool.length;
      st.say(`【鹤冲天】回合数 ${st.turn} + 移入 ${pool.length} → 对对方造成 ${dmg} 点伤害`);
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, dmg), dmg, {
        kind: 'spell',
        source: link.card ?? undefined,
      });
    },
  },
});
