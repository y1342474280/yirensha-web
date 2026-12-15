/**
 * 【枯荣乙木神光】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main（含宣告即选伤害目标）。
 * 迁移前位置：`effects.ts` EFFECTS.枯荣乙木神光 + `rules.ts` 的
 * PRE_DECLARED_DAMAGE 名单。
 */

import { dealDamage, healPlayer } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { other } from '../../types';
import { isYuanman } from '../helpers';
import { defineCard } from '../spec';

export const kuRongYiMuShenGuang = defineCard({
  name: '枯荣乙木神光',
  clauses: [
    { text: '对对方造成10伤害', status: 'implemented', mount: 'main' },
    { text: '2回合后，对方回合结束时恢复6点生命值', status: 'implemented', mount: 'main' },
    {
      text: '圆满：效果改为，对方恢复10点生命，然后受到15点伤害',
      status: 'implemented',
      mount: 'main',
    },
  ],

  main: {
    preDeclaredDamage: true,
    async run({ st, io, link }) {
      const p = link.caster;
      const opp = other(p);
      if (isYuanman(st, p)) {
        healPlayer(st, opp, 10);
        st.say('【枯荣乙木神光·圆满】对方恢复 10 点生命');
        await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 15), 15, {
          kind: 'spell',
          source: link.card,
        });
        st.say('【枯荣乙木神光·圆满】对方受到 15 点伤害');
        return;
      }
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 10), 10, {
        kind: 'spell',
        source: link.card,
      });
      // "2回合后，对方回合结束时恢复" → 对方回合（st.turn + 1）的 endTurn 结算
      //（endTurn 里 heal 只在 d.p 自己的回合结束兑付，相位正确）
      st.delayed.push({ kind: 'heal', p: opp, atTurn: st.turn + 1, amount: 6 });
      st.say('【枯荣乙木神光】对方回合结束时恢复 6 点生命');
    },
  },
});
