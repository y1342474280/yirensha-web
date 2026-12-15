/**
 * 【分岔路口】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.分岔路口。
 */

import { scry } from '../../fortune';
import type { CardId } from '../../types';
import { isYuanman } from '../helpers';
import { defineCard } from '../spec';

export const fenChaLuKou = defineCard({
  name: '分岔路口',
  clauses: [
    { text: '占卜：3，选一张加入手牌', status: 'implemented', mount: 'main' },
    { text: '圆满：改为将其中最多3张不同类型的牌加入手中', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      const r = await scry(st, io, p, 3, { label: '分岔路口' });
      // 放牌底不等于失去候选资格；只取仍在牌堆中的本次占卜牌。
      const pool = r.viewed.filter((c) => st.cards[c].zone === 'deck');
      if (pool.length === 0) {
        st.say('【分岔路口】牌堆不足，效果不成立');
        return;
      }
      if (isYuanman(st, p)) {
        const seen = new Set<string>();
        const chosen: CardId[] = [];
        const remaining = [...pool];
        while (chosen.length < 3) {
          const options = remaining.filter((c) => !seen.has(st.category(c)));
          if (options.length === 0) break;
          const picked = await io.askPick(p, {
            title: `【分岔路口·圆满】选第 ${chosen.length + 1} 张不同类型的牌加入手牌（最多 3 张）`,
            cards: options,
            labels: options.map((c) => st.name(c)),
            min: 1,
            max: 1,
            optional: chosen.length > 0,
          });
          const c = picked[0];
          if (c == null) break;
          chosen.push(c);
          seen.add(st.category(c));
          remaining.splice(remaining.indexOf(c), 1);
        }
        for (const c of chosen) st.place(c, 'hand', p);
        st.say(`【分岔路口·圆满】${chosen.length} 张不同类型的牌加入手牌`);
      } else {
        const picked = await io.askPick(p, {
          title: '【分岔路口】选 1 张加入手牌',
          cards: [...pool],
          labels: pool.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? pool[0];
        st.place(c, 'hand', p);
        st.say(`【分岔路口】【${st.name(c)}】加入手牌`);
      }
    },
  },
});
