/**
 * 【福运昌隆】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.福运昌隆。
 */

import { healPlayer } from '../../combat';
import { ferry, rollFortune } from '../../fortune';
import { defineCard } from '../spec';

export const fuYunChangLong = defineCard({
  name: '福运昌隆',
  clauses: [
    { text: '抽2张牌', status: 'implemented', mount: 'main' },
    { text: '运势4，恢复6点生命', status: 'implemented', mount: 'main' },
    { text: '运势6，引渡：1', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      st.draw(p, 2);
      st.say('【福运昌隆】抽 2 张牌');
      const r = await rollFortune(st, io, p, 4, { label: '福运昌隆' });
      if (r.final >= 4) {
        healPlayer(st, p, 6);
        st.say('【福运昌隆】运势 ≥4，恢复 6 点生命');
      }
      if (r.final >= 6) {
        st.say('【福运昌隆】运势 ≥6，引渡');
        await ferry(st, p, 1, io);
      }
    },
  },
});
