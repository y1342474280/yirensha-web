/**
 * 【鲜血革命】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.鲜血革命。
 */

import { dealDamage } from '../../combat';
import { linkedDamageTarget } from '../../targeting';
import { defineCard } from '../spec';

export const xianXueGeMing = defineCard({
  name: '鲜血革命',
  clauses: [
    {
      text: '对自己造成5伤害再对对方造成10伤害，连击：自己免疫此伤害',
      status: 'implemented',
      mount: 'main',
    },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      // 连击的唯一权威记录是 state.playedThisTurnBy[p]；出牌那一刻冻结进
      // link.payload.combo，结算时不再读全局快照/回合玩家口径。
      if (link.payload.combo === true) {
        st.say('【鲜血革命】连击：免疫对自己的 5 点伤害');
      } else {
        await dealDamage(st, io, p, { kind: 'hero', player: p }, 5, {
          kind: 'spell',
          source: link.card,
        });
      }
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 10), 10, {
        kind: 'spell',
        source: link.card,
      });
    },
  },
});
