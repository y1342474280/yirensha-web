/**
 * 对局状态。
 *
 * 设计要点（对应《规则判定表》§0 三条铁律）：
 *  1. 状态是纯数据，效果是纯函数 —— 任何操作都返回"发生了什么"，不改外部。
 *  2. 卡牌定义（CardDef）与卡牌实例（CardInst）严格分离 —— 同名卡在场上可以有不同状态。
 *  3. 效果走队列不走递归 —— 见 rules.ts 的 resolveChain。
 *
 * 索引式建模：卡牌用 CardId（number）引用，而不是对象引用。
 * 这样避免循环引用，序列化/存档/回放都很简单。
 */

import { BY_NAME, CARDS, CardDef } from '../../data/cards';
import { passiveEnergyMaxMod, runEnterFieldHooks, runLeaveHooks } from './cards/hooks';

/**
 * 运行时卡定义（不在卡表 CSV 池里，不计入 inventory/stress 审计）。
 * 【罗刹三顾·不空劫】生成 3 张【罗刹念】洗入对手牌库 —— 卡表里没有这张卡，
 * 只能在引擎里注册。defId = CARDS.length + 在本表中的下标。
 */
export const RUNTIME_DEFS: CardDef[] = [
  /**
   * 【诸武百炼·镂金石】融合生成的武器（卡表里没有这张卡，只能在引擎里注册）。
   * 攻/耐/关键词都不在定义里写死 —— 融合结算时按材料写入**卡实例**，
   * 关键词走 `hasKw` 的 fusionSources 并集。
   */
  {
    id: 9002,
    name: '镂金石',
    type: '装备',
    sub: '武器',
    tier: 3,
    num: null,
    atk: 0,
    dur: 0,
    kw: [],
    text: '除外双方墓地、场上所有装备牌，将其融合为1张武器牌“镂金石”装备到自己场上，攻击/耐久取所有武器最高值，效果为融合所有装备的效果。',
  },
  {
    id: 9001,
    name: '罗刹念',
    type: '法术',
    sub: '吟唱',
    tier: 1,
    num: null,
    atk: null,
    dur: null,
    kw: [],
    text: '罗刹念：抽到时释放。从以下选择中选一项：1.减少一半生命和生命上限，2.减少一半手牌和手牌上限，3.减少一半牌堆。已选择的不可再选择，当所有选项全被选择过，则再次触发【罗刹念】时转而触发全部三种效果。',
  },
];
import { NO_HERO, heroDef, isHero } from './heroes';
import type { ResonCtx, ResonEvent } from './resonance';
import {
  CardId,
  Category,
  ChainLink,
  Phase,
  PlayerId,
  Rng,
  SpellRecord,
  Tiers,
  Zone,
  newTiers,
  other,
} from './types';
import type { PointCtx } from './timing';
import type { BanWaiver } from './bans';

export interface CardInst {
  id: CardId;
  defId: number;
  /** 拥有者永不变（2.3.5） */
  owner: PlayerId;
  /** 控制者随区域变化（2.3.6） */
  controller: PlayerId;
  zone: Zone;
  zoneOwner: PlayerId;
  /** 进入当前区域的序号，用于"有序"区域（手牌 R-20、牌河 2.4.2） */
  order: number;
  /** 武器耐久 / 状态剩余回合 */
  dur: number;
  atk: number;
  /** 卡面等阶修正（仙人抚顶等） */
  tierMod: number;
  /** 回响已用过：该实例永久失去回响（R-12） */
  echoUsed: boolean;
  /**
   * 聚神已支付：装备期间保留（【青行灯】"聚神：装备期间可以在对方主要阶段进行攻击"）。
   * 聚神本身是发动时的额外付费，但它的效果可能要求"装备期间一直有效"，
   * 所以需要把"付过"这件事记在实例上，而不是只活在连锁 payload 里。
   */
  jushen: boolean;
  /** 被这张牌封存/关联的牌，离场时归还（破魔封禁、上相壶） */
  linked: CardId[];
  /** 破魔封禁关联牌被除外前的来源；缺省用于兼容旧存档（按场上处理）。 */
  linkedFrom?: Record<number, { zone: 'hand' | 'field'; owner: PlayerId; fullDur?: number }>;
  /** 永久除外：不能再被任何检索、交换或取回效果移出除外区。 */
  permanentlyBanished?: boolean;
  /** 状态牌最近一次完整持续回合数；被封禁归还时据此刷新。 */
  fullDur?: number;
  /** 这张牌提供的临时护甲，离场时扣除（天佑） */
  grantArmor: number;
  /** 已失效的回合数（百辟刀共鸣"无效一回合"） */
  mutedTurns: number;
  /**
   * 这张牌是**通过使用**送去墓地的吗（`toGrave(card, true)`）。
   *
   * 卡面里"这张牌不是通过使用送去墓地的场合"（烬彩鎏金 / 魔气腾腾）要读它。
   * 为什么记在这里：`toGrave` 的调用点遍布各处，靠调用方自己传"是不是使用"
   * 必然漏；只有"打出去的牌"走 `finalizeLink` 那一条，在那里标最省事。
   */
  byUse: boolean;
  /** 劫运缠身翻倍标记：其 −1 使运势效果失效后，效果翻倍为 −2（永久） */
  pendingJieDoubled: boolean;
  /**
   * 进入墓地的那个回合数。
   * 余烬【有舍有得】的禁制"这个效果在此牌送去墓地的回合不能发动"要读它。
   * 没有这个字段的话，那条禁制无法判定——只能不实现或随便实现。
   */
  turnToGrave: number;
  /**
   * 本回合不消耗灵能（【月华流照】占卜选中的牌）。
   * 记回合数，跨回合自然过期。
   */
  freeCastTurn: number;
  /** 【大海捞针】仅在指定回合获得“瞬发”；与永久关键词 kwAttach 分开。 */
  instantUntilTurn: number;
  /** 【猴子捞月】使用并进入装备/状态区时追加的持续回合，仅消费一次。 */
  durBonusOnUse: number;
  /**
   * 【霞羽客】"对方回合自己能从上回合自己弃置的牌中选一张不消耗灵能发动"：
   * 被选中的牌记下"可发动回合"，canPlay 据此放行**对方回合**的出牌阶段打出，
   * costOf 据此免费。回合数比对自然过期。
   */
  xiayuFreeTurn: number;
  /**
   * 临时等阶修正 + 生效回合（【求神】"此牌本回合内阶数降低 1 阶"）。
   * 与 tierMod（永久修正）分开：那个跟牌走，这个只活一个回合。
   */
  tempTierMod: number;
  tempTierTurn: number;
  /**
   * 通用计数（【屯田】"计数+1"这类卡面明写计数的效果）。
   * 不为每张卡单开字段：计数是卡实例级的私有数据，跟着卡走。
   */
  counter: number;
  /**
   * 【朝社参】主效果除外的那张牌：余烬"非因破坏送墓时，那张选定的牌加入手牌"
   * 要读它（2026-12-02 补齐，之前选定记录未实现）。
   */
  chaoshePick?: CardId;
  /** 【糜毒世】临时等阶削减的类别与削减量（离场回滚用，见 onLeave） */
  miduCat?: string;
  miduDelta?: number;
  /** 动态附加的关键词（【伏兵圆满】"附加压轴"），跟实例走 */
  kwAttach?: string[];
  /**
   * 【离烬不息·朝天阙】给墓地里手牌挂的通用余烬标记：
   * 「除外此牌，抽一张牌」。没有 EMBER 定义的卡也能亮余烬（见 freeEmber /
   * activateEmber 的 grantedEmber 分支）。
   */
  grantedEmber: boolean;
  /** 【月下美人】月相：0 新月 / 1 弦月 / 2 满月（主动技切换） */
  moonPhase: number;
  /** 装备上场的回合号（【干将】【莫邪】"装备此卡的回合获得迅捷"读它） */
  equipTurn: number;
  /**
   * 【镜花水月】记录下来的双方生命值。
   * 离开场上时据此把双方生命"调回去"—— 这类"快照"效果需要卡实例自己带数据，
   * 不能放 PlayerState（同一时刻可能有多张不同来源的快照）。
   */
  snapshot: [number, number] | null;
  /**
   * 主动技最后发动的回合数（-1 = 从未发动）。
   *
   * 「一回合一次」按**回合**计，不是按轮：`st.turn` 每换一次行动方就 +1，
   * 所以同一张装备在自己回合发动一次、在对方回合再发动一次是合法的
   * （一轮两次，用户 2026-10-20 明确）。记回合数而不是布尔，跨回合自然过期。
   */
  activeTurn: number;
  /**
   * 触发式响应最后发动的回合数（-1 = 从未发动）。
   *
   * 与 `activeTurn` 分开记：同一件装备可以既有"点卡主动技"又有"触发式响应"
   * （【照骨鉴】就是），两个"一回合一次"互不占用。
   */
  triggerTurn: number;
  /**
   * 【镂金石】融合来源：这张牌代表的**装备卡名**列表（含效果继承）。
   * 空数组 = 普通牌。名称反查走 `defByName`（含运行时表）。
   */
  fused: string[];
  /** 融合来源的触发式响应各自"最后发动的回合数"（键 = 来源卡名，-1 缺省） */
  fusedTrigTurn: Record<string, number>;
  /** 融合来源的主动技各自"最后发动的回合数"（键 = 来源卡名，-1 缺省） */
  fusedActTurn: Record<string, number>;
}

/**
 * 本回合统计。
 *
 * 一批卡要读"本回合/上回合发生了多少件事"（痛觉残留、其人之道、
 * 有福同享、有难同当、收之桑榆、狂潮…）。这些数字**算不回来** ——
 * 事件发生完就散了，所以必须在发生的那一刻计数。
 *
 * 归档时机：自己回合开始时把 dmgTaken 挪进 dmgTakenLast 再清零。
 * 于是「上回合受到的伤害」= dmgTakenLast，「本回合自己受伤」= dmgTaken。
 */
export interface TurnStats {
  /** 本回合受到的伤害合计 */
  dmgTaken: number;
  /** 自己上回合受到的伤害合计（回合开始时归档） */
  dmgTakenLast: number;
  /** 本回合抽到的牌数 */
  draws: number;
  /**
   * 本回合自己"失去"的牌数（【收之桑榆】卡面五项：弃置/被破坏/被除外/被无效/被获得）。
   * 2026-12-02 裁定：**打出的牌（cause='use'）不算** —— 只有非 use 的送墓/除外/被获得才 +1。
   */
  lost: number;
  /** 按死因细分（【有难同当】只读 discard；收之桑榆读合计） */
  lostBy: LostByCause;
  /** 本回合被弃置的牌（进墓地的实例 id；【霞羽客】"上回合自己弃置的牌"读 discardedLast） */
  discarded: CardId[];
  /** 本回合造成的伤害合计 */
  dmgDealt: number;
  /** 本回合打出的法术数 */
  spells: number;
}

/** 延迟效果（见 GameState.delayed） */
export type DelayedFx =
  /** 到点恢复生命（枯荣乙木神光） */
  | { kind: 'heal'; p: PlayerId; atTurn: number; amount: number }
  /** 到点返回牌河（急急如律） */
  | { kind: 'toRiver'; card: CardId; atTurn: number }
  /** 到点混洗并按双方本次被选数量返回手牌（袖里乾坤） */
  | { kind: 'shuffleHand'; cards: CardId[]; atTurn: number; counts?: [number, number] }
  /** 旧存档的回合开始胜利延迟；新效果改用 worldEndCount，不再登记此项 */
  | { kind: 'win'; p: PlayerId; atTurn: number }
  /** 到点把「上相壶」收纳的牌还给对方（壶离场则由 onLeave 清 linked） */
  | { kind: 'potReturn'; card: CardId; atTurn: number };

export const newTurnStats = (): TurnStats => ({
  dmgTaken: 0,
  dmgTakenLast: 0,
  draws: 0,
  lost: 0,
  lostBy: { discard: 0, destroy: 0, banish: 0, negated: 0, gain: 0 },
  /** 本回合被弃置的牌（进墓地时记录；回合开始归档到 discardedLast —— 霞羽客后半句读它） */
  discarded: [] as CardId[],
  dmgDealt: 0,
  spells: 0,
});

/**
 * 送墓死因（2026-12-02 裁定）：
 *  - `use`     打出的牌结算完进墓地 —— 不是"弃置/破坏"，不计入 lost
 *  - `discard` 从手牌进墓地 = 被弃置
 *  - `destroy` 从场上进墓地 = 被破坏（**耐久归零也算破坏**）
 *  - `negated` 被无效的牌（计入 lost —— 收之桑榆卡面五项含"被无效"）
 *
 * 显式 `cause` 参数给"破坏手牌"这类推断不了的场景（青行灯）：
 * 推断规则（从哪个区域来）只是默认值，卡面说了算的地方必须显式传。
 */
export type GraveCause = 'use' | 'discard' | 'destroy' | 'negated' | 'expire';

/** 按死因细分的失去计数（reset 时整组换新） */
export interface LostByCause {
  discard: number;
  destroy: number;
  banish: number;
  negated: number;
  gain: number;
}

export const newLostBy = (): LostByCause => ({ discard: 0, destroy: 0, banish: 0, negated: 0, gain: 0 });

/**
 * 英雄技能状态槽。
 *
 * 一个英雄 2~3 个技能，状态都塞在这里，**不散落到 PlayerState 顶层** ——
 * 顶层字段一多，读代码时根本分不清"这是卡牌机制还是某个英雄的临时状态"。
 * 技能实现见 `heroSkills.ts`；字段按英雄分组，删英雄时整组删掉即可。
 */
export interface HeroState {
  /** 一回合一次：技能名 → 上次发动的回合号（`used[x] === st.turn` 即本回合用过） */
  used: Record<string, number>;
  /** 限定技：技能名 → 已用 */
  once: Record<string, boolean>;

  /** 柳如是·浮萍：当前形态（阳 = 下次由法术触发，阴 = 下次由状态触发） */
  fuping: 'yang' | 'yin';
  /** 柳如是·托举：本回合弃置的装备数 */
  equipDiscarded: number;
  /** 柳如是·托举：本回合弃过牌但"没因此摸牌"（阴形态没有抽牌） */
  fupingNoDraw: boolean;
  /** 柳如是·托举：下次浮萍无视类型限制 */
  tuojuIgnoreType: boolean;

  /** 晏婴·怀柔：本轮交出的手牌数（= 摸牌数 +n / 灵能上限 +n 的 n） */
  huairouN: number;
  /** 晏婴·怀柔：加成失效的回合号（自己回合结束时失效） */
  huairouUntilTurn: number;
  /** 晏婴·罪资 3 阶 / 薛涛·女书：无视阶数限制的回合号 */
  ignoreTierTurn: number;

  /** 萧何·攀龙：本回合造成伤害 +50% 的回合号 */
  dmgUpTurn: number;
  /** 萧何·文心：本回合已触发过的回合号（每回合只回能抽牌一次） */
  wenxinTurn: number;

  /** 红拂女·巧慧：首次额外升阶用掉了没 */
  firstUpgrade: boolean;
  /** 红拂女·巧慧：三类全 3 阶的奖励领过没 */
  trioReward: boolean;
  /** 红拂女·心灯：临时 +1 阶的类别 */
  xindengCats: Category[];
  /** 红拂女·心灯：临时 +1 阶要还原的回合号（自己下个回合开始） */
  xindengRevertTurn: number;

  /** 李世民·控局：手牌上限被自己压低了几个 */
  kongjuDown: number;
  /** 李世民·控局：跳过弃牌阶段的回合号 */
  kongjuSkipTurn: number;

  /** 薛涛·红笺：笺（里侧放在场上的手牌） */
  jian: CardId[];

  /** 项羽·战绝：本回合获得增益的类别 + 生效回合号 */
  zhanjueCats: Category[];
  zhanjueTurn: number;

  /** 鲁班·开物②：待兑现的「法术 +武器攻击力」，-1 = 无 */
  kaiwuWeapon: number;

  /** 李通崖·殚精：本回合"额外付了 1 灵能"的那张牌，-1 = 无待结算的 */
  danjinPending: number;
}

export const newHeroState = (): HeroState => ({
  used: {},
  once: {},
  fuping: 'yang',
  equipDiscarded: 0,
  fupingNoDraw: false,
  tuojuIgnoreType: false,
  huairouN: 0,
  huairouUntilTurn: -1,
  ignoreTierTurn: -1,
  dmgUpTurn: -1,
  wenxinTurn: -1,
  firstUpgrade: false,
  trioReward: false,
  xindengCats: [],
  xindengRevertTurn: -1,
  kongjuDown: 0,
  kongjuSkipTurn: -1,
  jian: [],
  zhanjueCats: [],
  zhanjueTurn: -1,
  kaiwuWeapon: -1,
  danjinPending: -1,
});

/**
 * 取英雄技能状态（缺了就补）。
 *
 * 所有技能实现都必须走它，不要直接读 `ps.sk` —— 联机恢复的旧存档里没有
 * 这个字段，直接读会 TypeError。
 */
export function heroSk(st: GameState, p: PlayerId): HeroState {
  const ps = st.p[p];
  if (ps.sk == null) ps.sk = newHeroState();
  return ps.sk;
}

export interface PlayerState {
  /** 英雄名（见 heroes.ts）。空手攻击用它的攻击力。 */
  hero: string;
  /** 英雄初始攻击力：**空手攻击**的伤害值 */
  baseAtk: number;
  /**
   * 英雄技能状态槽（2026-10-21 英雄系统）。
   *
   * 可选：老存档 `Object.assign` 恢复时没有这个字段，读的时候一律走
   * `heroSk(st, p)`（缺了就补一个空的），不要直接读 `ps.sk.xxx`。
   */
  sk?: HeroState;
  hp: number;
  maxHp: number;
  armor: number;
  energy: number;
  energyMax: number;
  tiers: Tiers;
  deck: CardId[];
  river: CardId[];
  hand: CardId[];
  field: CardId[];
  grave: CardId[];
  banished: CardId[];

  attacksUsed: number;
  /** 本回合攻击次数上限加成（【鬼面】装备时 +1），回合开始清零 */
  attackLimitBonus: number;
  /** 本回合已用过的免费次数（压轴 R-08 / 瞬发 R-07） */
  lastwordUsedThisTurn: boolean;
  instantUsedThisTurn: boolean;

  /** 安如山：受到伤害 -50% */
  dmgReduction: boolean;
  /** 空城计：免疫法术伤害 */
  immuneSpell: boolean;
  /** 巫毒娃娃：无法回复 */
  noHeal: boolean;

  handLimit: number;
  weaponSlots: number;
  treasureSlots: number;

  /** 迅捷：下一次攻击不耗灵能（不可叠加） */
  swiftCharge: boolean;
  /** 法术强度：仅法术伤害 +X（R-17=B 装备伤害也算） */
  spellPower: number;

  /**
   * 【共鸣·潜能爆发】：本回合临时 +1 等阶。回合结束清零。
   * 与卡面"等阶修正"（tierMod，永久）不同，这个是临时的。
   */
  tierBoost: number;

  /**
   * 9.4 易伤：**下一次**受到的伤害 +X，多层累加，回合结束清空。
   * 用掉即归零（9.4.1「下一次」），没用掉则在回合结束时清空（9.4.2）。
   */
  vuln: number;

  /**
   * 【余烬·督山点灵令】：本回合使用卡不消耗灵能。
   * 记"生效的那个回合数"，比较 `=== st.turn` 自然过期，不需要清理钩子。
   */
  freeCastTurn: number;
  /**
   * 【余烬·慈悲渡魂灵刃】：本回合免疫所有伤害。
   * 同上，回合数比对自然过期。
   */
  immuneTurn: number;
  /**
   * 【雪中送炭】聚神：免疫下一次伤害（用掉即失效，跨回合保留）。
   * 与 `immuneTurn` 不同 —— 那个按"生效回合数"自然过期，这个只消费一次。
   */
  immuneNext: boolean;
  /**
   * 【余烬·藏纳宫】：本回合跳过弃牌阶段。
   */
  skipDiscardTurn: number;
  /**
   * 【余烬·魔气腾腾】：本回合内**下一次**受到的伤害 +50%。
   * 记的是"哪个回合给的"，用于：① 用掉即失效（combat 里消费）；
   * ② 没用掉则在给的回合结束时作废（endTurn 清理）——"直到回合结束"。
   */
  dmgBoostTurn: number;
  /**
   * 【鸿蒙朴石】"+2"用在了哪个回合（-1 = 没用过）。一回合一次。
   * 记回合数而不是布尔：跨回合自然过期，不需要清理钩子。
   */
  hongmengUsedTurn: number;
  /**
   * 【月华流照】"下回合临时提升一次等阶"。
   * 不能借用 tierBoost —— 那个字段回合结束就清，在 endTurn 里加会被当场擦掉。
   * beginTurn 时折进 tierBoost。
   */
  nextTurnTierBoost: number;
  /**
   * 【彼竭我盈】【万全之策】"下个自己回合开始时获得 N 点灵能"。
   * 同样不能借 energyMax/refill —— 回合开始先回满再 gain，否则被盖掉。
   * beginTurn 在回满之后结算它（gainEnergy，可超额）。
   */
  nextTurnEnergyGain: number;
  /** 【万全之策】"下个自己回合开始时……并抽 1 张牌" */
  nextTurnDraw: number;
  /** 【蓄谋】"跳过自己下个回合"：完全跳过（不抽牌/不回灵能/不弃牌） */
  skipNextTurn: boolean;
  /**
   * 【神净讨魔】"跳过下一次出牌阶段"。
   * 置 true，在下个自己的 beginTurn 消费 → 折成 `noPlayTurn`。
   */
  skipPlayTurn: boolean;
  /**
   * 本回合跳过出牌阶段（= 不能主动打出牌）。记回合数，`=== st.turn` 自然过期。
   * 与 `skipDiscardTurn` 同一个思路：不做清理钩子，就不会漏清。
   */
  noPlayTurn: number;
  /** 【天齐满】"回合结束时运势 4，恢复 4 点生命值"（永久，双方各一份） */
  endHealFortune: boolean;

  /** 本回合/上回合的统计（见 TurnStats） */
  stats: TurnStats;

  /**
   * 【蓄势】"下一次法术伤害 +50%"（一次性）。
   * 用布尔而不是数值：卡面只允许一次，且加法计算（×1.5 取整后加）。
   */
  spellCharged: boolean;

  /**
   * 【万法归流】"发动后本回合不能再打出法术牌"。
   * 记回合数，比较 `=== st.turn` 自然过期。
   */
  noSpellTurn: number;
  /** 【毒燠苦】"无法打出状态牌"：记回合数，回合开始清零（用 -1 表示无限制） */
  noStatusTurn: number;
  /** 【源头活水】"此牌发动的回合无法引渡" */
  noFerryTurn: number;

  /**
   * 【预支未来】"跳过下次抽牌阶段"。
   * 记的是**要跳过哪个回合**的抽牌阶段（回合数比较，自然过期）。
   */
  skipDrawTurn: number;

  /**
   * 【硕鼠】"对方本回合手牌上限减 2"。
   * penalty 是数值，turn 是生效回合 —— 到点自然过期，不用写清理钩子。
   */
  handLimitPenalty: number;
  handLimitPenaltyTurn: number;

  /** 自己上回合结束时未用完的灵能（【不堕金云】读它） */
  leftoverEnergy: number;

  /**
   * 【精心保养】"本回合不攻击的场合，额外提升2点攻击"：登记那个回合数。
   * -1 = 没有待结算的加成。回合结束时比对，攻击过就作废。
   */
  careTurn: number;

  /**
   * **本局**无视全部禁制（【百无禁忌】主效果；英雄技能也可以直接置位）。
   *
   * 与"这一次无视"区分：`bans.registerBanWaiver()` 的 `once` 策略管一次性，
   * 这个字段管整局。放在 PlayerState 而不是卡上 —— 卡走了效果还在。
   */
  ignoreBans: boolean;

  /**
   * 【百无禁忌】主效果的残留：本局自己**使用禁制牌后**对对方造成 3 点伤害。
   * 同 ignoreBans —— 法术打完就进墓地，效果留在玩家身上，本局不过期。
   */
  forbidPayback: boolean;

  /**
   * 【聚能法杖】"攻击后获得卡牌伤害 +2，可累积。持续到下一次卡牌伤害触发"。
   * 攻击结算后累加；下一次**卡牌造成的伤害**（法术类）结算时消费并清零。
   */
  cardDmgBonus: number;

  /**
   * 【好风借力】"直到回合结束，对方主要阶段每次抽牌，自己抽 1 张牌"。
   * 记生效回合（-1 = 无），回合数一变自然过期。
   */
  drawEchoTurn: number;

  /**
   * 【狂潮】"每造成 7 点伤害，恢复 1 点灵能"的累计器（按实际造成的伤害累加，
   * 满 7 清 7）。
   */
  dmgForMana: number;

  /**
   * 【分光对影仪】本回合第几次卡牌伤害（+ 记的回合数，换回合自动归零）。
   * 第 1 次 +2、第 2 次法术伤害 -2，之后的次数无修正。
   */
  cardDmgInst: number;
  cardDmgInstTurn: number;

  /** 【龙鳞刀】造成攻击伤害后封印技能直到对手回合结束（英雄技能系统落地后生效） */
  sealSkillTurn: number;

  /**
   * 战技（2026-10-21 用户：「战技你可以理解为攻击特效」）。
   *
   * 不是卡也不是技能，是**挂在自己身上、下一次攻击生效并消耗**的强化。
   * 来源可以是卡（长空危雀/狂风刃卷的连击）也可以是英雄技能（项羽·战绝）。
   * 三个来源的形态不同，所以分三个字段而不是一个对象 —— 合成对象要序列化，
   * 老存档里缺字段会让整套战技静默失效。
   */
  warTechDmg: number;
  /** 战技：本次攻击不消耗攻击次数 */
  warTechFree: boolean;
  /** 战技：武器攻击力翻倍 */
  warTechDouble: boolean;
  /**
   * 战技：本次攻击附带某个武器的「攻击时效果」（卡名，'' = 无）。
   * 鲁班【开物②】除外墓地一张武器后挂上，攻击结算完清空。
   */
  warTechWeapon: string;

  /** 【无限武装】本回合第一张装备牌免费（记回合数；playCard 付完费就登记） */
  equipFreeTurn: number;

  /** 【众妙之门·玉中人】本局不再能发动状态牌 / 受法术减半 / 受攻击翻倍 */
  noStatusForever: boolean;
  takeSpellHalf: boolean;
  takeAttackDouble: boolean;
  /**
   * 【众妙之门·玉中人】"直到游戏结束，自身不再受状态牌的效果影响"。
   * 落地点：fieldHas/fieldFind/fieldCount（所有"场上按名检查"的统一入口）
   * 与 recomputeAuras 对该玩家的**状态类别**牌一律视为不存在 ——
   * 增益/减益都算（卡面没有区分，按字面实现，2026-12-02 补齐）。
   */
  statusImmune: boolean;
  /** 上回合自己被弃置的牌（【霞羽客】"从上回合自己弃置的牌中选一张发动"；回合开始归档） */
  discardedLast: CardId[];

  /** 【底牌】以 1 点虚假生命存在的回合（-1 无）； healTaken* 记本回合受到的治疗 */
  fakeLifeTurn: number;
  healTakenTurn: number;
  healTakenAmount: number;

  /** 【热雪】本回合第几张法术效果结算（+ 记回合数） */
  rexueN: number;
  rexueTurn: number;

  /**
   * 【落宝金钱】"对方本回合不可再发动同名牌"。
   *
   * 记「卡名 + 生效回合」而不是布尔：回合数一变自动过期，
   * 不需要在回合结束时写清理钩子（漏清就是永久的 bug）。
   */
  bannedThisTurn: { name: string; turn: number }[];
}

function newPlayer(hero: string): PlayerState {
  const hd = heroDef(hero);
  return {
    hero: isHero(hero) ? hero : NO_HERO,
    baseAtk: hd.atk,
    hp: hd.hp,
    maxHp: hd.hp,
    armor: 0,
    energy: 0,
    energyMax: 2,
    tiers: newTiers(),
    deck: [],
    river: [],
    hand: [],
    field: [],
    grave: [],
    banished: [],
    attacksUsed: 0,
    attackLimitBonus: 0,
    lastwordUsedThisTurn: false,
    instantUsedThisTurn: false,
    dmgReduction: false,
    immuneSpell: false,
    noHeal: false,
    handLimit: 6,
    weaponSlots: 1,
    treasureSlots: 3,
    swiftCharge: false,
    spellPower: 0,
    forbidPayback: false,
    cardDmgBonus: 0,
    drawEchoTurn: -1,
    dmgForMana: 0,
    cardDmgInst: 0,
    cardDmgInstTurn: -1,
    sealSkillTurn: -1,
    warTechDmg: 0,
    warTechFree: false,
    warTechDouble: false,
    warTechWeapon: '',
    equipFreeTurn: -1,
    noStatusForever: false,
    takeSpellHalf: false,
    takeAttackDouble: false,
    statusImmune: false,
    discardedLast: [],
    fakeLifeTurn: -1,
    healTakenTurn: -1,
    healTakenAmount: 0,
    rexueN: 0,
    rexueTurn: -1,
    vuln: 0,
    tierBoost: 0,
    freeCastTurn: -1,
    immuneTurn: -1,
    immuneNext: false,
    skipDiscardTurn: -1,
    dmgBoostTurn: -1,
    hongmengUsedTurn: -1,
    nextTurnTierBoost: 0,
    nextTurnEnergyGain: 0,
    nextTurnDraw: 0,
    skipNextTurn: false,
    skipPlayTurn: false,
    noPlayTurn: -1,
    endHealFortune: false,
    stats: newTurnStats(),
    spellCharged: false,
    noSpellTurn: -1,
    noStatusTurn: -1,
    noFerryTurn: -1,
    skipDrawTurn: -1,
    handLimitPenalty: 0,
    handLimitPenaltyTurn: -1,
    leftoverEnergy: 0,
    careTurn: -1,
    ignoreBans: false,
    bannedThisTurn: [],
  };
}

export class GameState {
  cards: CardInst[] = [];
  p: [PlayerState, PlayerState] = [newPlayer(NO_HERO), newPlayer(NO_HERO)];
  active: PlayerId = 0;
  turn = 0;
  phase: Phase = 'turnStart';
  chain: ChainLink[] = [];
  log: string[] = [];
  rng: Rng;
  nextOrder = 1;
  nextLinkId = 1;
  gameOver: PlayerId | null = null;
  /**
   * 终局消息播过了没有。
   * 死亡替代（wiki 9.6）出现后，gameOver 会被置位又撤销（生死簿救人），
   * 播报要等救命牌问完才播、且只播一次 —— 没有这个标记会重播。
   */
  gameOverAnnounced = false;

  /** 当前回合内双方实际承受的伤害；每次 beginTurn 对双方清零。 */
  turnDmgTaken: [number, number] = [0, 0];

  /** 【罗刹念】三种选项的全局选择记录（衍生卡细则：三张、双方共享）。 */
  luochaChosen = 0;

  // ---------------------------------------------------------------- 运势与占卜

  /**
   * 【天命之子】打出去后记下是谁（7.7.4）：
   * 那人运势判定固定为 6、对方固定为 1，直到游戏结束。
   */
  fortuneFixedBy: PlayerId | null = null;
  /** 本局运势判定**最终点数** ≥4 的次数（【福满乾坤】禁制） */
  fortuneHighCount = 0;
  /** 本局运势判定**最终点数** <4 的次数（【代行世变·大灾星】禁制） */
  fortuneLowCount = 0;
  /** 各方本局**骰面**投出 6 的次数（【出千】每 6 伤害 +2） */
  sixCount: [number, number] = [0, 0];
  /** 各方本局骰面出现过的不同点数（【九莲宝灯】每出现一个新数字 +1/+1） */
  dieSeen: [number[], number[]] = [[], []];
  /** 本回合占卜次数（【飞星传恨】"若本回合占卜过"） */
  scryCountThisTurn: [number, number] = [0, 0];
  /**
   * 【斛量灾】"下一次触发的占卜数量 +1"（设计师 2026-10-20 裁定）。
   * 全局一次性：下次任何占卜的牌数先加它再清零（例：占星宝珠 2 → 3）。
   */
  nextScryBonus = 0;
  /** 【斛量灾】已发动次数：下一次伤害 +2（3 + 2×次数），并让占卜 +1 */
  huliangStacks = 0;
  /**
   * 【命运预兆】：下次造成伤害时翻开牌顶，按类型加效果。
   * 记拥有者与来源卡名；伤害结算时消费。
   */
  pendingReveal: { owner: PlayerId; source: string } | null = null;
  /** 同一玩家/双方连续发动时排队，避免后一个命运预兆覆盖前一个。 */
  pendingReveals: { owner: PlayerId; source: string }[] = [];
  /** 【下下签】圆满：对方下次伤害 -x */
  pendingVulnGuard: { target: PlayerId; amount: number } | null = null;
  /**
   * 「无视禁制」的豁免策略（英雄技能 / 装备扩展注册，见 `bans.registerBanWaiver`）。
   * 存对局上而不是模块级：否则上一把的英雄技能会漏到下一把。
   */
  banWaivers: BanWaiver[] = [];
  /**
   * 最近一次从**时点通道**打出的牌所对应的时点与上下文。
   *
   * 为什么需要：时点上下文（"这一击多少伤害""谁被打"）原本只传给 `canPlayAtPoint`，
   * 效果层拿不到。禁制牌【绝处逢生】要读"受了几点伤害"才知道回多少血 ——
   * 与其给每张卡开参数，不如把"刚才那个时点"记一份在状态上。
   */
  lastPointCtx: { point: string; ctx: PointCtx } | null = null;

  /**
   * 【烬彩鎏金】"这张牌不是通过使用送去墓地的场合，对对方造成对方手牌数×2 的伤害"。
   *
   * 为什么要排队：`toGrave` 是同步的，而伤害结算要 `await`（免疫窗口会问人）。
   * 这里只登记"谁该挨这一下"，由 `Engine.flushPoints()` 在结算边界异步兑现 ——
   * 与事件时点同一个节拍，不会漏。
   */
  pendingNonUseBurn: PlayerId[] = [];

  /**
   * 【魔气腾腾】"这张牌不是通过使用送去墓地的场合，破坏场上一张牌"。
   * onLeave 是同步的问不了人 —— 记账在这里，Engine 的 flushPoints 里
   * 问魔气腾腾主选（2026-12-02 修复：之前固定破坏对方场上最后一张）。
   */
  pendingDestroyPick: { owner: PlayerId }[] = [];

  /**
   * 【不动明王】"受到的所有伤害不执行计算，改为在此状态消失时执行一次总额计算"。
   *
   * 伤害发生时把算好的总额记进卡实例的 `counter`（`dealToHero` 里拦截），
   * 状态离场时（`onLeave`，同步）把账登记到这里，由 `Engine.flushPoints()`
   * 在结算边界异步兑现 —— 与烬彩鎏金的延后伤害同一个节拍，不会漏。
   */
  pendingLumpDamage: { victim: PlayerId; amount: number; source: CardId; label?: string }[] = [];

  /**
   * 【邀战】"对方立刻打出一张伤害牌" —— 效果里问好选哪张，登记到这里，
   * 由 Engine.flushPoints 兑现（真正打牌要 playCard/引擎，效果表拿不到它）。
   * 打不出（条件不满足等）就在兑现时补 8 点伤害。
   */
  pendingForcedPlay: { card: CardId; actor: PlayerId; by: PlayerId }[] = [];

  /**
   * 【没有你的未来·不是我要的未来】游戏开始时"牌底 1 张牌"的
   * 「未来的你」标记。效果发动时无论这张牌在哪，连它相邻的牌一起入手。
   */
  futureMark: CardId | null = null;

  /**
   * 【罗刹念】"抽到时释放"—— 抽牌是同步的，释放要问人（三选一），
   * 登记到这里由 Engine.flushPoints 兑现。
   */
  pendingLuocha: CardId[] = [];

  /** 上一次结算完成的法术（【反复】用） */
  lastSpellName: string | null = null;

  /**
   * 【共鸣·南疆毒囊】"本回合易伤层数不会被移除"：记发动时的回合号，
   * 回合结束的易伤清零读到它就跳过（跨回合自然过期）。
   */
  vulnKeepTurn: number = -1;

  /**
   * 【共鸣·星尘祈愿】"星陨造成的伤害永久增加4，这个效果一局一次"的已用标记。
   *
   * 按**玩家**记，不是全局布尔：卡面限制的是"这个效果"（谁发动谁用掉），
   * 不是"整局只有一张星尘祈愿能生效" —— 全局标记会把对手自己的共鸣也锁死。
   * 同一方有两张同名卡时，第二张结算时再查一次，避免"各自触发 +4"。
   */
  xingchenUsedBy: [boolean, boolean] = [false, false];

  /**
   * 【炎龙纵】连击判据快照（**回合玩家**口径）：playCard 在把本牌压入
   * playedThisTurn **之前**记下"本轮此前是否出过牌"，resolveChain 算连锁速度
   * 时读它（压栈后通用判据恒真）。
   *
   * ⚠ 只反映回合玩家 —— 响应方要读 `comboBeforePushBy[p]`。
   */
  comboBeforePush: boolean = false;

  /**
   * **按玩家**的连击判据快照：本次出牌**之前**，该玩家本回合是否已打出过牌。
   *
   * 词条原文（docs/rules/词条与解释.md）：「连击 = 打出这张牌之前使用过其他
   * 卡牌」—— 判的是**出牌者自己**。`playedThisTurn` 只记回合玩家，响应方
   * 在对手回合里读到的会是对方的出牌数（正反两个方向都错，见
   * docs/archive/审计报告_2026-12-02.md 同类缺陷）。
   */
  comboBeforePushBy: [boolean, boolean] = [false, false];

  /**
   * 【心腹之患】引渡拦截的生效方（null = 没有生效中的心腹之患）。
   * **永久**（用户 2026-12-02 裁决）：生效后对方的引渡永远被拦截，
   * 不到期、不清除（除非将来有卡面写"移除"类效果）。
   */
  xinfuOwner: PlayerId | null = null;
  /** 本回合回合玩家打出的卡（沿用旧口径；按玩家的记录见 `playedThisTurnBy`） */
  playedThisTurn: string[] = [];
  /**
   * 本回合**各玩家**打出的卡名（含非回合玩家的响应/反制）。
   * 回合开始清空；`comboBeforePushBy` 由它派生。
   */
  playedThisTurnBy: [string[], string[]] = [[], []];

  /**
   * 时点询问模式（三态，用户 2026-10-22 定稿）。
   *
   * - `auto`（默认）只在"发动时刻"（出牌/效果发动/攻击）问自由牌；
   *   卡面点名了某个时点的牌（"受到伤害时""回合开始时"）在自己的时点照常问
   * - `manual` 全时点都问，适合进阶玩家卡细节
   * - `off` 所有时点/连锁响应一律不问（共鸣/余烬触发、免疫窗口照常）
   *
   * 存在 GameState 上而不是界面上：存档/回放要能还原玩家当时的选择，
   * 而且规则层要读它来决定问不问。
   */
  timingMode: 'auto' | 'manual' | 'off' = 'auto';

  /**
   * 当前持有**优先权**的一方。
   *
   * 严格结构（游戏王同构）：
   *  - 时点开启时，优先权在回合玩家手上
   *  - 任何一方发动牌后，优先权立刻交给对方；对方放弃才轮到结算
   *  - 连锁全部结算完，优先权回到回合玩家
   *  - 只有持优先权的人会被询问，所以"同一方连发两张接同一张牌"是不可能的
   *
   * 只作规则判定与界面显示用；引擎永远从 `timing`/`runChain` 里推导它的下一步。
   */
  priority: PlayerId = 0;

  /**
   * 【共鸣·焚心断念】：双方"生命 ≤ 15"已连续几个回合。
   * 每回合结束时重算：满足则 +1，否则归零。数值型条件是共鸣里最难的一类，
   * 不记的话每次都要回溯整局战报。
   */
  hpLowStreak: [number, number] = [0, 0];

  /** 共鸣"可发动"的卡。界面点亮牌河用；玩家点头后清空。 */
  resonReady: CardId[] = [];

  /** 余烬"被事件唤醒、等玩家裁决"的卡。界面点亮墓地用；玩家点头后清空。 */
  emberReady: CardId[] = [];
  /** 本局双方已发动余烬效果的总次数（【狂言】余烬按此计伤害） */
  emberCount = 0;

  /**
   * 每个玩家**最近一次打出的法术牌**（【藏影诡谲·浮云身】要看"对手上回合最后一张法术"）。
   *
   * 用"每人一份"而不是一个全局 `lastSpellName`：`lastSpellName` 是给【反复】用的
   * （只关心"上一张法术是谁打的、是什么"），而这里要回答"**某个人的**最后一个法术"，
   * 两者混用会答错 —— 你打完我接着打一张，全局记录就变成你的了。
   */
  lastSpellBy: [SpellRecord | null, SpellRecord | null] = [null, null];

  /**
   * 本局"禁制"效果的触发次数（【百无禁忌】的禁制条件：>3 才能发动）。
   *
   * 计数点 = **带【禁制】关键词的牌成功打出**的那一刻（禁制条件已过、费用已付）。
   * 只数从手牌打出的：共鸣/余烬在牌河/墓地里发动，不是"触发禁制"。
   */
  forbiddenTriggered = 0;

  /**
   * 【余烬·迟徘徊】：取消对方攻击后，让对方立刻结束回合。
   * 记"该结束回合的是谁"，attack() 在连锁彻底结算完后检查并消费。
   */
  forceEndTurn: PlayerId | null = null;

  /**
   * 【余烬·寒香扇】："下回合加入手牌"的牌。
   * beginTurn 时把到期项移进拥有者手牌。
   */
  delayedToHand: { card: CardId; atTurn: number; p: PlayerId }[] = [];

  /**
   * 延迟效果（"2 回合后…" / "回合结束时…"）。
   *
   * 统一一张表而不是给每张卡开字段：到期判定只有一处（beginTurn），
   * 每加一张延迟卡只需多一个 kind，不会漏结算。
   */
  delayed: DelayedFx[] = [];
  /** 我视我图·天下覆：-1 未发动；否则为自己的回合结束次数，第 5 次立即获胜。 */
  worldEndCount: [number, number] = [-1, -1];
  /** 每位玩家已经开始过的自己的回合数；用于“你的首回合”，不受先手/后手影响。 */
  turnsStarted: [number, number] = [0, 0];
  /** 全局最近打出的法术（含双方、回合外），供疾风三刀等回顾效果读取。 */
  recentPlayed: { card: CardId; name: string; caster: PlayerId; turn: number; tier: number }[] = [];
  /** 当前正在结算的效果发动者；仅用于“谁不能除外自己的墓地”等来源判断。 */
  effectActor: PlayerId | null = null;

  /**
   * 本回合双方"送入墓地"的牌数合计（【共鸣·烬火燎原】"合计≥5"用）。
   * beginTurn 重置。只数 toGrave，不数除外（除外不走墓地）。
   */
  gravedThisTurn = 0;

  /**
   * 共鸣的事件监听器。由 Engine 装上。
   *
   * 为什么要放在 state 层而不是各效果里：获得/弃置/破坏/除外这些动作的入口
   * 有几十处（抽牌、交换、破坏、共鸣自己也会除外牌），逐个手工埋肯定会漏。
   * 放在状态变更的**唯一出口**上，才可能不漏。
   *
   * ⚠ 共鸣结算期间必须静默 —— 否则共鸣自己除外牌会再触发一次共鸣，无限递归。
   */
  onEvent: ((ev: ResonEvent, ctx: ResonCtx) => void) | null = null;
  emitMuted = false;

  /**
   * 伤害生效前的"免疫窗口"。由 Engine 装上（combat 不认识 Engine，见 dealToHero）。
   *
   * 这一层解决的是「事实已经发生，再宣告无效」—— wiki 7.4.5 说结算中不能插入，
   * 但【无畏】【乘风起】这类牌的前提就是"受到伤害"，而效果是"免疫该伤害"，
   * 所以只能在数字算完、还没扣血的那一刻问一次。返回 true 表示这一手取消了伤害。
   */
  interceptDamage:
    | ((
        victim: PlayerId,
        amount: number,
        opts: { kind: string; source?: CardId | null },
        attacker: PlayerId | null,
      ) => Promise<boolean>)
    | null = null;

  /** 免疫窗口的嵌套深度：反弹伤害可以被再免疫一层，但不能无限反弹 */
  interceptDepth = 0;

  /**
   * **宝具**受到伤害前的免疫窗口（同 interceptDamage，但走宝具管线）。
   *
   * 为什么需要单独一条：【护主】宝具在场时，对手不能用攻击指定英雄，只能打宝具
   * （wiki 9.3.5）。【福星】"受到攻击时运势 4 免疫"说的正是**这张宝具自己挨打**，
   * 而 dealToEquip 原来完全没有免疫窗口 —— 于是福星一次都不会触发。
   *
   * 由 Engine 装上（combat 不认识 PREVENTS）；返回 true = 这次耐久伤害取消。
   */
  interceptEquipDamage:
    | ((
        owner: PlayerId,
        card: CardId,
        amount: number,
        opts: { kind: string; source?: CardId | null },
        attacker: PlayerId | null,
      ) => Promise<boolean>)
    | null = null;

  /**
   * 【瑞气云】"可以将对对方的伤害转化为对自己的治疗"。由 Engine 装上
   * （转化要问人 + 运势判定，combat 不认识 Engine/fortune，走这个回调）。
   *
   * 在 dealToHero 里、数字算完之后问一次：attacker 场上有瑞气云且打的是
   * 对方英雄时才有机会问。返回 true = 已转化（回调里完成治疗与护甲），
   * 后面的免疫/护甲/扣血全部跳过。
   */
  damageRedirect:
    | ((
        attacker: PlayerId,
        victim: PlayerId,
        amount: number,
        opts: { kind: string; source?: CardId | null },
      ) => Promise<boolean>)
    | null = null;

  /** 转化窗口的嵌套深度（转化结算中的运势/治疗可能再产生伤害，防无限递归） */
  redirectDepth = 0;

  /**
   * 【风不定】"每次造成/受到伤害，运势：提升/降低等同运势点数的伤害"。
   * 由 Engine 装上（运势判定在 fortune.ts，combat 不能反向 import —— 与
   * damageRedirect 同一个理由）。返回伤害修正量：deal 为 +点数，take 为 −点数。
   */
  fortuneDamageMod:
    | ((roller: PlayerId, mode: 'deal' | 'take', amount: number) => Promise<number>)
    | null = null;

  /** 运势修伤的嵌套深度（修伤结算中的占卜可能再产生伤害，防无限递归） */
  fortuneModDepth = 0;

  /**
   * 英雄技能：**英雄受到伤害之后**（combat 不认识 Engine，走回调）。
   *
   * 晏婴·怀柔（受到 ≥8 伤害）/ 薛涛·十离（受到卡牌伤害）/ 萧何·文心（累计封顶）
   * 都挂在这里，不各自往 dealToHero 里塞 if。
   */
  afterHeroDamage:
    | ((
        victim: PlayerId,
        amount: number,
        kind: string,
        attacker: PlayerId | null,
      ) => Promise<void>)
    | null = null;

  /**
   * 英雄技能：**对方获得了你的牌**（`place()` 里同步回调）。
   *
   * 晏婴·罪资。三个效果都不搬牌（回血 / 加易伤 / 记回合），所以可以在
   * place 的同步路径里跑完 —— 不会递归回 place。
   */
  onGainByOpp: ((owner: PlayerId, card: CardId, by: PlayerId) => void) | null = null;

  /**
   * 【百无禁忌】主效果：发动后，**双方所有牌**增加禁制
   * 「只能在自己主要阶段发动」（本局，不过期）。
   *
   * 落在对局状态而不是某张卡上：法术进墓地效果仍在。
   * 判定在 `bans.banStatus`：非自己主要阶段打牌一律视为禁制不成立，
   * 百无禁忌的使用者靠 `ignoreBans` 豁免。
   */
  allCardsForbidden = false;

  /**
   * 【观山听潮】"使用的牌的阶数与上一张严格递增/递减" —— 每方**上一张
   * 使用牌**的阶数（null = 还没出过牌）。playCard 每次都记。
   */
  lastPlayedTier: (number | null)[] = [null, null];

  /**
   * 【随风潜夜】"回合结束若它们还在你手牌则它们都返回原位"。
   * 记被引渡/抽走的牌与来源（对方牌河 / 对方牌顶），endTurn 统一归还。
   */
  sneakReturn: { card: CardId; from: 'river' | 'deck'; owner: PlayerId }[] = [];

  /**
   * 发事件。
   *
   * **永远广播**，静默交给接收方自己判断：
   *  - 共鸣 / 余烬在结算期间需要静默（否则自己除外自己会无限递归）→ 它们在
   *    `Resonance.emit` / `emitEmber` 里各自检查 `emitMuted` / `draining`
   *  - **时点不静默**：共鸣、余烬本质上就是"发动卡的效果"，它们结算途中造成的
   *    伤害、进出墓地、治疗，和普通出牌一样该开时点（R-71）
   *
   * 这里以前是 `if (emitMuted) return`，等于把时点和共鸣一起静音了。
   */
  fire(ev: ResonEvent, ctx: ResonCtx): void {
    if (this.onEvent == null) return;
    this.onEvent(ev, ctx);
  }

  /**
   * **获得** N 点灵能 —— 不截断，可以超过 energyMax（设计师 2026-10-20 裁定）。
   *
   * 「4/2」是合法状态：灵能是当回合资源，超额部分本回合内有效，
   * 下个回合开始回满时自然消散。与生命不同——生命超上限没有意义，
   * 灵能超上限是「攒起来一口气打完」的策略空间。
   * 卡面措辞是「获得 N 点灵能」时用这个（燕筑垒、世界树、狐火、激发……）。
   */
  gainEnergy(p: PlayerId, n: number): void {
    this.p[p].energy += n;
  }

  /**
   * 场上状态牌带来的灵能上限**派生修正**（不写回 `p.energyMax`）。
   *
   * 【冰蟾毒息】「灵能上限减1」：减益状态住在谁的场上就扣谁的上限。
   * 以前是发动时一次性改 `energyMax`，于是离场/耐久归零/被【转珠舸】换到
   * 对面以后减益都不回收。改成按场上状态派生：上限 = 基础值 + 本函数，
   * 状态在场上就生效、不在就不生效，天然随控制权转移。
   *
   * 修正值本身由卡模块的 `passive.energyMaxMod` 提供（一张卡一个模块），
   * 这里只负责**同口径过滤**，与 `fieldHas`/`fieldCount` 一致：
   *  - 被【共鸣·百辟刀】"无效一回合"（`mutedTurns > 0`）的牌不提供效果；
   *  - 【众妙之门·玉中人】`statusImmune` 玩家的状态牌不算数。
   *
   * 只有真正"永久改变上限"的卡（【万里挑一·天灵根】）才写 `energyMax`。
   */
  energyMaxMod(p: PlayerId): number {
    let mod = 0;
    for (const c of this.p[p].field) {
      if (this.cards[c].mutedTurns > 0) continue;
      if (!this.statusCountsFor(p, c)) continue;
      mod += passiveEnergyMaxMod(this, c);
    }
    return mod;
  }

  /** 有效灵能上限 = 基础上限 + 场上派生修正（钳到 0 以上） */
  effectiveEnergyMax(p: PlayerId): number {
    return Math.max(0, this.p[p].energyMax + this.energyMaxMod(p));
  }

  /**
   * **恢复** N 点灵能 —— 截断到**有效**灵能上限，不满才涨（设计师 2026-10-20 裁定）。
   *
   * 卡面措辞是「恢复 N 点灵能 / 恢复所有灵能」时用这个
   * （观山听潮、节制、狂潮、婆娑酒杯、后手……）。
   * 「恢复所有灵能」= 直接回满（见 refillEnergy）。
   * 回合开始的「灵能回满」也是恢复语义 —— 上一回合超额攒的灵能到此为止。
   */
  restoreEnergy(p: PlayerId, n: number): void {
    this.p[p].energy = Math.min(this.effectiveEnergyMax(p), this.p[p].energy + n);
  }

  /** 回满灵能（回合开始 / 「恢复所有灵能」） */
  refillEnergy(p: PlayerId): void {
    this.p[p].energy = this.effectiveEnergyMax(p);
  }
  /**
   * 调试开关：允许打出"效果尚未实现"的卡。
   * 默认关闭 —— 打出后什么都不发生，跟 bug 无法区分。
   */
  allowUnimplemented = false;

  constructor(seed: number) {
    this.rng = new Rng(seed);
  }

  /**
   * 给某个座位装英雄（开局由 `Engine.setup` 调；只在开局前发生）。
   *
   * 面板、生命上限、宝具槽都跟着英雄走 —— 红拂女 35 血、鲁班 5 个宝具槽
   * 如果靠各卡各写一个 if，加英雄就得改引擎，一定会漏。
   */
  assignHero(p: PlayerId, name: string | null | undefined): void {
    const hero = isHero(name) ? (name as string) : NO_HERO;
    const hd = heroDef(hero);
    const ps = this.p[p];
    ps.hero = hero;
    ps.baseAtk = hd.atk;
    ps.maxHp = hd.hp;
    ps.hp = hd.hp;
    ps.treasureSlots = hd.treasureSlots ?? 3;
    ps.energyMax = hd.energyMax ?? 2;
    ps.sk = newHeroState();
  }

  // ---------------------------------------------------------------- 卡牌

  /** 卡定义查询：先查卡表池，再查运行时注册表（罗刹念） */
  private defOf(defId: number): CardDef {
    return defId < CARDS.length ? CARDS[defId] : RUNTIME_DEFS[defId - CARDS.length];
  }

  def(id: CardId): CardDef {
    return this.defOf(this.cards[id].defId);
  }

  name(id: CardId): string {
    return this.defOf(this.cards[id].defId).name;
  }

  sub(id: CardId): string {
    return this.defOf(this.cards[id].defId).sub;
  }

  /** 卡的类别：法术 / 装备 / 状态 */
  category(id: CardId): Category {
    const d = this.def(id);
    if (d.type === '法术') return 'spell';
    if (d.type === '装备') return 'equip';
    return 'status';
  }

  hasKw(id: CardId, kw: string): boolean {
    const d = this.def(id);
    if (d.kw.includes(kw)) return true;
    if (kw === '瞬发' && this.cards[id].instantUntilTurn === this.turn) return true;
    // 【伏兵圆满】"使其附加压轴"这类动态加关键词：记在实例上
    if (this.cards[id].kwAttach?.includes(kw)) return true;
    // 【镂金石】融合武器：关键词取所有融合材料的并集
    const f = this.cards[id].fused;
    return f != null && f.some((n) => this.defByName(n)?.kw.includes(kw) === true);
  }

  /** 卡名反查卡定义（卡表池 → 运行时表） */
  defByName(name: string): CardDef | undefined {
    return BY_NAME[name] ?? RUNTIME_DEFS.find((c) => c.name === name);
  }

  /**
   * 这张牌代表的**效果来源卡名**列表：普通牌 = 自己的名字；
   * 【镂金石】融合武器 = 自己 + 所有融合材料。所有"按卡名找效果"的通道
   * （hasKw / 触发式响应 / 主动技 / 攻击钩子 / 场上按名检查）都读它。
   */
  fusionSources(id: CardId): string[] {
    const f = this.cards[id].fused;
    return f != null && f.length > 0 ? [this.name(id), ...f] : [this.name(id)];
  }

  /**
   * 状态牌对 statusImmune 玩家（【众妙之门·玉中人】）不算数：
   * "自身不再受状态牌的效果影响" —— 增益/减益都算，按字面（见字段注释）。
   */
  private statusCountsFor(p: PlayerId, c: CardId): boolean {
    return !(this.p[p].statusImmune && this.category(c) === 'status');
  }

  /**
   * 场上是否有"叫这个名字（或融合了它）"的牌 —— 持续型效果的统一查找点。
   *
   * 被【共鸣·百辟刀】"无效一回合"的牌（`mutedTurns > 0`）查不到：
   * 它还在场上（占地方、能被破坏），但不提供效果。
   */
  fieldHas(p: PlayerId, name: string): boolean {
    return this.p[p].field.some(
      (c) =>
        this.cards[c].mutedTurns === 0 &&
        this.statusCountsFor(p, c) &&
        this.fusionSources(c).includes(name),
    );
  }

  /** 同 `fieldHas`，返回第一张匹配的牌（没有则 undefined，与 Array.find 一致；跳过被无效的） */
  fieldFind(p: PlayerId, name: string): CardId | undefined {
    return this.p[p].field.find(
      (c) =>
        this.cards[c].mutedTurns === 0 &&
        this.statusCountsFor(p, c) &&
        this.fusionSources(c).includes(name),
    );
  }

  /** 同 `fieldHas`，返回匹配张数（跳过被无效的） */
  fieldCount(p: PlayerId, name: string): number {
    return this.p[p].field.filter(
      (c) =>
        this.cards[c].mutedTurns === 0 &&
        this.statusCountsFor(p, c) &&
        this.fusionSources(c).includes(name),
    ).length;
  }

  /**
   * 辎重状态：宝具槽满即自动进入（规则原文，用户 2026-10-20）：
   * 「装备了 3 个宝具后就会获得辎重状态」。
   */
  inBaggage(p: PlayerId): boolean {
    const treasures = this.p[p].field.filter((c) => this.sub(c) === '宝具').length;
    return treasures >= this.p[p].treasureSlots;
  }

  /** 有效等阶：卡面等阶 + 修正，下限 1（6.6.3） */
  effectiveTier(id: CardId): number {
    const c = this.cards[id];
    const temp = c.tempTierTurn === this.turn ? c.tempTierMod : 0;
    return Math.max(1, this.def(id).tier + c.tierMod + temp);
  }

  makeCard(defName: string, owner: PlayerId): CardId {
    let defId = CARDS.findIndex((c) => c.name === defName);
    let d: CardDef;
    if (defId >= 0) {
      d = CARDS[defId];
    } else {
      const r = RUNTIME_DEFS.findIndex((c) => c.name === defName);
      if (r < 0) throw new Error(`未知卡名：${defName}`);
      defId = CARDS.length + r;
      d = RUNTIME_DEFS[r];
    }
    const id = this.cards.length;
    this.cards.push({
      id,
      defId,
      owner,
      controller: owner,
      zone: 'deck',
      zoneOwner: owner,
      order: 0,
      dur: d.dur ?? 0,
      atk: d.atk ?? 0,
      tierMod: 0,
      echoUsed: false,
      jushen: false,
      linked: [],
      linkedFrom: {},
      grantArmor: 0,
      mutedTurns: 0,
      pendingJieDoubled: false,
      turnToGrave: -1,
      freeCastTurn: -1,
      instantUntilTurn: -1,
      durBonusOnUse: 0,
      xiayuFreeTurn: -1,
      tempTierMod: 0,
      tempTierTurn: -1,
      counter: 0,
      grantedEmber: false,
      moonPhase: 0,
      equipTurn: -1,
      snapshot: null,
      activeTurn: -1,
      triggerTurn: -1,
      fused: [],
      fusedTrigTurn: {},
      fusedActTurn: {},
      byUse: false,
    });
    return id;
  }

  // ---------------------------------------------------------------- 区域

  zoneArr(p: PlayerId, z: Zone): CardId[] {
    const ps = this.p[p];
    switch (z) {
      case 'deck': return ps.deck;
      case 'river': return ps.river;
      case 'hand': return ps.hand;
      case 'field': return ps.field;
      case 'grave': return ps.grave;
      case 'banished': return ps.banished;
      case 'chain': return [];
    }
  }

  /** 从当前区域摘下（不改 zone 字段） */
  detach(card: CardId): void {
    const c = this.cards[card];
    if (c.zone === 'chain') return;
    const arr = this.zoneArr(c.zoneOwner, c.zone);
    const i = arr.indexOf(card);
    if (i >= 0) arr.splice(i, 1);
  }

  /**
   * 放置到某区域。控制权规则（2.3.6）：
   * 只有「场上」与「手牌」的控制权会随区域归属变化，其余区域归拥有者。
   */
  place(card: CardId, zone: Zone, zoneOwner: PlayerId, opts?: { top?: boolean; index?: number }): void {
    const moving = this.cards[card];
    // 永久除外是区域锁：任何检索/交换/回手路径都不能把它移出除外区。
    if (moving?.permanentlyBanished && moving.zone === 'banished' && zone !== 'banished') return;
    // 上相壶只要离开自己场上（破坏、除外、弹回、替换等），收纳牌永久除外。
    // 在统一迁移入口处理，避免某个效果直接 place 回手时绕过 onLeave。
    if (moving && moving.zone === 'field' && !(zone === 'field' && zoneOwner === moving.controller)) {
      this.onPotLeaveField(card);
    }
    this.detach(card);
    const c = this.cards[card];
    const ownerBefore = c.owner;
    c.zone = zone;
    c.zoneOwner = zoneOwner;
    c.order = this.nextOrder++;
    if (zone === 'hand' || zone === 'field') c.controller = zoneOwner;
    else c.controller = c.owner;

    if (zone === 'chain') return;
    const arr = this.zoneArr(zoneOwner, zone);
    if (opts?.top) arr.unshift(card);
    else if (opts?.index !== undefined) arr.splice(opts.index, 0, card);
    else arr.push(card);

    /*
     * 英雄·晏婴【罪资】：**对方获得你的牌**。
     *
     * 收口在这里而不是各张"偷牌/引渡/夺取"的卡里 —— 那类卡有十几种
     * （偷梁换柱、顺手牵羊、九玄交换、十离弃牌…），逐个埋一定会漏。
     * 条件：进的是手牌、换到了对手手里、原主人才是技能持有者。
     * 「手牌 → 对方手牌」也算（怀柔/罪资就是这条路径），所以不比较来源区域。
     */
    if (zone === 'hand' && this.onGainByOpp != null && ownerBefore !== zoneOwner) {
      this.onGainByOpp(ownerBefore, card, zoneOwner);
    }
    /*
     * 「被获得」（用户 2026-10-22 查证后补）：牌易主进手牌 = 一方失去控制。
     * resonance.ts 的事件表里 `lose` 本就含"被对手拿到"，只是这里一直没接上。
     *
     * actor = **原主人**（失去方）而不是拿走方 —— 拿走牌的一方 actor≠自己，
     * 自己的【收之桑榆】不会被"自己获得牌"误触发；被拿走的一方才触发。
     * 同时计入原主人的 stats.lost（卡面"被获得"算失去数）。
     */
    if (zone === 'hand' && ownerBefore !== zoneOwner) {
      this.p[ownerBefore].stats.lost += 1;
      this.p[ownerBefore].stats.lostBy.gain += 1;
      this.fire('lose', { actor: ownerBefore, detail: { card, cause: 'gain' } });
    }
  }

  /**
   * R-44：打出后进**拥有者**的墓地（不是控制者）。
   *
   * `byUse` = 这张牌是"通过使用"送去墓地的（由 `finalizeLink` 传 true）。
   * 卡面写"不是通过使用送去墓地的场合"的两张（烬彩鎏金 / 魔气腾腾）读它。
   */
  toGrave(card: CardId, byUse = false, force = false, cause?: GraveCause): void {
    // 永久除外不能被任何送墓路径先 detach 再在 place() 拒绝。
    if (this.cards[card]?.permanentlyBanished && this.cards[card].zone === 'banished') return;
    // 【伏魔金钵】"这张牌无法被破坏"（2026-12-02 补齐 —— 之前是空头支票）。
    // force 路径（槽位替换）不是破坏，照常放行。
    if (!force && this.name(card) === '伏魔金钵') {
      this.say(`【伏魔金钵】无法被破坏`);
      return;
    }
    // 【吾主在此】"自己发动的所有牌效果无法被无效化、破坏"——
    // 连锁里的牌（自己发动的）不被破坏（无效化豁免在 negateLink）
    if (
      !force &&
      this.cards[card].zone === 'chain' &&
      this.fieldHas(this.cards[card].owner, '吾主在此')
    ) {
      this.say(`【吾主在此】自己的牌效果无法被破坏`);
      return;
    }
    // 【不紫衣】"自己场上其他牌无法被破坏、除外" —— 破坏路径全部收口在
    // toGrave/toBanished，这里拦一道。force 给"不是破坏"的路径用：
    // 槽位替换（武器/宝具换位）、不紫衣自己离场。
    if (!force && this.protectedByZiyi(card)) {
      this.say(`【不紫衣】保护了【${this.name(card)}】，无法被破坏`);
      return;
    }
    // 【上相壶】“若收纳期间壶被破坏，则此牌除外”：破坏入口直接改走除外，
    // 不能在 onLeave 里递归 toBanished。没有收纳牌时按通常破坏送墓。
    if (!force && this.name(card) === '上相壶' && this.cards[card].linked.length > 0) {
      this.say('【上相壶】收纳期间被破坏 → 壶自身除外');
      this.toBanished(card, true);
      return;
    }
    // 每次送墓都重写，避免上一轮的标记留到下一次（同一张牌可能被捡回来再用）
    this.cards[card].byUse = byUse;
    // 计数必须在 fire **之前** —— 【共鸣·烬火燎原】"合计≥5"听着就是这件事，
    // 第 5 张牌的事件触发时如果还没计数，条件会永远慢一拍。
    this.gravedThisTurn += 1;
    /*
     * 统计（2026-12-02 裁定后的口径）：
     *  - 打出的牌（cause='use'）**不算** lost —— 卡面五项没有"使用"
     *  - 被无效（'negated'）算一次（这里 +1；finalizeLink 不再手动 +1，修复双计）
     *  - 除外/被获得分别在各自身上计
     */
    const from = this.cards[card].zone;
    const finalCause: GraveCause = cause ?? (byUse ? 'use' : from === 'hand' ? 'discard' : 'destroy');
    if (finalCause === 'discard' || finalCause === 'destroy' || finalCause === 'negated') {
      const owner = this.cards[card].owner;
      this.p[owner].stats.lost += 1;
      this.p[owner].stats.lostBy[finalCause] += 1;
    }
    // 被弃置的牌记下实例（【霞羽客】"对方回合从上回合自己弃置的牌中选一张发动"）
    if (finalCause === 'discard') {
      this.p[this.cards[card].owner].stats.discarded.push(card);
    }
    // 【终焉之刻】"这张牌不是因持续回合归零送去墓地的场合，受到 7 点伤害"
    // （2026-12-02 补齐 —— 之前"暂未接入"；expire 死因不触发）。
    // toGrave 是同步的，伤害登记到 pendingLumpDamage 由 flushPoints 兑现。
    if (this.name(card) === '终焉之刻' && finalCause !== 'expire') {
      this.pendingLumpDamage.push({
        // 减益可能由对方拥有并控制在当前持有者场上；伤害应打当前控制者。
        victim: this.cards[card].controller,
        amount: 7,
        source: card,
        label: '终焉之刻',
      });
    }
    /*
     * `from` 必须在**离开之前**取：时点是事件发生之后才问的，
     * 那时牌已经躺在墓地里，`cards[card].zone` 回答不了"从哪儿来的"。
     */
    this.fire('lose', {
      actor: this.cards[card].owner,
      detail: { card, cause: finalCause },
    });
    // 时点：牌送去墓地时（`lose` 混了除外/被夺走，所以另发一条明确的）
    this.fire('toGrave', { actor: this.cards[card].owner, detail: { card, from } });
    /*
     * 先把卡从原区域数组里摘出来，再跑离场触发：
     * 【魔气腾腾】"离场时破坏场上一张"会递归 toGrave —— 如果被破坏的连锁
     * 对象此时还赖在场上，两张互毁的魔气腾腾就会乒乓递归爆栈
     * （fuzz 对局 156 抓到的）。detach 幂等，place 里的再 detach 是无害的；
     * c.zone 此刻仍保持原值，伤心奇花/朽木这类按来源区域判定的离场触发
     * 不受影响（zone 由下面的 place 改写）。
     */
    this.detach(card);
    this.onLeave(card, 'grave');
    // 记下进墓地时的回合数：【有舍有得】的余烬禁制"送去墓地的回合不能发动"要读它
    this.cards[card].turnToGrave = this.turn;
    this.place(card, 'grave', this.cards[card].owner);
  }

  /**
   * 【不紫衣】"自己场上其他牌无法被破坏、除外"。
   * 只保护**场上**的牌（手牌不保），不紫衣自己不保（它能正常被换掉/破坏）。
   */
  private protectedByZiyi(card: CardId): boolean {
    if (this.cards[card].zone !== 'field') return false;
    const owner = this.cards[card].owner;
    return this.p[owner].field.some((c) => c !== card && this.name(c) === '不紫衣');
  }

  /**
   * **易伤的唯一入口**（2026-10-20 收口）：所有"获得 X 点易伤"都走这里。
   * 【靡毒】"每次获得易伤时，额外增加 1 点"在这一层统一翻账 ——
   * 散布在各处的 `vuln +=` 不会漏掉它。
   */
  grantVuln(p: PlayerId, n: number, src?: string): void {
    if (n <= 0) return;
    let total = n;
    if (this.fieldHas(p, '靡毒')) {
      total += n;
      this.say(`【靡毒】获得易伤额外 +${n}`);
    }
    this.p[p].vuln += total;
    this.say(`${src != null ? `【${src}】` : ''}P${p} 获得 ${total} 点易伤（当前 ${this.p[p].vuln}）`);
    // 共鸣/触发：获得易伤（竹取/靡毒的共鸣听它）
    this.fire('vuln', { actor: p, detail: { amount: total, name: src } });
  }

  toBanished(card: CardId, force = false): void {
    if (this.cards[card]?.permanentlyBanished && this.cards[card].zone === 'banished') return;
    if (!force && this.protectedByZiyi(card)) {
      this.say(`【不紫衣】保护了【${this.name(card)}】，无法被除外`);
      return;
    }
    // 【百彩青髓·五仙蛊】装备方不能除外自己的墓地、牌河。
    // 独立于 force：force 只跳过不紫衣等破坏保护，不能跳过这张卡的除外禁令。
    if (this.cards[card].zone === 'grave' || this.cards[card].zone === 'river') {
      const owner = this.cards[card].owner;
      const actor = this.effectActor ?? owner;
      // 2026-12-14 裁决：装备方不能除外“自己的”墓地/牌河；
      // 对手发动效果移除该区域时，不因牌主装备五仙蛊而被挡住。
      if (actor === owner && this.fieldHas(actor, '百彩青髓·五仙蛊')) {
        this.say(`【五仙蛊】P${actor} 无法除外自己墓地、牌河的卡牌`);
        return;
      }
    }
    this.p[this.cards[card].owner].stats.lost += 1;
    this.p[this.cards[card].owner].stats.lostBy.banish += 1;
    this.fire('lose', { actor: this.cards[card].owner, detail: { card, cause: 'banish' } });
    this.onLeave(card, 'banished');
    this.place(card, 'banished', this.cards[card].owner);
  }

  /**
   * 标记一条连锁被无效，并发出「牌效果被无效」事件。
   *
   * 为什么要有这个方法：无效的标记点散布在 `resolveChain` 的共鸣/余烬分支
   * 和触发式响应里，各自手写 `negated = true` 很容易漏掉事件 ——
   * 漏了事件，【伤心奇花】这类"被无效时"的装备就永远听不到。
   *
   * 返回 false = 无效失败（目标受"不可被无效"保护）。调用方据此决定
   * 后续 say / 抽牌是否照常 —— **别对着失败的结果宣布"无效了"**。
   *
   * 不可被无效的豁免（2026-12-02 裁定：通用机制）：
   *  - 施法者场上有【吾主在此】→ 自己发动的所有牌效果无法被无效
   *  - 【斩却三尸·仙无漏】【代行世变·大灾星】卡面明写发动不能被无效
   */
  negateLink(link: ChainLink): boolean {
    if (link.negated) return true;
    const un = link.card != null ? this.name(link.card) : '';
    if (
      this.fieldHas(link.caster, '吾主在此') ||
      un === '斩却三尸·仙无漏' ||
      un === '代行世变·大灾星'
    ) {
      this.say(
        `【${un || link.name}】的发动无法被无效（${this.fieldHas(link.caster, '吾主在此') ? '吾主在此' : '卡面保护'}）`,
      );
      return false;
    }
    link.negated = true;
    this.fire('negated', {
      actor: link.card != null ? this.cards[link.card].owner : link.caster,
      detail: { name: link.name, card: link.card ?? undefined },
    });
    return true;
  }

  /** 上相壶离开自己场上：关联牌永久除外，并取消到期归还。幂等。 */
  onPotLeaveField(card: CardId): void {
    const c = this.cards[card];
    if (this.name(card) !== '上相壶' || c.linked.length === 0) return;
    const held = [...c.linked];
    c.linked = [];
    // 不清 c.linkedFrom：那是“本壶若被破魔封禁，自己应归还何处”的来源记录。
    for (const l of held) {
      // 若收纳牌此前被其他效果临时取回，壶离场时仍追回除外并上锁。
      if (this.cards[l].zone !== 'banished') this.place(l, 'banished', this.cards[l].owner);
      this.cards[l].permanentlyBanished = true;
    }
    this.delayed = this.delayed.filter((d) => !(d.kind === 'potReturn' && d.card === card));
    this.say(`【上相壶】离开自己场上，收纳的 ${held.length} 张牌永久除外`);
  }

  /** 离场回调：归还封存的牌、扣除临时护甲、清除持续标记 */
  onLeave(card: CardId, dest: 'grave' | 'banished' | 'hand' = 'grave'): void {
    const c = this.cards[card];
    // 【屯田】"此状态消失时，抽取「计数+1」张牌"（计数在回合结束累积）
    if (this.name(card) === '屯田') {
      const n = c.counter + 1;
      this.say(`【屯田】状态消失（计数 ${c.counter}），抽 ${n} 张牌`);
      this.draw(c.controller, n);
    }
    /*
     * 【不动明王】"在此状态消失时执行一次总额计算"。
     * toGrave/onLeave 是同步的，伤害结算要 await —— 只登记账目，
     * 由 Engine.flushPoints() 兑现（与烬彩鎏金同一节拍）。
     * 结完账把计数清零：同一实例可能被捡回来重新装备，不能带旧账。
     */
    if (this.name(card) === '不动明王' && c.counter > 0) {
      this.say(`【不动明王】状态消失，登记一次性结算 ${c.counter} 点伤害`);
      this.pendingLumpDamage.push({ victim: c.controller, amount: c.counter, source: card });
      c.counter = 0;
    }
    /*
     * 【镜花水月】离场：把双方生命调回记录值。
     * 记在卡实例上而不是全局，因为同一时刻可能有多张不同来源的快照。
     */
    if (c.snapshot) {
      const [hp0, hp1] = c.snapshot;
      c.snapshot = null;
      this.say(`【镜花水月】离场，双方生命回到记录值：P0 ${hp0} / P1 ${hp1}`);
      this.p[0].hp = Math.max(0, Math.min(this.p[0].maxHp, hp0));
      this.p[1].hp = Math.max(0, Math.min(this.p[1].maxHp, hp1));
      // 记录值可能把已经判负的一方拉回来；只有当双方都还活着时才继续
      if (this.p[0].hp > 0 && this.p[1].hp > 0 && this.gameOver != null) {
        this.gameOver = null;
        this.say('【镜花水月】生命被调回，对局继续');
      }
    }
    /*
     * 【糜毒世】离场：临时等阶削减回滚（2026-12-02 修复 —— 之前直接改
     * 永久 tiers，状态到期后减掉的 2 阶永远不回来）。
     * 回滚记削减量而不是快照：期间持有者自己升的阶不受影响。
     */
    if (c.miduCat != null && c.miduDelta) {
      const cat = c.miduCat as Category;
      // 期间持有者可能自己升过阶 —— 回滚后钳到 3（等阶上限），
      // 否则 fuzz 会抓到"等阶越界 4"
      const t = this.p[c.controller].tiers;
      t[cat] = Math.min(3, t[cat] + c.miduDelta);
      this.say(
        `【糜毒世】离场，P${c.controller} ${cat} 等阶临时削减回滚 +${c.miduDelta} → ${t[cat]}`,
      );
      c.miduCat = undefined;
      c.miduDelta = undefined;
    }
    /*
     * 【上相壶】离场：收纳牌永久除外。必须在通用“关联牌归还”之前清空 linked，
     * 避免被当成破魔封禁归还；place() 的统一离场入口还会再幂等检查一次。
     */
    this.onPotLeaveField(card);
    // 破魔封禁离场 → 被封存的牌回到相应区域（6.5.4：仍要遵守槽位）
    if (c.linked.length) {
      const restore = [...c.linked];
      const sources = c.linkedFrom ?? {};
      c.linked = [];
      c.linkedFrom = {};
      for (const l of restore) {
        if (this.cards[l].zone !== 'banished' || this.cards[l].permanentlyBanished) continue;
        const source = sources[l];
        const rc = this.cards[l];
        // 设计师 2026-12-14：重置主要指持续时间。原持续 3 回合、
        // 被封印时只剩 1 回合，归还后刷新为完整 3 回合；
        // 永久攻击/等阶成长、计数及其他实例状态保留。
        if (this.def(l).type === '状态') {
          const full = source?.fullDur ?? rc.fullDur ?? this.def(l).dur ?? 0;
          rc.dur = full;
          rc.fullDur = full;
        }
        // R-23 + 卡面“相应的位置”：从手牌除外的回手牌，从场上除外的才回场。
        const backToHand = source?.zone === 'hand' || (source == null && this.def(l).type === '法术');
        if (backToHand) {
          this.place(l, 'hand', source?.owner ?? rc.owner);
        } else {
          this.placeToField(l, source?.owner ?? rc.owner);
        }
      }
    }
    // 天佑离场 → 收回临时护甲
    if (c.grantArmor !== 0) {
      const ps = this.p[c.controller];
      ps.armor = Math.max(0, ps.armor - c.grantArmor);
      c.grantArmor = 0;
    }
    /*
     * 装备的「离场触发」（不是时点响应：它已经在墓地里，不可能再被"问"）。
     * 与屯田同一个位置、同一个道理 —— 离场那一刻顺手结算，不写时点。
     */
    if (dest === 'grave') {
      // 卡模块声明的离场触发（原「伤心奇花」卡名分支；新卡在 cards/pilot/ 里声明）
      runLeaveHooks({ st: this, card, owner: c.owner, from: c.zone, to: dest, byUse: c.byUse });
      // 【朽木】"这张牌不是从牌堆送去墓地的场合，抽一张牌"
      if (this.name(card) === '朽木' && c.zone !== 'deck') {
        this.say('【朽木】不是从牌堆送去墓地，抽 1 张牌');
        this.draw(c.owner, 1);
      }
      /*
       * 【魔气腾腾】"这张牌不是通过使用送去墓地的场合，破坏场上一张牌"。
       * 破坏哪张是玩家的决策，不能替他挑最后一张（2026-12-02 修复）。
       * onLeave 是同步的问不了 —— 记账进 pendingDestroyPick，
       * 连锁/时点结算的边界（Engine.flushPoints）里问魔气腾腾主。
       */
      if (this.name(card) === '魔气腾腾' && !c.byUse) {
        this.pendingDestroyPick.push({ owner: c.owner });
      }
      // 【烬彩鎏金】"不是通过使用送去墓地的场合，对对方造成对方手牌数×2 的伤害"
      if (this.name(card) === '烬彩鎏金' && !c.byUse) {
        this.say('【烬彩鎏金】不是通过使用送去墓地，排队结算伤害');
        this.pendingNonUseBurn.push(c.owner);
      }
    }
    // 标记用掉即清：同一张牌可能被捡回手牌再用，不能把上一轮的结论带给下一轮
    c.byUse = false;
  }

  /**
   * 装备/状态上场，强制槽位规则（6.5.2 / 6.5.4）。
   * 所有"进入场上"的路径都必须走这里 —— 否则会出现两把武器同时在场。
   */
  placeToField(card: CardId, p: PlayerId): void {
    if (card === undefined || card === null) return;
    const maxBefore: [number, number] = [this.effectiveEnergyMax(0), this.effectiveEnergyMax(1)];
    // 【猴子捞月】“使用时持续回合 +1”：任何真正进场路径只消费一次。
    const inst = this.cards[card];
    const fromZone = inst.zone;
    const durBonus = inst.durBonusOnUse ?? 0;
    if (durBonus > 0) {
      inst.dur += durBonus;
      inst.durBonusOnUse = 0;
    }
    if (this.def(card).type === '状态') inst.fullDur = inst.dur;
    const sub = this.def(card).sub;
    // 槽位替换不是"破坏"（不紫衣不管它）—— force = true 绕过保护
    if (sub === '武器') {
      const old = this.weaponOf(p);
      if (old != null && old !== card) {
        this.say(`武器槽已被占用，【${this.name(old)}】被替换破坏`);
        this.toGrave(old, false, true);
      }
    } else if (sub === '宝具') {
      const ts = this.treasuresOf(p).filter((c) => c !== card);
      // 槽位修正按场上扫描算：督山点灵令 +1、愚赶山 −1（离场即失效，不用写反向操作）
      const extraSlots =
        (this.fieldHas(p, '督山点灵令') ? 1 : 0) -
        (this.fieldHas(p, '愚赶山') ? 1 : 0);
      // 【无限武装】"可以无视装备上限装备任意数量装备" —— 宝具不再触发替换
      const wuxian = this.fieldHas(p, '无限武装');
      /*
       * `ts.length > 0` 不能省：有的卡会把宝具槽**降到 0 或更低**
       * （见 effects.ts 的槽位兑换），那时 `0 >= 0` 成立但场上没有宝具可替换，
       * `ts[0]` 是 undefined → `name(undefined)` 直接崩（fuzz 局 7 抓到）。
       */
      if (!wuxian && ts.length > 0 && ts.length >= this.p[p].treasureSlots + extraSlots) {
        this.say(`宝具槽已满，【${this.name(ts[0])}】被替换破坏`);
        this.toGrave(ts[0], false, true);
      }
    }
    // 共鸣：「装备上场」这个事件（【精心保养】听它）
    if (sub === '武器' || sub === '宝具') {
      // 记装备回合：【干将】【莫邪】"装备此卡的回合获得迅捷"要读它
      this.cards[card].equipTurn = this.turn;
      this.fire('equip', { actor: p, detail: { card } });
    }
    this.place(card, 'field', p);
    /*
     * 【慈悲渡魂灵刃】"装备的回合获得免疫"。
     * 记回合数（`immuneTurn`），跨回合自然过期 —— 与余烬那半句同一个字段。
     */
    if (this.name(card) === '慈悲渡魂灵刃') {
      this.p[p].immuneTurn = this.turn;
      this.say(`【慈悲渡魂灵刃】装备的回合获得免疫（回合 ${this.turn}）`);
    }

    // 【妙道化生石】圆满（2026-12-02 补齐）："装备的场合恢复所有生命"
    if (this.name(card) === '妙道化生石') {
      const ps = this.p[p];
      const b = ps.tierBoost;
      if (ps.tiers.spell + b >= 3 && ps.tiers.equip + b >= 3 && ps.tiers.status + b >= 3) {
        ps.hp = ps.maxHp;
        this.say(`【妙道化生石·圆满】装备的场合恢复所有生命 → ${ps.hp} HP`);
      }
    }

    // 【九莲宝灯】圆满（2026-12-02 补齐）："恢复不同数字之和的生命"
    // （dieSeen = 本局掷出过的不同点数，回合内累积在 rollFortune）
    if (this.name(card) === '九莲宝灯') {
      const owner = this.cards[card].owner;
      const ps = this.p[owner];
      const b = ps.tierBoost;
      const full =
        ps.tiers.spell + b >= 3 && ps.tiers.equip + b >= 3 && ps.tiers.status + b >= 3;
      if (full) {
        const sum = this.dieSeen[owner].reduce((a: number, x: number) => a + x, 0);
        if (sum > 0) {
          ps.hp = Math.min(ps.maxHp, ps.hp + sum);
          this.say(`【九莲宝灯·圆满】不同数字之和 ${sum} → 恢复至 ${ps.hp} HP`);
        }
      }
    }

    // 【守成墨印】圆满（2026-12-02 补齐）："此卡装备的场合可以从墓地将一张
    // 攻击力最低的武器加入手牌"（"最低"是确定性的，不用问）
    if (this.name(card) === '守成墨印') {
      const ps = this.p[this.cards[card].owner];
      const b = ps.tierBoost;
      const full =
        ps.tiers.spell + b >= 3 && ps.tiers.equip + b >= 3 && ps.tiers.status + b >= 3;
      if (full) {
        const weps = ps.grave.filter(
          (c) => this.category(c) === 'equip' && this.sub(c) === '武器',
        );
        if (weps.length > 0) {
          const lowest = weps.reduce((a, c) =>
            (this.cards[c].atk ?? 0) < (this.cards[a].atk ?? 0) ? c : a,
          );
          this.place(lowest, 'hand', this.cards[lowest].owner);
          this.say(`【守成墨印·圆满】墓地里攻击力最低的【${this.name(lowest)}】加入手牌`);
        }
      }
    }

    // 卡模块的"上场时"钩子（卡面「装备时…」；原 placeToField 的卡名分支）。
    // 场上→场上的调换（【调杼柚】/【转珠舸】）不算"上场"，不重复触发。
    if (fromZone !== 'field') runEnterFieldHooks({ st: this, card, owner: p, from: fromZone });

    /*
     * 有效灵能上限被这张牌压低时（【冰蟾毒息】入场），从当前灵能里扣掉
     * 被削掉的那一级容量。只在上限**变低**时扣，上限回升（状态离场）不回填。
     *
     * 不直接把灵能钳到新上限：「获得」可以攒出超额灵能（4/2 合法），
     * 那部分不在上限之内，削上限不该把它一起清零 —— 只扣"原本在上限里的
     * 那一级"。无关卡牌进场（上限没变）一律不动。
     */
    for (const q of [0, 1] as PlayerId[]) {
      const now = this.effectiveEnergyMax(q);
      const was = maxBefore[q];
      if (now >= was) continue;
      const excess = Math.max(0, this.p[q].energy - was);
      this.p[q].energy = Math.min(this.p[q].energy, now + excess);
    }
  }

  /** 找玩家场上的武器（每个玩家 1 把） */
  weaponOf(p: PlayerId): CardId | null {
    for (const id of this.p[p].field) {
      if (this.sub(id) === '武器') return id;
    }
    return null;
  }

  /** 场上所有宝具 */
  treasuresOf(p: PlayerId): CardId[] {
    return this.p[p].field.filter((id) => this.sub(id) === '宝具');
  }

  /** 场上所有状态牌 */
  statusesOf(p: PlayerId): CardId[] {
    return this.p[p].field.filter((id) => this.category(id) === 'status');
  }

  // ---------------------------------------------------------------- 抽牌

  draw(p: PlayerId, n: number): void {
    // 【鹤挂衣】"没有手牌时抽牌额外抽 1"
    if (n > 0 && this.p[p].hand.length === 0 && this.fieldHas(p, '鹤挂衣')) {
      n += 1;
      this.say('【鹤挂衣】没有手牌，抽牌 +1');
    }
    const drawn: CardId[] = [];
    for (let i = 0; i < n; i++) {
      if (this.p[p].deck.length === 0) {
        // 11.3：牌堆空 → 由对手抽
        const opp = other(p);
        if (this.p[opp].deck.length === 0) {
          this.say(`P${p} 牌堆已空，判负`);
          this.gameOver = opp;
          return;
        }
        const c = this.p[opp].deck.shift()!;
        this.p[opp].stats.draws += 1;
        this.place(c, 'hand', opp);
        this.say(`P${p} 牌堆空，改由 P${opp} 抽 1`);
        continue;
      }
      const c = this.p[p].deck.shift()!;
      this.p[p].stats.draws += 1;
      this.place(c, 'hand', p);
      drawn.push(c);
    }
    // 【魔种】被抽到时亮出（卡面"必须亮出这张牌"）
    for (const c of drawn) {
      if (this.name(c) === '魔种') this.say(`【魔种】P${p} 抽到，亮出这张牌`);
      // 【罗刹念】"抽到时释放"—— 问人走 flushPoints
      if (this.name(c) === '罗刹念') this.pendingLuocha.push(c);
    }
    // 共鸣：抽牌是"获得牌"最主要的来源（【笼鸟勿飞】看的就是这个数）
    this.fire('gain', { actor: p, detail: { n, cards: drawn } });
    // 【好风借力】"直到回合结束，对方主要阶段每次抽牌，自己抽 1 张牌"
    // （递归安全：跟抽的是拥有者自己，而效果只挂在"对方的抽牌"上）
    if (
      n > 0 &&
      this.p[other(p)].drawEchoTurn === this.turn &&
      this.active === p &&
      this.phase === 'play'
    ) {
      this.say(`【好风借力】P${p} 主要阶段抽牌，P${other(p)} 跟抽 1 张`);
      this.draw(other(p), 1);
    }
  }

  // ---------------------------------------------------------------- 日志

  say(msg: string): void {
    this.log.push(msg);
  }
}
