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
      /*
       * 卡面：「对自己造成5伤害再对对方造成10伤害，连击：自己免疫此伤害。」
       * 连击 = 打出这张牌之前已经打出过别的牌（词条与解释）。
       *
       * 不能用 `playedThisTurn.length > 1`：它只统计**回合玩家**打出的牌，
       * 非回合玩家作为响应打出时读到的是对手的出牌数。`st.comboBeforePush`
       * 是 playCard 在压栈前记下的快照，与【炎龙纵】的速度判定同一口径。
       */
      if (st.comboBeforePush) {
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
