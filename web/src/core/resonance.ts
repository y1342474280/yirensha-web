/**
 * 共鸣（Resonance）—— 牌河里的"第二套效果"。
 *
 * ## 定位
 * wiki 8.2：共鸣是**触发区**能力，卡在**牌河**时才激活，离开牌河即失效。
 * 规则判定表 3.1：触发式效果 → **事件驱动，入连锁，速度 1**。
 *
 * 所以它跟余烬一样是"非场上效果"，但有两点根本不同：
 *  - 余烬在**墓地**，是玩家主动发起的（wiki 8.2.3）；
 *  - 共鸣在**牌河**，是被事件唤醒的——事件发生了，牌河里的卡才知道自己该不该醒。
 *
 * 这意味着引擎必须能**广播事件**。"谁获得了几张牌""谁被治疗了""哪个法术发动了"
 * 以前只是日志里的一行字，现在必须成为可订阅的东西。
 *
 * ## 2026-10-19 用户确认的两条架构决策
 * 1. **触发时点**：新触发的共鸣**不插入当前连锁**，等当前连锁结算完毕后
 *    另开一条新连锁（wiki 7.4.5）。所以事件只负责"登记"，
 *    真正问玩家、真正入链，都发生在连锁**结束之后**（`Engine.flushResonance`）。
 * 2. **发动方式**：**全部问玩家**（用户答复），跟余烬一致。
 *    不因为卡面写没写"可以"而区别对待——玩家有统一的控制权。
 *
 * ## 事件粒度
 * 故意做得粗：只广播"发生了什么类型的事"，不广播细节。
 * 细分条件（"是不是恢复到了满血""手牌是不是只剩 1 张"）由各卡的 `when()`
 * 当场读状态判断。这样加新事件类型不用改任何已登记的共鸣。
 *
 * ## 与四道关的关系
 * 共鸣卡在牌河里，不在手上 —— 所以它**不过**四道关（时机/速度/费用/对象）。
 * 它有自己的一套：① 在牌河里？② 事件匹配？③ `when()` 门槛满足？
 * 然后才是玩家点头。共鸣本身入链后按速度 1 参与结算。
 */

import type { GameState } from './state';
import type { CardId, PlayerId, Tiers } from './types';
import { tierLabel, other } from './types';
import { hasField } from './fields';
import { EngineIO, HIDDEN_HAND_LABEL } from './io';
import { dealDamage, healPlayer } from './combat';
import { resolveJingpingchi } from './effects';

/**
 * 共鸣等阶门禁。
 *
 * 卡面带「游戏开始时」字段的共鸣**无视等阶**（卡面写明了它开局就能用）；
 * 其余必须满足「该共鸣牌自身等阶 ≤ 当前对应类别等阶（含临时提升）」。
 *
 * ⚠ 判定必须发生在**提问 / 点亮 / 响应枚举**的时刻，不能放在事件入队时：
 *   `turnStart` 在抽牌与升阶之前就 emit，而真正问玩家是在 `flush()`（升阶之后）。
 *   若在 emit 里拦，首回合升装备后本应能用的【占星宝珠】会被提前丢掉。
 */
export function resonanceTierOk(st: GameState, p: PlayerId, card: CardId): boolean {
  if ((st.def(card).text ?? '').includes('游戏开始时')) return true;
  const cat = st.category(card);
  const have = st.p[p].tiers[cat] + (st.p[p].tierBoost ?? 0);
  return st.effectiveTier(card) <= Math.min(3, have);
}

/**
 * `respondTo` 需要的连锁结构。
 *
 * 只声明用得上的三个字段 —— `resonance.ts` 是纯数据层，不该 import 整个
 * `rules.ts`（那会成环：rules.ts 要 import 本文件的 `RESONANCE`）。
 */
export interface ChainLinkLike {
  id: number;
  name: string;
  speed: number;
  /** 发动这张牌的一方。自己打出去的牌不能被自己的共鸣无效 */
  caster: PlayerId;
  /**
   * 连锁载荷（可选）。`isAttack: true` 表示这是一次攻击宣告 ——
   * 【余烬·迟徘徊】靠它认出"对方发起攻击"。只声明用得上的字段。
   */
  payload?: { isAttack?: boolean } & Record<string, unknown>;
}

/**
 * 引擎会广播的事件类型。
 *
 * **这套总线是共鸣和余烬共用的** —— 两者都是"卡在某个区域里，等一件事发生"。
 * 区别只在于听事的卡住在哪：共鸣在牌河，余烬在墓地。
 * 所以加新事件时要想清楚两边都可能听。
 *
 * - `gain`      有牌进入某方手牌（抽牌也走这条）
 * - `lose`      某方的牌离开了自己的控制：被弃置 / 破坏 / 除外 / 无效 / 被对手拿到
 * - `heal`      发生了治疗
 * - `equip`     装备卡上了场
 * - `spellCast` 一张法术牌发动了
 * - `fortune`   运势判定掷出了骰子
 * - `turnStart` 回合开始
 * - `turnEnd`   回合结束
 * - `poll`      兜底"机会"：连锁结束时发，供纯状态型条件
 *               （生命≤20、手牌只有 1 张、场上有减益……）使用
 * - `damage`    有英雄受到了伤害（余烬：生生流转 / 无畏 / 蔑毒…）
 * - `fatal`     有英雄受到了**致命**伤害（余烬：生死簿）
 * - `attack`    有人发起了攻击（余烬：迟徘徊）
 * - `wornOut`   有装备因耐久归零进墓地（余烬：愚赶山）
 */
export type ResonEvent =
  | 'gain'
  | 'lose'
  | 'heal'
  | 'equip'
  | 'spellCast'
  | 'fortune'
  | 'turnStart'
  | 'turnEnd'
  | 'poll'
  | 'damage'
  | 'fatal'
  | 'attack'
  | 'wornOut'
  /** 某张牌被送去墓地（`lose` 还包含除外/被夺走，所以单独一条） */
  | 'toGrave'
  /**
   * 某张牌的效果被无效。
   *
   * `lose` 也含"被无效"，但它混了弃置/破坏/除外 —— 触发式响应需要的是
   * 「被无效」这一个精确事实（【伤心奇花】）。
   */
  | 'negated'
  /** 某方获得易伤（唯一入口 grantVuln 发出；竹取/靡毒的共鸣听它） */
  | 'vuln'
  /** 一条连锁项结算完毕（拨素弦听它） */
  | 'chain';

export interface ResonCtx {
  /** 事件的"主角"：造成 / 承受这件事的一方（0 或 1） */
  actor: PlayerId;
  /** 可选的细节，少数共鸣要用（法术名、骰子点数、数量、涉案卡） */
  detail?: {
    name?: string;
    roll?: number;
    n?: number;
    card?: CardId;
    /** `damage` / `fatal`：实际造成的伤害值（护甲吸收后） */
    amount?: number;
    /** `damage` / `fatal`：挨打的一方 */
    victim?: PlayerId;
    /** `damage`：伤害种类（spell / attack / status） */
    kind?: string;
    /** `damage`：打人的一方（"造成伤害时"的时点要用） */
    by?: PlayerId;
    /** `toGrave`：送去墓地之前所在的区域（`hand` = 弃置） */
    from?: string;
    /**
     * `lose` 的死因（2026-10-22 用户查证后补，目前只有 `gain` 在发）：
     *  - `gain`  被对方获得（牌易主进对方手牌，actor = **原主人**）
     * 【朝社参】"不是因破坏送去墓地"只听死因类，被获得不算送去墓地。
     */
    cause?: string;
    /** `heal`：这次治疗来自哪张牌（防自触发） */
    src?: CardId;
    /** `gain`：本次抽到的牌（笼鸟勿飞"这些牌送去墓地"要读它） */
    cards?: CardId[];
  };
}

/** 共鸣定义 */
export interface ResonDef {
  /** 愿意听哪些事件（`free` 型共鸣这里为空 —— 它们不靠事件唤醒） */
  on: ResonEvent[];
  /**
   * 无条件型共鸣 = 卡面没有「当…时」「…的场合」的那种。
   *
   * wiki 8.1 把效果分成启动式/触发式：卡面写了触发条件的共鸣是**触发式**
   * （事件唤醒 → 引擎问玩家）；没写条件的那四张（潜能爆发、武装解除、
   * 瞳瞳鬼眸、天人五衰）本质是**启动式** —— 余烬在 wiki 8.2.3 里被明确
   * 规定为「由控制者自行决定是否发动」，共鸣也该照此办理。
   *
   * 实现上的差别：
   *  - `free` 型不被任何事件唤醒，永远不会弹出"要不要发动"；
   *  - 它改由玩家**主动点牌河里亮起的卡**来发动（可选时机 = 自己的出牌阶段）；
   *  - 点下去之前有一次确认弹窗，因为发动成本是"此卡除外"——误点代价永久。
   *
   * 为什么必须分开：无条件型若跟触发型一样挂在 `poll` 上，玩家每打一张牌
   * 就要被问四次"要不要透视/延状态/提等阶"，连打十张就是四十次弹问。
   */
  free?: boolean;
  /**
   * **连锁响应型**共鸣：不是连锁结束后才问，而是在连锁进行中作为
   * 一个可选项出现（跟手里的【神风】并列）。无效类效果**必须在目标结算之前**
   * 发生，等连锁结束就晚了。目前只有【定风珠】用到它。
   *
   * 返回 null = 这一手我不能接；返回 { hint } = 我可以接，这是提示文案。
   */
  respondTo?(st: GameState, p: PlayerId, last: ChainLinkLike): { hint: string } | null;
  /**
   * **暂时不可用**的原因（返回 null = 可用）。
   *
   * 为什么要有这一项：写在明面上，而不是让这张卡"亮着但点了没反应"——
   * 后者跟 bug 无法区分。这是"未实现的卡必须显式提示"这条铁律在共鸣上的落实。
   *
   * ⚠ 目前没有卡用到它。保留机制，是为了下一位"效果依赖尚未到位的数据"的卡
   *   —— 项目里出过两次"日志说了、其实什么都没做"（收之桑榆、定风珠），
   *   留一个正规出口比让下一个人再自己发明一个强。
   */
  unavailable?(st: GameState): string | null;
  /**
   * 额外门槛。返回 false = 这次不吭声。
   * `st` 是完整状态（能读牌河/手牌/生命），`p` 是**这张共鸣卡的拥有者**。
   *
   * 对 `free` 型，这个函数的含义变成"此刻允不允许发动"（牌河点亮与否）。
   */
  when?(st: GameState, p: PlayerId, ctx: ResonCtx): boolean;
  /** 询问玩家时显示的提示 */
  prompt: string;
  /**
   * 玩家点"发动"之后结算的内容。此时牌还在牌河里，由 run() 决定去向。
   * `ctx` 是当初触发它的那个事件，少数卡要用（如【精心保养】要知道刚装的是哪张）。
   *
   * `io` 传进来是为了让少数卡能问玩家选哪张牌（同花顺要选破坏对象、
   * 焚心断念要选送去墓地的那张）。不自己 import 引擎 —— 那会成环。
   */
  run(
    st: GameState,
    p: PlayerId,
    self: CardId,
    ctx: ResonCtx,
    io: EngineIO,
  ): Promise<void>;
}

// ---------------------------------------------------------------- 查询工具

/** 某方场上的减益状态牌 */
const debuffOn = (st: GameState, p: PlayerId): CardId[] =>
  st.p[p].field.filter((c) => st.category(c) === 'status' && st.sub(c) === '减益');

/** 某方手牌是否"类型全部相同" */
const handAllSameType = (st: GameState, p: PlayerId): boolean => {
  const h = st.p[p].hand;
  if (h.length === 0) return false;
  const t = st.category(h[0]);
  return h.every((c) => st.category(c) === t);
};

/** 某方场上的装备牌 */
const equipOn = (st: GameState, p: PlayerId): CardId[] =>
  st.p[p].field.filter((c) => st.sub(c) === '武器' || st.sub(c) === '宝具');

// ---------------------------------------------------------------- 登记表

/**
 * 所有已登记的共鸣卡。表里没有的卡在牌河里就是沉默的。
 *
 * ⚠ 添加新共鸣的顺序：先在 `on` 里声明听哪些事件，再写 `when()` 门槛，
 *   最后才写 `run()`。三步缺一不可 —— 少了 `when()` 会问出一堆不该问的情况。
 */
export const RESONANCE: Record<string, ResonDef> = {
  // ---------------------------------------------------------------- 状态条件型

  /**
   * 当自己场上有减益状态牌时，除外此牌，**使那减益本回合无效**。
   *
   * ⚠ 2026-10-22 用户查证修掉的 bug：卡面"使其无效一回合"的"其"指**减益状态牌**，
   *   早先实现却去找"场上/手上的百辟刀"再无效 —— 共鸣卡在牌河里、武器多半没装备，
   *   于是永远走"（场上/手上没有百辟刀，无额外效果）"分支，效果整个哑掉。
   *   共鸣的"除外此卡"一律是从**牌河**除外（`toBanished(self)`），起效不需要
   *   检查这张牌在不在场上/手上。
   * 无效的落地方式：给减益记 `mutedTurns`，`fieldHas/fieldFind/fieldCount`
   * 三个按名查找口都跳过被无效的牌 —— 光环/禁制类效果当场失效，回合开始自然解除。
   */
  百辟刀: {
    on: ['poll', 'turnEnd', 'equip'],
    when: (st, p) => debuffOn(st, p).length > 0,
    prompt: '自己场上有减益状态牌 → 该减益本回合无效',
    async run(st, p, self, _ctx, _io) {
      st.toBanished(self);
      const targets = debuffOn(st, p);
      for (const c of targets) st.cards[c].mutedTurns = 1;
      st.say(
        targets.length > 0
          ? `【共鸣·百辟刀】除外自身，${targets.map((c) => `【${st.name(c)}】`).join('、')}本回合无效`
          : '【共鸣·百辟刀】除外自身（没有可无效的减益）',
      );
    },
  },

  // ---------------------------------------------------------------- 无条件型（玩家主动）

  /** 除外此卡，直到回合结束临时提升一个等阶 */
  潜能爆发: {
    on: [],
    free: true,
    prompt: '除外此牌，直到回合结束临时提升一个等阶',
    async run(st, p, self, _ctx, _io) {
      st.toBanished(self);
      st.p[p].tierBoost = 1;
      st.say(`【共鸣·潜能爆发】除外自身，本回合等阶临时 +1 → ${tierLabel(st.p[p].tiers)}`);
    },
  },

  /** 可以破坏自己场上的一张装备，抽2张牌 */
  武装解除: {
    on: [],
    free: true,
    when: (st, p) => equipOn(st, p).length > 0,
    prompt: '破坏自己一张装备 → 抽 2 张',
    async run(st, p, self, ctx, io) {
      st.toBanished(self);
      const pool = equipOn(st, p);
      if (pool.length === 0) return;
      // 破坏哪张装备是玩家的决策，不能替他挑第一张（2026-12-02 修复）
      const picked = await io.askPick(p, {
        title: '【共鸣·武装解除】选择破坏自己的一张装备',
        cards: pool,
        labels: pool.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? pool[0];
      st.say(`【共鸣·武装解除】除外自身，破坏自己的【${st.name(c)}】`);
      st.toGrave(c);
      st.draw(p, 2);
    },
  },

  /** 将此卡除外，场上所有状态延长1个回合 */
  天人五衰: {
    on: [],
    free: true,
    when: (st) => st.p[0].field.length + st.p[1].field.length > 0,
    prompt: '场上所有状态延长 1 个回合',
    async run(st, _p, self, _ctx, _io) {
      st.toBanished(self);
      let n = 0;
      for (const side of [0, 1]) {
        for (const c of [...st.p[side].field]) {
          if (st.category(c) === 'status') {
            st.cards[c].dur += 1;
            n += 1;
          }
        }
      }
      st.say(`【共鸣·天人五衰】除外自身，${n} 张状态牌延长 1 回合`);
    },
  },

  /** 将此卡除外，观看对方牌河、手牌最多合计3张牌 */
  瞳瞳鬼眸: {
    on: [],
    free: true,
    prompt: '观看对方牌河 + 手牌最多 3 张',
    async run(st, p, self, _ctx, _io) {
      st.toBanished(self);
      const opp = p === 0 ? 1 : 0;
      const seen = [...st.p[opp].river, ...st.p[opp].hand].slice(0, 3);
      const names = seen.map((c) => st.name(c));
      st.say(
        names.length > 0
          ? `【共鸣·瞳瞳鬼眸】除外自身，看到对方 ${seen.length} 张：${names.join('、')}`
          : `【共鸣·瞳瞳鬼眸】除外自身（对方牌河与手牌都是空的）`,
      );
    },
  },

  /** 生命≤20，此卡加入手中 */
  君韬危: {
    on: ['poll', 'turnEnd', 'heal'],
    when: (st, p) => st.p[p].hp <= 20,
    prompt: `自己生命 ≤ 20 → 此牌加入手牌`,
    async run(st, _p, self, _ctx, _io) {
      st.place(self, 'hand', st.cards[self].owner);
      st.say(`【共鸣·君韬危】加入手牌`);
    },
  },

  /** 对方只有 1 张手牌时，除外此卡视作发动【靖平敕】 */
  靖平敕: {
    on: ['poll', 'turnStart'],
    when: (st, p) => st.p[p === 0 ? 1 : 0].hand.length === 1,
    prompt: '对方只剩 1 张手牌 → 视作发动【靖平敕】',
    async run(st, p, self, _ctx, io) {
      st.toBanished(self);
      st.say(`【共鸣·靖平敕】视为发动【靖平敕】（对方展示最后一张手牌）`);
      await resolveJingpingchi(st, io, p, self);
    },
  },

  /** 手牌类型全部相同的场合，公开手牌，除外此牌，破坏对方场上一张牌 */
  同花顺: {
    on: ['poll', 'turnEnd'],
    when: (st, p) => handAllSameType(st, p),
    prompt: '手牌类型全部相同 → 破坏对方场上一张牌',
    async run(st, p, self, _ctx, io) {
      st.toBanished(self);
      const types = [...new Set(st.p[p].hand.map((c) => st.category(c)))];
      st.say(`【共鸣·同花顺】公开手牌（全部为${types.join('、')}），除外此牌`);
      const pool = [...st.p[p === 0 ? 1 : 0].field];
      if (pool.length === 0) {
        st.say(`【共鸣·同花顺】对方场上没有牌可破坏`);
        return;
      }
      // 破坏**对方场上哪张**是玩家自己的决策，不能替他挑第一张
      const picked = await io.askPick(p, {
        title: '【共鸣·同花顺】破坏对方场上一张牌',
        cards: pool,
        labels: pool.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const victim = picked[0] ?? pool[0];
      st.say(`【共鸣·同花顺】破坏【${st.name(victim)}】`);
      st.toGrave(victim);
    },
  },

  /** 对方生命值连续三个回合≤15时，将一张牌送去墓地，将此牌加入手牌 */
  焚心断念: {
    on: ['turnStart', 'turnEnd'],
    when: (st, p) => st.hpLowStreak[p === 0 ? 1 : 0] >= 3,
    prompt: '对方已连续 3 个回合生命 ≤ 15 → 一张牌去墓地，此牌加入手牌',
    async run(st, p, self, _ctx, io) {
      const h = st.p[p].hand;
      if (h.length > 0) {
        // 卡面只说"将一张牌送去墓地"—— 送哪张由玩家定
        const picked = await io.askPick(p, {
          title: '【共鸣·焚心断念】将一张手牌送去墓地',
          cards: [...h],
          labels: h.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? h[0];
        st.toGrave(c);
        st.say(`【共鸣·焚心断念】将【${st.name(c)}】送去墓地`);
      }
      st.place(self, 'hand', st.cards[self].owner);
      st.say(`【共鸣·焚心断念】此牌加入手牌`);
    },
  },

  // ---------------------------------------------------------------- 事件型

  /** 当对方因治疗效果恢复至满血时，将此牌加入手牌 */
  损魂烧命: {
    on: ['heal'],
    when: (st, p, ctx) => ctx.actor !== p && st.p[ctx.actor].hp >= st.p[ctx.actor].maxHp,
    prompt: '对方因治疗恢复到满血 → 此牌加入手牌',
    async run(st, _p, self, _ctx, _io) {
      st.place(self, 'hand', st.cards[self].owner);
      st.say(`【共鸣·损魂烧命】对方恢复至满血，此牌加入手牌`);
    },
  },

  /** 首次装备武器时，将此牌除外，额外提升1点耐久 */
  精心保养: {
    on: ['equip'],
    when: (_st, p, ctx) => ctx.actor === p,
    prompt: '自己装备了武器 → 该武器额外 +1 耐久',
    async run(st, _p, self, ctx, _io) {
      st.toBanished(self);
      const w = ctx.detail?.card;
      if (w != null && st.cards[w].zone === 'field') {
        st.cards[w].dur += 1;
        st.say(`【共鸣·精心保养】除外自身，【${st.name(w)}】耐久 +1 → ${st.cards[w].dur}`);
      } else {
        st.say(`【共鸣·精心保养】除外自身`);
      }
    },
  },

  /** 自己的牌被弃置、被破坏、被除外、被无效、被获得时，除外此牌，改为加入自己手牌 */
  /**
   * 自己的牌被弃置、被破坏、被除外、被无效、**被对方获得**时，除外此卡，
   * **出事的那张牌转而改为加入自己手牌**。
   *
   * ⚠ 语义坑①：「除外此卡」是成本，被救的是**损失的那张**。
   *   最早写成"把自己加回手牌"，结果成本白付、该救的牌照样進了墓地。
   * ⚠ 语义坑②（用户 2026-10-22 查证）：「被获得」= **对方拿走我的牌**，
   *   不是"我自己获得牌"。`lose` 事件的 actor 是**原主人**，所以拿走牌的
   *   一方 actor≠自己，不会被自己的收之桑榆误触发；被拿走的一方才触发。
   *   被拿走的那张此刻在对方手牌里 —— 照样抢回来（`run` 里不挑区域）。
   * ⚠ 语义坑③（用户 2026-10-22 定稿）：自己打出的牌"使用完进墓地"
   *   （`cause: 'use'`）不算损失 —— 卡面五项（弃置/破坏/除外/无效/被获得）
   *   里没有它。否则每打完一张牌都会弹一次，还能把刚打的牌抢回手牌。
   */
  收之桑榆: {
    on: ['lose'],
    when: (st, p, ctx) => ctx.actor === p && ctx.detail?.cause !== 'use',
    prompt: '自己损失的牌改为加入自己手牌',
    async run(st, p, self, ctx, _io) {
      st.toBanished(self);
      const lost = ctx.detail?.card;
      // 出事的那张可能在墓地/除外区，也可能正躺在对方手牌里（被获得）—— 都抢回来
      if (lost != null && !st.p[p].hand.includes(lost)) {
        st.place(lost, 'hand', st.cards[lost].owner);
        st.say(`【共鸣·收之桑榆】除外自身，【${st.name(lost)}】改为加入手牌`);
      } else {
        st.say(`【共鸣·收之桑榆】除外自身（没有可救的牌）`);
      }
    },
  },

  /** 如果这是你的首回合，你可以弃置一张手牌，此牌加入到手牌 */
  占星宝珠: {
    on: ['turnStart'],
    when: (st, p, ctx) => st.turnsStarted[p] === 1 && ctx.actor === p && st.p[p].hand.length > 0,
    prompt: '首回合 → 弃 1 张手牌，此牌加入手牌',
    async run(st, p, self, _ctx, io) {
      const h = st.p[p].hand;
      if (h.length === 0) return;
      // 卡面「你可以弃置一张手牌」—— 弃哪张是玩家的决定，不是系统的
      const picked = await io.askPick(p, {
        title: '【共鸣·占星宝珠】弃置一张手牌',
        cards: [...h],
        labels: h.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? h[0];
      st.place(c, 'grave', st.cards[c].owner);
      st.say(`【共鸣·占星宝珠】弃置【${st.name(c)}】`);
      st.place(self, 'hand', st.cards[self].owner);
      st.say(`【共鸣·占星宝珠】此牌加入手牌`);
    },
  },

  /**
   * 定风珠：「将此卡除外，【风】字段的牌效果无效」。
   *
   * ⚠ 这是全卡池唯一一个**必须在连锁进行中**发动的共鸣——无效类效果
   *   赶在目标结算之前才有意义，等连锁结束就晚了（那张牌已经结算完了）。
   *   所以它是 `respondTo` 型，不是 `on:` / `free` 型：它会作为一个可选项
   *   出现在对手的连锁响应里，跟手里的【神风】并列。
   *
   * 字段判定（2026-10-19 设计者确认）：**卡名里含"风"就算带【风】字段**。
   * 全卡池 17 张：神风、惊风刃、狂风刃卷、流风回雪、奇异飓风、捕风捉影、
   * 好风借力、乘风起、疾风三刀、细风扶柳剑、朔风霰雪、随风潜夜、风不定、
   * 风卷残云、骤风纵云、定风珠、毒风冲灾宝杵。
   *
   * ⚠ 历史教训：最初这一版是**假实现**——日志打印「无效了对方的 X」，
   *   而记录无效的 `lastNegatedByResonance` 字段**全代码没有任何一处读取**。
   *   牌除了、日志说了、结算照跑。已改成由 `resolveChain` 的
   *   `payload.negateTarget` 真正标记目标 `negated`。
   */
  定风珠: {
    on: [],
    respondTo: (st, p, last) => {
      // 自己打出去的牌不能被自己的共鸣无效
      if (last.caster === p) return null;
      if (!hasField(last.name, '风')) return null;
      return { hint: `对方的【${last.name}】含有【风】字段 → 除外此牌使其无效` };
    },
    prompt: '对方发动了【风】字段的牌 → 除外此牌使其无效',
    async run(st, _p, self, _ctx, _io) {
      st.toBanished(self);
      // 真正的"无效"由 resolveChain 的 payload.negateTarget 完成（标记目标 negated），
      // 这里只负责卡片自身的去向。
      st.say(`【共鸣·定风珠】除外自身`);
    },
  },

  /**
   * 【烬火燎原】共鸣：一回合内双方送去墓地牌的数量合计≥5，
   * 将一张手牌送去墓地，将此牌加入手牌。
   *
   * 计数器 `st.gravedThisTurn` 埋在 `state.toGrave()`（唯一出口，计数先于发事件
   * —— 第 5 张牌的事件触发时条件就要成立，慢一拍的话这条共鸣永远问不到）。
   * 回合开始时清零（beginTurn）。
   */
  烬火燎原: {
    on: ['lose'],
    when: (st) => st.gravedThisTurn >= 5,
    prompt: '本回合双方送墓合计 ≥5 → 弃 1 张手牌，此牌加入手牌',
    async run(st, p, self, _ctx, io) {
      const hand = [...st.p[p].hand];
      if (hand.length === 0) {
        st.say(`【共鸣·烬火燎原】没有手牌可弃，效果不成立`);
        return;
      }
      const picked = await io.askPick(p, {
        title: '【共鸣·烬火燎原】弃置 1 张手牌',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? hand[0];
      st.toGrave(c);
      st.say(`【共鸣·烬火燎原】弃置了【${st.name(c)}】`);
      st.place(self, 'hand', p);
      st.say(`【共鸣·烬火燎原】此牌加入手牌`);
    },
  },

  /**
   * 【干将】"共鸣：当莫邪送入墓地时，此牌装备到自己场上"。
   * （2026-12-02 补齐 —— 之前干将除面板、余烬外整卡白板）
   */
  干将: {
    on: ['toGrave'],
    when: (st, p, ctx) => {
      const w = ctx.detail?.card;
      return w != null && st.name(w) === '莫邪';
    },
    prompt: '莫邪送入墓地 → 干将装备到自己场上',
    async run(st, _p, self, _ctx, _io) {
      const owner = st.cards[self].owner;
      if (st.cards[self].zone !== 'river') return;
      st.say(`【共鸣·干将】莫邪送入墓地，干将装备到 P${owner} 场上`);
      st.placeToField(self, owner);
    },
  },

  /** 【莫邪】"共鸣：当干将送入墓地时，此牌装备到自己场上" */
  莫邪: {
    on: ['toGrave'],
    when: (st, _p, ctx) => {
      const w = ctx.detail?.card;
      return w != null && st.name(w) === '干将';
    },
    prompt: '干将送入墓地 → 莫邪装备到自己场上',
    async run(st, _p, self, _ctx, _io) {
      const owner = st.cards[self].owner;
      if (st.cards[self].zone !== 'river') return;
      st.say(`【共鸣·莫邪】干将送入墓地，莫邪装备到 P${owner} 场上`);
      st.placeToField(self, owner);
    },
  },

  /**
   * 【偷梁换柱】"共鸣：对方获得/破坏自己的牌时，除外此牌，改为自己交给对手一张手牌"。
   * （2026-12-02 补齐 —— 之前整句共鸣不存在，牌河里的偷梁换柱是死牌）
   */
  偷梁换柱: {
    on: ['lose'],
    when: (st, p, ctx) =>
      ctx.actor === p && (ctx.detail?.cause === 'gain' || ctx.detail?.cause === 'destroy'),
    prompt: '自己的牌被获得/破坏 → 除外此牌，改为交给对手一张手牌',
    async run(st, p, self, _ctx, io) {
      st.toBanished(self);
      st.say(`【共鸣·偷梁换柱】除外自身，改为交给对手一张手牌`);
      const hand = st.p[p].hand;
      if (hand.length === 0) {
        st.say('【共鸣·偷梁换柱】没有手牌可交，效果落空');
        return;
      }
      const picked = await io.askPick(p, {
        title: '【共鸣·偷梁换柱】选择交给对手的一张手牌',
        cards: [...hand],
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? hand[0];
      st.place(c, 'hand', other(p));
      st.say(`【共鸣·偷梁换柱】将【${st.name(c)}】交给了对手`);
    },
  },

  /**
   * 【星尘祈愿】"共鸣：星陨发动时，将此牌从牌河除外，星陨造成的伤害永久增加4，一局一次"。
   * 加成记在**那张星陨实例**的 counter 上（永久跟牌走）；一局一次用共鸣卡
   * 自己的 counter 当已用标记。
   */
  星尘祈愿: {
    on: ['spellCast'],
    when: (st, p, ctx) => ctx.actor === p && ctx.detail?.name === '星陨' && !st.xingchenUsed,
    prompt: '除外此牌，星陨造成的伤害永久 +4（一局一次）',
    async run(st, p, self, ctx, _io) {
      st.toBanished(self);
      st.xingchenUsed = true; // 一局一次
      const xy = ctx.detail?.card;
      if (xy != null && st.name(xy) === '星陨') {
        st.cards[xy].counter += 4;
        st.say(`【共鸣·星尘祈愿】除外自身，那张【星陨】的伤害永久 +4`);
      } else {
        st.say(`【共鸣·星尘祈愿】除外自身（未找到星陨实例，加成落空）`);
      }
    },
  },

  /**
   * 【万法归流·恨江去】"共鸣：对方一回合内使用四张法术的场合，可以将此牌
   * 从牌河除外，立马结束对方回合"。
   */
  万法归流·恨江去: {
    on: ['spellCast'],
    when: (st, p, ctx) => ctx.actor === other(p) && st.p[ctx.actor].stats.spells >= 4,
    prompt: '对方本回合已使用 4 张法术 → 除外此牌，立马结束对方回合',
    async run(st, p, self, ctx, _io) {
      st.toBanished(self);
      st.forceEndTurn = ctx.actor;
      st.say(`【共鸣·万法归流·恨江去】除外自身，立马结束 P${ctx.actor} 的回合`);
    },
  },

  /**
   * 【笼鸟勿飞】"共鸣：对方一次性获得超过3张牌时，将此卡除外，这些牌送去墓地"。
   * "获得"按抽牌口径（draw 批量发的 gain 事件带 cards）。
   */
  笼鸟勿飞: {
    on: ['gain'],
    when: (_st, p, ctx) => ctx.actor === other(p) && (ctx.detail?.n ?? 0) > 3,
    prompt: '对方一次性获得超过 3 张牌 → 除外此卡，这些牌送去墓地',
    async run(st, p, self, ctx, _io) {
      st.toBanished(self);
      const drawn = (ctx.detail?.cards ?? []).filter(
        (c) => st.cards[c].zone === 'hand' && st.cards[c].zoneOwner === ctx.actor,
      );
      if (drawn.length === 0) {
        st.say('【共鸣·笼鸟勿飞】除外自身（那些牌已不在手中，落空）');
        return;
      }
      for (const c of drawn) {
        st.toGrave(c);
      }
      st.say(`【共鸣·笼鸟勿飞】除外自身，对方获得的 ${drawn.length} 张牌送去墓地`);
    },
  },

  /**
   * 【香俱沉】"共鸣：当自己牌被除外时，将此牌除外，选择对方一张牌除外"。
   */
  香俱沉: {
    on: ['lose'],
    when: (st, p, ctx) => ctx.actor === p && ctx.detail?.cause === 'banish',
    prompt: '自己的牌被除外 → 除外此牌，选择对方一张牌除外',
    async run(st, p, self, _ctx, io) {
      st.toBanished(self);
      st.say(`【共鸣·香俱沉】除外自身，选择对方一张牌除外`);
      const opp = other(p);
      const pool = [...st.p[opp].field, ...st.p[opp].grave, ...st.p[opp].hand];
      if (pool.length === 0) {
        st.say('【共鸣·香俱沉】对方没有可除外的牌，落空');
        return;
      }
      const picked = await io.askPick(p, {
        title: '【共鸣·香俱沉】选择对方一张牌除外（手牌盲选）',
        cards: pool,
        labels: pool.map((c) =>
          st.cards[c].zone === 'hand' ? HIDDEN_HAND_LABEL : `【${st.name(c)}】`,
        ),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? pool[0];
      st.say(`【共鸣·香俱沉】除外了对方的一张牌`);
      st.toBanished(c);
    },
  },

  /**
   * 【南疆毒囊】"共鸣：将此卡除外，本回合易伤层数不会被移除"（无条件型，
   * 玩家点牌河发动）。回合结束的易伤清零读 st.vulnKeepTurn。
   */
  南疆毒囊: {
    on: [],
    free: true,
    prompt: '除外此卡，本回合双方易伤层数不会被移除',
    async run(st, p, self) {
      st.toBanished(self);
      st.vulnKeepTurn = st.turn;
      st.say(`【共鸣·南疆毒囊】除外自身，本回合易伤层数不会被移除（P${p}）`);
    },
  },

  /**
   * 【拨素弦】"共鸣：只要此牌在你的牌河中，双方每结算一次连锁，你恢复2点生命"。
   * ⚠ 2026-12-02 修正：卡面是「只要…」的**被动光环**，不是「当…时」的条件型 ——
   * 不该弹询问，改为在 `finalizeLink` 里直接结算（否则每打一张牌双方都要被问一次）。
   */

  /**
   * 【饮鸩】"共鸣：当你单次受到≥8点的伤害时，可以将此牌从牌河除外，
   * 免疫该次伤害，并为你施加等量易伤"。伤害在事件发出前已落地 ——
   * 按【生死簿】的替代模式补回；致死则撤销判负。
   */
  饮鸩: {
    on: ['damage'],
    when: (st, p, ctx) => ctx.detail?.victim === p && (ctx.detail?.amount ?? 0) >= 8,
    prompt: '受到 ≥8 点伤害 → 除外此牌，免疫该伤害并获得等量易伤',
    async run(st, p, self, ctx, _io) {
      st.toBanished(self);
      const taken = ctx.detail?.amount ?? 0;
      st.p[p].hp += taken;
      st.say(`【共鸣·饮鸩】除外自身，免疫了该次 ${taken} 点伤害 → ${st.p[p].hp} HP`);
      if (st.p[p].hp > 0 && st.gameOver != null) {
        st.gameOver = null;
        st.say(`【共鸣·饮鸩】致命伤害被免疫，对局继续`);
      }
      st.grantVuln(p, taken, '饮鸩');
    },
  },

  /** 【竹取】"共鸣：对方获得易伤时，将此卡送去墓地，将易伤移除，造成等量伤害" */
  竹取: {
    on: ['vuln'],
    when: (st, p, ctx) => ctx.actor === other(p) && (ctx.detail?.amount ?? 0) > 0,
    prompt: '对方获得易伤 → 此卡送去墓地，移除该易伤并造成等量伤害',
    async run(st, p, self, ctx, io) {
      st.toGrave(self);
      const who = ctx.actor;
      const amount = ctx.detail?.amount ?? 0;
      st.p[who].vuln = Math.max(0, st.p[who].vuln - amount);
      st.say(`【共鸣·竹取】此卡送去墓地，移除 P${who} 的 ${amount} 点易伤，造成等量伤害`);
      await dealDamage(st, io, p, { kind: 'hero', player: who }, amount, {
        kind: 'spell',
      });
    },
  },

  /** 【靡毒】"共鸣：自己获得易伤时，此卡送去墓地，将易伤移除，恢复等量生命值" */
  靡毒: {
    on: ['vuln'],
    when: (st, p, ctx) => ctx.actor === p && (ctx.detail?.amount ?? 0) > 0,
    prompt: '自己获得易伤 → 此卡送去墓地，移除该易伤并恢复等量生命',
    async run(st, p, self, ctx, _io) {
      st.toGrave(self);
      const amount = ctx.detail?.amount ?? 0;
      st.p[p].vuln = Math.max(0, st.p[p].vuln - amount);
      const healed = healPlayer(st, p, amount);
      st.say(`【共鸣·靡毒】此卡送去墓地，移除 ${amount} 点易伤，恢复 ${healed} 点生命`);
    },
  },
};

/** 已登记的共鸣卡名（供文档与自检） */
export const RESONANCE_CARDS = new Set(Object.keys(RESONANCE));
