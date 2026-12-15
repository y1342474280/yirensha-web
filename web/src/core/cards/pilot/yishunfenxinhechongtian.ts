/**
 * 【一瞬焚心·鹤冲天】—— 法术 / 三阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）+ keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.一瞬焚心·鹤冲天 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage } from '../../combat';
import { hasField } from '../../fields';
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
        (c) => st.category(c) !== 'spell' && hasField(st.name(c), '易伤'),
      );
      // 只有真正落到场上的才算"移入"：dur=0 的状态会立刻离场，不参与加伤。
      let moved = 0;
      for (const c of pool) {
        if (st.category(c) === 'status' && st.cards[c].dur <= 0) {
          st.say(`【鹤冲天】【${st.name(c)}】持续回合为 0，不移入场上`);
          continue;
        }
        st.placeToField(c, p);
        if (st.cards[c].zone === 'field') {
          moved += 1;
          st.say(`【鹤冲天】墓地的【${st.name(c)}】移到场上`);
        }
      }
      const dmg = st.turn + moved;
      st.say(`【鹤冲天】回合数 ${st.turn} + 移入 ${moved} → 对对方造成 ${dmg} 点伤害`);
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, dmg), dmg, {
        kind: 'spell',
        source: link.card ?? undefined,
      });
    },
  },
});
