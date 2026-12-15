/**
 * 【同心】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.同心。
 */

import { isYuanman } from '../helpers';
import { defineCard } from '../spec';
import type { Category, PlayerId } from '../../types';
import { tierLabel, upgradeTier } from '../../types';

export const tongXin = defineCard({
  name: '同心',
  clauses: [
    { text: '双方执行一次升阶', status: 'implemented', mount: 'main' },
    { text: '圆满：改为双方抽2张牌', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      if (isYuanman(st, p)) {
        for (const q of [0, 1] as PlayerId[]) st.draw(q, 2);
        st.say('【同心·圆满】双方各抽 2 张牌');
        return;
      }
      const CN: Record<Category, string> = { spell: '法术', equip: '装备', status: '状态' };
      for (const q of [0, 1] as PlayerId[]) {
        const t = st.p[q].tiers;
        const cats = (['spell', 'equip', 'status'] as Category[]).filter(
          (c) => upgradeTier(t, c) !== null,
        );
        if (cats.length === 0) {
          st.say(`【同心】P${q} 等阶已满，无法升阶`);
          continue;
        }
        const idx = await io.askChoice(q, {
          title: `【同心】P${q} 选择升阶类别（当前 ${tierLabel(t)}）`,
          options: cats.map((c) => `升阶：${CN[c]} ${t[c]} → ${t[c] + 1}`),
          note: '规则 5.2.3：只能升「最低」的类别。',
        });
        const c = cats[Math.max(0, Math.min(cats.length - 1, idx))];
        const next = upgradeTier(t, c);
        if (next) {
          st.p[q].tiers = next;
          st.say(`【同心】P${q} 升阶 → ${tierLabel(next)}`);
        }
      }
    },
  },
});
