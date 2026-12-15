/**
 * 发动前置条件（Requirement）。
 *
 * 有些卡的整段效果都建立在"指定某个对象"上 —— 找不到对象时，
 * 这张卡**根本不该能打出**，而不是打出去然后提示"效果不成立"。
 *
 * 例：【净化】=「破坏场上指定一张状态牌，恢复4点生命」。
 *     场上没有状态牌 → 打出来只会浪费 1 点灵能，什么都不会发生。
 *
 * 这跟 timing.ts 是两回事：
 *  - timing    ：什么时候能发动（对手出法术时 / 自己受伤时）
 *  - requirement：发动时有没有合法对象
 *
 * 判定顺序：① 时机 → ② 速度 → ③ 费用 → ④ 目标存在性
 * 之所以把目标放最后，是因为它最贵（要遍历区域），而且前三关能过滤掉大部分情况。
 *
 * ⚠ 注意"部分可选"的情况：
 *   【惊风刃】=「破坏对方一张手牌，造成 5 伤害」。
 *   对手没手牌时，破坏那半段落空，但伤害照样打 —— 这种**不设前置条件**。
 *   只有"没有对象 = 整张卡白打"的才设。
 */

import { MODULE_REQUIREMENTS } from './cards';
import { GameState } from './state';
import { CardId, PlayerId } from './types';

export interface ReqResult {
  ok: boolean;
  why: string;
}

/**
 * 前置条件函数。
 *
 * 第三个参数是**正在打出的这张牌本身** —— 必须传进来，因为有些条件的
 * 判定范围是"手牌里的其他牌"。最典型的坑：【卸甲强袭】禁制要求弃一张
 * 非状态牌，而它自己就是法术（非状态）；如果不排除自己，它会自己满足
 * 自己的禁制，永远打得出。这个 bug 是单测抓出来的。
 */
/**
 * 前置条件的判定上下文。
 *
 * 绝大多数卡用不到 —— 但【万宝符】这类"按场合变成另一张卡"的牌必须知道
 * 自己**这次要变成谁**，否则会拿 A 形态的对象要求去卡 B 形态：
 *   主动打出 → 只能当【净化】→ 需要场上有状态牌
 *   响应攻击 → 变成【卸力】→ 不需要任何对象
 * 不传上下文（主动出牌路径）时按最严格的形态判定。
 */
export interface ReqCtx {
  /** 这张牌本次实际会当作哪张卡结算（万宝符专用） */
  mode?: string;
}

export type Requirement = (st: GameState, p: PlayerId, card: CardId, ctx?: ReqCtx) => ReqResult;

const OK: ReqResult = { ok: true, why: '' };
const no = (why: string): ReqResult => ({ ok: false, why });

// ---------------------------------------------------------------- 查询工具

/** 场上（双方）的状态牌 */
const statusOnField = (st: GameState): CardId[] =>
  [...st.p[0].field, ...st.p[1].field].filter((c) => st.category(c) === 'status');

/** 某方场上的装备牌（武器 + 宝具） */
const equipOnField = (st: GameState, p: PlayerId): CardId[] =>
  st.p[p].field.filter((c) => {
    const s = st.sub(c);
    return s === '武器' || s === '宝具';
  });

// ---------------------------------------------------------------- 条件表

/**
 * 卡名 → 前置条件。表里没有的卡默认无前置要求。
 * 新增卡时如果卡面写着"指定/选择...一张"，一定要在这里登记。
 */
/** 【适配器】旧前置条件表 —— 未迁移的卡继续住在这里 */
export const LEGACY_REQUIREMENTS: Record<string, Requirement> = {
  // ---- 法术 ----

  /** 【无限武装】「禁制：套牌内有 6 种不同的装备」 */
  无限武装: (st, p) => {
    const equips = new Set(
      st.p[p].deck.filter((c) => st.category(c) === 'equip').map((c) => st.name(c)),
    );
    return equips.size >= 6
      ? OK
      : no(`套牌内只有 ${equips.size} 种装备（需 6 种不同装备）`);
  },

  /** 「破坏场上指定一张状态牌，恢复4点生命」 */
  净化: (st) =>
    statusOnField(st).length > 0 ? OK : no('场上没有状态牌可指定'),

  /** 「破坏对方指定一张装备牌，抽一张牌」 */
  造器鬼斧: (st, p) =>
    equipOnField(st, p === 0 ? 1 : 0).length > 0 ? OK : no('对方场上没有装备牌可破坏'),

  /** 「指定自己墓地最多三张牌加入牌组，洗牌并抽一」 */
  流风回雪: (st, p) => (st.p[p].grave.length > 0 ? OK : no('自己墓地没有牌')),

  /** 星尘祈愿已迁至 cards/pilot/xingchenqiyuan.ts（requirement） */

  /** 「选择对手两张手牌和自己一张手牌进行交换」 */
  偷梁换柱: (st, p) => {
    const opp = p === 0 ? 1 : 0;
    if (st.p[opp].hand.length === 0) return no('对手没有手牌');
    if (st.p[p].hand.length === 0) return no('自己没有手牌可交换');
    return OK;
  },

  /** 「重复上次打出的法术牌」 */
  反复: (st) => (st.lastSpellName ? OK : no('此前没有结算过法术牌')),

  /** 「压轴。可以将此牌当作【神风】【净化】或【卸力】使用」
   *  主动打出时只能当【净化】→ 需要场上有状态牌；
   *  作为响应时变成【神风】/【卸力】→ 对象要求由时机层负责，这里放行。 */
  万宝符: (st, _p, _card, ctx) => {
    if (ctx?.mode === '神风' || ctx?.mode === '卸力') return OK;
    return statusOnField(st).length > 0 ? OK : no('主动打出只能当【净化】用，但场上没有状态牌');
  },

  /** 「压轴。破坏场上一张状态牌，造成 4×阶数 的伤害」 */
  风卷残云: (st) =>
    statusOnField(st).length > 0 ? OK : no('场上没有状态牌可破坏'),

  /**
   * 「压轴。禁制：对方场上的牌不少于 3 张才能发动」
   * 禁制写在卡面上，等价于前置条件 —— 不满足就打不出来。
   */
  同花顺: (st, p) => {
    const opp = p === 0 ? 1 : 0;
    const n = st.p[opp].field.length;
    return n >= 3 ? OK : no(`禁制：对方场上只有 ${n} 张牌（需 ≥ 3）`);
  },

  /**
   * 「禁制：弃置一张非状态牌」
   * 注意这是**代价**不是对象，但效果上一样是"没有就打不出来"，
   * 所以归到这一层，不另开一个"禁制"概念。
   */
  卸甲强袭: (st, p, card) =>
    st.p[p].hand.some((c) => c !== card && st.category(c) !== 'status')
      ? OK
      : no('禁制：手牌里没有非状态牌可弃置'),

  /** 「将自己装备区的任意数量牌返回牌组」 */
  燕筑垒: (st, p) =>
    equipOnField(st, p).length > 0 ? OK : no('自己装备区没有牌可返回'),

  /**
   * 「破坏双方场上各一张状态牌」
   * 部分可选（一方没有就跳过那一边），只有**双方都没有**才算整张白打。
   */
  潇湘水云: (st) =>
    statusOnField(st).length > 0 ? OK : no('双方场上都没有状态牌'),

  /* ---------------------------------------------------------------- 速攻/反制
   * 这一组是"时点询问"的合法对象闸门：没有对象就不该把牌递到玩家面前
   * （R-72）。判据只有一个 —— **没有对象时整张卡会不会白打**。
   */

  /** 「延长/减少指定状态牌 2 回合」 */
  '刻刻！': (st) => (statusOnField(st).length > 0 ? OK : no('场上没有状态牌可指定')),

  /** 「将此牌当作对方装备的复制品装备到自己场上」 */
  巧夺天工: (st, p) =>
    equipOnField(st, p === 0 ? 1 : 0).length > 0 ? OK : no('对方场上没有装备牌可复制'),

  /** 「对对方造成对方场上状态数量×5的伤害」—— 对方没有状态就是 0 伤害，整张白打 */
  天人五衰: (st, p) =>
    st.p[p === 0 ? 1 : 0].field.some((c) => st.category(c) === 'status')
      ? OK
      : no('对方场上没有状态牌，伤害为 0'),

  /** 「选定自己和对手各一张牌除外」 */
  袖里乾坤: (st, p) => {
    const opp = p === 0 ? 1 : 0;
    if (st.p[p].hand.length + st.p[p].field.length === 0) return no('自己没有可除外的牌');
    if (st.p[opp].hand.length + st.p[opp].field.length === 0) return no('对手没有可除外的牌');
    return OK;
  },

  /** 「将双方墓地合计 3 张牌返回手牌」 */
  电表倒转: (st) =>
    st.p[0].grave.length + st.p[1].grave.length > 0 ? OK : no('双方墓地都是空的'),

  /** 「禁制：自己墓地数量 > 5」 */
  变废为宝: (st, p) =>
    st.p[p].grave.length > 5 ? OK : no(`禁制：自己墓地只有 ${st.p[p].grave.length} 张（需 >5）`),

  /** 「禁制：自己手牌 > 4」 */
  七星连珠: (st, p) =>
    st.p[p].hand.length > 4 ? OK : no(`禁制：自己手牌只有 ${st.p[p].hand.length} 张（需 >4）`),

  /**
   * 「这张牌的效果与对手上回合最后一张法术牌一致」
   * 找不到那张牌 → 整张白打（一个效果都没有）。
   *
   * "上回合"按**对手的上一个回合**算：
   *   现在是我的回合 N   → 对手上回合 = N-1
   *   现在是对手的回合 N → 对手上回合 = N-2
   * 所以需要 `lastSpellBy` 带上回合数，光有卡名回答不了这个问题。
   */
  '藏影诡谲·浮云身': (st, p) => {
    const opp = p === 0 ? 1 : 0;
    const rec = st.lastSpellBy[opp];
    if (rec == null) return no('对手还没有打出过法术牌');
    const prev = st.active === opp ? st.turn - 2 : st.turn - 1;
    return rec.turn === prev
      ? OK
      : no(`对手上回合（第 ${prev} 回合）没有打出法术牌`);
  },

  /** 「禁制：本局对战触发禁制效果 > 3 才能发动」 */
  百无禁忌: (st) =>
    st.forbiddenTriggered > 3
      ? OK
      : no(`禁制：本局只触发了 ${st.forbiddenTriggered} 次禁制（需 >3）`),

  /** 「禁制：对方手牌大于两张」 */
  妙手空空: (st, p) => {
    const opp = p === 0 ? 1 : 0;
    return st.p[opp].hand.length > 2
      ? OK
      : no(`禁制：对方手牌只有 ${st.p[opp].hand.length} 张（需 >2）`);
  },

  /** 「禁制：弃置两张手牌才能发动」——手牌里含此牌，打出后要剩 2 张 */
  乾坤逆转: (st, p) =>
    st.p[p].hand.length >= 3 ? OK : no(`禁制：手牌 ${st.p[p].hand.length} 张，弃两张后不足`),

  /** 「禁制：支付 10 点生命」——生命必须 >10，且双方墓地要有牌 */
  盗墓者: (st, p) => {
    if (st.p[p].hp <= 10) return no(`禁制：生命 ${st.p[p].hp} 不足以支付 10 点`);
    const gy = st.p[0].grave.length + st.p[1].grave.length;
    return gy > 0 ? OK : no('双方墓地都没有牌');
  },

  /** 「禁制：弃置一张手牌才能发动」——手牌含此牌 */
  请诣太素·授玄珠: (st, p) =>
    st.p[p].hand.length >= 2 ? OK : no('禁制：没有手牌可弃置'),

  /** 「禁制：自己墓地中法术/装备/状态牌各三张以上」 */
  斩却三尸·仙无漏: (st, p) => {
    const gy = st.p[p].grave;
    const cnt = (cat: string) => gy.filter((c) => st.category(c) === cat).length;
    const [s, e, t] = [cnt('spell'), cnt('equip'), cnt('status')];
    return s >= 3 && e >= 3 && t >= 3
      ? OK
      : no(`禁制：墓地法术 ${s}/装备 ${e}/状态 ${t}（各需 ≥3）`);
  },

  /** 对方要有手牌可展示 */
  靖平敕: (st, p) => {
    const opp = p === 0 ? 1 : 0;
    return st.p[opp].hand.length > 0 ? OK : no('对方没有手牌可展示');
  },

  /**
   * 「禁制：生命低于对方的场合才能发动」
   * 生命差 ≤ 0 时伤害为 0，整张白打 → 归到前置条件。
   */
  折光逆剑: (st, p) => {
    const opp = p === 0 ? 1 : 0;
    return st.p[p].hp < st.p[opp].hp
      ? OK
      : no(`禁制：自己生命 ${st.p[p].hp} 不低于对方 ${st.p[opp].hp}`);
  },

  /** 「禁制：本局对战触发运势判定的点数 ≥4 的次数大于四次」 */
  福满乾坤: (st) =>
    st.fortuneHighCount > 4 ? OK : no(`禁制：点数 ≥4 的运势判定只有 ${st.fortuneHighCount} 次（需 >4）`),

  /** 「禁制：本局对战触发运势判定的点数 <4 的次数 >5」 */
  '代行世变·大灾星': (st) =>
    st.fortuneLowCount > 5 ? OK : no(`禁制：点数 <4 的运势判定只有 ${st.fortuneLowCount} 次（需 >5）`),

  // ---- 状态 ----

  /** 「选定对手2张牌除外」 */
  破魔封禁: (st, p) => {
    const opp = p === 0 ? 1 : 0;
    const n = st.p[opp].hand.length + st.p[opp].field.length;
    return n > 0 ? OK : no('对手没有可指定的牌（手牌与场上都是空的）');
  },
};

/** 前置条件总表 = 旧表 + 卡模块（模块优先） */
export const REQUIREMENTS: Record<string, Requirement> = {
  ...LEGACY_REQUIREMENTS,
  ...MODULE_REQUIREMENTS,
};

/** 查这张卡的前置条件（没有登记 = 无要求） */
export function checkRequirement(
  st: GameState,
  p: PlayerId,
  card: CardId,
  ctx?: ReqCtx,
): ReqResult {
  const req = REQUIREMENTS[st.name(card)];
  return req ? req(st, p, card, ctx) : OK;
}

/** 有登记前置条件的卡（用于文档与自检） */
export const REQUIRED_CARDS = new Set(Object.keys(REQUIREMENTS));
