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
      let need = 1;
      // 没有四轮上限。每轮双方使用相同的 need；轮末仍有人成功弃牌就 +1。
      // 若整轮无人弃牌（拒绝或手牌不足），结束，避免 0 手牌无限自动受伤。
      for (;;) {
        let acted = false;
        for (const q of order) {
          if (st.gameOver != null) continue;
          const hand = [...st.p[q].hand];
          if (hand.length < need) {
            for (const c of hand) st.toGrave(c);
            await dealDamage(st, io, p, { kind: 'hero', player: q }, 12, {
              kind: 'spell',
              source: link.card,
            });
            st.say(`【穷兵黩武】P${q} 手牌不足 ${need} 张，弃到 0，不再询问，受到 12 伤害`);
            continue;
          }
          const idx = await io.askChoice(q, {
            title: `【穷兵黩武】弃置 ${need} 张手牌？`,
            options: [`弃置 ${need} 张`, '不弃置（受到 12 伤害）'],
            hints: [`手牌 ${hand.length} 张`, `当前需要 ${need} 张`],
          });
          if (idx !== 0) {
            await dealDamage(st, io, p, { kind: 'hero', player: q }, 12, {
              kind: 'spell',
              source: link.card,
            });
            st.say(`【穷兵黩武】P${q} 选择不弃置 → 受到 12 伤害`);
            continue;
          }
          const picked = await io.askPick(q, {
            title: `【穷兵黩武】弃置 ${need} 张手牌`,
            cards: hand,
            labels: hand.map((c) => st.name(c)),
            min: need,
            max: need,
            optional: false,
          });
          const take = picked.length === need ? picked : hand.slice(0, need);
          for (const c of take) st.toGrave(c);
          acted = true;
        }
        if (!acted) break;
        need += 1;
      }
    },
  },
});
