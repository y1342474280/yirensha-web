/**
 * 【伤心奇花】—— 装备 / 宝具 / 一阶。
 *
 * 覆盖挂载点：main（场上说明占位）+ keyword（帷幕，引擎统一实现）
 * + timing.trigger（被无效时）+ leave（从场上被破坏送墓抽 2）。
 * 迁移前散落位置：
 *  - `effects.ts` EFFECTS.伤心奇花（场上说明占位）
 *  - `effects.ts` TRIGGERS.伤心奇花（触发式响应）
 *  - `state.ts` `onLeave` 里的 `this.name(card) === '伤心奇花'` 分支
 */

import { other } from '../../types';
import { defineCard } from '../spec';

const OK = { ok: true, why: '' };
const no = (why: string) => ({ ok: false, why });

export const shangXinQiHua = defineCard({
  name: '伤心奇花',
  clauses: [
    { text: '帷幕', status: 'implemented', mount: 'keyword', note: 'rules.ts 统一实现：无法成为对方法术牌目标' },
    {
      text: '一回合一次，自己牌效果被无效的场合才能发动，破坏对方随机一张手牌',
      status: 'implemented',
      mount: 'timing',
    },
    { text: '这张牌被破坏送去墓地的场合，抽2张牌', status: 'implemented', mount: 'leave' },
  ],

  main: {
    async run({ st }) {
      st.say('【伤心奇花】在场上：一回合一次，自己牌被无效时破坏对方随机一张手牌');
    },
  },

  timing: {
    trigger: {
      label: '自己牌被无效 → 破坏对方随机一张手牌',
      once: true,
      usable: ({ st, p, point, ctx }) => {
        if (point !== 'negated') return no('不是被无效的场合');
        if (ctx.actor !== p) return no('被无效的不是自己的牌');
        if (st.p[other(p)].hand.length === 0) return no('对方没有手牌可破坏');
        return OK;
      },
      async run({ st, p }) {
        const opp = other(p);
        const hand = st.p[opp].hand;
        const c = hand[st.rng.range(hand.length)];
        st.say(`【伤心奇花】破坏对方随机一张手牌【${st.name(c)}】`);
        st.toGrave(c);
      },
    },
  },

  leave: {
    when: ({ from }) => from === 'field',
    run({ st, owner }) {
      st.say('【伤心奇花】从场上被破坏送去墓地，抽 2 张牌');
      st.draw(owner, 2);
    },
  },
});
