/**
 * 【锤炼】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main + keyword（压轴，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.锤炼。
 */

import { defineCard } from '../spec';

export const chuiLian = defineCard({
  name: '锤炼',
  clauses: [
    { text: '压轴', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：灵能为 0 时免费' },
    { text: '武器攻击提升2点，抽一张牌', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, link }) {
      const p = link.caster;
      const w = st.weaponOf(p);
      if (w != null) {
        st.cards[w].atk += 2;
        st.say(`【锤炼】【${st.name(w)}】攻击 +2 → ${st.cards[w].atk}`);
      } else {
        st.say('【锤炼】自己没有武器，仅抽 1 张');
      }
      st.draw(p, 1);
    },
  },
});
