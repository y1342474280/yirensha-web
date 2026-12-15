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
       * 词条原文：「连击 = 打出这张牌之前使用过其他卡牌」—— 判的是**出牌者
       * 自己**本回合此前是否出过牌。
       *
       * 不能用 `playedThisTurn.length > 1`，也不能用 `st.comboBeforePush`：
       * 两者都只统计**回合玩家**，非回合玩家作为响应打出时读到的是对手的
       * 出牌数（对手出过 → 响应方白得连击；响应方自己出过 → 反而没有）。
       * 改用按玩家的快照 `st.comboBeforePushBy[p]`。
       */
      if (st.comboBeforePushBy[p]) {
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
