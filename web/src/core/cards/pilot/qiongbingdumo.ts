/**
 * 【穷兵黩武】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.穷兵黩武。
 */

import { dealDamage } from '../../combat';
import { other } from '../../types';
import type { PlayerId } from '../../types';
import { defineCard } from '../spec';

export const qiongBingDuMo = defineCard({
  name: '穷兵黩武',
  clauses: [
    {
      text: '双方依次弃置任意数量手牌，每次弃置需要在之前的基础上+1，选择不弃置的玩家受到12伤害',
      status: 'implemented',
      mount: 'main',
    },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      // R-25：从回合玩家开始，而不是从施法者开始。
      const order: PlayerId[] = [st.active, other(st.active)];
      /*
       * 卡面：「双方依次弃置任意数量手牌，每次弃置需要在之前的基础上+1，
       * 选择不弃置的玩家受到12伤害」。
       *
       * 递增口径是**每次弃置**都在上一次弃置数上 +1 —— 顺序 1、2、3、4…
       * （以前按"一轮"递增，实际是 1、1、2、2，第二个人与第一个人同数，
       * 与"每次在之前的基础上 +1"不符）。
       *
       * 未决（歧义记录）："任意数量"是否允许**多于**所需张数。这里按
       * "至少 need 张"实现（多弃则下一人跟着抬高），因为"在之前的基础上+1"
       * 约束的是弃置张数本身；若设计口径是"必须正好 need 张"，只需把
       * `max` 改回 `need`。
       */
      let need = 1;
      // 连续两人都没有弃置（拒绝或手牌不足）→ 交互已无法推进，结束。
      let idle = 0;
      outer: for (;;) {
        for (const q of order) {
          if (st.gameOver != null) break outer;
          const hand = [...st.p[q].hand];
          if (hand.length < need) {
            for (const c of hand) st.toGrave(c);
            await dealDamage(st, io, p, { kind: 'hero', player: q }, 12, {
              kind: 'spell',
              source: link.card,
            });
            st.say(`【穷兵黩武】P${q} 手牌不足 ${need} 张，弃到 0，受到 12 伤害`);
            idle += 1;
            if (idle >= 2) break outer;
            continue;
          }
          const idx = await io.askChoice(q, {
            title: `【穷兵黩武】弃置 ${need} 张手牌（可多弃）？`,
            options: [`弃置至少 ${need} 张`, '不弃置（受到 12 伤害）'],
            hints: [`手牌 ${hand.length} 张`, `当前至少需要 ${need} 张`],
          });
          if (idx !== 0) {
            await dealDamage(st, io, p, { kind: 'hero', player: q }, 12, {
              kind: 'spell',
              source: link.card,
            });
            st.say(`【穷兵黩武】P${q} 选择不弃置 → 受到 12 伤害`);
            idle += 1;
            if (idle >= 2) break outer;
            continue;
          }
          const picked = await io.askPick(q, {
            title: `【穷兵黩武】弃置至少 ${need} 张手牌`,
            cards: hand,
            labels: hand.map((c) => st.name(c)),
            min: need,
            max: hand.length,
            optional: false,
          });
          const take = picked.length >= need ? picked : hand.slice(0, need);
          for (const c of take) st.toGrave(c);
          // 下一次弃置 = 这一次实际弃置数 + 1（跨玩家连续递增）
          need = take.length + 1;
          idle = 0;
        }
      }
    },
  },
});
