/**
 * 【星尘祈愿】—— 法术 / 吟唱 / 二阶。
 *
 * 试点里最复杂的一张：主效果 + 共鸣 + 余烬 + 前置条件，四个挂载点齐全。
 * 迁移前散落位置：
 *  - `effects.ts` EFFECTS.星尘祈愿（主效果）
 *  - `resonance.ts` RESONANCE.星尘祈愿（共鸣）
 *  - `ember.ts` EMBER.星尘祈愿（余烬）
 *  - `requires.ts` REQUIREMENTS.星尘祈愿（前置条件）
 */

import { graveOf, pickOne } from '../helpers';
import { defineCard } from '../spec';

export const xingChenQiYuan = defineCard({
  name: '星尘祈愿',
  clauses: [
    { text: '将一张星陨从牌堆/墓地加入手牌', status: 'implemented', mount: 'main' },
    {
      text: '共鸣：星陨发动时，将此牌从牌河除外，星陨造成的伤害永久增加4，这个效果一局一次',
      status: 'implemented',
      mount: 'resonance',
    },
    {
      text: '余烬：此牌从墓地除外，将星陨从墓地返回牌组，抽一张牌',
      status: 'implemented',
      mount: 'ember',
    },
  ],

  requirement: (st, p) =>
    [...st.p[p].deck, ...st.p[p].grave].some((c) => st.name(c) === '星陨')
      ? { ok: true, why: '' }
      : { ok: false, why: '牌堆与墓地都没有【星陨】' },

  main: {
    async run({ st, io, link }) {
      const p = link.caster;
      const pool = [...st.p[p].deck, ...st.p[p].grave].filter((c) => st.name(c) === '星陨');
      if (pool.length === 0) {
        st.say('【星尘祈愿】牌堆与墓地中没有【星陨】');
        return;
      }
      const picked = await io.askPick(p, {
        title: '【星尘祈愿】选择加入手牌的【星陨】',
        cards: pool,
        labels: pool.map((c) => (st.cards[c].zone === 'grave' ? '墓地' : '牌堆')),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? pool[0];
      st.place(c, 'hand', p);
      // ⚠ 已知遗留（迁移前 effects.ts 既有 bug）：place 之后 zone 已是 hand，
      // 这里的判断恒为"墓地"。本阶段按"行为一致"原样保留，
      // 修复须同时重录 pilotParity 基线，留到语义修复轮次。
      st.say(`【星尘祈愿】将【星陨】从${st.cards[c].zone === 'deck' ? '牌堆' : '墓地'}加入手牌`);
    },
  },

  resonance: {
    on: ['spellCast'],
    when: (st, p, ctx) =>
      ctx.actor === p && ctx.detail?.name === '星陨' && !st.xingchenUsedBy[p],
    prompt: '除外此牌，星陨造成的伤害永久 +4（一局一次）',
    async run(st, p, self, ctx) {
      /*
       * 卡面：「共鸣：星陨发动时，将此牌从牌河除外，星陨造成的伤害永久增加4，
       * 这个效果一局一次。」
       *
       * "一局一次"按发动方记（`xingchenUsedBy[p]`）。同一次事件可能把同一方
       * 牌河里的两张【星尘祈愿】一起叫醒 —— `when` 只在入队时判一次，所以
       * 结算时必须再查：后一张不再加 4、也不除外（效果没成立就不付代价）。
       */
      if (st.xingchenUsedBy[p]) {
        st.say('【共鸣·星尘祈愿】本局游戏此效果已发动过，本次不成立');
        return;
      }
      st.toBanished(self);
      st.xingchenUsedBy[p] = true; // 一局一次（每个发动方）
      const xy = ctx.detail?.card;
      if (xy != null && st.name(xy) === '星陨') {
        st.cards[xy].counter += 4;
        st.say(`【共鸣·星尘祈愿】除外自身，那张【星陨】的伤害永久 +4`);
      } else {
        st.say(`【共鸣·星尘祈愿】除外自身（未找到星陨实例，加成落空）`);
      }
    },
  },

  ember: {
    on: [],
    free: true,
    when: (st, p, ctx) => {
      const self = ctx.detail?.card;
      return graveOf(st, p).some((c) => st.name(c) === '星陨' && c !== self);
    },
    cost: '此牌除外',
    prompt: '除外此牌，墓地的【星陨】洗回牌组，抽 1 张牌',
    async run(st, p, self, _ctx, io) {
      const pool = graveOf(st, p).filter((c) => st.name(c) === '星陨' && c !== self);
      if (pool.length === 0) {
        st.say(`【余烬·星尘祈愿】墓地里没有【星陨】，效果不成立`);
        return;
      }
      const xy = await pickOne(st, io, p, '【余烬·星尘祈愿】选择要洗回牌组的【星陨】', pool);
      st.toBanished(self);
      if (xy != null) {
        st.place(xy, 'deck', st.cards[xy].owner);
        st.rng.shuffle(st.p[st.cards[xy].owner].deck);
        st.say(`【余烬·星尘祈愿】【星陨】洗回牌组`);
      }
      st.draw(p, 1);
    },
  },
});
