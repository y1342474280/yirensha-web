/**
 * 【以守为攻】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）+ keyword（压轴，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.以守为攻 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage, grantArmor } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { defineCard } from '../spec';

export const yiShouWeiGong = defineCard({
  name: '以守为攻',
  clauses: [
    { text: '压轴', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：灵能为 0 时免费' },
    { text: '获得6点护甲，对对方造成等同护甲值的伤害', status: 'implemented', mount: 'main' },
  ],

  main: {
    preDeclaredDamage: true,
    async run({ st, io, link }) {
      const p = link.caster;
      grantArmor(st, p, 6);
      const armor = st.p[p].armor;
      st.say(`【以守为攻】当前护甲 ${armor}，对对方造成 ${armor} 点伤害`);
      const t = await linkedDamageTarget(st, io, link);
      await dealDamage(st, io, p, t, armor, { kind: 'spell', source: link.card });
    },
  },
});
