/**
 * 【饮血剑】—— 装备 / 武器 / 一阶。
 *
 * 覆盖挂载点：main（空占位，保证"可打出"）+ passive（攻击回血）+ ember（墓地再装备）。
 * 迁移前散落位置：
 *  - `effects.ts` EFFECTS.饮血剑（空占位）
 *  - `rules.ts` `resolveAttack` 末尾的 `wNames.includes("饮血剑")` 分支
 *  - `ember.ts` EMBER.饮血剑（余烬）
 */

import { healPlayer } from '../../combat';
import { defineCard } from '../spec';

export const yinXueJian = defineCard({
  name: '饮血剑',
  clauses: [
    { text: '攻击造成的伤害附带50%回血', status: 'implemented', mount: 'passive' },
    { text: '余烬：支付8生命从墓地装备这个武器', status: 'implemented', mount: 'ember' },
  ],

  // 主效果为空：这张牌"打出"就是装备上场，回血由 passive 在攻击结算后处理。
  main: { async run() {} },

  passive: {
    onAttackResolved({ st, attacker, weaponNames, dealt }) {
      if (!weaponNames.includes('饮血剑') || dealt <= 0) return;
      healPlayer(st, attacker, Math.floor(dealt * 0.5));
    },
  },

  ember: {
    on: [],
    free: true,
    /*
     * 卡面：「余烬：支付8生命从墓地装备这个武器」—— 只有"付得起"这一个门槛。
     * 以前多加了"手上没有武器"，卡面没有这条：有武器时装备会按槽位替换
     * （placeToField 的常规规则换掉旧武器），照常成立。
     */
    when: (st, p) => st.p[p].hp > 8,
    cost: '支付 8 生命',
    prompt: '支付 8 生命，从墓地装备此武器',
    async run(st, p, self) {
      if (st.p[p].hp <= 8) {
        st.say(`【余烬·饮血剑】生命不足 9，无法支付 8 点，效果不成立`);
        return;
      }
      st.p[p].hp -= 8;
      st.say(`【余烬·饮血剑】支付 8 生命 → ${st.p[p].hp} HP`);
      // 有武器时按装备槽位规则替换（旧武器被替换破坏），卡面不禁止。
      st.placeToField(self, p);
      st.say(`【余烬·饮血剑】装备了【饮血剑】(${st.cards[self].atk}/${st.cards[self].dur})`);
    },
  },
});
