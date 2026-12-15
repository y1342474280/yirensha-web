/**
 * 【调杼柚】—— 法术 / 一阶。
 *
 * 覆盖挂载点：main + keyword（瞬发，引擎统一实现）。
 * 迁移前位置：`effects.ts` EFFECTS.调杼柚。
 */

import type { CardId } from '../../types';
import { isYuanman } from '../helpers';
import { defineCard } from '../spec';

export const tiaoZhuYou = defineCard({
  name: '调杼柚',
  clauses: [
    { text: '瞬发', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：本回合第一张免费' },
    {
      text: '从自己的装备区、状态区、手牌区、除外区任意两张牌进行一次调换（需合法）',
      status: 'implemented',
      mount: 'main',
    },
    { text: '圆满：调换可以触发3次', status: 'implemented', mount: 'main' },
  ],

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      const times = isYuanman(st, p) ? 3 : 1;
      const zoneCN = (z: string) =>
        z === 'hand' ? '手牌区' : z === 'banished' ? '除外区' : '装备/状态区';

      for (let i = 0; i < times; i++) {
        const pool = [
          ...st.p[p].field,
          ...st.p[p].hand,
          ...st.p[p].banished.filter((c) => !st.cards[c].permanentlyBanished),
        ];
        if (pool.length < 2) {
          st.say('【调杼柚】可调换的牌不足 2 张');
          return;
        }
        const picked = await io.askPick(p, {
          title: `【调杼柚】第 ${i + 1}/${times} 次：选择两张调换位置`,
          cards: pool,
          labels: pool.map((c) => `${st.name(c)}（${zoneCN(st.cards[c].zone)}）`),
          min: 2,
          max: 2,
          optional: false,
        });
        const [a, b] = picked.length >= 2 ? picked : pool.slice(0, 2);
        if (a === b) continue;
        const za = st.cards[a].zone;
        const zb = st.cards[b].zone;
        // R-49：只有装备/状态能进自己的场上；法术不能借调换绕过类型限制。
        const typeCanEnter = (c: CardId, zone: string): boolean =>
          zone !== 'field' || st.category(c) !== 'spell';
        if (!typeCanEnter(a, zb) || !typeCanEnter(b, za)) {
          st.say(`【调杼柚】【${st.name(a)}】与【${st.name(b)}】的位置不合法，本次不调换`);
          continue;
        }
        // 武器槽同样要校验：本次两张都不留场时，场上不能还有第三把武器；
        // 否则 placeToField 会顶掉原武器 —— 卡面要求"需合法"，不能借调换绕槽。
        const remainingWeapons = st
          .p[p]
          .field.filter((c) => c !== a && c !== b && st.sub(c) === '武器').length;
        const enteringWeapons = [a, b].filter(
          (c, i) => st.sub(c) === '武器' && (i === 0 ? zb : za) === 'field',
        ).length;
        if (enteringWeapons > 0 && remainingWeapons > 0) {
          st.say('【调杼柚】交换后武器槽冲突，本次不调换');
          continue;
        }
        // 两张都先视为离开场上，再检查交换后的宝具槽；否则满槽时会把刚换下的牌误算成占位。
        const remainingTreasures = st
          .p[p]
          .field.filter((c) => c !== a && c !== b && st.sub(c) === '宝具').length;
        const enteringTreasures = [a, b].filter(
          (c, i) => st.sub(c) === '宝具' && (i === 0 ? zb : za) === 'field',
        ).length;
        const extraSlots =
          (st.fieldHas(p, '督山点灵令') ? 1 : 0) - (st.fieldHas(p, '愚赶山') ? 1 : 0);
        const wuxian = st.fieldHas(p, '无限武装');
        if (!wuxian && remainingTreasures + enteringTreasures > st.p[p].treasureSlots + extraSlots) {
          st.say('【调杼柚】交换后宝具槽不足，本次不调换');
          continue;
        }
        // 区域互换不是破坏，但离开场上仍要收回临时护甲、撤销持续修正等。
        for (const [c, to] of [[a, zb], [b, za]] as const) {
          if (st.cards[c].zone === 'field' && to !== 'field') {
            st.detach(c);
            st.onLeave(c, 'hand');
          }
        }
        st.detach(a);
        st.detach(b);
        const land = (c: CardId, zone: typeof za) => {
          if (zone === 'field') st.placeToField(c, p);
          else st.place(c, zone, p);
        };
        land(a, zb);
        land(b, za);
        st.say(`【调杼柚】交换【${st.name(a)}】与【${st.name(b)}】的位置`);
      }
    },
  },
});
