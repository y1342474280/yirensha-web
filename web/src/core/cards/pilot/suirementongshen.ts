/**
 * 【碎刃通神】—— 法术 / 二阶。
 *
 * 覆盖挂载点：main。
 * 迁移前位置：`effects.ts` EFFECTS.碎刃通神。
 */

import { defineCard } from '../spec';

export const suiRenTongShen = defineCard({
  name: '碎刃通神',
  clauses: [
    {
      text: '献祭自己的装备槽，从以下效果三选一“攻击力增加4”',
      status: 'implemented',
      mount: 'main',
    },
    { text: '“生命上限增加10”', status: 'implemented', mount: 'main' },
    { text: '额外献祭一个装备槽“同时获得以上两个效果”', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      const ps = st.p[p];
      /*
       * 槽位变少时，场上已有的宝具必须退回上限之内 ——
       * 否则不变量直接破（fuzz 抓到过"宝具 3 个 > 槽位 2"）。
       * 按 field 顺序把超出的部分送墓，与 placeToField 的溢出处理同口径。
       */
      const trimTreasures = () => {
        const treasures = ps.field.filter((c) => st.sub(c) === '宝具');
        let over = treasures.length - ps.treasureSlots;
        for (const c of treasures) {
          if (over <= 0) break;
          st.toGrave(c);
          over -= 1;
        }
      };
      if (ps.treasureSlots <= 0) {
        st.say('【碎刃通神】没有可献祭的装备槽');
        return;
      }
      const both = ps.treasureSlots >= 2;
      const options = both
        ? ['攻击力 +4（献祭 1 槽）', '生命上限 +10（献祭 1 槽）', '两者（献祭 2 槽）']
        : ['攻击力 +4（献祭 1 槽）', '生命上限 +10（献祭 1 槽）'];
      const idx = await io.askChoice(p, {
        title: '【碎刃通神】献祭装备槽，选择一项',
        options,
        hints: options.map(() => '永久'),
        note: both
          ? '装备槽以宝具槽计（武器/宝具分开计数，见待定规则）。'
          : '仅剩 1 个槽，不能选择“两者”。',
      });
      if (idx < 0 || (idx > 1 && !both)) {
        st.say('【碎刃通神】非法选项，效果不成立（未献祭槽位）');
        return;
      }
      if (idx === 0) {
        ps.treasureSlots -= 1;
        ps.baseAtk += 4;
        st.say(`【碎刃通神】攻击力 +4 → ${ps.baseAtk}`);
      } else if (idx === 1) {
        // 卡面只说"生命上限增加10"：上限加了，当前生命不跟着涨（2026-12-02 默认裁决，
        // 之前多送了 10 点回复）
        ps.treasureSlots -= 1;
        ps.maxHp += 10;
        st.say(`【碎刃通神】生命上限 +10 → ${ps.maxHp}（当前生命不变）`);
      } else {
        ps.treasureSlots -= 2;
        ps.baseAtk += 4;
        ps.maxHp += 10;
        st.say(`【碎刃通神】攻击 +4、生命上限 +10（当前生命不变）`);
      }
      trimTreasures();
    },
  },
});
