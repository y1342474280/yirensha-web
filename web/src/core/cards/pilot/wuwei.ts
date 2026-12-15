/**
 * 【无畏】—— 法术 / 速攻 / 一阶。
 *
 * 覆盖挂载点：timing（时点条件 + 免疫窗口）+ ember（墓地再免疫一次）。
 * 迁移前散落位置：
 *  - `timing.ts` TIMING.无畏（只能在受到伤害时发动）
 *  - `effects.ts` PREVENTS.无畏（免疫窗口）
 *  - `ember.ts` EMBER.无畏（余烬）
 */

import { defineCard } from '../spec';

const OKP = { ok: true, why: '' };

export const wuWei = defineCard({
  name: '无畏',
  clauses: [
    { text: '受到伤害才能发动，支付4生命，免疫该伤害', status: 'implemented', mount: 'timing' },
    {
      text: '余烬：受到伤害时可以将此牌从墓地除外，支付4生命值，免疫该伤害',
      status: 'implemented',
      mount: 'ember',
    },
  ],

  timing: {
    profile: {
      proactive: false,
      why: '只能在受到伤害时发动',
      at: (_s, p, pt, c) => pt === 'damage' && c.actor === p,
    },
    prevent: {
      text: '支付 4 生命，免疫该伤害',
      usable: (st, p) => (st.p[p].hp > 4 ? OKP : { ok: false, why: '生命不足 4，无法支付' }),
      async run({ st, p }) {
        st.p[p].hp -= 4;
        st.say(`【无畏】支付 4 点生命 → ${st.p[p].hp}，免疫该伤害`);
        return true;
      },
    },
  },

  ember: {
    on: ['damage'],
    /*
     * 卡面：「受到伤害时可以将此牌从墓地除外，支付4生命值，免疫该伤害」。
     *
     * 「支付 4 生命」要求付得起 —— 门槛与同卡手牌免疫窗口的 `hp > 4`、
     * 【余烬·饮血剑】的 `hp > 8` 同一口径（付完不能是 0 或负数）。
     *
     * 注意时点：`damage` 事件发出时伤害**已经落账**，`st.p[p].hp` 是扣过血的值。
     * 所以要用 `detail.amount` 还原受伤前的生命再判支付能力 —— 直接用当前 hp
     * 会把「10 血挨 8 点」这种付得起的场合误判成付不起。
     */
    when: (st, p, ctx) => {
      if (ctx.detail?.victim !== p) return false;
      const taken = ctx.detail?.amount ?? 0;
      return st.p[p].hp + taken > 4;
    },
    cost: '此牌从墓地除外 + 支付 4 生命',
    prompt: '自己受到伤害 → 除外此牌、支付 4 生命，免疫该伤害',
    async run(st, p, self, ctx) {
      const takenNow = ctx?.detail?.amount ?? 0;
      if (st.p[p].hp + takenNow <= 4) {
        // 事件排队期间生命又降过（例如另一张余烬先付了 4），这里再守一道：
        // 付不起就不除外、不扣血，避免出现 hp<0 却不判负的状态。
        st.say('【余烬·无畏】生命不足 5，无法支付 4 点生命，效果不成立');
        return;
      }
      st.toBanished(self);
      st.p[p].hp -= 4;
      st.say(`【余烬·无畏】除外自身，支付 4 生命 → ${st.p[p].hp} HP`);
      // "免疫该伤害"：伤害在事件发出前已扣血（甚至已判负）——
      // 事后补回实扣值，若因此致死则撤销判负（同生死簿的替代模式）。
      const taken = ctx?.detail?.amount ?? 0;
      if (taken > 0) {
        st.p[p].hp += taken;
        st.say(`【余烬·无畏】免疫了该次 ${taken} 点伤害 → ${st.p[p].hp} HP`);
        if (st.p[p].hp > 0 && st.gameOver != null) {
          st.gameOver = null;
          st.say(`【余烬·无畏】致命伤害被免疫，对局继续`);
        }
      }
    },
  },
});
