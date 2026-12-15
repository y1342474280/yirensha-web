/**
 * 余烬（Ember）—— 墓地里的"第二套效果"。
 *
 * ## 定位
 * wiki 8.2：触发区能力，卡在**墓地**时才激活，离开墓地即失效。
 * wiki 8.2.3：【余烬】是**主动发动**的能力，不是「亡语」式的自动触发。
 *   卡牌进入墓地后，若满足该卡余烬自身的发动条件，该卡进入「可发动」状态
 *   （实体桌游表现为「墓地亮了」），由控制者自行决定是否发动。
 *
 * 所以余烬与共鸣**共用同一套事件总线**（见 `resonance.ts` 的 ResonEvent），
 * 区别只在听事的卡住在哪个区域：
 *
 * | | 住在 | 界面表现 | 谁决定发动 |
 * |---|---|---|---|
 * | 共鸣 | 牌河 | 牌河里的 chip 亮起 | 玩家点 chip / 引擎问 |
 * | 余烬 | 墓地 | 墓地里的 chip 亮起 | 玩家点 chip / 引擎问 |
 *
 * ## 三型（与共鸣对齐）
 *
 * | 型 | 卡面判据 | 发动方式 | 示例 |
 * |---|---|---|---|
 * | **条件型** | 有「当…时」「…的场合」 | 事件唤醒 → 引擎问玩家 | 生生流转、无畏、生死簿… |
 * | **无条件型** | 写「可以…」，无触发条件 | **墓地亮了，玩家点它** | 星尘祈愿、烬彩鎏金… |
 * | **连锁响应型** | 效果是"无效/取消"类 | 作为连锁选项出现 | 拒岭中 |
 *
 * ## 代价
 * 卡面几乎都以「此卡除外」为代价 —— 否则一张卡能在墓地里无限发动。
 * 代价不写死在引擎里，而是每张卡在 `cost` 字段说明、在自己的 `run()` 里执行，
 * 因为少数卡换着花样收钱（饮血剑付 8 生命、烬彩鎏金付 2 灵能、有难同当弃 2 张手牌）。
 *
 * ## ⚠ 一个已知的坑：余烬 ≠ 亡语
 * 「余烬」这个名字容易被理解成"卡进墓地时自动触发"。卡面原文不是这个意思：
 * wiki 8.2.3 明说它是**主动发动**。所以引擎不会因为一张牌进了墓地就自动结算它的余烬，
 * 只会把它标成"可发动"，然后等玩家点。
 * 唯一的例外是卡面明写「当…时」的条件型 —— 那是触发条件，不是进墓地触发。
 */

import type { GameState } from './state';
import type { CardId, Category, PlayerId } from './types';
import { upgradeTier, tierLabel } from './types';
import type { EngineIO } from './io';
import { hiddenHandLabels } from './io';
import { dealDamage } from './combat';
import type { ChainLinkLike, ResonCtx, ResonEvent } from './resonance';

/** 余烬定义 */
export interface EmberDef {
  /** 听哪些事件（条件型；无条件型这里为空） */
  on: ResonEvent[];
  /**
   * 门槛。返回 false = 这次不吭声。
   * `p` 是**这张卡的拥有者**（不是控制者——墓地的牌按 R-44 归属拥有者）。
   */
  when?(st: GameState, p: PlayerId, ctx: ResonCtx): boolean;
  /** 无条件型：引擎永不自动问，玩家点墓地发动 */
  free?: boolean;
  /** 连锁响应型：无效/取消类，必须赶在目标结算之前 */
  respondTo?(st: GameState, p: PlayerId, last: ChainLinkLike): { hint: string } | null;
  /** 代价说明（给玩家看的） */
  cost?: string;
  /** 墓地 chip 亮起时悬停显示的效果说明 */
  prompt: string;
  /** 发动后的结算。此时牌还在墓地，由 run() 决定去向（一般是除外）。
   * `io` 传进来是为了让少数卡能问玩家选哪张牌。
   */
  run(st: GameState, p: PlayerId, self: CardId, ctx: ResonCtx, io: EngineIO): Promise<void>;
  /** 已实现？未实现的卡在墓地里显示 ⚠，点击时明说，不静默假装 */
  implemented?: boolean;
  /**
   * **暂时不可用**的原因（返回 null = 可用）。
   *
   * 与共鸣的 `unavailable` 同一设计（resonance.ts）：写在明面上，
   * 而不是让这张卡"亮着但点了没反应"。目前【无效无效】用到 ——
   * 它的余烬要除外"另一张【无效】字段的牌"，而全卡池只有它自己带
   * 【无效】字段（R-68 派生规则的已知后果，wiki 8.2.7.2 待裁决）。
   */
  unavailable?(st: GameState, p: PlayerId): string | null;
}

/** 本回合送去墓地的卡（有舍有得的禁制要用） */
// 由 GameState.emberTurnStamped 提供，避免在这里反向 import state 的形状

// ---------------------------------------------------------------- 查询工具

/** 某方墓地里的卡 */
const graveOf = (st: GameState, p: PlayerId): CardId[] =>
  st.p[p].grave.filter((c) => st.cards[c].zone === 'grave');

/** 某方墓地里的法术牌 */
const graveSpells = (st: GameState, p: PlayerId): CardId[] =>
  graveOf(st, p).filter((c) => st.category(c) === 'spell');

/** 某方墓地里的装备牌 */
const graveEquips = (st: GameState, p: PlayerId): CardId[] =>
  graveOf(st, p).filter((c) => st.category(c) === 'equip');

/** 某方墓地里的状态牌 */
const graveStatuses = (st: GameState, p: PlayerId): CardId[] =>
  graveOf(st, p).filter((c) => st.category(c) === 'status');

/** 某方墓地里的武器牌 */
const graveWeapons = (st: GameState, p: PlayerId): CardId[] =>
  graveOf(st, p).filter((c) => st.sub(c) === '武器');

/** 墓地里除 self 以外的牌（余烬发动时自己还在墓地里，材料不能选自己） */
const graveOther = (st: GameState, p: PlayerId, self: CardId): CardId[] =>
  graveOf(st, p).filter((c) => c !== self);

/** 手牌里的非状态牌 */
const handNonStatus = (st: GameState, p: PlayerId): CardId[] =>
  st.p[p].hand.filter((c) => st.category(c) !== 'status');

/** 对对方英雄造成装备来源的伤害（R-17=B：装备造成的非攻击伤害归入法术伤害） */
async function hitOppHero(
  st: GameState,
  io: EngineIO,
  p: PlayerId,
  self: CardId,
  amount: number,
): Promise<void> {
  await dealDamage(st, io, p, { kind: 'hero', player: other(p) }, amount, {
    kind: 'spell',
    source: self,
  });
}

const other = (p: PlayerId): PlayerId => (p === 0 ? 1 : 0);

/** 从一组卡里问玩家选一张 */
async function pickOne(
  st: GameState,
  io: EngineIO,
  p: PlayerId,
  title: string,
  pool: CardId[],
  /** 对手手牌保密（用户 2026-10-22）：标签换成"保密，当前不可见"，盲选 */
  hidden = false,
): Promise<CardId | null> {
  if (pool.length === 0) return null;
  const picked = await io.askPick(p, {
    title,
    cards: [...pool],
    labels: hidden ? hiddenHandLabels(pool.length) : pool.map((c) => st.name(c)),
    min: 1,
    max: 1,
    optional: false,
  });
  return picked[0] ?? pool[0];
}

// ---------------------------------------------------------------- 登记表

/**
 * 已登记的余烬卡。
 *
 * ⚠ 添加新余烬的顺序：先在 `on` 里声明听哪些事件（无条件型留空 + 标 `free`），
 *   再写 `when()` 门槛，再写 `cost` 说明，最后才写 `run()`。
 *   四步缺一不可 —— 少了 `when()` 会点亮一堆不该点亮的墓地。
 *
 * `implemented: false` 的卡：墓地里照样亮，但点下去会明说"效果尚未实现"。
 * 这是项目铁律——打出后什么都不发生跟 bug 无法区分。
 */
export const EMBER: Record<string, EmberDef> = {
  // ================================================================ 条件型（当…时）

  /** 受到≥12的伤害时，将此牌从墓地除外，恢复5点生命值，如果自己因为此伤害死亡则免疫此伤害 */
  生生流转: {
    on: ['damage'],
    when: (st, p, ctx) => ctx.detail?.victim === p && (ctx.detail?.amount ?? 0) >= 12,
    cost: '此牌从墓地除外',
    prompt: '自己受到 ≥12 伤害 → 除外此牌，恢复 5 生命（因此伤害致死则免疫）',
    async run(st, p, self, ctx) {
      st.toBanished(self);
      st.say(`【余烬·生生流转】除外自身`);
      // "如果自己因为此伤害死亡则免疫此伤害" —— 伤害已经扣过、gameOver 已经
      // 置位（combat 在发事件前判负），这里按生死簿的替代模式撤销：
      // 全额补回本次实际扣掉的生命（detail.amount 是过护甲后的实扣值）。
      st.p[p].hp += 5;
      st.say(`【余烬·生生流转】恢复 5 点生命 → ${st.p[p].hp} HP`);
      const taken = ctx?.detail?.amount ?? 0;
      if (taken > 0 && st.p[p].hp > 0 && st.gameOver != null) {
        st.p[p].hp += taken;
        st.gameOver = null;
        st.say(`【余烬·生生流转】因此伤害致死 → 免疫：补回 ${taken} 点 → ${st.p[p].hp} HP，对局继续`);
      }
    },
  },

  /** 受到伤害时可以将此牌从墓地除外，支付4生命值，免疫该伤害 */
  无畏: {
    on: ['damage'],
    when: (st, p, ctx) => ctx.detail?.victim === p,
    cost: '此牌从墓地除外 + 支付 4 生命',
    prompt: '自己受到伤害 → 除外此牌、支付 4 生命，免疫该伤害',
    async run(st, p, self, ctx) {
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

  /** 受到致命伤害时将此牌从墓地除外，该伤害转为治疗 */
  生死簿: {
    on: ['fatal'],
    when: (st, p, ctx) => ctx.detail?.victim === p,
    cost: '此牌从墓地除外',
    prompt: '自己受到致命伤害 → 除外此牌，该伤害转为治疗',
    async run(st, p, self, ctx) {
      st.toBanished(self);
      const back = ctx.detail?.amount ?? 0;
      st.p[p].hp += back;
      st.say(`【余烬·生死簿】除外自身，该次 ${back} 点伤害转为治疗 → ${st.p[p].hp} HP`);
      // wiki 9.6.3：替代效果结算后，原伤害视为未发生 —— 人活过来了，判负撤销。
      // 不撤销的话"转为治疗"毫无意义：游戏在伤害那一刻就已经结束了，
      // 这条余烬也就永远问不到（combat 置 gameOver 在发 fatal 事件之前）。
      if (st.p[p].hp > 0 && st.gameOver != null) {
        st.gameOver = null;
        st.say(`【余烬·生死簿】致命伤害被替代，对局继续`);
      }
    },
  },

  /** 对方治疗时，将此卡除外，该次治疗无效 */
  不可大意: {
    on: ['heal'],
    when: (_st, p, ctx) => ctx.actor !== p,
    cost: '此卡除外',
    prompt: '对方治疗时 → 除外此卡，该次治疗无效',
    async run(st, p, self, ctx) {
      st.toBanished(self);
      // healPlayer 先加血后发事件 —— 只能事后扣回（对照伏兵的扣回模式）。
      // detail.amount 是实际恢复量（截断后的）。
      const healed = ctx?.detail?.amount ?? 0;
      const healedWho = ctx?.actor;
      if (healed > 0 && healedWho != null) {
        // heal 事件的 actor = 恢复生命的那一方（when 已保证是对方）
        st.p[healedWho].hp -= healed;
        st.say(`【余烬·不可大意】除外自身，对方该次 ${healed} 点治疗无效 → P${healedWho} ${st.p[healedWho].hp} HP`);
      } else {
        st.say(`【余烬·不可大意】除外自身（该次治疗量为 0，无需扣回）`);
      }
    },
  },

  /** 对对方造成法术伤害时才能发动，将此牌从墓地除外，本次伤害降低4但恢复自己等量生命值 */
  饮民血: {
    on: ['damage'],
    when: (st, p, ctx) => ctx.detail?.kind === 'spell' && ctx.detail?.victim !== p,
    cost: '此牌从墓地除外',
    prompt: '自己对对方造成法术伤害 → 除外此牌，本次伤害 -4、自己恢复等量生命',
    async run(st, p, self) {
      st.toBanished(self);
      st.say(`【余烬·饮民血】除外自身，本次法术伤害 -4（回溯已扣的血）`);
      st.p[p === 0 ? 1 : 0].hp += 4;
      st.p[p].hp += 4;
    },
  },

  /** 对方手牌数>6时，除外此卡，获得对方1张手牌 */
  硕鼠: {
    on: ['poll', 'turnEnd'],
    when: (st, p) => st.p[p === 0 ? 1 : 0].hand.length > 6,
    cost: '此卡除外',
    prompt: '对方手牌 > 6 → 除外此卡，获得对方 1 张手牌',
    async run(st, p, self, _ctx, io) {
      st.toBanished(self);
      const opp = p === 0 ? 1 : 0;
      const c = await pickOne(st, io, p, '【余烬·硕鼠】获得对方哪张手牌', st.p[opp].hand, true);
      if (c != null) {
        st.place(c, 'hand', p);
        st.say('【余烬·硕鼠】获得了对方一张手牌');
      }
    },
  },

  /** 生命≤15的场合，将此卡和2张法术牌除外，恢复10点生命 */
  雪中送炭: {
    on: ['poll', 'turnEnd', 'heal'],
    when: (st, p) => st.p[p].hp <= 15,
    cost: '此卡 + 墓地 2 张法术牌',
    prompt: '自己生命 ≤ 15 → 此卡与墓地 2 张法术除外，恢复 10 生命',
    async run(st, p, self, _ctx, io) {
      const pool = graveSpells(st, p).filter((c) => c !== self);
      if (pool.length < 2) {
        st.say(`【余烬·雪中送炭】墓地里法术牌不足 2 张，效果不成立`);
        return;
      }
      st.toBanished(self);
      const picked = await io.askPick(p, {
        title: '【余烬·雪中送炭】选择 2 张法术牌一同除外',
        cards: [...pool],
        labels: pool.map((c) => st.name(c)),
        min: 2,
        max: 2,
        optional: false,
      });
      for (const c of picked) st.toBanished(c);
      st.p[p].hp += 10;
      st.say(`【余烬·雪中送炭】恢复 10 点生命 → ${st.p[p].hp} HP`);
    },
  },

  /** 此卡是通过耐久为0送去墓地时，获得游戏胜利 */
  愚赶山: {
    on: ['wornOut'],
    // "此卡"——必须是愚赶山自己耐久归零。少了名字判定的话，
    // 场上任何武器磨坏都会把这张牌吵醒，问玩家一场空。
    // 还必须是**自己的**那张（2026-12-15 修正）：只比卡名不看归属时，
    // 对手的愚赶山磨坏也会点亮我的这张，结算成"我来赢"（归属写反）。
    when: (st, p, ctx) =>
      ctx.actor === p && ctx.detail?.card != null && st.name(ctx.detail.card) === '愚赶山',
    cost: '无（直接获胜）',
    prompt: '此牌因耐久 0 进墓地 → 直接获得游戏胜利',
    async run(st, p, self, ctx) {
      const w = ctx.detail?.card;
      if (w == null || st.name(w) !== '愚赶山') return;
      // gameOver 存的是**胜者**玩家号（对照 combat 致死分支）——
      // 之前写反（p===0?1:0），自己武器磨坏反而判对方获胜（2026-12-02 修复）
      st.gameOver = p;
      st.say(`【余烬·愚赶山】此牌因耐久归零进墓地，P${p} 获得游戏胜利！`);
      void self;
    },
  },

  /** 此牌不是因破坏送去墓地的场合，将此牌除外，那张选定的牌加入手牌 */
  朝社参: {
    on: ['lose', 'poll'],
    // "不是因破坏送去墓地"（2026-12-02 修正）：只有**送去墓地**且死因不是
    // destroy 才算 —— use（打完进墓）/ discard（弃置）/ negated（被无效）。
    // 之前只排除了 'gain'，导致"因破坏进墓"反而点亮余烬（条件写反）。
    when: (st, p, ctx) =>
      (ctx.detail?.cause === 'use' ||
        ctx.detail?.cause === 'discard' ||
        ctx.detail?.cause === 'negated') &&
      graveOf(st, p).some((c) => st.name(c) === '朝社参'),
    cost: '此牌除外',
    prompt: '此牌非因破坏进墓地 → 除外此牌，发动时选定的那张牌加入手牌',
    async run(st, p, self) {
      st.toBanished(self);
      st.say(`【余烬·朝社参】除外自身`);
      const pick = st.cards[self].chaoshePick;
      if (pick != null && st.cards[pick].zone === 'banished' && !st.cards[pick].permanentlyBanished) {
        st.place(pick, 'hand', p);
        st.say(`【余烬·朝社参】发动时选定的【${st.name(pick)}】加入手牌`);
      } else {
        st.say(`【余烬·朝社参】没有找到选定的牌（已被移动？）`);
      }
    },
  },

  /** 当莫邪在场上时，此牌返回牌河 */
  莫邪: {
    on: ['poll', 'turnEnd', 'equip'],
    when: (st, p) => st.fieldHas(p, '干将'),
    cost: '无（返回牌河）',
    prompt: '干将在自己场上 → 此牌返回牌河',
    async run(st, _p, self) {
      st.place(self, 'river', st.cards[self].owner);
      st.say(`【余烬·莫邪】返回牌河`);
    },
  },

  /**
   * 当莫邪送入墓地时，此牌装备到自己场上（干将·共鸣）。
   *
   * ⚠ 2026-10-19 修正：这一条原先错标在余烬表里。核对卡面原文后发现，
   *   干将的**余烬**是「当莫邪在场上时，此牌返回牌河」（与莫邪的余烬对称），
   *   「莫邪进墓地 → 装备上场」是它的**共鸣**。共鸣表（resonance.ts）里
   *   两张都还没登记 —— 未实现就不登记，不静默假装（项目铁律）。
   */

  /** 当莫邪在场上时，此牌返回牌河 */
  干将: {
    on: ['poll', 'turnEnd', 'equip'],
    when: (st, p) => st.fieldHas(p, '莫邪'),
    cost: '无（返回牌河）',
    prompt: '莫邪在自己场上 → 此牌返回牌河',
    async run(st, _p, self) {
      st.place(self, 'river', st.cards[self].owner);
      st.say(`【余烬·干将】返回牌河`);
    },
  },

  /** 对方治疗时……（不可大意已实现）；上上签不进本表 —— 见文件末尾说明 */

  // ================================================================ 无条件型（可以…，玩家点墓地发动）

  /**
   * 【星尘祈愿】余烬：此牌从墓地除外，将星陨从墓地返回牌组，抽一张牌。
   *
   * "返回牌组"= 洗回（位置随机）—— 不是置于牌顶/牌底。
   */
  星尘祈愿: {
    on: [], free: true,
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

  /**
   * 【饮血剑】余烬：支付8生命从墓地装备这个武器。
   *
   * R-70（推定）：支付生命不能支付到 0 —— hp 必须 > 8。
   * 卡面没写上限，若设计者允许"付到死"，把 when 里的 `> 8` 改成 `>= 8` 即可。
   */
  饮血剑: {
    on: [], free: true,
    when: (st, p) => st.weaponOf(p) == null && st.p[p].hp > 8,
    cost: '支付 8 生命',
    prompt: '支付 8 生命，从墓地装备此武器',
    async run(st, p, self) {
      if (st.p[p].hp <= 8) {
        st.say(`【余烬·饮血剑】生命不足 9，无法支付 8 点，效果不成立`);
        return;
      }
      st.p[p].hp -= 8;
      st.say(`【余烬·饮血剑】支付 8 生命 → ${st.p[p].hp} HP`);
      st.placeToField(self, p);
      st.say(`【余烬·饮血剑】装备了【饮血剑】(${st.cards[self].atk}/${st.cards[self].dur})`);
    },
  },

  /**
   * 【真界起源·世界树】余烬：将此牌从墓地除外，提升1个等阶，获得1点灵能，恢复4点生命。
   *
   * "提升1个等阶"按 5.2.3【最低优先】执行：只能升当前最低的类别；
   * 并列最低时问玩家；全部满阶时跳过升阶（灵能/治疗照给 —— 不是白打）。
   */
  '真界起源·世界树': {
    on: [], free: true,
    cost: '此牌除外',
    prompt: '除外此牌：升 1 阶（最低优先）+ 1 灵能 + 恢复 4 生命',
    async run(st, p, self, _ctx, io) {
      st.toBanished(self);
      const t = st.p[p].tiers;
      const cats = (['spell', 'equip', 'status'] as Category[]).filter((c) => upgradeTier(t, c));
      if (cats.length === 0) {
        st.say(`【余烬·真界起源·世界树】等阶已满 ${tierLabel(t)}，跳过升阶`);
      } else {
        const label = (c: Category) => (c === 'spell' ? '法术' : c === 'equip' ? '装备' : '状态');
        let pick = cats[0];
        if (cats.length > 1) {
          const idx = await io.askChoice(p, {
            title: '【余烬·真界起源·世界树】选择要提升的类别（只能升最低的）',
            options: cats.map((c) => `升阶：${label(c)} ${t[c]} → ${t[c] + 1}`),
            hints: cats.map((c) => `升完变成 ${tierLabel(upgradeTier(t, c)!)}`),
          });
          pick = cats[Math.max(0, Math.min(cats.length - 1, idx))];
        }
        const next = upgradeTier(st.p[p].tiers, pick);
        if (next) {
          st.p[p].tiers = next;
          st.say(`【余烬·真界起源·世界树】升阶 → ${tierLabel(next)}`);
        }
      }
      st.gainEnergy(p, 1); // 获得语义：不截断、不改 energyMax（允许超额）
      st.say(`【余烬·真界起源·世界树】获得 1 灵能 → ${st.p[p].energy}`);
      st.p[p].hp = Math.min(st.p[p].maxHp, st.p[p].hp + 4);
      st.say(`【余烬·真界起源·世界树】恢复 4 生命 → ${st.p[p].hp} HP`);
    },
  },

  /**
   * 【督山点灵令】余烬：将此牌除外，将墓地一张牌加入手牌，本回合使用不消耗灵能。
   */
  督山点灵令: {
    on: [], free: true,
    when: (st, p, ctx) => graveOther(st, p, ctx.detail?.card ?? -1 as CardId).length > 0,
    cost: '此牌除外',
    prompt: '除外此牌：墓地一张牌加入手牌，本回合使用卡不消耗灵能',
    async run(st, p, self, _ctx, io) {
      const pool = graveOther(st, p, self);
      if (pool.length === 0) {
        st.say(`【余烬·督山点灵令】墓地里没有别的牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·督山点灵令】选择要加入手牌的牌', pool);
      st.toBanished(self);
      if (c != null) {
        st.place(c, 'hand', p);
        st.say(`【余烬·督山点灵令】【${st.name(c)}】加入手牌`);
      }
      st.p[p].freeCastTurn = st.turn;
      st.say(`【余烬·督山点灵令】本回合使用卡不消耗灵能`);
    },
  },

  /**
   * 【飞星传恨】余烬：将墓地另外一张牌除外，将此牌放置在牌底。
   *
   * 注意：这张卡的代价是**另一张墓地牌**，自己回牌堆底 —— 可以反复用。
   */
  飞星传恨: {
    on: [], free: true,
    when: (st, p, ctx) => graveOther(st, p, ctx.detail?.card ?? -1 as CardId).length > 0,
    cost: '墓地另一张牌除外',
    prompt: '除外墓地另一张牌，此牌置于牌堆底（可再次抽到）',
    async run(st, p, self, _ctx, io) {
      const pool = graveOther(st, p, self);
      if (pool.length === 0) {
        st.say(`【余烬·飞星传恨】墓地里没有别的牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·飞星传恨】选择要除外的墓地牌', pool);
      if (c != null) {
        st.toBanished(c);
        st.say(`【余烬·飞星传恨】除外了【${st.name(c)}】`);
      }
      st.place(self, 'deck', st.cards[self].owner);
      st.say(`【余烬·飞星传恨】此牌置于牌堆底`);
    },
  },

  /**
   * 【烬彩鎏金】余烬：消耗2点灵能并将这张牌除外，对对方造成本局发动余烬效果次数*3的伤害。
   *
   * "次数"含本次发动（resolveChain 在调用 run() 之前就 +1 了，读到的 emberCount
   * 已经算上自己）。
   */
  烬彩鎏金: {
    on: [], free: true,
    when: (st, p) => st.p[p].energy >= 2,
    cost: '2 灵能 + 此牌除外',
    prompt: '消耗 2 灵能、除外此牌：对对方造成 本局余烬发动次数 ×3 伤害',
    async run(st, p, self, _ctx, io) {
      if (st.p[p].energy < 2) {
        st.say(`【余烬·烬彩鎏金】灵能不足 2，效果不成立`);
        return;
      }
      st.p[p].energy -= 2;
      st.toBanished(self);
      const dmg = st.emberCount * 3;
      st.say(`【余烬·烬彩鎏金】本局余烬已发动 ${st.emberCount} 次 → ${dmg} 伤害`);
      await hitOppHero(st, io, p, self, dmg);
    },
  },

  /**
   * 【魔气腾腾】余烬：将这张牌和墓地另外一张状态牌除外，
   * 直到回合结束，双方下次受到的伤害提升50%。
   *
   * 50% 走独立的 dmgBoostTurn 机制（combat ⑤ 百分比步），**不是**易伤 ——
   * 易伤是"+X 点"（9.4），这里是"+50%"，两种数值不能混。
   */
  魔气腾腾: {
    on: [], free: true,
    when: (st, p, ctx) => graveOther(st, p, ctx.detail?.card ?? -1 as CardId).some((c) => st.category(c) === 'status'),
    cost: '此牌 + 墓地另一张状态牌除外',
    prompt: '除外此牌与墓地另一张状态牌：本回合双方下次受到的伤害 +50%',
    async run(st, p, self, _ctx, io) {
      const pool = graveOther(st, p, self).filter((c) => st.category(c) === 'status');
      if (pool.length === 0) {
        st.say(`【余烬·魔气腾腾】墓地里没有别的状态牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·魔气腾腾】选择要除外的墓地状态牌', pool);
      st.toBanished(self);
      if (c != null) {
        st.toBanished(c);
        st.say(`【余烬·魔气腾腾】除外了【${st.name(c)}】`);
      }
      for (const side of [0, 1] as PlayerId[]) {
        st.p[side].dmgBoostTurn = st.turn;
      }
      st.say(`【余烬·魔气腾腾】本回合双方下次受到的伤害 +50%`);
    },
  },

  /**
   * 【骤雨梨花枪】余烬：将这张牌和墓地另外1张装备牌除外，弃置所有手牌，抽等量牌。
   */
  骤雨梨花枪: {
    on: [], free: true,
    when: (st, p, ctx) => graveOther(st, p, ctx.detail?.card ?? -1 as CardId).some((c) => st.category(c) === 'equip'),
    cost: '此牌 + 墓地另一张装备牌除外',
    prompt: '除外此牌与墓地另一张装备牌：弃置所有手牌，抽等量的牌',
    async run(st, p, self, _ctx, io) {
      const pool = graveOther(st, p, self).filter((c) => st.category(c) === 'equip');
      if (pool.length === 0) {
        st.say(`【余烬·骤雨梨花枪】墓地里没有别的装备牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·骤雨梨花枪】选择要除外的墓地装备牌', pool);
      st.toBanished(self);
      if (c != null) {
        st.toBanished(c);
        st.say(`【余烬·骤雨梨花枪】除外了【${st.name(c)}】`);
      }
      const n = st.p[p].hand.length;
      for (const h of [...st.p[p].hand]) {
        st.toGrave(h);
      }
      st.say(`【余烬·骤雨梨花枪】弃置 ${n} 张手牌，抽 ${n} 张`);
      st.draw(p, n);
    },
  },

  /**
   * 【有难同当】余烬：弃置2张手牌，此卡加入手中。
   */
  有难同当: {
    on: [], free: true,
    when: (st, p) => st.p[p].hand.length >= 2,
    cost: '弃置 2 张手牌',
    prompt: '弃置 2 张手牌，此卡加入手牌',
    async run(st, p, self, _ctx, io) {
      const hand = [...st.p[p].hand];
      if (hand.length < 2) {
        st.say(`【余烬·有难同当】手牌不足 2 张，效果不成立`);
        return;
      }
      const picked = await io.askPick(p, {
        title: '【余烬·有难同当】弃置 2 张手牌',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 2,
        max: 2,
        optional: false,
      });
      const drop = picked.length === 2 ? picked : hand.slice(0, 2);
      for (const c of drop) {
        st.toGrave(c);
        st.say(`【余烬·有难同当】弃置了【${st.name(c)}】`);
      }
      st.place(self, 'hand', p);
      st.say(`【余烬·有难同当】此卡加入手牌`);
    },
  },

  /**
   * 【慈悲渡魂灵刃】余烬：将此牌从墓地除外，本回合获得免疫。
   *
   * R-72（推定）："本回合" = 发动所在的这个回合的剩余部分。
   * 余烬只能在**自己的出牌阶段**发动，所以实际效果是"自己回合剩余时间免疫"。
   * 若设计者本意是"下次对方回合也免疫"，需要把 immuneTurn 改成区间记录。
   */
  慈悲渡魂灵刃: {
    on: [], free: true,
    cost: '此牌除外',
    prompt: '除外此牌：本回合获得免疫（所有伤害）',
    async run(st, p, self) {
      st.toBanished(self);
      st.p[p].immuneTurn = st.turn;
      st.say(`【余烬·慈悲渡魂灵刃】本回合获得免疫`);
    },
  },

  /**
   * 【朽木】余烬：将这张牌和另外一张装备牌从墓地除外，抽一张牌。
   */
  朽木: {
    on: [], free: true,
    when: (st, p, ctx) => graveOther(st, p, ctx.detail?.card ?? -1 as CardId).some((c) => st.category(c) === 'equip'),
    cost: '此牌 + 墓地另一张装备牌除外',
    prompt: '除外此牌与墓地另一张装备牌，抽 1 张牌',
    async run(st, p, self, _ctx, io) {
      const pool = graveOther(st, p, self).filter((c) => st.category(c) === 'equip');
      if (pool.length === 0) {
        st.say(`【余烬·朽木】墓地里没有别的装备牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·朽木】选择要除外的墓地装备牌', pool);
      st.toBanished(self);
      if (c != null) {
        st.toBanished(c);
        st.say(`【余烬·朽木】除外了【${st.name(c)}】`);
      }
      st.draw(p, 1);
    },
  },

  /**
   * 【藏纳宫】余烬：除外此卡，跳过自己的弃牌阶段。
   */
  藏纳宫: {
    on: [], free: true,
    cost: '此牌除外',
    prompt: '除外此牌：本回合跳过弃牌阶段（手牌不用弃到上限内）',
    async run(st, p, self) {
      st.toBanished(self);
      st.p[p].skipDiscardTurn = st.turn;
      st.say(`【余烬·藏纳宫】本回合跳过弃牌阶段`);
    },
  },

  /**
   * 【再来一次】余烬：将墓地除此牌外的一张运势牌除外，此牌加入手牌。
   *
   * "运势牌" = 带【运势】**关键词**的牌（wiki 7.7）—— 不是 R-68 的
   * "名字含字"字段规则：全卡池没有一张卡名里带"运势"，按字段判就是死路；
   * 按关键词判有 巫毒娃娃/细风扶柳剑 等可用。
   */
  再来一次: {
    on: [], free: true,
    when: (st, p, ctx) =>
      graveOther(st, p, ctx.detail?.card ?? -1 as CardId).some((c) => st.hasKw(c, '运势')),
    cost: '墓地一张运势牌除外',
    prompt: '除外墓地另一张运势牌（带运势关键词），此卡加入手牌',
    async run(st, p, self, _ctx, io) {
      const pool = graveOther(st, p, self).filter((c) => st.hasKw(c, '运势'));
      if (pool.length === 0) {
        st.say(`【余烬·再来一次】墓地里没有运势牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·再来一次】选择要除外的墓地运势牌', pool);
      if (c != null) {
        st.toBanished(c);
        st.say(`【余烬·再来一次】除外了【${st.name(c)}】`);
      }
      st.place(self, 'hand', p);
      st.say(`【余烬·再来一次】此卡加入手牌`);
    },
  },

  /**
   * 【不堕金云】余烬：将一张非状态牌送去墓地，此卡移入到自己场上。
   *
   * R-71（推定）："一张非状态牌"从**手牌**出（卡面未写区域）。
   * 宝具槽满时 placeToField 会挤掉最旧的宝具 —— 槽位规则统一走那里。
   */
  不堕金云: {
    on: [], free: true,
    when: (st, p) => handNonStatus(st, p).length > 0,
    cost: '手牌一张非状态牌送去墓地',
    prompt: '将手牌一张非状态牌送去墓地，此卡移入自己场上（宝具）',
    async run(st, p, self, _ctx, io) {
      const pool = handNonStatus(st, p);
      if (pool.length === 0) {
        st.say(`【余烬·不堕金云】手牌里没有非状态牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·不堕金云】选择要送去墓地的非状态牌', pool);
      if (c == null) {
        st.say(`【余烬·不堕金云】效果不成立`);
        return;
      }
      st.toGrave(c);
      st.say(`【余烬·不堕金云】【${st.name(c)}】送去墓地`);
      st.placeToField(self, p);
      st.say(`【余烬·不堕金云】此卡移入自己场上`);
    },
  },

  /**
   * 【魔种】余烬：除外墓地一张卡，将此卡洗入对手牌库。
   */
  魔种: {
    on: [], free: true,
    when: (st, p, ctx) => graveOther(st, p, ctx.detail?.card ?? -1 as CardId).length > 0,
    cost: '墓地一张卡除外',
    prompt: '除外墓地另一张卡，此卡洗入对手牌库',
    async run(st, p, self, _ctx, io) {
      const pool = graveOther(st, p, self);
      if (pool.length === 0) {
        st.say(`【余烬·魔种】墓地里没有别的牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·魔种】选择要除外的墓地牌', pool);
      if (c == null) {
        st.say(`【余烬·魔种】效果不成立`);
        return;
      }
      st.toBanished(c);
      st.say(`【余烬·魔种】除外了【${st.name(c)}】`);
      const opp = other(p);
      st.place(self, 'deck', opp);
      st.rng.shuffle(st.p[opp].deck);
      st.say(`【余烬·魔种】此卡洗入 P${opp} 的牌库`);
    },
  },

  /**
   * 【不伤石】余烬：自己装备武器的场合，将这张牌从墓地除外，该武器耐久度重置。
   *
   * 只在武器**受损**时点亮 —— 满耐久时发动是白打（R-55 判据）。
   */
  不伤石: {
    on: [], free: true,
    when: (st, p) => {
      const w = st.weaponOf(p);
      // CardDef.dur 是 number|null（法术没有耐久）；武器必有值，兜底 0
      return w != null && st.cards[w].dur < (st.def(w).dur ?? 0);
    },
    cost: '此牌除外',
    prompt: '除外此牌：自己的武器耐久度重置为卡面数值',
    async run(st, p, self) {
      const w = st.weaponOf(p);
      if (w == null) {
        st.say(`【余烬·不伤石】场上没有武器，效果不成立`);
        return;
      }
      st.toBanished(self);
      const before = st.cards[w].dur;
      st.cards[w].dur = st.def(w).dur ?? 0;
      st.say(`【余烬·不伤石】【${st.name(w)}】耐久 ${before} → ${st.cards[w].dur}`);
    },
  },

  /**
   * 【剖心匕】余烬：将此牌和一张武器除外，对对方造成攻击力之和的伤害。
   *
   * R-71（推定）："一张武器" = 墓地里另一把武器。攻击力按实例当前值
   * （可能被场上效果改过，但墓地里通常就是卡面值）。
   */
  剖心匕: {
    on: [], free: true,
    when: (st, p, ctx) => graveWeapons(st, p).some((c) => c !== (ctx.detail?.card ?? -1 as CardId)),
    cost: '此牌 + 墓地另一张武器除外',
    prompt: '除外此牌与墓地另一把武器：对对方造成两者攻击力之和的伤害',
    async run(st, p, self, _ctx, io) {
      const pool = graveWeapons(st, p).filter((c) => c !== self);
      if (pool.length === 0) {
        st.say(`【余烬·剖心匕】墓地里没有别的武器，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·剖心匕】选择要除外的墓地武器', pool);
      const w = c != null ? c : pool[0];
      const sum = st.cards[self].atk + st.cards[w].atk;
      st.toBanished(self);
      st.toBanished(w);
      st.say(`【余烬·剖心匕】除外两把武器，攻击力之和 ${st.cards[self].atk}+${st.cards[w].atk} = ${sum}`);
      await hitOppHero(st, io, p, self, sum);
    },
  },

  /**
   * 【寒香扇】余烬：将此牌除外，将墓地一张牌下回合加入手牌。
   *
   * R-71（推定）："下回合" = **拥有者的下个回合**开始时（不是对手的回合）。
   * 余烬只能在自己出牌阶段发动，所以 atTurn = 当前回合 + 2。
   */
  寒香扇: {
    on: [], free: true,
    when: (st, p, ctx) => graveOther(st, p, ctx.detail?.card ?? -1 as CardId).length > 0,
    cost: '此牌除外',
    prompt: '除外此牌：墓地一张牌在你的下个回合开始时加入手牌',
    async run(st, p, self, _ctx, io) {
      const pool = graveOther(st, p, self);
      if (pool.length === 0) {
        st.say(`【余烬·寒香扇】墓地里没有别的牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·寒香扇】选择要延迟入手的牌', pool);
      if (c == null) {
        st.say(`【余烬·寒香扇】效果不成立`);
        return;
      }
      st.toBanished(self);
      st.delayedToHand.push({ card: c, atTurn: st.turn + 2, p });
      st.say(`【余烬·寒香扇】【${st.name(c)}】将在下回合开始时加入手牌`);
    },
  },

  /**
   * 【毒风冲灾宝杵】余烬：此卡除外，对对方造成对手除外区牌的数量的伤害。
   */
  毒风冲灾宝杵: {
    on: [], free: true,
    when: (st, p) => st.p[other(p)].banished.length > 0,
    cost: '此牌除外',
    prompt: '除外此牌：对对方造成 对方除外区牌数 的伤害',
    async run(st, p, self, _ctx, io) {
      const n = st.p[other(p)].banished.length;
      if (n === 0) {
        st.say(`【余烬·毒风冲灾宝杵】对方除外区没有牌，效果不成立`);
        return;
      }
      st.toBanished(self);
      st.say(`【余烬·毒风冲灾宝杵】对方除外区 ${n} 张牌 → ${n} 伤害`);
      await hitOppHero(st, io, p, self, n);
    },
  },

  // ================================================================ 连锁响应型（无效/取消类，赶在目标结算前）

  /**
   * 【拒岭中】余烬：将这张牌和一张速攻类法术除外，无效并破坏对方发动的一张速攻法术牌。
   *
   * R-71（推定）："一张速攻类法术"从**自己墓地**出。
   * "破坏"正在发动的速攻：它本来结算完就会进拥有者墓地（R-44），
   * 无效 + 正常去向 = 破坏的效果，不需要额外动作。
   */
  拒岭中: {
    on: [],
    respondTo(st, p, last) {
      if (last.caster === p) return null;
      if (last.speed !== 2) return null; // 速度 2 = 速攻
      // ⚠ 「速攻类法术」按**副类型**判（sub），不是 kw —— kw 列表里从来不写
      // 自己的副类型（踏雪寻梅·宿穷冬 kw 为空但 sub=速攻）。用 hasKw 会永远判假。
      if (!graveOf(st, p).some((c) => st.category(c) === 'spell' && st.sub(c) === '速攻')) return null;
      return { hint: '除外此牌与墓地一张速攻法术，无效并破坏它' };
    },
    cost: '此牌 + 墓地一张速攻法术除外',
    prompt: '对方发动速攻法术时：除外此牌与墓地一张速攻法术，无效并破坏它',
    async run(st, p, self, _ctx, io) {
      const pool = graveOf(st, p).filter((c) => st.category(c) === 'spell' && st.sub(c) === '速攻');
      if (pool.length === 0) {
        st.say(`【余烬·拒岭中】墓地里没有速攻法术，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·拒岭中】选择要除外的墓地速攻法术', pool);
      st.toBanished(self);
      if (c != null) {
        st.toBanished(c);
        st.say(`【余烬·拒岭中】除外了【${st.name(c)}】`);
      }
    },
  },

  /**
   * 【迟徘徊】余烬：将此牌和自己一张非状态牌除外，取消对方一次攻击且让对方立马结束回合。
   *
   * R-71（推定）："自己一张非状态牌"从**手牌**出（真金白银的代价）。
   * "立马结束回合"走 st.forceEndTurn 标记，attack() 在连锁彻底结算完后消费。
   */
  迟徘徊: {
    on: [],
    respondTo(st, p, last) {
      if (last.caster === p) return null;
      if (last.payload?.isAttack !== true) return null;
      if (handNonStatus(st, p).length === 0) return null;
      return { hint: '除外此牌与手牌一张非状态牌，取消这次攻击并让对方立刻结束回合' };
    },
    cost: '此牌除外 + 手牌一张非状态牌除外',
    prompt: '对方发起攻击时：除外此牌与手牌一张非状态牌，取消攻击，对方立刻结束回合',
    async run(st, p, self, _ctx, io) {
      const pool = handNonStatus(st, p);
      if (pool.length === 0) {
        st.say(`【余烬·迟徘徊】手牌里没有非状态牌，效果不成立`);
        return;
      }
      const c = await pickOne(st, io, p, '【余烬·迟徘徊】选择要除外的墓地非状态牌', pool);
      st.toBanished(self);
      if (c != null) {
        st.toBanished(c);
        st.say(`【余烬·迟徘徊】除外了【${st.name(c)}】`);
      }
      const atk = st.chain.find((l) => l.payload.isAttack === true);
      if (atk != null) {
        st.forceEndTurn = atk.caster;
        st.say(`【余烬·迟徘徊】P${atk.caster} 将立刻结束回合`);
      }
    },
  },

  /**
   * 【无效无效】余烬：将这张牌和包含【无效】字段的一张牌除外，
   * 直到回合结束，无效指定一张牌的效果。
   *
   * ⚠ **死路**（wiki 8.2.7.2 待裁决）：【无效】字段全卡池只有【无效无效】自己
   * （R-68 派生规则），而这里要除外"这张牌**和**另一张【无效】字段的牌" ——
   * 两个材料是同一张，代价永远付不起。机制照实登记，用 unavailable 写明原因，
   * 不点亮、不进响应选项 —— 宁可明说做不到，也不静默假装。
   */
  无效无效: {
    on: [],
    unavailable: () => '需要除外另一张【无效】字段的牌，但全卡池只有它自己带【无效】字段（wiki 8.2.7.2 待裁决）',
    respondTo() {
      return { hint: '除外两张【无效】字段牌，无效指定一张牌的效果' };
    },
    cost: '此牌 + 另一张【无效】字段牌除外',
    prompt: '除外这张牌和另一张【无效】字段牌：直到回合结束，无效指定一张牌的效果',
    async run(st, p, self) {
      st.toBanished(self);
      st.say(`【余烬·无效无效】除外自身`);
    },
  },

  /**
   * 【上上签】余烬：本次运势必定为6。
   *
   * ⚠ 这一条**不靠事件唤醒、也不能在这里点** —— 它的结算在 `rules.ts` 的
   * `fortuneRoll()` 里内联完成（见该处注释：运势掷骰发生在连锁结算中途，
   * 等连锁结束再问就晚了，骰子已经用掉了）。
   * 登记在这里只是为了：① 墓地悬停能看到 🔥 说明；② EMBER_CARDS 完整性。
   * `on: []` 保证没有任何事件路径会重复询问。
   */
  上上签: {
    on: [],
    cost: '此牌除外（运势掷骰时代价结清）',
    prompt: '你的运势判定掷骰时发动：除外此牌，本次运势必定为 6',
    async run() {
      // 不可达 —— 实际结算在 rules.ts fortuneRoll()。占位以满足接口。
    },
  },

  有舍有得: {
    on: [], free: true,
    when: (st, p) => {
      const c = st.p[p].grave.find((x) => st.name(x) === '有舍有得');
      // 禁制：这个效果在此牌送去墓地的回合不能发动
      return c != null && st.cards[c].turnToGrave !== st.turn;
    },
    cost: '此牌 + 墓地另一张牌',
    prompt: '将此牌与墓地另一张牌除外，抽 1 张（送去墓地的那个回合不能发动）',
    // 2026-12-02 补齐（之前 implemented:false 空壳）
    async run(st, p, self, _ctx, io) {
      const others = graveOf(st, p).filter((c) => c !== self);
      if (others.length === 0) {
        st.say('【余烬·有舍有得】墓地里没有另一张牌可除外，效果不成立');
        return;
      }
      const picked = await pickOne(st, io, p, '【余烬·有舍有得】选择墓地另一张牌除外', others);
      if (picked == null) return;
      st.toBanished(self);
      st.toBanished(picked);
      st.say(`【余烬·有舍有得】除外自身与【${st.name(picked)}】，抽 1 张牌`);
      st.draw(p, 1);
    },
  },
};

/** 已登记的余烬卡名（供文档与自检） */
export const EMBER_CARDS = new Set(Object.keys(EMBER));
