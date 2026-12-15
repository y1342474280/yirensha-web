/**
 * 卡牌效果。
 *
 * 每个效果是 (state, io, link) => Promise<void> 的纯函数。
 * 效果**不直接操作链**，只操作状态 —— 链的推进由 rules.resolveChain 负责。
 * 这是《规则判定表》§0 第三条铁律的落地方式。
 *
 * 未实现的卡会在 EFFECTS 里落到 fallback，并明确打出警告 —— 不静默假装成功。
 */

import { dealDamage, grantArmor, healPlayer } from './combat';
import { DAMAGE_CARDS } from './damageCards';
import { EMBER_CARDS } from './ember';
import { hasField } from './fields';
import { ferry, rollFortune, scry, xiaYuKeDiscard } from './fortune';
import { EngineIO, HIDDEN_HAND_LABEL, hiddenHandLabels } from './io';
import { costOf } from './rules';
import { GameState } from './state';
import { PointCtx, TimingPoint } from './timing';
import { CardId, Category, ChainLink, PlayerId, Target, ceilInt, other, tierLabel, upgradeTier } from './types';

export interface EffArgs {
  st: GameState;
  io: EngineIO;
  link: ChainLink;
}

/** 主效果与共鸣“除外此卡视作发动”共用同一结算，避免两份规则漂移。 */
export async function resolveJingpingchi(
  st: GameState,
  io: EngineIO,
  p: PlayerId,
  source: CardId | null,
): Promise<void> {
  const opp = other(p);
  if (st.p[opp].hand.length === 0) {
    st.say('【靖平敕】对方没有手牌可展示');
    return;
  }
  const revealed = st.p[opp].hand[st.rng.range(st.p[opp].hand.length)];
  const tier = st.effectiveTier(revealed);
  const cat = st.category(revealed);
  st.say(`【靖平敕】对方展示了【${st.name(revealed)}】（${tier} 阶）`);
  const pool = st.p[p].hand.filter((c) => st.category(c) === cat && st.effectiveTier(c) === tier);
  if (pool.length === 0) {
    st.say('【靖平敕】没有阶数与类型都相同的手牌可舍弃');
    return;
  }
  const picked = await io.askPick(p, {
    title: '【靖平敕】舍弃一张阶数与类型都相同的牌',
    cards: pool,
    labels: pool.map((c) => st.name(c)),
    min: 1,
    max: 1,
    optional: false,
  });
  const d = picked[0] ?? pool[0];
  st.toGrave(d);
  const dmg = 5 + tier * 2;
  st.say(`【靖平敕】舍弃【${st.name(d)}】→ ${dmg} 点伤害`);
  const target = await resolveDamageTarget(st, io, p, null, '【靖平敕】选择伤害目标', dmg);
  await dealDamage(st, io, p, target, dmg, {
    kind: 'spell',
    source,
  });
}

export type EffectFn = (a: EffArgs) => Promise<void>;

// ---------------------------------------------------------------- 目标选择

/**
 * 法术/状态伤害可选的目标 = 对方英雄 + 对方的**宝具**。
 *
 * ⚠ 武器不在其中（R-56，2026-10-19 用户修订）：
 *   武器的耐久只能通过「被攻击」消耗 1 点来降低，不能成为法术的对象。
 *   所以法术目标与攻击目标**不是同一个集合** —— 攻击可以打武器，法术不行。
 */
export function damageTargets(st: GameState, caster: PlayerId): { targets: Target[]; labels: string[] } {
  const opp = other(caster);
  const targets: Target[] = [{ kind: 'hero', player: opp }];
  const labels = [`P${opp} 英雄 (${st.p[opp].hp}HP)`];
  for (const id of st.p[opp].field) {
    if (st.sub(id) !== '宝具') continue;
    // 帷幕（2026-12-02 补齐词条）：无法成为对方法术牌目标 ——
    // 这里列出的本来就是对方的宝具、施法者是对方视角，命中即过滤
    if (st.hasKw(id, '帷幕')) continue;
    targets.push({ kind: 'equip', card: id });
    labels.push(`【${st.name(id)}】宝具 耐久 ${Math.max(0, st.cards[id].dur)}`);
  }
  return { targets, labels };
}

export async function askDamageTarget(
  st: GameState,
  io: EngineIO,
  caster: PlayerId,
  title: string,
  damage?: number,
): Promise<Target> {
  const { targets, labels } = damageTargets(st, caster);
  const picked = await io.askTarget(caster, { title, targets, labels, optional: false, damage });
  return picked != null && targets.some((t) => sameDamageTarget(t, picked)) ? picked : targets[0];
}

function sameDamageTarget(a: Target, b: Target): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'hero' && b.kind === 'hero') return a.player === b.player;
  return a.kind === 'equip' && b.kind === 'equip' && a.card === b.card;
}

/** 目标可能在连锁响应中离场；失效后必须重新选择，不能结算到墓地实例上。 */
export async function resolveDamageTarget(
  st: GameState,
  io: EngineIO,
  caster: PlayerId,
  target: Target | null | undefined,
  title: string,
  damage?: number,
): Promise<Target> {
  const { targets } = damageTargets(st, caster);
  if (target != null && targets.some((t) => sameDamageTarget(t, target))) return target;
  return askDamageTarget(st, io, caster, title, damage);
}

function copiedEffectLink(source: ChainLink, name: string): ChainLink {
  // 伤害牌重选目标；响应牌继承源连锁宣告时选定的反驳对象。
  // payload 不整体复制，避免把万宝符形态、疾风三刀快照等串到另一张牌。
  const responseNames = new Set([
    '神风', '无效无效', '卸力', '奇异飓风', '武装解除', '秘血汞', '料敌先机', '迟徘徊',
  ]);
  return {
    ...source,
    name,
    target: null,
    negateTarget: responseNames.has(name) ? source.negateTarget : null,
    payload: {
      jushen: source.payload.jushen === true,
      chainDepth: source.payload.chainDepth ?? 1,
      copiedFrom: source.name,
    },
  };
}

async function linkedDamageTarget(st: GameState, io: EngineIO, link: ChainLink, damage?: number): Promise<Target> {
  const target = await resolveDamageTarget(st, io, link.caster, link.target, `【${link.name}】选择伤害目标`, damage);
  // 多段伤害共用目标；若下一段前目标离场，下一次调用会重新询问并覆盖。
  link.target = target;
  return target;
}

/** 找连锁里某个 id 的项 */
function findLink(st: GameState, id: number | null): ChainLink | undefined {
  if (id == null) return undefined;
  return st.chain.find((l) => l.id === id);
}

// ---------------------------------------------------------------- 效果表

export const EFFECTS: Record<string, EffectFn> = {
  // ---- 一阶 ----

  /** 对对方造成 6 伤害 */
  async 星陨({ st, io, link }) {
    // 【共鸣·星尘祈愿】伤害永久 +4 记在这张星陨实例的 counter 上
    const boost = link.card != null ? st.cards[link.card].counter : 0;
    const damage = 6 + boost;
    const t = await linkedDamageTarget(st, io, link, damage);
    await dealDamage(st, io, link.caster, t, damage, { kind: 'spell', source: link.card });
  },

  /** 压轴。破坏场上指定一张状态牌，恢复 4 生命 */
  async 净化({ st, io, link }) {
    const pool: CardId[] = [...st.p[0].field, ...st.p[1].field].filter(
      (c) => st.category(c) === 'status',
    );
    if (pool.length === 0) {
      st.say('【净化】场上没有状态牌，效果不成立');
      return;
    }
    const picked = await io.askPick(link.caster, {
      title: '【净化】选择要破坏的状态牌',
      cards: pool,
      labels: pool.map((c) => `P${st.cards[c].zoneOwner}【${st.name(c)}】`),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    st.say(`【净化】破坏了【${st.name(c)}】`);
    st.toGrave(c);
    healPlayer(st, link.caster, 4);
  },

  /** 压轴。当自己受到攻击伤害时才能发动，免疫该次伤害；对方装备区有牌则抽 1 */
  async 卸力({ st, io, link }) {
    const target = findLink(st, link.negateTarget);
    if (!target) {
      st.say('【卸力】没有可无效的攻击，效果不成立');
      return;
    }
    if (!st.negateLink(target)) {
      st.say('【卸力】对方效果无法被无效，免疫落空');
      return;
    }
    st.say(`【卸力】免疫了【${target.name}】的伤害`);
    if (st.p[other(link.caster)].field.some((c) => st.category(c) === 'equip')) {
      st.draw(link.caster, 1);
    }
  },

  /** 压轴。对方发动无效牌/破坏牌的效果时才能发动，无效它并抽 1 */
  async 无效无效({ st, link }) {
    const target = findLink(st, link.negateTarget);
    if (!target) {
      st.say('【无效无效】没有可无效的目标，效果不成立');
      return;
    }
    if (!st.negateLink(target)) return;
    st.say(`【无效无效】无效了【${target.name}】`);
    st.draw(link.caster, 1);
  },

  /** 回响。抽 2，将一张手牌置于牌顶。聚神：可以不置于牌顶 */
  async 长考({ st, io, link }) {
    st.draw(link.caster, 2);
    if (link.payload.jushen) {
      st.say('【长考】聚神：不放手牌回牌顶');
      return;
    }
    const hand = st.p[link.caster].hand;
    if (hand.length === 0) return;
    const picked = await io.askPick(link.caster, {
      title: '【长考】选择一张手牌置于牌堆顶',
      cards: [...hand],
      labels: hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? hand[0];
    st.place(c, 'deck', link.caster, { top: true });
    st.say(`【长考】将【${st.name(c)}】置于牌堆顶`);
  },

  /** 攻击造成伤害时附带 50% 回血（被动，见 rules.attack） */
  async 饮血剑() {},

  /** 直到此状态消失，获得 12 临时护甲 */
  async 天佑({ st, link }) {
    grantArmor(st, link.caster, 12);
    if (link.card != null) st.cards[link.card].grantArmor = 12;
  },

  // ---- 二阶 ----

  /** 瞬发。对方使用法术牌才能发动，使该效果无效并破坏牌 */
  async 神风({ st, link }) {
    const target = findLink(st, link.negateTarget);
    if (!target) {
      st.say('【神风】没有可无效的法术，效果不成立');
      return;
    }
    if (!st.negateLink(target)) {
      st.say('【神风】对方效果无法被无效，落空');
      return;
    }
    st.say(`【神风】无效了【${target.name}】`);
    // 并破坏那张牌
    if (target.card != null && st.cards[target.card].zone === 'chain') {
      st.toGrave(target.card);
      st.say(`【${target.name}】被破坏`);
    }
  },

  /** 将一张【星陨】从牌堆/墓地加入手牌（多张时由玩家选 —— 卡面说"一张"） */
  async 星尘祈愿({ st, io, link }) {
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
    st.say(`【星尘祈愿】将【星陨】从${st.cards[c].zone === 'deck' ? '牌堆' : '墓地'}加入手牌`);
  },

  /** 瞬发。选定对手 2 张牌除外；此牌不在场上时它们回到相应位置 */
  async 破魔封禁({ st, io, link }) {
    const opp = other(link.caster);
    const pool = [...st.p[opp].field, ...st.p[opp].hand];
    if (pool.length === 0) {
      st.say('【破魔封禁】对手没有可指定的牌');
      return;
    }
    const picked = await io.askPick(link.caster, {
      title: '【破魔封禁】选择对手 2 张牌除外',
      cards: pool,
      // 混合池：场上的牌可见，手牌的保密（用户 2026-10-22）
      labels: pool.map((c) =>
        st.cards[c].zone === 'hand' ? HIDDEN_HAND_LABEL : `P${opp}【${st.name(c)}】`,
      ),
      min: Math.min(2, pool.length),
      max: Math.min(2, pool.length),
      optional: false,
    });
    const self = link.card;
    for (const c of picked) {
      const fromHand = st.cards[c].zone === 'hand'; // 必须在 place 之前取
      const from = {
        zone: fromHand ? ('hand' as const) : ('field' as const),
        owner: st.cards[c].zoneOwner,
        // 状态牌被封印时保存完整持续时间，归还时刷新，而不是保留剩余回合。
        fullDur:
          st.category(c) === 'status'
            ? Math.max(st.cards[c].fullDur ?? st.def(c).dur ?? 0, st.cards[c].dur)
            : undefined,
      };
      st.place(c, 'banished', st.cards[c].owner);
      if (self != null) {
        const seal = st.cards[self];
        seal.linked.push(c);
        seal.linkedFrom ??= {};
        seal.linkedFrom[c] = from;
      }
      st.say(fromHand ? '【破魔封禁】将对方一张手牌除外' : `【破魔封禁】将【${st.name(c)}】除外`);
    }
  },

  /** 迅捷。攻击后破坏自己状态区所有牌并恢复 4×数量（被动，见 rules.attack） */
  async 百辟刀() {},

  /** 瞬发。破坏对方指定一张装备牌，抽一张牌 */
  async 造器鬼斧({ st, io, link }) {
    const opp = other(link.caster);
    const pool = st.p[opp].field.filter((c) => {
      const s = st.sub(c);
      return s === '武器' || s === '宝具';
    });
    if (pool.length === 0) {
      st.say('【造器鬼斧】对方场上没有装备牌');
      return;
    }
    const picked = await io.askPick(link.caster, {
      title: '【造器鬼斧】选择要破坏的装备牌',
      cards: pool,
      labels: pool.map((c) => `【${st.name(c)}】耐久 ${Math.max(0, st.cards[c].dur)}`),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    st.say(`【造器鬼斧】破坏了【${st.name(c)}】`);
    st.toGrave(c);
    st.draw(link.caster, 1);
  },

  /** 指定自己墓地最多三张牌加入牌组，洗牌并抽一张牌 */
  async 流风回雪({ st, io, link }) {
    const p = link.caster;
    const grave = [...st.p[p].grave];
    if (grave.length === 0) {
      st.say('【流风回雪】自己墓地没有牌');
      return;
    }
    const max = Math.min(3, grave.length);
    const picked = await io.askPick(p, {
      title: `【流风回雪】选择最多 ${max} 张洗回牌组`,
      cards: grave,
      labels: grave.map((c) => st.name(c)),
      min: 1,
      max,
      optional: false,
    });
    for (const c of picked) st.place(c, 'deck', p);
    st.rng.shuffle(st.p[p].deck);
    st.say(`【流风回雪】${picked.length} 张牌洗回牌组`);
    st.draw(p, 1);
  },

  /** 恢复 3 点生命 */
  async 生生流转({ st, link }) {
    healPlayer(st, link.caster, 3);
  },

  /** 瞬发。无法恢复生命（被动，见 recomputeAuras） */
  async 巫毒娃娃() {},

  /** 破坏对方一张手牌，造成 5 伤害；此牌在连锁中额外 +3 */
  async 惊风刃({ st, io, link }) {
    const opp = other(link.caster);
    if (st.p[opp].hand.length > 0) {
      const hand = st.p[opp].hand;
      const picked = await io.askPick(link.caster, {
        title: '【惊风刃】破坏对手一张手牌',
        cards: [...hand],
        // 对手手牌保密（用户 2026-10-22）：盲选，看不到牌名
        labels: hiddenHandLabels(hand.length),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? hand[0];
      st.say(`【惊风刃】破坏了 P${opp} 的一张手牌`);
      st.toGrave(c);
    }
    const depth = Number(link.payload.chainDepth ?? 1);
    const dmg = depth > 1 ? 8 : 5;
    if (depth > 1) st.say('【惊风刃】在连锁中，伤害 5 → 8');
    const t = await linkedDamageTarget(st, io, link, dmg);
    await dealDamage(st, io, link.caster, t, dmg, { kind: 'spell', source: link.card });
  },

  /** 永久迅捷；攻击伤害 -50%（向上取整）；每回合可攻击两次（被动，见 rules.attack） */
  async 细风扶柳剑() {},

  /** 贯通。对对方造成 2 + 对方当前生命 30% 的伤害 */
  async 损魂烧命({ st, io, link }) {
    const opp = other(link.caster);
    const dmg = 2 + Math.floor(st.p[opp].hp * 0.3);
    st.say(`【损魂烧命】伤害 = 2 + ${st.p[opp].hp}×30% = ${dmg}`);
    const t = await linkedDamageTarget(st, io, link, dmg);
    await dealDamage(st, io, link.caster, t, dmg, {
      kind: 'spell',
      trample: true,
      source: link.card,
    });
  },

  /** 重复上次打出的法术牌 */
  async 反复({ st, io, link }) {
    const name = st.lastSpellName;
    if (!name || name === '反复') {
      st.say('【反复】此前没有可重复的法术牌');
      return;
    }
    const fn = EFFECTS[name];
    if (!fn) {
      st.say(`【反复】无法重复【${name}】（该卡效果未实现）`);
      return;
    }
    st.say(`【反复】重复【${name}】`);
    await fn({ st, io, link: copiedEffectLink(link, name) });
  },

  /** 受到的伤害降低 50%（被动，见 recomputeAuras） */
  async 安如山() {},

  /** 压轴。弃置所有手牌，免疫所有法术伤害 */
  async 空城计({ st, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    for (const c of hand) st.toGrave(c);
    st.say(`【空城计】弃置 ${hand.length} 张手牌，免疫所有法术伤害`);
  },

  /** 压轴。可当作【神风】【净化】或【卸力】使用 */
  async 万宝符({ st, io, link }) {
    const mode = String(link.payload.mode ?? '');
    if (!mode) {
      st.say('【万宝符】未选择变化形态');
      return;
    }
    st.say(`【万宝符】当作【${mode}】使用`);
    const fn = EFFECTS[mode];
    if (!fn) return;
    await fn({ st, io, link: { ...link, name: mode } });
  },

  /** 选择对手两张手牌和自己一张手牌交换 */
  async 偷梁换柱({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const oppHand = st.p[opp].hand;
    const myHand = st.p[p].hand;
    if (oppHand.length === 0 || myHand.length === 0) {
      st.say('【偷梁换柱】手牌不足，效果不成立');
      return;
    }
    const takeN = Math.min(2, oppHand.length);
    // R-22：对方两张随机选，不向施放者暴露候选，也不允许按位置挑选。
    const randomized = [...oppHand];
    st.rng.shuffle(randomized);
    const theirs = randomized.slice(0, takeN);
    const mine = await io.askPick(p, {
      title: '【偷梁换柱】选择自己 1 张手牌交给对手',
      cards: [...myHand],
      labels: myHand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const give = mine[0] ?? myHand[0];
    st.place(give, 'hand', opp);
    for (const c of theirs) st.place(c, 'hand', p);
    st.say(`【偷梁换柱】交换了 ${theirs.length} 张牌`);
  },

  // ---- 场上交互 ----

  /**
   * 压轴。破坏场上（不分敌我）一张状态牌，造成 4×阶数 的伤害。
   *
   * 「场上一张」没写"对方"，所以自己的状态牌也能砸 —— 这是卡面本意，
   * 不做"友善化"过滤。玩家自己承担选错的后果。
   */
  async 风卷残云({ st, io, link }) {
    const pool: CardId[] = [...st.p[0].field, ...st.p[1].field].filter(
      (c) => st.category(c) === 'status',
    );
    if (pool.length === 0) {
      st.say('【风卷残云】场上没有状态牌，效果不成立');
      return;
    }
    const picked = await io.askPick(link.caster, {
      title: '【风卷残云】选择要破坏的状态牌',
      cards: pool,
      labels: pool.map((c) => `P${st.cards[c].zoneOwner}【${st.name(c)}】`),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    // R-24：伤害阶数取被破坏的那张状态牌，而不是风卷残云自身。
    const tier = st.effectiveTier(c);
    st.say(`【风卷残云】破坏了【${st.name(c)}】`);
    st.toGrave(c);

    const dmg = 4 * tier;
    st.say(`【风卷残云】造成 ${dmg} 点伤害（4 × ${tier} 阶）`);
    const t = await linkedDamageTarget(st, io, link, dmg);
    await dealDamage(st, io, link.caster, t, dmg, { kind: 'spell', source: link.card });
  },

  /**
   * 压轴。禁制：对方场上牌 ≥ 3（前置条件见 requires.ts）。
   * 破坏对手场上所有牌。
   *
   * 共鸣那半段（手牌类型全同时改为除外此牌、只破一张）未接入 ——
   * 共鸣钩子整体还没做，见 R-60。
   */
  async 同花顺({ st, link }) {
    const opp = other(link.caster);
    const targets = [...st.p[opp].field];
    if (targets.length === 0) {
      st.say('【同花顺】对手场上没有牌');
      return;
    }
    for (const c of targets) {
      st.say(`【同花顺】破坏了【${st.name(c)}】`);
      st.toGrave(c);
    }
    st.say(`【同花顺】共破坏 ${targets.length} 张牌`);
  },

  /**
   * 禁制：弃置一张非状态牌。对对方造成 7 点伤害；
   * 弃置的是装备牌 → 额外 3 点并获得贯通。
   *
   * 贯通对英雄目标没有溢出，只有打宝具才生效 —— 传进去是为了语义完整，
   * 万一以后卡面改成"可以选宝具"就自动生效。
   */
  async 卸甲强袭({ st, io, link }) {
    const p = link.caster;
    const pool = st.p[p].hand.filter((c) => st.category(c) !== 'status');
    if (pool.length === 0) {
      st.say('【卸甲强袭】没有非状态牌可弃置');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【卸甲强袭】禁制：弃置一张非状态牌',
      cards: pool,
      labels: pool.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    const isEquip = st.category(c) === 'equip';
    st.say(`【卸甲强袭】弃置了【${st.name(c)}】${isEquip ? '（装备牌，额外 +3 并获得贯通）' : ''}`);
    st.toGrave(c);

    const dmg = isEquip ? 10 : 7;
    const t = await linkedDamageTarget(st, io, link, dmg);
    await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card, trample: isEquip });
  },

  /**
   * 破坏双方场上各一张状态牌；每破坏一张，将 10 点生命转换为 10 点护甲。
   *
   * 两处特例：
   *  - 生命 ≤ 20 → 发动不消耗灵能（在 rules.ts 的 COST_RULES 里，费用不是效果）
   *  - 生命 ≤ 10 → 不需要转换生命即可获得护甲；且变为"反制"类法术（类别改写未实现，见 R-59）
   *
   * "各一张"是**部分可选**：某一方没有状态牌就跳过那一边，不设前置条件（R-55）。
   */
  async 潇湘水云({ st, io, link }) {
    const p = link.caster;
    let converted = 0;

    for (const side of [0, 1] as PlayerId[]) {
      const pool = st.p[side].field.filter((c) => st.category(c) === 'status');
      if (pool.length === 0) {
        st.say(`【潇湘水云】P${side} 场上没有状态牌，跳过`);
        continue;
      }
      const picked = await io.askPick(p, {
        title: `【潇湘水云】选择 P${side} 场上要破坏的状态牌`,
        cards: pool,
        labels: pool.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? pool[0];
      st.say(`【潇湘水云】破坏了【${st.name(c)}】`);
      st.toGrave(c);
      converted += 1;
    }

    for (let i = 0; i < converted; i++) {
      const ps = st.p[p];
      if (ps.hp <= 10) {
        st.say('【潇湘水云】生命 ≤ 10：无需转换生命，直接获得 10 点护甲');
      } else {
        const before = ps.hp;
        ps.hp -= 10;
        st.say(`【潇湘水云】10 点生命转换为护甲（${before} → ${ps.hp} HP）`);
      }
      grantArmor(st, p, 10);
    }
  },

  /**
   * 瞬发。将自己装备区任意数量牌返回牌组并洗牌；
   * 抽等量牌、获得等量灵能；全部返回则额外抽 1。
   *
   * 注意"装备区"= 武器 + 宝具，状态牌不在此列。
   */
  async 燕筑垒({ st, io, link }) {
    const p = link.caster;
    const pool = st.p[p].field.filter((c) => {
      const s = st.sub(c);
      return s === '武器' || s === '宝具';
    });
    if (pool.length === 0) {
      st.say('【燕筑垒】自己装备区没有牌');
      return;
    }
    const picked = await io.askPick(p, {
      title: `【燕筑垒】选择返回牌组的装备（1~${pool.length} 张）`,
      cards: pool,
      labels: pool.map((c) => st.name(c)),
      min: 1,
      max: pool.length,
      optional: false,
    });
    const n = picked.length;
    const shuffledOwners = new Set<PlayerId>();
    for (const c of picked) {
      const owner = st.cards[c].owner;
      st.place(c, 'deck', owner);
      shuffledOwners.add(owner);
    }
    for (const owner of shuffledOwners) st.rng.shuffle(st.p[owner].deck);
    st.say(`【燕筑垒】${n} 张装备返回其拥有者牌组并洗牌`);

    st.draw(p, n);
    st.gainEnergy(p, n); // 获得语义：不截断、也不改 energyMax（允许超额，4/2 合法）
    st.say(`【燕筑垒】抽 ${n} 张，获得 ${n} 点灵能 → ${st.p[p].energy}`);

    if (n === pool.length) {
      st.draw(p, 1);
      st.say('【燕筑垒】全部装备都返回 → 额外抽 1 张');
    }
  },

  /**
   * 恢复 7 点生命，获得**等量**易伤（下次受伤 +X），
   * 破坏自己场上任意一张减益【状态】牌。
   *
   * "等量"按**实际恢复量**算：满血时恢复 0，也就没有易伤。
   * 破坏那半段是部分可选 → 不设前置条件（R-55）。
   */
  async 饮鸩({ st, io, link }) {
    const p = link.caster;
    const healed = healPlayer(st, p, 7);
    if (healed > 0) {
      st.grantVuln(p, healed, '饮鸩');
    }

    const pool = st.p[p].field.filter(
      (c) => st.category(c) === 'status' && st.sub(c) === '减益',
    );
    if (pool.length === 0) {
      st.say('【饮鸩】自己场上没有减益状态牌可破坏');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【饮鸩】选择要破坏的减益状态牌',
      cards: pool,
      labels: pool.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    st.say(`【饮鸩】破坏了【${st.name(c)}】`);
    st.toGrave(c);
  },

  /**
   * 对对方造成 7 伤害；每有 1 张"余烬"类牌在自己墓地，额外 +1。
   *
   * "余烬类牌" = EMBER 表里登记过的卡（ember.ts 是余烬能力的唯一登记处，
   * 跟字段派生规则同一思路：加新余烬不用回来改这里）。
   * ⚠ 这张卡的**共鸣**（送墓合计≥5 弃 1 捞回）另见 resonance.ts。
   */
  async 烬火燎原({ st, io, link }) {
    const bonus = st.p[link.caster].grave.filter((c) => EMBER_CARDS.has(st.name(c))).length;
    const dmg = 7 + bonus;
    st.say(`【烬火燎原】墓地余烬类牌 ${bonus} 张 → ${dmg} 伤害`);
    await dealDamage(st, io, link.caster, await linkedDamageTarget(st, io, link, dmg), dmg, {
      kind: 'spell',
      source: link.card,
    });
  },

  // ---- 灵能系（gain=获得不截断 / restore=恢复截断 / refill=回满，见 state.ts） ----

  /** 获得 1 点灵能，造成 2 伤害 */
  async 狐火({ st, io, link }) {
    const p = link.caster;
    st.gainEnergy(p, 1);
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, 2, { kind: 'spell', source: link.card });
    st.say(`【狐火】获得 1 点灵能 → ${st.p[p].energy}`);
  },

  /** 获得 2 点灵能，抽 1 张牌 */
  async 激发({ st, link }) {
    const p = link.caster;
    st.gainEnergy(p, 2);
    st.draw(p, 1);
    st.say(`【激发】获得 2 点灵能、抽 1 张 → 灵能 ${st.p[p].energy}`);
  },

  /** 恢复所有灵能并抽牌到手牌上限 */
  async 后手({ st, link }) {
    const p = link.caster;
    st.refillEnergy(p);
    const want = Math.min(st.p[p].handLimit, st.p[p].deck.length + st.p[p].hand.length);
    const drawN = Math.max(0, want - st.p[p].hand.length);
    st.draw(p, drawN);
    st.say(`【后手】恢复所有灵能并抽到上限 ${st.p[p].handLimit}（补 ${drawN} 张）`);
  },

  /** 本局灵能上限永久 +1，获得 3 点灵能（获得，可超额） */
  async 万里挑一·天灵根({ st, link }) {
    const p = link.caster;
    st.p[p].energyMax += 1;
    st.gainEnergy(p, 3);
    st.say(`【万里挑一·天灵根】灵能上限永久 +1（现 ${st.p[p].energyMax}），获得 3 点灵能 → ${st.p[p].energy}`);
  },

  /**
   * 灵能上限 −1（永久），并同步当前灵能不超过新上限。
   *
   * ⚠ 这是减益卡：落在**对手**状态区，扣的必须是对手的上限。
   *   早先读 `link.caster`，结果每次都是发动者自己 −1。
   */
  async 冰蟾毒息({ st, link }) {
    const p = (link.payload?.placeTo as PlayerId | undefined) ?? other(link.caster);
    st.p[p].energyMax = Math.max(0, st.p[p].energyMax - 1);
    st.p[p].energy = Math.min(st.p[p].energy, st.p[p].energyMax);
    st.say(`【冰蟾毒息】对方灵能上限 −1（现 ${st.p[p].energyMax}）`);
  },

  /** 造成 8 伤害；连击（本回合已打出过别的牌）额外恢复 1 灵能 */
  async 轻雷落({ st, io, link }) {
    const p = link.caster;
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, 8, { kind: 'spell', source: link.card });
    if (st.playedThisTurn.length > 1) {
      st.restoreEnergy(p, 1); // 恢复（截断）
      st.say(`【轻雷落】连击：恢复 1 点灵能 → ${st.p[p].energy}`);
    }
  },

  /** 连击：恢复所有灵能（未连击则无效果） */
  /** 抽 1 + 5 伤（2026-12-02 修复：此前两句完全没实现）；连击：恢复所有灵能 */
  async 浮光掠影({ st, io, link }) {
    const p = link.caster;
    st.draw(p, 1);
    const t = await linkedDamageTarget(st, io, link, 5);
    await dealDamage(st, io, p, t, 5, { kind: 'spell', source: link.card });
    if (st.playedThisTurn.length > 1) {
      st.refillEnergy(p);
      st.say(`【浮光掠影】连击：恢复所有灵能 → ${st.p[p].energy}`);
    }
  },

  /** 减少对方 1 点非空灵能，下个自己回合开始获得 2 点灵能 */
  async 彼竭我盈({ st, link }) {
    const p = link.caster;
    const opp = other(p);
    if (st.p[opp].energy > 0) {
      st.p[opp].energy -= 1;
      st.say(`【彼竭我盈】减少 P${opp} 1 点灵能 → ${st.p[opp].energy}`);
    } else {
      st.say(`【彼竭我盈】P${opp} 灵能为 0，无法减少`);
    }
    st.p[p].nextTurnEnergyGain += 2;
    st.say(`【彼竭我盈】下个自己回合开始获得 2 点灵能`);
  },

  /** 本回合消耗所有灵能；下个自己回合开始获得等量灵能并抽 1 张 */
  async 万全之策({ st, link }) {
    const p = link.caster;
    const spent = st.p[p].energy;
    st.p[p].energy = 0;
    st.p[p].nextTurnEnergyGain += spent;
    st.p[p].nextTurnDraw += 1;
    st.say(`【万全之策】消耗 ${spent} 点灵能，下回合开始获得等量并抽 1 张`);
  },

  /** 武器：攻击后窃取对方灵能（具体在 rules.attack 的青行灯钩子里实现） */
  async 青行灯() {},

  /** 宝具：自己回合开始时占卜 2（具体在 fortune.ongoingTurnStart 里实现） */
  async 占星宝珠() {},

  /** 宝具：每次占卜造成「占卜数量」点伤害（具体在 fortune.scry 里实现） */
  async 心狩眼明·百目鬼() {},

  /** 状态：回合结束占卜 1 并对对方造成「阶数×3」伤害（具体在 fortune.ongoingTurnEnd 里实现） */
  async 瞳瞳鬼眸() {},

  /** 斛量灾：造成 3+2×已发动次数 伤害，洗回牌堆；下次占卜数量 +1 */
  async 斛量灾({ st, io, link }) {
    const p = link.caster;
    const card = link.card;
    if (card == null) return;
    const dmg = 3 + 2 * st.huliangStacks;
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: card });
    st.huliangStacks += 1;
    st.nextScryBonus += 1;
    const owner = st.cards[card].owner;
    st.place(card, 'deck', owner);
    st.rng.shuffle(st.p[owner].deck);
    st.say(`【斛量灾】造成 ${dmg} 点伤害并洗回牌堆；下次占卜数量 +1（已发动 ${st.huliangStacks} 次）`);
  },

  /** 编织命运：双方弃所有手牌；先占卜自己牌顶 5、再占卜对方牌顶 5（全由施放者排序）；连击抽1回满灵能 */
  async 编织命运({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    for (const c of [...st.p[p].hand]) st.toGrave(c);
    for (const c of [...st.p[opp].hand]) st.toGrave(c);
    st.say(`【编织命运】双方弃置所有手牌`);
    await scry(st, io, p, 5, { label: '编织命运（自己）' });
    await scry(st, io, p, 5, { label: '编织命运（对方）', owner: opp });
    if (st.playedThisTurn.length > 1) {
      st.draw(p, 1);
      st.refillEnergy(p);
      st.say(`【编织命运】连击：抽 1 张并恢复所有灵能 → ${st.p[p].energy}`);
    }
  },

  /** 蓄谋：占卜 5、抽 3，完全跳过自己下个回合 */
  async 蓄谋({ st, io, link }) {
    const p = link.caster;
    await scry(st, io, p, 5, { label: '蓄谋' });
    st.draw(p, 3);
    st.p[p].skipNextTurn = true;
    st.say(`【蓄谋】占卜 5、抽 3，并完全跳过自己下个回合`);
  },

  /** 如重浊：减益卡（落在对方场上）。禁占卜 + 回合结束 3 伤害，见 scry / ongoingTurnEnd */
  async 如重浊() {},

  /** 鬼面（武器）：装备时本回合攻击次数 +1、获得 1 点灵能；"占卜发现"效果见 fortune.DISCOVERED */
  async 鬼面({ st, link }) {
    const p = link.caster;
    st.p[p].attackLimitBonus += 1;
    st.gainEnergy(p, 1);
    st.say(`【鬼面】本回合攻击次数 +1，获得 1 点灵能 → ${st.p[p].energy}`);
  },

  // ---- 运势与占卜（wiki 7.7 / 7.8，判定管线在 fortune.ts） ----

  /**
   * 直到游戏结束，自身运势判定固定为 6、对方固定为 1（7.7.4）。
   *
   * 固定值覆盖在 rollFortune 的最后一步生效（R-10：加算必须先于覆盖，
   * 否则"固定 6"会被鸿蒙朴石 +2 变成 8）。
   * 卡面另半句"自己回合开始时，若生命低于对方…"在 fortune.ts 的
   * ongoingTurnStart 里 —— 持续效果不该散落在各个卡效里。
   */
  async 天命之子({ st, link }) {
    st.fortuneFixedBy = link.caster;
    st.say(`【天命之子】P${link.caster} 运势判定固定为 6、对方固定为 1（直到游戏结束）`);
  },

  /**
   * 占卜：3，选一张加入手牌。
   * 圆满：改为将其中最多 3 张**不同类型**的牌加入手中。
   */
  async 分岔路口({ st, io, link }) {
    const p = link.caster;
    const r = await scry(st, io, p, 3, { label: '分岔路口' });
    // 放牌底不等于失去候选资格；只取仍在牌堆中的本次占卜牌。
    const pool = r.viewed.filter((c) => st.cards[c].zone === 'deck');
    if (pool.length === 0) {
      st.say('【分岔路口】牌堆不足，效果不成立');
      return;
    }
    if (isYuanman(st, p)) {
      const picked = await io.askPick(p, {
        title: '【分岔路口·圆满】选最多 3 张不同类型的牌加入手牌',
        cards: [...pool],
        labels: pool.map((c) => st.name(c)),
        min: 1,
        max: 3,
        optional: false,
      });
      // 只收不同类型的：重复类型跳过（不是报错——卡面说的是"最多3张不同类型"）
      const seen = new Set<string>();
      const chosen: CardId[] = [];
      for (const c of picked) {
        const t = st.category(c);
        if (seen.has(t)) continue;
        seen.add(t);
        chosen.push(c);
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

  /**
   * 吟唱。占卜：2。然后下次造成伤害时，翻开牌顶，按类型加效果：
   * 法术 +5 伤害 / 状态恢复 8 生命 / 装备破坏对方场上一张牌。
   *
   * "翻开"发生在伤害**结算前**（combat.ts 的 dealDamage 入口消费
   * st.pendingReveal）—— 法术那张是"伤害 +5"，事后加就是回溯改已发生的事。
   */
  async 命运预兆({ st, io, link }) {
    const p = link.caster;
    await scry(st, io, p, 2, { label: '命运预兆' });
    const reveal = { owner: p, source: '命运预兆' };
    st.pendingReveals.push(reveal);
    st.pendingReveal = reveal;
    st.say('【命运预兆】下次造成伤害时，将翻开牌顶并按类型获得额外效果');
  },

  /**
   * 瞬发，压轴。从牌底占卜：3，可以支付 3 点生命，从中选一张加入手牌。
   * 有护甲的场合额外再选取一张。
   */
  async 龟甲奇占({ st, io, link }) {
    const p = link.caster;
    const r = await scry(st, io, p, 3, { label: '龟甲奇占', fromBottom: true });
    const pool = r.viewed.filter((c) => st.cards[c].zone === 'deck');
    if (pool.length === 0) {
      st.say('【龟甲奇占】牌堆不足，效果不成立');
      return;
    }
    const pay = await io.askChoice(p, {
      title: '【龟甲奇占】支付 3 点生命来选牌？',
      options: ['支付 3 生命', '不支付'],
      hints: [`当前 ${st.p[p].hp} HP`, '不选牌，效果结束'],
    });
    if (pay !== 0) {
      st.say('【龟甲奇占】没有支付生命，不选牌');
      return;
    }
    st.p[p].hp -= 3;
    st.say(`【龟甲奇占】支付 3 点生命 → ${st.p[p].hp} HP`);
    const max = st.p[p].armor > 0 ? 2 : 1;
    const picked = await io.askPick(p, {
      title: `【龟甲奇占】选最多 ${max} 张加入手牌${st.p[p].armor > 0 ? '（有护甲，可额外再选一张）' : ''}`,
      cards: [...pool],
      labels: pool.map((c) => st.name(c)),
      // "选一张…额外再选取一张"（2026-12-02 默认裁决）：上限照给，不强制选满
      min: 1,
      max,
      optional: false,
    });
    for (const c of picked) st.place(c, 'hand', p);
    st.say(`【龟甲奇占】${picked.length} 张加入手牌`);
  },

  /**
   * 造成 3 伤害，若本回合占卜过，则再次造成 3 伤害。
   *
   * 「当此牌在占卜中被发现，对对方造成 5 伤害」见 fortune.ts 的
   * DISCOVERED 表（R-11 第 5 条：逐张检查，玩家选不选都触发）。
   * 余烬半句属 ember.ts，不在这。
   */
  async 飞星传恨({ st, io, link }) {
    const p = link.caster;
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, 3, { kind: 'spell', source: link.card });
    if (st.scryCountThisTurn[p] > 0) {
      st.say('【飞星传恨】本回合占卜过，再次造成 3 伤害');
      await dealDamage(st, io, p, t, 3, { kind: 'spell', source: link.card });
    }
  },

  /**
   * 运势x：占卜等同运势点数的牌，将其中包含运势字段的牌展示后全部加入手中，
   * 禁制：这些牌的总阶数不得大于 5。
   *
   * 「运势字段」= kw 列表里有「运势」（运势是关键词，不是卡名字段——
   * 字段派生规则只管卡名，见 fields.ts）。总阶数超 5 的**跳过**，
   * 不是整效果作废：卡面是"不得大于5"的禁制，逐张凑是最忠实的读法。
   *
   * 余烬「本次运势必定为 6」在 rollFortune 开头拦截（连锁中途当场问）。
   */
  async 上上签({ st, io, link }) {
    const p = link.caster;
    // 卡面"运势x"没有阈值 —— x 就是骰子结果。need=1 只为让管线跑完。
    const r = await rollFortune(st, io, p, 1, { label: '上上签' });
    const n = r.final;
    st.say(`【上上签】运势点数 ${n} → 占卜 ${n} 张`);
    const s = await scry(st, io, p, n, { label: '上上签', reveal: true });
    // 「包含运势字段的牌」：卡的描述文本里出现关键字【运势】（设计师 2026-10-20）。
    // 不是 kw 列表、也不是卡名——搜索范围扩大到 text 全文。
    const luck = s.viewed.filter((c) => st.def(c).text.includes('运势'));
    let total = 0;
    const take: CardId[] = [];
    for (const c of luck) {
      const t = st.effectiveTier(c);
      if (total + t > 5) {
        st.say(`【上上签】【${st.name(c)}】（${t} 阶）会让总阶数超过 5，跳过`);
        continue;
      }
      total += t;
      take.push(c);
    }
    for (const c of take) st.place(c, 'hand', p);
    st.say(`【上上签】展示后加入手牌 ${take.length} 张（总阶数 ${total} ≤ 5）`);
  },

  /**
   * 运势x：对对方施加 x+2 的易伤，运势 6，额外再破坏一张牌。
   * 圆满：对方下次伤害 -x。
   */
  async 下下签({ st, io, link }) {
    const p = link.caster;
    const r = await rollFortune(st, io, p, 1, { label: '下下签' });
    const x = r.final;
    st.grantVuln(other(p), x + 2, '下下签');
    if (r.final === 6) {
      const pool = [...st.p[other(p)].field];
      if (pool.length > 0) {
        const picked = await io.askPick(p, {
          title: '【下下签】运势 6：破坏对方场上一张牌',
          cards: pool,
          labels: pool.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? pool[0];
        st.say(`【下下签】破坏了【${st.name(c)}】`);
        st.toGrave(c);
      } else {
        st.say('【下下签】运势 6，但对方场上没有牌');
      }
    }
    if (isYuanman(st, p)) {
      st.pendingVulnGuard = { target: other(p), amount: x };
      st.say(`【下下签·圆满】对方下次伤害 -${x}`);
    }
  },

  /**
   * 占卜：3，选择一张加入手牌，运势：4，此牌本回合内阶数降低 1 阶。
   * 连击：运势判定数字改为 2。
   */
  async 求神({ st, io, link }) {
    const p = link.caster;
    const r = await scry(st, io, p, 3, { label: '求神' });
    const pool = r.viewed.filter((c) => st.cards[c].zone === 'deck');
    if (pool.length === 0) {
      st.say('【求神】牌堆不足，效果不成立');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【求神】选 1 张加入手牌',
      cards: [...pool],
      labels: pool.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    st.place(c, 'hand', p);
    st.say(`【求神】【${st.name(c)}】加入手牌`);
    // 连击 = 打出此牌之前用过其他牌。playedThisTurn 在结算前就已含本卡，
    // 所以"之前还有别的牌"要数 > 1。
    const need = st.playedThisTurn.length > 1 ? 2 : 4;
    if (st.playedThisTurn.length > 1) st.say('【求神】连击：运势判定数字改为 2');
    const fr = await rollFortune(st, io, p, need, { label: '求神' });
    if (fr.success && c != null) {
      st.cards[c].tempTierMod = -1;
      st.cards[c].tempTierTurn = st.turn;
      st.say(`【求神】【${st.name(c)}】本回合内阶数 -1 → ${st.effectiveTier(c)} 阶`);
    }
  },

  /**
   * 瞬发。将自己一张牌送去墓地。运势 4：抽两张牌。
   */
  async 福祸相依({ st, io, link }) {
    const p = link.caster;
    // "将自己一张牌"没限定区域 —— 手牌和场上都能送，问玩家
    const pool = [...st.p[p].hand, ...st.p[p].field];
    if (pool.length === 0) {
      st.say('【福祸相依】自己没有可送去墓地的牌');
    } else {
      const picked = await io.askPick(p, {
        title: '【福祸相依】将自己一张牌送去墓地',
        cards: pool,
        labels: pool.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? pool[0];
      st.toGrave(c);
      st.say(`【福祸相依】【${st.name(c)}】送去墓地`);
    }
    const r = await rollFortune(st, io, p, 4, { label: '福祸相依' });
    if (r.success) {
      st.draw(p, 2);
      st.say('【福祸相依】抽 2 张牌');
    }
  },

  /**
   * 抽 2 张牌。运势 4，恢复 6 点生命。运势 6，引渡：1。
   * 两个阈值共用一次判定（卡面没写"再次进行运势判定"）。
   */
  async 福运昌隆({ st, io, link }) {
    const p = link.caster;
    st.draw(p, 2);
    st.say('【福运昌隆】抽 2 张牌');
    const r = await rollFortune(st, io, p, 4, { label: '福运昌隆' });
    if (r.final >= 4) {
      healPlayer(st, p, 6);
      st.say('【福运昌隆】运势 ≥4，恢复 6 点生命');
    }
    if (r.final >= 6) {
      st.say('【福运昌隆】运势 ≥6，引渡');
      await ferry(st, p, 1, io);
    }
  },

  /* ------------------------------------------------ 运势批（2026-10-20） */

  /**
   * 瞬发。双方抽一张牌，恢复 4 点生命值。运势 5，自己额外抽一张牌并获得 1 点灵能。
   */
  async 兼相爱({ st, io, link }) {
    const p = link.caster;
    for (const q of [0, 1] as PlayerId[]) st.draw(q, 1);
    st.say('【兼相爱】双方各抽 1 张牌');
    for (const q of [0, 1] as PlayerId[]) healPlayer(st, q, 4);
    st.say('【兼相爱】双方各恢复 4 点生命');
    const r = await rollFortune(st, io, p, 5, { label: '兼相爱' });
    if (r.success) {
      st.draw(p, 1);
      st.gainEnergy(p, 1);
      st.say('【兼相爱】运势 ≥5：自己额外抽 1 张并获得 1 点灵能');
    }
  },

  /**
   * 压轴，回响。受到 5 点伤害并恢复 1 点灵能。
   * 运势 6：**改为**恢复 15 点生命值并抽 2 张牌（不是追加，是替换）。
   */
  async 否极泰来({ st, io, link }) {
    const p = link.caster;
    const r = await rollFortune(st, io, p, 6, { label: '否极泰来' });
    if (r.success) {
      healPlayer(st, p, 15);
      st.draw(p, 2);
      st.say('【否极泰来】运势 6：改为恢复 15 点生命并抽 2 张牌');
      return;
    }
    await dealDamage(st, io, p, { kind: 'hero', player: p }, 5, { kind: 'spell', source: link.card ?? undefined });
    st.gainEnergy(p, 1);
    st.say('【否极泰来】受到 5 点伤害并恢复 1 点灵能');
  },

  /**
   * 对对方造成 3 伤害；运势 4 则再造成 3 伤害并**再次判定**，最多触发三次。
   * 即：命中 1 次后若判定成功可继续，总数封顶 3 次（不是"判定 3 次"）。
   */
  async 狂风刃卷({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    for (let hit = 1; hit <= 3; hit++) {
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 3), 3, {
        kind: 'spell',
        source: link.card ?? undefined,
      });
      st.say(`【狂风刃卷】对对方造成 3 点伤害（第 ${hit} 次）`);
      if (hit === 3) break;
      const r = await rollFortune(st, io, p, 4, { label: '狂风刃卷' });
      if (!r.success) break;
    }
    if (st.playedThisTurn.length > 1) {
      st.p[p].warTechDmg += 2;
      st.p[p].warTechFree = true;
      st.say('【狂风刃卷】连击：获得战技「本次攻击 +2，且不消耗攻击次数」');
    }
  },

  /**
   * 自己受到 5 伤害，然后对对方造成 4 + 自己已损失生命 30% 的伤害。
   * 运势 4：自己再受到 5 伤害，然后恢复 4 + 当时已损失生命 30% 的生命。
   * 注意百分比按**受伤之后**重新算 —— 卡面写的是"自己已损失生命值"，不是"最初"。
   */
  async 长空危雀({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const lostOf = () => Math.max(0, st.p[p].maxHp - st.p[p].hp);

    await dealDamage(st, io, p, { kind: 'hero', player: p }, 5, { kind: 'spell', source: link.card ?? undefined });
    const dmg = 4 + Math.floor(lostOf() * 0.3);
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, dmg), dmg, {
      kind: 'spell',
      source: link.card ?? undefined,
    });
    st.say(`【长空危雀】已损失 ${lostOf()} 生命，对对方造成 ${dmg} 点伤害`);

    const r = await rollFortune(st, io, p, 4, { label: '长空危雀' });
    if (r.success) {
      await dealDamage(st, io, p, { kind: 'hero', player: p }, 5, { kind: 'spell', source: link.card ?? undefined });
      const heal = 4 + Math.floor(lostOf() * 0.3);
      healPlayer(st, p, heal);
      st.say(`【长空危雀】运势 ≥4：再受 5 点伤害，恢复 ${heal} 点生命`);
    }
    // 连击：获得战技「攻击 +4」（挂到下一次攻击上，见 rules.resolveAttack）
    if (st.playedThisTurn.length > 1) {
      st.p[p].warTechDmg += 4;
      st.say('【长空危雀】连击：获得战技「攻击 +4」');
    }
  },

  /**
   * 禁制：本局运势判定点数 ≥4 的次数 > 4。双方生命变 50，抽到 10 张，获得 3 点灵能。
   * 生命"变为 50"意味着上限也得抬到 50，否则会被 maxHp 截断成 40。
   */
  async 福满乾坤({ st, link }) {
    for (const q of [0, 1] as PlayerId[]) {
      st.p[q].maxHp = Math.max(st.p[q].maxHp, 50);
      st.p[q].hp = 50;
      let guard = 0;
      while (st.p[q].hand.length < 10 && st.p[q].deck.length > 0 && guard++ < 20) st.draw(q, 1);
      st.gainEnergy(q, 3);
      st.say(`【福满乾坤】P${q} 生命 50，手牌 ${st.p[q].hand.length} 张，灵能 ${st.p[q].energy}`);
    }
    void link;
  },

  /**
   * 禁制：本局运势判定点数 <4 的次数 > 5。
   * 对对方造成 4×运势判定次数 的**破甲**伤害；此牌发动无法被无效化。
   */
  async '代行世变·大灾星'({ st, io, link }) {
    const p = link.caster;
    const rolls = st.fortuneHighCount + st.fortuneLowCount;
    const dmg = 4 * rolls;
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, dmg), dmg, {
      kind: 'spell',
      pierce: true,
      source: link.card ?? undefined,
    });
    st.say(`【代行世变·大灾星】本局运势判定 ${rolls} 次 → 破甲 ${dmg} 点伤害`);
  },

  /** 压轴。双方获得"回合结束时运势 4，恢复 4 点生命值"（永久）。 */
  async 天齐满({ st, link }) {
    st.p[0].endHealFortune = true;
    st.p[1].endHealFortune = true;
    st.say('【天齐满】双方获得：回合结束时运势 4，恢复 4 点生命值');
    void link;
  },

  /**
   * 【交相辉映】状态牌，场上持续效果在 fortune.ts 的 ongoingTurnStart/End：
   * 自己回合开始 / 对方回合结束时运势 4，自己/对方各获得 1 点灵能。
   * 聚神（发动时多付 1 点灵能）：双方每次打出法术后，为对方恢复 1 点灵能
   * —— 记在这张卡实例的 counter 上（1 = 聚神生效中，随离场自然失效）。
   */
  async 交相辉映({ st, link }) {
    if (link.payload.jushen && link.card != null) {
      st.cards[link.card].counter = 1;
      st.say('【交相辉映】聚神：双方每次打出法术后，为对方恢复 1 点灵能');
    }
  },

  /**
   * 减益。运势 5：持续回合减一。持有者回合开始时跳过抽牌阶段；手牌上限 -1。
   * 「手牌上限 -1」与「跳过抽牌」都在 beginTurn/endTurn 里扫场实现
   * （与【如重浊】同一套路：持续效果集中在规则层，不塞进效果函数）。
   */
  async 兵粮寸断({ st, io, link }) {
    const r = await rollFortune(st, io, link.caster, 5, { label: '兵粮寸断' });
    if (r.success && link.card != null) {
      const c = st.cards[link.card];
      c.dur -= 1;
      st.say(`【兵粮寸断】运势 ≥5：持续回合 -1 → ${c.dur}`);
      if (c.dur <= 0 && c.zone === 'field') {
        st.say('【兵粮寸断】持续回合归零，送入墓地');
        st.toGrave(link.card, false, false, 'expire');
      }
    }
  },

  /**
   * 减益。运势 5：持续回合减一。持有者**跳过下一次出牌阶段**。
   * 持有者 = 这张减益落在谁场上（减益落在对方场上，见 playCard 的落点规则）。
   */
  async 神净讨魔({ st, io, link }) {
    const holder = (link.payload?.placeTo as PlayerId | undefined) ?? other(link.caster);
    st.p[holder].skipPlayTurn = true;
    st.say(`【神净讨魔】P${holder} 跳过下一次出牌阶段`);
    const r = await rollFortune(st, io, link.caster, 5, { label: '神净讨魔' });
    if (r.success && link.card != null) {
      const c = st.cards[link.card];
      c.dur -= 1;
      st.say(`【神净讨魔】运势 ≥5：持续回合 -1 → ${c.dur}`);
      if (c.dur <= 0 && c.zone === 'field') {
        st.say('【神净讨魔】持续回合归零，送入墓地');
        st.toGrave(link.card, false, false, 'expire');
      }
    }
  },

  // ---- 钩子卡（效果在场上/墓地/牌河的钩子表里，这里只让卡能出场）----

  /*
   * ⚠ 为什么需要这一节：四道关会把 EFFECTS 里没有条目的卡当"未实现"锁死，
   * 而下面这些卡的效果**已经实现**——只是不住在 effects.ts，住在钩子表里：
   *   - 运势修正层 → fortune.ts 的 rollFortune 内部扫场
   *   - 回合开始/结束 → fortune.ts 的 ongoingTurnStart/End
   *   - 占卜被发现   → fortune.ts 的 DISCOVERED 表
   *   - 余烬         → ember.ts 的 EMBER 表
   * 没有条目的话，这些卡连场都上不去，钩子层在真实对局里永远是死代码。
   * 每个条目说清楚"哪半句已实现、哪半句没有"——不静默假装。
   */

  /** 触发占卜、运势的数字+1（rollFortune 扫场实现）。若此牌在占卜中被发现，加入手牌（DISCOVERED 实现） */
  async 知北游({ st }) {
    st.say('【知北游】在场上：触发占卜、运势的数字 +1');
  },

  /** 一回合一次，可以指定运势判定数字+2；出现运势6恢复3生命（rollFortune 内实现） */
  async 鸿蒙朴石({ st }) {
    st.say('【鸿蒙朴石】在场上：运势判定时可指定 +2（一回合一次），出现运势 6 恢复 3 生命');
  },

  /** 每次触发运势判定时，先占卜：1，展示，运势判定结果+展示牌阶数（rollFortune 内实现） */
  async 问卦({ st }) {
    st.say('【问卦】在场上：运势判定前先占卜 1 张，结果 +展示牌阶数');
  },

  /** 运势判定数字固定减一（rollFortune 内实现）。
   *  ⚠ 卡面后半句"若以此法成功使运势效果失效，则效果翻倍且持续回合+1"未实现——
   *  "效果翻倍"指代不明（翻倍谁的什么效果），需要设计者定夺。 */
  async 劫运缠身({ st }) {
    st.say('【劫运缠身】在场上：运势判定数字固定 −1');
  },

  /** 运势判定时投掷两个骰子选一个（rollFortune 内实现）。
   *  ⚠ 卡面余烬半句"将墓地除此牌外的一张运势牌除外，此牌加入手牌"未实现（属余烬表）。 */
  async 再来一次({ st }) {
    st.say('【再来一次】在场上：运势判定掷两颗骰子选一颗');
  },

  /** 本局每投出一个不同的运势数字 +1/+1（rollFortune 内实现）。
   *  ⚠ 卡面圆满半句"恢复不同数字之和的生命"未实现。 */
  async 九莲宝灯({ st }) {
    st.say('【九莲宝灯】在场上：每投出一个新的运势数字 +1/+1');
  },

  /** 回合结束时占卜：3；每有一张移入牌底恢复2生命；当此牌在占卜中，加入手牌（ongoingTurnEnd + DISCOVERED 实现） */
  async 昭昭暗渡({ st }) {
    st.say('【昭昭暗渡】在场上：回合结束时占卜 3，移入牌底的牌每张恢复 2 生命');
  },

  /** 每回合结束占卜：2；全同类型则展示、选1张入手且不耗灵能；不同则下回合临时+1阶（ongoingTurnEnd 实现） */
  async 月华流照({ st }) {
    st.say('【月华流照】在场上：回合结束时占卜 2，按类型相同与否分两支');
  },

  /** 当莫邪在场上时，此牌返回牌河（EMBER 表实现）。
   *  ⚠ 卡面共鸣半句"当莫邪送入墓地时装备上场"未实现（resonance.ts 未登记）。 */
  async 干将({ st }) {
    st.say('【干将】余烬：莫邪在场上时，此牌返回牌河');
  },

  /** 当干将在场上时，此牌返回牌河（EMBER 表实现）。
   *  ⚠ 卡面共鸣半句"当干将送入墓地时装备上场"未实现（resonance.ts 未登记）。 */
  async 莫邪({ st }) {
    st.say('【莫邪】余烬：干将在场上时，此牌返回牌河');
  },

  /**
   * 瞬发。造成 5 点伤害，本局游戏你每通过运势投掷出一个 6 点，伤害 +2。
   * "投掷出 6"数的是**骰面**（sixCount 统计的正是这个）。
   */
  async 出千({ st, io, link }) {
    const p = link.caster;
    const six = st.sixCount[p];
    const dmg = 5 + six * 2;
    st.say(`【出千】本局掷出 6 点 ${six} 次 → ${dmg} 伤害`);
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card });
  },

  /* ================================================================
   * 第二十二轮（2026-10-20）：通用伤害 / 资源 / 场上交互批
   *
   * 这一批的共同点：效果只读写 GameState 的既有字段，不需要新原语。
   * 需要新钩子的三张（制蛮斧 / 寒香扇 / 不语钟）在注释里写明钩子在哪。
   * ================================================================ */

  /** 对对方造成 5 伤害。连击额外 +2；聚神额外再 +2（两者可叠） */
  async 剔骨({ st, io, link }) {
    const p = link.caster;
    let dmg = 5;
    if (st.playedThisTurn.length > 1) {
      dmg += 2;
      st.say('【剔骨】连击：伤害 +2');
    }
    if (link.payload.jushen) {
      dmg += 2;
      st.say('【剔骨】聚神：伤害再 +2');
    }
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card });
  },

  /** 对方抽 1 张，受到 8 伤害；连击此伤害获得贯通 */
  async 馈赠({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    st.draw(opp, 1);
    st.say('【馈赠】对方抽 1 张牌');
    const trample = st.playedThisTurn.length > 1;
    if (trample) st.say('【馈赠】连击：此伤害获得贯通');
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, 8, { kind: 'spell', trample, source: link.card });
  },

  /** 破甲。造成 5 伤害，恢复等同**实际造成**伤害的生命 */
  async 饮民血({ st, io, link }) {
    const p = link.caster;
    const t = await linkedDamageTarget(st, io, link);
    const res = await dealDamage(st, io, p, t, 5, {
      kind: 'spell',
      pierce: true,
      source: link.card,
    });
    if (res.dealt > 0) {
      healPlayer(st, p, res.dealt);
      st.say(`【饮民血】恢复 ${res.dealt} 点生命`);
    }
  },

  /** 将两张牌洗回牌堆，抽取三张牌 */
  async 精挑细选({ st, io, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    if (hand.length > 0) {
      const n = Math.min(2, hand.length);
      const picked = await io.askPick(p, {
        title: `【精挑细选】选择 ${n} 张洗回牌堆`,
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: n,
        max: n,
        optional: false,
      });
      const back = picked.length > 0 ? picked : hand.slice(0, n);
      for (const c of back) st.place(c, 'deck', p);
      st.rng.shuffle(st.p[p].deck);
      st.say(`【精挑细选】${back.length} 张洗回牌堆`);
    }
    st.draw(p, 3);
    st.say('【精挑细选】抽 3 张牌');
  },

  /** 获得 6 点护甲，对对方造成等同**当前护甲值**的伤害 */
  async 以守为攻({ st, io, link }) {
    const p = link.caster;
    grantArmor(st, p, 6);
    const armor = st.p[p].armor;
    st.say(`【以守为攻】当前护甲 ${armor}，对对方造成 ${armor} 点伤害`);
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, armor, { kind: 'spell', source: link.card });
  },

  /**
   * 双方各执行一次升阶；圆满改为双方抽 2 张。
   *
   * 升阶仍受 5.2.3「最低优先」约束 —— 这里不能替玩家绕过规则，
   * 所以按类别给出合法选项再问（没有合法类别就明说）。
   */
  async 同心({ st, io, link }) {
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

  /**
   * 禁制：生命低于对方（前置条件见 requires.ts）。
   * 对对方造成双方生命差的伤害，最大 20。
   */
  async 折光逆剑({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const diff = Math.min(20, Math.max(0, st.p[opp].hp - st.p[p].hp));
    st.say(`【折光逆剑】生命差 ${diff}（自己 ${st.p[p].hp} / 对方 ${st.p[opp].hp}）`);
    if (diff <= 0) {
      st.say('【折光逆剑】生命差不大于 0，伤害为 0');
      return;
    }
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, diff, { kind: 'spell', source: link.card });
  },

  /** 恢复 9 点生命；发动时生命 ≤ 15 则额外恢复 4 点；聚神：免疫下一次伤害 */
  async 雪中送炭({ st, link }) {
    const p = link.caster;
    const low = st.p[p].hp <= 15;
    const healed = healPlayer(st, p, 9);
    st.say(`【雪中送炭】恢复 ${healed} 点生命`);
    if (low) {
      const extra = healPlayer(st, p, 4);
      st.say(`【雪中送炭】生命 ≤ 15，额外恢复 ${extra} 点`);
    }
    if (link.payload.jushen) {
      st.p[p].immuneNext = true;
      st.say('【雪中送炭】聚神：获得「免疫下一次伤害」（用掉即失效）');
    }
  },

  /** 禁制：自己墓地 >5（requires.ts）。墓地/除外区任意两张返回牌组，洗牌并抽 1 */
  async 变废为宝({ st, io, link }) {
    const p = link.caster;
    const pool = [
      ...st.p[p].grave,
      ...st.p[p].banished.filter((c) => !st.cards[c].permanentlyBanished),
    ];
    if (pool.length === 0) {
      st.say('【变废为宝】墓地与除外区都没有牌');
      return;
    }
    const n = Math.min(2, pool.length);
    const picked = await io.askPick(p, {
      title: `【变废为宝】选择 ${n} 张返回牌组`,
      cards: pool,
      labels: pool.map((c) => `${st.name(c)}（${st.cards[c].zone === 'grave' ? '墓地' : '除外区'}）`),
      min: n,
      max: n,
      optional: false,
    });
    const back = picked.length > 0 ? picked : pool.slice(0, n);
    for (const c of back) st.place(c, 'deck', p);
    st.rng.shuffle(st.p[p].deck);
    st.say(`【变废为宝】${back.length} 张返回牌组并洗牌`);
    st.draw(p, 1);
  },

  /** 引渡：3（牌河不足时按实际数量结算，见 fortune.ferry） */
  async 七星连珠({ st, io, link }) {
    const got = await ferry(st, link.caster, 3, io);
    if (got.length === 0) st.say('【七星连珠】牌河为空，引渡不成立');
  },

  /** 造成 4 伤害，重复 3 次；墓地每有 1 张「连击」牌额外重复 1 次，最多额外 3 次 */
  async 骤风纵云({ st, io, link }) {
    const p = link.caster;
    const combo = st.p[p].grave.filter((c) => st.hasKw(c, '连击')).length;
    const extra = Math.min(3, combo);
    const times = 3 + extra;
    st.say(`【骤风纵云】墓地连击牌 ${combo} 张 → 额外重复 ${extra} 次，共 ${times} 次`);
    for (let i = 0; i < times; i++) {
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 4), 4, {
        kind: 'spell',
        source: link.card,
      });
    }
  },

  /**
   * 破坏对方场上所有牌，造成破坏牌总阶数之和的伤害。
   * 聚神：并除外对方墓地所有牌。连击：自己的也全部破坏，恢复总阶数之和的生命。
   */
  async 激流葬({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const theirs = [...st.p[opp].field];
    let tiers = 0;
    for (const c of theirs) {
      tiers += st.effectiveTier(c);
      st.say(`【激流葬】破坏了【${st.name(c)}】`);
      st.toGrave(c);
    }
    st.say(`【激流葬】破坏对方 ${theirs.length} 张牌，总阶数 ${tiers}`);

    if (link.payload.jushen) {
      const gy = [...st.p[opp].grave];
      for (const c of gy) st.toBanished(c);
      st.say(`【激流葬】聚神：除外对方墓地 ${gy.length} 张牌`);
    }
    if (st.playedThisTurn.length > 1) {
      const mine = [...st.p[p].field];
      let myTiers = 0;
      for (const c of mine) {
        myTiers += st.effectiveTier(c);
        st.say(`【激流葬】连击：破坏自己的【${st.name(c)}】`);
        st.toGrave(c);
      }
      healPlayer(st, p, myTiers);
      st.say(`【激流葬】连击：破坏自己 ${mine.length} 张牌，恢复 ${myTiers} 点生命`);
    }
    if (tiers > 0) {
      const t = await linkedDamageTarget(st, io, link);
      await dealDamage(st, io, p, t, tiers, { kind: 'spell', source: link.card });
    }
  },

  /** 双方恢复 6 点生命，溢出上限的恢复改为等量易伤；圆满翻倍 */
  async 地巫祝({ st, link }) {
    const p = link.caster;
    const amount = isYuanman(st, p) ? 12 : 6;
    if (amount === 12) st.say('【地巫祝·圆满】效果翻倍（各恢复 12）');
    for (const q of [0, 1] as PlayerId[]) {
      const healed = healPlayer(st, q, amount);
      const over = amount - healed;
      if (over > 0) {
        st.grantVuln(q, over, '地巫祝');
      }
    }
  },

  /** 造成 3+攻击力 的伤害，抽取「实际伤害/5」（向下取整）张牌 */
  async 乌从欲({ st, io, link }) {
    const p = link.caster;
    const w = st.weaponOf(p);
    const atk = w != null ? st.cards[w].atk : st.p[p].baseAtk;
    const dmg = 3 + atk;
    st.say(`【乌从欲】3 + 攻击力 ${atk} → ${dmg} 点伤害`);
    const t = await linkedDamageTarget(st, io, link);
    const res = await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card });
    const drawN = Math.floor(res.dealt / 5);
    if (drawN > 0) {
      st.draw(p, drawN);
      st.say(`【乌从欲】实际伤害 ${res.dealt} → 抽 ${drawN} 张牌`);
    }
  },

  /** 抽 3 张，获得等同当前手牌数量的护甲 */
  async 盛放({ st, link }) {
    const p = link.caster;
    st.draw(p, 3);
    const n = st.p[p].hand.length;
    grantArmor(st, p, n);
    st.say(`【盛放】抽 3 张，手牌 ${n} 张 → 获得 ${n} 点护甲`);
  },

  /** 对自己造成 5 伤害，再对对方造成 10 伤害；连击：自己免疫这 5 点伤害 */
  async 鲜血革命({ st, io, link }) {
    const p = link.caster;
    if (st.playedThisTurn.length > 1) {
      st.say('【鲜血革命】连击：免疫对自己的 5 点伤害');
    } else {
      await dealDamage(st, io, p, { kind: 'hero', player: p }, 5, {
        kind: 'spell',
        source: link.card,
      });
    }
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 10), 10, {
      kind: 'spell',
      source: link.card,
    });
  },

  /** 查看牌堆顶三张，选一张加入手牌，其余送去墓地 */
  async 提萃({ st, io, link }) {
    const p = link.caster;
    const n = Math.min(3, st.p[p].deck.length);
    if (n === 0) {
      st.say('【提萃】牌堆为空');
      return;
    }
    const viewed = st.p[p].deck.splice(0, n);
    const picked = await io.askPick(p, {
      title: '【提萃】选择 1 张加入手牌',
      cards: viewed,
      labels: viewed.map((c) => `${st.name(c)}（${st.effectiveTier(c)} 阶）`),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? viewed[0];
    st.place(c, 'hand', p);
    for (const x of viewed) if (x !== c) st.toGrave(x);
    st.say(`【提萃】将【${st.name(c)}】加入手牌，其余 ${viewed.length - 1} 张送去墓地`);
  },

  /** 选择敌我场上两张状态牌，交换它们的位置（归属随场上控制者规则改变） */
  async 转珠舸({ st, io, link }) {
    const pool = [...st.statusesOf(0), ...st.statusesOf(1)];
    if (pool.length < 2) {
      st.say('【转珠舸】场上状态牌不足 2 张，效果不成立');
      return;
    }
    const picked = await io.askPick(link.caster, {
      title: '【转珠舸】选择两张状态牌交换位置',
      cards: pool,
      labels: pool.map((c) => `P${st.cards[c].zoneOwner}【${st.name(c)}】`),
      min: 2,
      max: 2,
      optional: false,
    });
    const [a, b] = picked.length >= 2 ? picked : pool.slice(0, 2);
    const pa = st.cards[a].zoneOwner;
    const pb = st.cards[b].zoneOwner;
    st.place(a, 'field', pb);
    st.place(b, 'field', pa);
    st.say(`【转珠舸】交换【${st.name(a)}】（→ P${pb}）与【${st.name(b)}】（→ P${pa}）`);
  },

  /** 延长或减少指定状态牌 2 回合；减到 0 以下当场送入墓地 */
  async '刻刻！'({ st, io, link }) {
    const pool = [...st.statusesOf(0), ...st.statusesOf(1)];
    if (pool.length === 0) {
      st.say('【刻刻！】场上没有状态牌');
      return;
    }
    const picked = await io.askPick(link.caster, {
      title: '【刻刻！】选择要调整的状态牌',
      cards: pool,
      labels: pool.map((c) => `P${st.cards[c].zoneOwner}【${st.name(c)}】剩 ${st.cards[c].dur} 回合`),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    const dir = await io.askChoice(link.caster, {
      title: `【刻刻！】调整【${st.name(c)}】的持续回合`,
      options: ['延长 2 回合', '减少 2 回合'],
      hints: [`当前剩 ${st.cards[c].dur} 回合`, `当前剩 ${st.cards[c].dur} 回合`],
    });
    const before = st.cards[c].dur;
    st.cards[c].dur = dir === 0 ? before + 2 : before - 2;
    st.say(`【刻刻！】【${st.name(c)}】持续回合 ${before} → ${st.cards[c].dur}`);
    if (st.cards[c].dur <= 0) {
      st.say(`【${st.name(c)}】持续回合归零，送入墓地`);
      st.toGrave(c);
    }
  },

  /** 依时间顺序，将双方墓地合计 3 张牌返回拥有者手牌 */
  async 电表倒转({ st, link }) {
    const all = [...st.p[0].grave, ...st.p[1].grave].sort(
      (a, b) => st.cards[a].order - st.cards[b].order,
    );
    const take = all.slice(0, 3);
    if (take.length === 0) {
      st.say('【电表倒转】双方墓地都是空的');
      return;
    }
    for (const c of take) st.place(c, 'hand', st.cards[c].owner);
    st.say(
      `【电表倒转】按时间顺序返回 ${take.length} 张：` +
        take.map((c) => `P${st.cards[c].owner}【${st.name(c)}】`).join('、'),
    );
  },

  /**
   * 对对方造成「对方场上状态数 ×5」的伤害；状态数 ≥5 时，可把任意张
   * 状态的持续回合改为无限（用 999 表示）。
   * ⚠ 共鸣半句（除外自身，全场状态延长 1 回合）未登记 —— 共鸣表在 resonance.ts。
   */
  async 天人五衰({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const statuses = st.statusesOf(opp);
    const dmg = statuses.length * 5;
    st.say(`【天人五衰】对方场上 ${statuses.length} 张状态牌 → ${dmg} 点伤害`);
    if (statuses.length >= 5) {
      const picked = await io.askPick(p, {
        title: '【天人五衰】选择任意张状态牌，持续回合改为无限',
        cards: statuses,
        labels: statuses.map((c) => st.name(c)),
        min: 1,
        max: statuses.length,
        optional: true,
      });
      for (const c of picked) {
        st.cards[c].dur = 999;
        st.say(`【天人五衰】【${st.name(c)}】持续回合改为无限`);
      }
    }
    if (dmg > 0) {
      const t = await linkedDamageTarget(st, io, link);
      await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card });
    }
  },

  /**
   * 此牌的效果与对手上回合最后一张法术牌一致（前置条件见 requires.ts）。
   * 递归保护：对手上回合最后一张也是本牌时不再套娃。
   */
  async '藏影诡谲·浮云身'({ st, io, link }) {
    const p = link.caster;
    const rec = st.lastSpellBy[other(p)];
    if (!rec) {
      st.say('【藏影诡谲·浮云身】对手还没有打出过法术牌');
      return;
    }
    if (rec.name === '藏影诡谲·浮云身') {
      st.say('【藏影诡谲·浮云身】对手上回合最后一张也是本牌，不再复制');
      return;
    }
    const fn = EFFECTS[rec.name];
    if (!fn) {
      st.say(`【藏影诡谲·浮云身】无法复制【${rec.name}】（该卡效果未实现）`);
      return;
    }
    st.say(`【藏影诡谲·浮云身】复制对手上回合最后一张法术【${rec.name}】`);
    await fn({ st, io, link: copiedEffectLink(link, rec.name) });
  },

  /** 将此牌当作对方装备的复制品装备到自己场上；武器额外 +1/+1 */
  async 巧夺天工({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const pool = st.p[opp].field.filter((c) => {
      const s = st.sub(c);
      return s === '武器' || s === '宝具';
    });
    if (pool.length === 0) {
      st.say('【巧夺天工】对方场上没有装备牌');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【巧夺天工】选择要复制的对方装备',
      cards: pool,
      labels: pool.map((c) => `【${st.name(c)}】${st.cards[c].atk}/${st.cards[c].dur}`),
      min: 1,
      max: 1,
      optional: false,
    });
    const src = picked[0] ?? pool[0];
    const copy = st.makeCard(st.name(src), p);
    const isWeapon = st.sub(src) === '武器';
    if (isWeapon) {
      st.cards[copy].atk += 1;
      st.cards[copy].dur += 1;
    }
    st.placeToField(copy, p);
    st.say(
      `【巧夺天工】复制【${st.name(src)}】并装备到自己场上` +
        (isWeapon ? `（武器 +1/+1 → ${st.cards[copy].atk}/${st.cards[copy].dur}）` : ''),
    );
  },

  /* ---------------- 装备：白板与「上场即生效」 ---------------- */

  /** 5/2 白板武器（卡面只有风味文字） */
  async 无名剑({ st }) {
    st.say('【无名剑】5/2 白板武器，无附加效果');
  },

  /** 瞬发。装备时抽 2 张牌 */
  async 开悟禅杖({ st, link }) {
    st.draw(link.caster, 2);
    st.say('【开悟禅杖】装备时抽 2 张牌');
  },

  /** 攻击时若对方场上没有状态牌和装备牌，额外造成 2 伤害（钩子见 rules.resolveAttack） */
  async 制蛮斧({ st }) {
    st.say('【制蛮斧】在场上：攻击时若对方场上没有状态与装备，额外造成 2 伤害');
  },

  /** 腐蚀。攻击后可将双方墓地一张牌洗回拥有者牌堆（钩子见 rules.resolveAttack） */
  async 寒香扇({ st }) {
    st.say('【寒香扇】在场上：腐蚀，攻击后可将双方墓地一张牌洗回拥有者牌堆');
  },

  /** 回合结束时若本回合没有打出手牌，恢复 5 点生命；自己墓地没有牌则额外恢复 4（钩子见 fortune.ongoingTurnEnd） */
  async 不语钟({ st }) {
    st.say('【不语钟】在场上：回合结束未打出手牌则恢复 5 点生命（墓地空则额外 4 点）');
  },

  /** 回合结束后恢复所有灵能，若灵能已满则抽 1 张（钩子见 fortune.ongoingTurnEnd） */
  async 婆娑酒杯({ st }) {
    st.say('【婆娑酒杯】在场上：回合结束恢复所有灵能，满灵能时抽 1 张');
  },

  /** 压轴。每回合开始获得 1 点灵能（钩子见 fortune.ongoingTurnStart） */
  async 小周天运转({ st }) {
    st.say('【小周天运转】在场上：每回合开始获得 1 点灵能');
  },

  /* ================================================================
   * 第二十三轮（2026-10-20）：剩余可实现的法术 / 状态 / 装备批
   * ================================================================ */

  /**
   * 禁制：对方手牌 >2（requires.ts）。
   * “对手洗手牌”按裁决 R-21：在对方手牌内部打乱顺序，随后暗置按位置选择；
   * 不是把剩余手牌洗入牌库。选中的 1 张破坏（聚神改为获得）；
   * 自己没有手牌的场合额外选一张。未选中的牌始终留在对方手牌。
   */
  async 妙手空空({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    if (st.p[opp].hand.length === 0) {
      st.say('【妙手空空】对手没有手牌，效果不成立');
      return;
    }
    st.rng.shuffle(st.p[opp].hand);
    const hand = [...st.p[opp].hand];
    const n = Math.min(st.p[p].hand.length === 0 ? 2 : 1, hand.length);
    const picked = await io.askPick(p, {
      title: `【妙手空空】从对手手牌中选 ${n} 张`,
      cards: hand,
      // 对手手牌保密（用户 2026-10-22）：盲选，看不到牌名
      labels: hiddenHandLabels(hand.length),
      min: n,
      max: n,
      optional: false,
    });
    const take = picked.length > 0 ? picked : hand.slice(0, n);
    for (const c of take) {
      if (link.payload.jushen) {
        st.place(c, 'hand', p);
        st.say('【妙手空空】聚神：获得对方 1 张手牌');
      } else {
        st.toGrave(c);
        st.say('【妙手空空】破坏了对方 1 张手牌');
      }
    }
    st.say('【妙手空空】对手剩余手牌仅重新打乱顺序，仍留在手牌');
  },

  /** 引渡 1，然后将场上一张同类型牌返回拥有者牌组；没有同类型则弃自己一张牌 */
  async 踏雪寻梅·宿穷冬({ st, io, link }) {
    const p = link.caster;
    const got = await ferry(st, p, 1, io);
    const fetched = got[0];
    const cat = fetched != null ? st.category(fetched) : null;
    const pool = [...st.p[0].field, ...st.p[1].field].filter(
      (c) => cat != null && st.category(c) === cat,
    );
    if (pool.length > 0) {
      const picked = await io.askPick(p, {
        title: '【踏雪寻梅】选择场上同类型的一张牌返回其拥有者牌组',
        cards: pool,
        labels: pool.map((c) => `P${st.cards[c].zoneOwner}【${st.name(c)}】`),
        min: 1,
        max: 1,
        optional: false,
      });
      const x = picked[0] ?? pool[0];
      const owner = st.cards[x].owner;
      st.place(x, 'deck', owner);
      st.rng.shuffle(st.p[owner].deck);
      st.say(`【踏雪寻梅】将与引渡牌同类型的【${st.name(x)}】返回 P${owner} 牌组`);
      return;
    }
    const hand = [...st.p[p].hand];
    if (hand.length === 0) {
      st.say('【踏雪寻梅】没有同类型牌，且自己没有手牌可弃');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【踏雪寻梅】没有同类型牌，弃置自己一张牌',
      cards: hand,
      labels: hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const x = picked[0] ?? hand[0];
    st.toGrave(x);
    st.say(`【踏雪寻梅】弃置【${st.name(x)}】`);
  },

  /** 10 伤害；2 回合后对方回合结束时恢复 6；圆满：对方先恢复 10 再受 15 */
  async 枯荣乙木神光({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    if (isYuanman(st, p)) {
      healPlayer(st, opp, 10);
      st.say('【枯荣乙木神光·圆满】对方恢复 10 点生命');
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 15), 15, {
        kind: 'spell',
        source: link.card,
      });
      st.say('【枯荣乙木神光·圆满】对方受到 15 点伤害');
      return;
    }
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 10), 10, {
      kind: 'spell',
      source: link.card,
    });
    // "2回合后，对方回合结束时恢复" → 对方回合（st.turn + 1）的 endTurn 结算
    //（endTurn 里 heal 只在 d.p 自己的回合结束兑付，相位正确）
    st.delayed.push({ kind: 'heal', p: opp, atTurn: st.turn + 1, amount: 6 });
    st.say('【枯荣乙木神光】对方回合结束时恢复 6 点生命');
  },

  /** 2 + 对方已损失生命 30% 的伤害；连击比例升为 40% */
  async 焚心断念({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const ratio = st.playedThisTurn.length > 1 ? 0.4 : 0.3;
    if (ratio === 0.4) st.say('【焚心断念】连击：比例上升为 40%');
    const lost = Math.max(0, st.p[opp].maxHp - st.p[opp].hp);
    const dmg = 2 + Math.floor(lost * ratio);
    st.say(`【焚心断念】对方已损失 ${lost} 生命 → ${dmg} 点伤害`);
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card });
  },

  /** 禁制：弃两张手牌。双方互换生命值；圆满双方互换手牌 */
  async 乾坤逆转({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const hand = [...st.p[p].hand];
    const n = Math.min(2, hand.length);
    if (n > 0) {
      const picked = await io.askPick(p, {
        title: `【乾坤逆转】禁制：弃置 ${n} 张手牌`,
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: n,
        max: n,
        optional: false,
      });
      for (const c of picked.length > 0 ? picked : hand.slice(0, n)) st.toGrave(c);
    }
    // 差值明确视为伤害/治疗：走统一管线，因此免疫、护甲、禁疗、
    // 伤害/治疗修正、致命替代与相关触发都能正常响应。先快照双方生命，
    // 避免先结算的一方改变后一次差额。
    const hp0 = st.p[0].hp;
    const hp1 = st.p[1].hp;
    st.say(`【乾坤逆转】双方生命互换：${hp0} ↔ ${hp1}`);
    const source = { kind: 'spell' as const, source: link.card };
    if (hp1 > hp0) {
      await healPlayer(st, 0, hp1 - hp0, link.card ?? undefined);
    } else if (hp0 > hp1) {
      await dealDamage(st, io, p, { kind: 'hero', player: 0 }, hp0 - hp1, source);
    }
    if (hp0 > hp1) {
      await healPlayer(st, 1, hp0 - hp1, link.card ?? undefined);
    } else if (hp1 > hp0) {
      await dealDamage(st, io, p, { kind: 'hero', player: 1 }, hp1 - hp0, source);
    }
    if (isYuanman(st, p)) {
      const a = [...st.p[p].hand];
      const b = [...st.p[opp].hand];
      for (const c of a) st.place(c, 'hand', opp);
      for (const c of b) st.place(c, 'hand', p);
      st.say('【乾坤逆转·圆满】双方手牌互换');
    }
  },

  /** 双方依次弃置任意数量手牌，每次 +1；放弃者受到 12 伤害 */
  async 穷兵黩武({ st, io, link }) {
    const p = link.caster;
    // R-25：从回合玩家开始，而不是从施法者开始。
    const order: PlayerId[] = [st.active, other(st.active)];
    let need = 1;
    // 没有四轮上限。每轮双方使用相同的 need；轮末仍有人成功弃牌就 +1。
    // 若整轮无人弃牌（拒绝或手牌不足），结束，避免 0 手牌无限自动受伤。
    for (;;) {
      let acted = false;
      for (const q of order) {
        if (st.gameOver != null) continue;
        const hand = [...st.p[q].hand];
        if (hand.length < need) {
          for (const c of hand) st.toGrave(c);
          await dealDamage(st, io, p, { kind: 'hero', player: q }, 12, {
            kind: 'spell',
            source: link.card,
          });
          st.say(`【穷兵黩武】P${q} 手牌不足 ${need} 张，弃到 0，不再询问，受到 12 伤害`);
          continue;
        }
        const idx = await io.askChoice(q, {
          title: `【穷兵黩武】弃置 ${need} 张手牌？`,
          options: [`弃置 ${need} 张`, '不弃置（受到 12 伤害）'],
          hints: [`手牌 ${hand.length} 张`, `当前需要 ${need} 张`],
        });
        if (idx !== 0) {
          await dealDamage(st, io, p, { kind: 'hero', player: q }, 12, {
            kind: 'spell',
            source: link.card,
          });
          st.say(`【穷兵黩武】P${q} 选择不弃置 → 受到 12 伤害`);
          continue;
        }
        const picked = await io.askPick(q, {
          title: `【穷兵黩武】弃置 ${need} 张手牌`,
          cards: hand,
          labels: hand.map((c) => st.name(c)),
          min: need,
          max: need,
          optional: false,
        });
        const take = picked.length === need ? picked : hand.slice(0, need);
        for (const c of take) st.toGrave(c);
        acted = true;
      }
      if (!acted) break;
      need += 1;
    }
  },

  /** 对方进行一次洗牌（牌堆与牌河） */
  async 波动命运({ st, link }) {
    const opp = other(link.caster);
    st.rng.shuffle(st.p[opp].deck);
    st.rng.shuffle(st.p[opp].river);
    st.say(`【波动命运】对方牌堆与牌河各洗一次（牌河 ${st.p[opp].river.length} 张）`);
  },

  /** 从牌堆随机获得一张装备；R-27：随机获得。该牌本回合获得“瞬发”，随后洗牌。 */
  async 大海捞针({ st, link }) {
    const p = link.caster;
    const candidates = st.p[p].deck.filter((c) => st.category(c) === 'equip');
    if (candidates.length === 0) {
      st.rng.shuffle(st.p[p].deck);
      st.say('【大海捞针】牌堆里没有装备牌，洗牌后结束');
      return;
    }
    st.rng.shuffle(candidates);
    const c = candidates[0];
    const deck = st.p[p].deck;
    deck.splice(deck.indexOf(c), 1);
    st.place(c, 'hand', p);
    st.cards[c].instantUntilTurn = st.turn;
    st.rng.shuffle(st.p[p].deck);
    st.say(`【大海捞针】随机获得【${st.name(c)}】（本回合获得瞬发），洗牌`);
  },

  /** 从牌堆随机获得一张状态；R-27：随机获得。持续回合 +1 延迟到使用进场时。 */
  async 猴子捞月({ st, link }) {
    const p = link.caster;
    const candidates = st.p[p].deck.filter((c) => st.category(c) === 'status');
    if (candidates.length === 0) {
      st.rng.shuffle(st.p[p].deck);
      st.say('【猴子捞月】牌堆里没有状态牌，洗牌后结束');
      return;
    }
    st.rng.shuffle(candidates);
    const c = candidates[0];
    const deck = st.p[p].deck;
    deck.splice(deck.indexOf(c), 1);
    st.place(c, 'hand', p);
    st.cards[c].durBonusOnUse += 1;
    st.rng.shuffle(st.p[p].deck);
    st.say(`【猴子捞月】随机获得【${st.name(c)}】（使用时持续回合 +1），洗牌`);
  },

  /** 弃一张手牌并公开牌河，按序引渡一张同类型牌 */
  async 有舍有得({ st, io, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    if (hand.length === 0) {
      st.say('【有舍有得】自己没有手牌可弃');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【有舍有得】弃置一张手牌',
      cards: hand,
      labels: hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const d = picked[0] ?? hand[0];
    const cat = st.category(d);
    st.toGrave(d);
    st.say(`【有舍有得】弃置【${st.name(d)}】，公开牌河：${st.p[p].river.map((c) => st.name(c)).join('、') || '（空）'}`);
    const target = st.p[p].river.find((c) => st.category(c) === cat);
    if (target == null) {
      st.say('【有舍有得】牌河没有同类型的牌，引渡不成立');
      return;
    }
    st.place(target, 'hand', p);
    st.say(`【有舍有得】引渡同类型【${st.name(target)}】`);
  },

  /** 回合开始时才能发动；除外双方墓地所有法术牌，对对方造成 8+除外数 伤害 */
  async 万法归流·恨江去({ st, io, link }) {
    const p = link.caster;
    let n = 0;
    for (const q of [0, 1] as PlayerId[]) {
      for (const c of [...st.p[q].grave]) {
        if (st.category(c) !== 'spell') continue;
        st.toBanished(c);
        n += 1;
      }
    }
    st.say(`【万法归流】除外双方墓地 ${n} 张法术牌`);
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 8 + n), 8 + n, {
      kind: 'spell',
      source: link.card,
    });
    st.p[p].noSpellTurn = st.turn;
    st.say('【万法归流】本回合不能再打出法术牌');
  },

  /** 展示所有手牌，其等阶降低一阶；手牌阶数全同则抽 N 张、获得 N 灵能（N=阶数）；圆满改抽 2 */
  async 仙人抚顶({ st, io, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    for (const c of hand) st.cards[c].tierMod -= 1;
    st.say(`【仙人抚顶】展示手牌 ${hand.length} 张，等阶各降低 1`);
    if (isYuanman(st, p)) {
      st.draw(p, 2);
      st.say('【仙人抚顶·圆满】改为抽 2 张牌');
      return;
    }
    const tiers = new Set(hand.map((c) => st.effectiveTier(c)));
    if (hand.length > 0 && tiers.size === 1) {
      const n = Math.max(1, [...tiers][0]);
      st.draw(p, n);
      st.gainEnergy(p, n);
      st.say(`【仙人抚顶】手牌全是 ${n} 阶 → 抽 ${n} 张、获得 ${n} 点灵能`);
    } else {
      st.say('【仙人抚顶】手牌阶数不同，不抽牌');
    }
    void io;
  },

  /** 恢复 10 生命，破坏自身任意状态牌；破坏后状态区为空则抽 1 */
  async 松上雪({ st, io, link }) {
    const p = link.caster;
    healPlayer(st, p, 10);
    st.say('【松上雪】恢复 10 点生命');
    const pool = st.statusesOf(p);
    if (pool.length > 0) {
      const picked = await io.askPick(p, {
        title: '【松上雪】选择要破坏的自身状态牌',
        cards: pool,
        labels: pool.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? pool[0];
      st.toGrave(c);
      st.say(`【松上雪】破坏了【${st.name(c)}】`);
    }
    if (st.statusesOf(p).length === 0) {
      st.draw(p, 1);
      st.say('【松上雪】状态区没有牌，抽 1 张');
    }
  },

  /** 禁制：支付 10 生命。将双方墓地一张牌加入手牌 */
  async 盗墓者({ st, io, link }) {
    const p = link.caster;
    st.p[p].hp -= 10;
    st.say(`【盗墓者】支付 10 点生命 → ${st.p[p].hp} HP`);
    if (st.p[p].hp <= 0) {
      st.gameOver = other(p);
      return;
    }
    const pool = [...st.p[0].grave, ...st.p[1].grave];
    if (pool.length === 0) {
      st.say('【盗墓者】双方墓地都没有牌');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【盗墓者】选择双方墓地一张牌加入手牌',
      cards: pool,
      labels: pool.map((c) => `P${st.cards[c].owner}【${st.name(c)}】`),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    st.place(c, 'hand', p);
    st.say(`【盗墓者】将【${st.name(c)}】加入手牌`);
  },

  /** 对方发动法术时，弃一张手牌使其无效并除外 */
  async 奇异飓风({ st, io, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    if (hand.length === 0) {
      // "弃置一张手牌"是代价（2026-12-02 默认裁决）：没有手牌就不能发动，
      // 不能 0 手牌白嫖"无效并除外"
      st.say('【奇异飓风】没有手牌可弃置（代价不成立），效果不成立');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【奇异飓风】弃置一张手牌',
      cards: hand,
      labels: hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const d = picked[0] ?? hand[0];
    st.toGrave(d);
    st.say(`【奇异飓风】弃置【${st.name(d)}】`);
    const target = findLink(st, link.negateTarget);
    if (!target) {
      st.say('【奇异飓风】没有可无效的法术，效果不成立');
      return;
    }
    if (!st.negateLink(target)) {
      st.say('【奇异飓风】对方效果无法被无效，落空');
      return;
    }
    if (target.card != null && st.cards[target.card].zone === 'chain') st.toBanished(target.card);
    st.say(`【奇异飓风】无效并除外【${target.name}】`);
  },

  /** 对方使用装备牌或发动装备效果时，使其无效并除外 */
  async 武装解除({ st, link }) {
    const target = findLink(st, link.negateTarget);
    if (!target) {
      st.say('【武装解除】没有可无效的装备效果，效果不成立');
      return;
    }
    if (!st.negateLink(target)) {
      st.say('【武装解除】对方效果无法被无效，落空');
      return;
    }
    if (target.card != null && st.cards[target.card].zone === 'chain') st.toBanished(target.card);
    st.say(`【武装解除】无效并除外【${target.name}】`);
  },

  /** 对方在回合外抽牌时发动，获得对方 2 张牌 */
  async 捕风捉影({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const pool = [...st.p[opp].hand];
    if (pool.length === 0) {
      st.say('【捕风捉影】对方没有手牌可夺取');
      return;
    }
    const n = Math.min(2, pool.length);
    const picked = await io.askPick(p, {
      title: `【捕风捉影】选择获得对方 ${n} 张手牌`,
      cards: pool,
      // 对手手牌保密（用户 2026-10-22）：盲选
      labels: hiddenHandLabels(pool.length),
      min: n,
      max: n,
      optional: false,
    });
    for (const c of picked.length > 0 ? picked : pool.slice(0, n)) st.place(c, 'hand', p);
    st.say(`【捕风捉影】获得对方 ${n} 张手牌`);
  },

  /** 武器攻击 +2，抽一张牌 */
  async 锤炼({ st, link }) {
    const p = link.caster;
    const w = st.weaponOf(p);
    if (w != null) {
      st.cards[w].atk += 2;
      st.say(`【锤炼】【${st.name(w)}】攻击 +2 → ${st.cards[w].atk}`);
    } else {
      st.say('【锤炼】自己没有武器，仅抽 1 张');
    }
    st.draw(p, 1);
  },

  /** 除外对手牌堆顶 2 张，造成 5+2×其中法术数 的伤害 */
  async 香俱沉({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    let spells = 0;
    for (let i = 0; i < 2; i++) {
      const c = st.p[opp].deck.shift();
      if (c == null) break;
      if (st.category(c) === 'spell') spells += 1;
      st.toBanished(c);
    }
    const dmg = 5 + 2 * spells;
    st.say(`【香俱沉】除外对方牌堆顶 2 张（法术 ${spells} 张）→ ${dmg} 点伤害`);
    const t = await linkedDamageTarget(st, io, link);
    await dealDamage(st, io, p, t, dmg, { kind: 'spell', source: link.card });
  },

  /** 双方各将牌顶 4 张送去墓地，自己恢复其中法术牌数量之和的生命 */
  async 流云索阴({ st, link }) {
    const p = link.caster;
    let spells = 0;
    for (const q of [0, 1] as PlayerId[]) {
      for (let i = 0; i < 4; i++) {
        const c = st.p[q].deck.shift();
        if (c == null) break;
        if (st.category(c) === 'spell') spells += 1;
        st.toGrave(c);
      }
    }
    healPlayer(st, p, spells);
    st.say(`【流云索阴】双方各送墓 4 张，其中法术 ${spells} 张 → 恢复 ${spells} 点生命`);
  },

  /** 对方发起攻击时取消本次攻击，且本回合对方不能再攻击 */
  async 迟徘徊({ st, link }) {
    const opp = other(link.caster);
    const target = findLink(st, link.negateTarget);
    if (!target) {
      st.say('【迟徘徊】没有可取消的攻击，效果不成立');
      return;
    }
    if (!st.negateLink(target)) {
      st.say('【迟徘徊】对方效果无法被无效，落空');
      return;
    }
    st.p[opp].attacksUsed = 99;
    st.say('【迟徘徊】取消本次攻击，本回合对方不能再发起攻击');
  },

  /** 获得「已损失生命 ÷6」的法术强度 */
  async 君韬危({ st, link }) {
    const p = link.caster;
    const lost = Math.max(0, st.p[p].maxHp - st.p[p].hp);
    const gain = Math.floor(lost / 6);
    st.p[p].spellPower += gain;
    st.say(`【君韬危】已损失 ${lost} 生命 → 法术强度 +${gain}（现 ${st.p[p].spellPower}）`);
  },

  /** 持有者最高的一种类型等阶临时 -2（减益落在对方场上；离场回滚，见 state.onLeave） */
  async 糜毒世({ st, link }) {
    const holder = (link.payload.placeTo as PlayerId | undefined) ?? other(link.caster);
    const t = st.p[holder].tiers;
    let best: Category = 'spell';
    for (const c of ['spell', 'equip', 'status'] as Category[]) if (t[c] > t[best]) best = c;
    const before = t[best];
    const after = Math.max(1, before - 2);
    t[best] = after;
    // 记削减量，状态离场时回滚（2026-12-02 修复"临时变永久"）
    const self = link.card;
    if (self != null) {
      st.cards[self].miduCat = best;
      st.cards[self].miduDelta = before - after;
    }
    st.say(
      `【糜毒世】P${holder} 最高类别（${best}）等阶 ${before} → ${after}（临时，状态离场时恢复）`,
    );
  },

  /** 禁制：弃一张手牌。提升一次等阶；圆满改为抽 1 + 引渡 1 */
  async 请诣太素·授玄珠({ st, io, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    if (hand.length > 0) {
      const picked = await io.askPick(p, {
        title: '【请诣太素】禁制：弃置一张手牌',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const d = picked[0] ?? hand[0];
      st.toGrave(d);
      st.say(`【请诣太素】弃置【${st.name(d)}】`);
    }
    if (isYuanman(st, p)) {
      st.draw(p, 1);
      await ferry(st, p, 1, io);
      st.say('【请诣太素·圆满】改为抽 1 张、引渡 1');
      return;
    }
    const t = st.p[p].tiers;
    const CN: Record<Category, string> = { spell: '法术', equip: '装备', status: '状态' };
    const cats = (['spell', 'equip', 'status'] as Category[]).filter((c) => upgradeTier(t, c));
    if (cats.length === 0) {
      st.say('【请诣太素】等阶已满，无法升阶');
      return;
    }
    const idx = await io.askChoice(p, {
      title: '【请诣太素】选择升阶类别',
      options: cats.map((c) => `升阶：${CN[c]} ${t[c]} → ${t[c] + 1}`),
      note: '规则 5.2.3：只能升「最低」的类别。',
    });
    const c = cats[Math.max(0, Math.min(cats.length - 1, idx))];
    const next = upgradeTier(t, c);
    if (next) {
      st.p[p].tiers = next;
      st.say(`【请诣太素】升阶 → ${tierLabel(next)}`);
    }
  },

  /** 将对手场上所有牌返回其拥有者手中，对方受到 3+返回数 的伤害 */
  async 朔风霰雪({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const cards = [...st.p[opp].field];
    for (const c of cards) {
      // 弹回手牌不是破坏，但关联封存、临时护甲等离场状态必须清理。
      st.detach(c);
      st.onLeave(c, 'hand');
      st.place(c, 'hand', st.cards[c].owner);
    }
    st.say(`【朔风霰雪】对方场上 ${cards.length} 张牌返回手中`);
    await dealDamage(st, io, p, { kind: 'hero', player: opp }, 3 + cards.length, {
      kind: 'spell',
      source: link.card,
    });
  },

  /** 对方展示一张牌；自己舍弃同阶同类型一张，造成 5+阶数×2 的伤害 */
  async 靖平敕({ st, io, link }) {
    await resolveJingpingchi(st, io, link.caster, link.card);
  },

  /** 献祭装备槽换永久强化（三选一：攻击 +4 / 生命上限 +10 / 两者） */
  async 碎刃通神({ st, io, link }) {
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
      note: both ? '装备槽以宝具槽计（武器/宝具分开计数，见待定规则）。' : '仅剩 1 个槽，不能选择“两者”。',
    });
    if (idx < 0 || idx > 1 && !both) {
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

  /** 启动式效果在 ACTIVES['爵制']；打出此状态本身不附带一次弃牌。 */
  async 爵制({ st, link }) {
    st.say(`【爵制】已在场：主要阶段可弃两张手牌，随机获得同阶数、同类型牌`);
    void link;
  },

  /** 查看牌堆，选一张加入手牌并洗牌（自身使用不消耗灵能，见 COST_RULES） */
  async 神之一手({ st, io, link }) {
    const p = link.caster;
    const pool = [...st.p[p].deck];
    if (pool.length === 0) {
      st.say('【神之一手】牌堆为空');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【神之一手】查看牌堆，选择一张加入手牌',
      cards: pool,
      labels: pool.map((c) => `${st.name(c)}（${st.effectiveTier(c)} 阶）`),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? pool[0];
    st.place(c, 'hand', p);
    st.rng.shuffle(st.p[p].deck);
    st.say(`【神之一手】将【${st.name(c)}】加入手牌，洗牌`);
  },

  /** 压轴。对方发动牌时，引渡 1；若类型与对方那张牌相同则无效并除外 */
  async 料敌先机({ st, io, link }) {
    const p = link.caster;
    const target = findLink(st, link.negateTarget);
    const got = await ferry(st, p, 1, io);
    const c = got[0];
    if (c == null) {
      st.say('【料敌先机】牌河为空，引渡不成立');
      return;
    }
    st.say(`【料敌先机】引渡【${st.name(c)}】（${st.category(c)}）`);
    if (!target || target.card == null) {
      st.say('【料敌先机】没有可比对的目标牌');
      return;
    }
    if (st.category(target.card) !== st.category(c)) {
      st.say(`【料敌先机】类型不同（对方为 ${st.category(target.card)}），不无效`);
      return;
    }
    if (!st.negateLink(target)) {
      st.say('【料敌先机】对方效果无法被无效，落空');
      return;
    }
    if (st.cards[target.card].zone === 'chain') st.toBanished(target.card);
    st.say(`【料敌先机】类型一致，无效并除外【${target.name}】`);
  },

  /** 对方发动法术时无效并除外；自己按类型受到 5/7/10 伤害 */
  async 秘血汞({ st, io, link }) {
    const p = link.caster;
    const target = findLink(st, link.negateTarget);
    if (!target) {
      st.say('【秘血汞】没有可无效的法术，效果不成立');
      return;
    }
    const sub = target.card != null ? st.def(target.card).sub : '吟唱';
    if (!st.negateLink(target)) {
      st.say('【秘血汞】对方效果无法被无效，落空');
      return;
    }
    if (target.card != null && st.cards[target.card].zone === 'chain') st.toBanished(target.card);
    const dmg = sub === '速攻' ? 7 : sub === '反制' ? 10 : 5;
    st.say(`【秘血汞】无效并除外【${target.name}】（${sub}）→ 自己受 ${dmg} 点伤害`);
    await dealDamage(st, io, p, { kind: 'hero', player: p }, dmg, {
      kind: 'spell',
      source: link.card,
    });
  },

  /** 除外自己牌堆，自己回合数再过 5 个后获得游戏胜利 */
  async 我视我图·天下覆({ st, link }) {
    const p = link.caster;
    const deck = [...st.p[p].deck];
    for (const c of deck) st.toBanished(c);
    // 当前回合结束计第 1 次；之后再经过 4 个自己的回合结束，第 5 次立即获胜。
    if (st.worldEndCount[p] < 0) st.worldEndCount[p] = 0;
    st.say(`【我视我图·天下覆】除外自己牌堆 ${deck.length} 张；自己的回合结束计数 ${st.worldEndCount[p]}/5，第 5 次结束时获胜`);
  },

  /** 禁制：墓地三类各 ≥3。除外自己墓地所有牌，阶数之和等于生命则获胜 */
  async 斩却三尸·仙无漏({ st, link }) {
    const p = link.caster;
    const all = [...st.p[p].grave];
    let sum = 0;
    for (const c of all) {
      sum += st.effectiveTier(c);
      st.toBanished(c);
    }
    st.say(`【斩却三尸】除外自己墓地 ${all.length} 张，总阶数 ${sum}，生命 ${st.p[p].hp}`);
    if (sum === st.p[p].hp) {
      st.gameOver = p;
      st.say('=== 阶数之和等于生命，直接获得游戏胜利 ===');
    }
  },

  /** 造成 12 点破甲伤害（连击时速度改为反制，见 speedOf） */
  async 炎龙纵({ st, io, link }) {
    const p = link.caster;
    if (st.playedThisTurn.length > 1) st.say('【炎龙纵】连击：此牌按「反制」速度结算');
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link), 12, {
      kind: 'spell',
      pierce: true,
      source: link.card,
    });
  },

  /** 装备时若任一方生命 <15，则武器 +1/+1 */
  async 剖心匕({ st, link }) {
    const anyLow = st.p[0].hp < 15 || st.p[1].hp < 15;
    const card = link.card;
    if (card != null && anyLow) {
      st.cards[card].atk += 1;
      st.cards[card].dur += 1;
      st.say(`【剖心匕】有玩家生命 <15，武器 +1/+1 → ${st.cards[card].atk}/${st.cards[card].dur}`);
    } else {
      st.say('【剖心匕】双方生命都不低于 15，无加成');
    }
  },

  /* ---------------- 钩子卡：效果住在别处，这里只负责让卡能出场 ---------------- */

  /** 持有者每次使用牌，其对应类别等阶永久 -1（钩子见 rules.playCard） */
  async 锁清秋({ st }) {
    st.say('【锁清秋】在场上：持有者每次使用牌，该类别等阶永久 -1');
  },

  /** 受到伤害 -1，圆满 -3（钩子见 combat.fieldDamageMods） */
  async 琉璃百褶裙({ st }) {
    st.say('【琉璃百褶裙】在场上：受到伤害 -1（圆满时 -3）');
  },

  /** 自己受到的伤害 +50%（钩子见 combat.fieldDamageMods） */
  async 不详之刃({ st }) {
    st.say('【不详之刃】在场上：永久迅捷，自己受到的伤害 +50%');
  },

  /** 自己造成的伤害获得破甲（钩子见 combat.dealToHero） */
  async 吾主在此({ st }) {
    st.say('【吾主在此】在场上：自己造成的伤害获得破甲');
  },

  /**
   * 【瑞气云】场上光环：可以将对对方的伤害转化为对自己的治疗；
   * 若如此做，运势：x（x = 转化的伤害值），成功则额外增加 x 点护甲。
   * 问询与结算都在 rules.tryRedirectDamage（经 st.damageRedirect 回调），
   * 这里只负责"装上时喊一嗓子"。
   */
  async 瑞气云({ st }) {
    st.say('【瑞气云】在场上：可以把对对方的伤害转化为对自己的治疗（运势 x → x 护甲）');
  },

  /** 被动：武器迅捷 + 攻击后累积"卡牌伤害 +2"（钩子见 rules.attack / combat 两条管线） */
  async 聚能法杖({ st }) {
    st.say('【聚能法杖】在场上：迅捷（攻击不耗灵能），攻击后累积卡牌伤害 +2');
  },

  /** 速攻。直到回合结束，对方主要阶段每次抽牌，自己抽 1 张（钩子见 state.draw） */
  async 好风借力({ st, link }) {
    st.p[link.caster].drawEchoTurn = st.turn;
    st.say('【好风借力】直到回合结束，对方主要阶段每次抽牌，自己抽 1 张牌');
  },

  /**
   * 速攻。"对方立刻打出一张伤害牌或者受到 8 点伤害。"
   * 伤害牌按**单独维护的伤害牌表**（DAMAGE_CARDS，2026-12-02 用户裁决，
   * 不再按卡面含"伤害"二字猜）；可负担性按 costOf 实算（瞬发牌 0 费也能打）。
   * 选牌后登记 pendingForcedPlay，flushPoints 兑现（真正打出要引擎，效果表拿不到它）。
   */
  async 邀战({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const pool = st.p[opp].hand.filter(
      (c) =>
        st.category(c) === 'spell' &&
        DAMAGE_CARDS.has(st.name(c)) &&
        costOf(st, opp, c).cost <= st.p[opp].energy,
    );
    if (pool.length === 0) {
      st.say('【邀战】对方没有可打出的伤害牌 → 受到 8 点伤害');
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 8), 8, {
        kind: 'spell',
        source: link.card ?? undefined,
      });
      return;
    }
    const picked = await io.askPick(opp, {
      title: '【邀战】立刻打出一张伤害牌，否则受到 8 点伤害',
      cards: pool,
      labels: pool.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: true,
    });
    const c = picked[0];
    if (c == null) {
      st.say('【邀战】对方拒绝打出 → 受到 8 点伤害');
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 8), 8, {
        kind: 'spell',
        source: link.card ?? undefined,
      });
      return;
    }
    st.pendingForcedPlay.push({ card: c, actor: opp, by: p });
  },

  /** 被动：本回合第 1 张法术效果触发两次 / 第 2 张无效 / 第 3 张受 10 伤（钩子见 resolveChain） */
  async 热雪({ st }) {
    st.say('【热雪】在场上：每回合第 1 张法术效果触发两次，第 2 张效果无效，第 3 张使用后受到 10 点伤害');
  },

  /** 被动：每次触发占卜/运势/引渡/余烬获得 1 易伤；每次获得易伤额外 +1（入口收口在 st.grantVuln）。共鸣半句暂未实现 */
  async 靡毒({ st }) {
    st.say('【靡毒】在场上：每次占卜/运势/引渡/余烬获得 1 易伤；每次获得易伤额外 +1');
  },

  /** 被动：每次造成/受到伤害 +1 易伤，每累计 3 层弃一张手牌（钩子见 dealToHero）。共鸣半句暂未实现 */
  async 竹取({ st }) {
    st.say('【竹取】在场上：每次造成/受到伤害获得 1 易伤；每累计 3 点送一张手牌去墓地');
  },

  /**
   * 瞬发。随机观看对方牌河三张，除外其中一张。
   * "对方引渡时改为：速攻。将引渡牌和对方牌河两张牌混洗，选择一张除外"
   * （2026-12-02 补齐）：拦截在 fortune.ferry 入口结算；**永久生效**
   * （用户 2026-12-02 裁决，不到期）。
   */
  async 心腹之患({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    st.xinfuOwner = p;
    st.say(`【心腹之患】生效：P${opp} 引渡时将被拦截（速攻混洗除外，永久）`);
    const river = st.p[opp].river;
    if (river.length === 0) {
      st.say('【心腹之患】对方牌河为空，效果不成立');
      return;
    }
    const shuffled = [...river];
    st.rng.shuffle(shuffled);
    const view = shuffled.slice(0, Math.min(3, river.length));
    const picked = await io.askPick(p, {
      title: '【心腹之患】随机观看对方牌河三张牌，除外其中一张',
      cards: view,
      labels: view.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? view[0];
    st.toBanished(c);
    st.say('【心腹之患】对方牌河的一张牌被除外');
  },

  /**
   * 将所有手牌交给对手 → 对手暗置任意数量（哪些牌暗置不进战报）→
   * 施放者选"获得暗置的"或"获得未暗置的"。
   * （热座 UI 下"暗置"只是不写进日志，双方同屏时挡不住偷看 —— 引擎层面
   * 隐藏信息通道仍是缺口，见 README。）
   */
  async 正始两仪·帝观元({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const myHand = [...st.p[p].hand];
    for (const c of myHand) st.place(c, 'hand', opp);
    st.say(`【帝观元】P${p} 的 ${myHand.length} 张手牌全部交给对手`);
    const oppHand = [...st.p[opp].hand];
    if (oppHand.length === 0) {
      st.say('【帝观元】对手没有手牌，效果结束');
      return;
    }
    const picked = await io.askPick(opp, {
      title: '【帝观元】暗置任意数量的手牌（不公开）',
      cards: oppHand,
      labels: oppHand.map((c) => st.name(c)),
      min: 0,
      max: oppHand.length,
      optional: true,
    });
    const hidden = new Set(picked);
    const idx = await io.askChoice(p, {
      title: '【帝观元】获得哪一部分？',
      options: [`获得暗置的手牌（${hidden.size} 张）`, `获得未暗置的手牌（${oppHand.length - hidden.size} 张）`],
    });
    const targets = oppHand.filter((c) => (idx === 0) === hidden.has(c));
    for (const c of targets) st.place(c, 'hand', p);
    st.say(`【帝观元】P${p} 获得了 ${targets.length} 张手牌`);
  },

  /** 游戏开始时标记牌底（见 setup）；发动时把标记牌和相邻各一张入手并本回合免费 */
  async 没有你的未来·不是我要的未来({ st, link }) {
    const p = link.caster;
    const mark = st.futureMark;
    if (mark == null) {
      st.say('【没有你的未来】没有「未来的你」标记（游戏开始时它不在牌堆里）');
      return;
    }
    const c = st.cards[mark];
    const arr = c.zone === 'chain' ? null : st.zoneArr(c.zoneOwner, c.zone);
    const i = arr != null ? arr.indexOf(mark) : -1;
    const ordered = c.zone === 'deck' || c.zone === 'hand' || c.zone === 'grave' || c.zone === 'river';
    let take: (CardId | undefined)[];
    if (arr != null && i >= 0 && ordered) {
      take = [arr[i - 1], arr[i], arr[i + 1]].filter((x) => x != null);
    } else if (arr != null && i >= 0) {
      // R-45：field/banished 等无序区没有“上下张”，随机取至多两张其他牌。
      const others = arr.filter((x) => x !== mark);
      st.rng.shuffle(others);
      take = [mark, ...others.slice(0, 2)];
    } else {
      take = [mark];
    }
    for (const x of take) {
      if (x == null) continue;
      st.place(x, 'hand', p);
      st.cards[x].freeCastTurn = st.turn;
    }
    st.say(`【没有你的未来】「未来的你」与其相邻 ${take.length} 张加入手牌，本回合使用不消耗灵能`);
  },

  /** 发动时与每回合结束时：可弃任意张手牌回血（见 fortune.xiaYuKeDiscard）。后半句暂未实现 */
  async 霞羽客({ st, io, link }) {
    st.say('【霞羽客】在场上：发动时与每回合结束时，可弃置任意张手牌，恢复阶数和 ×2 的生命');
    await xiaYuKeDiscard(st, io, link.caster);
  },

  /**
   * 禁制（代价写在卡效里）：将自己所有手牌破坏，为它们添加通用余烬
   * 「除外此牌，抽一张牌」（freeEmber/activateEmber 的 grantedEmber 分支）。
   * 连击：本回合不是第一张牌的场合，对对方造成破坏数量 ×2 伤害。
   */
  async 离烬不息·朝天阙({ st, io, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    for (const c of hand) {
      st.toGrave(c);
      st.cards[c].grantedEmber = true;
    }
    st.say(`【朝天阙】破坏自己 ${hand.length} 张手牌，为它们添加余烬「除外此牌，抽一张牌」`);
    const combo = st.playedThisTurn.filter((n) => n !== '离烬不息·朝天阙').length > 0;
    if (combo && hand.length > 0) {
      st.say(`【朝天阙】连击：对对方造成 ${hand.length}×2 点伤害`);
      await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, hand.length * 2), hand.length * 2, {
        kind: 'spell',
        source: link.card ?? undefined,
      });
    }
  },

  /** 被动：禁除外墓地/牌河、禁升阶（全局闸见 toBanished / beginTurn）；回合开始耗 1 灵能捞毒牌（见 ongoingTurnStart） */
  async 百彩青髓·五仙蛊({ st, link }) {
    st.say('【五仙蛊】在场上：无法除外墓地牌河的卡牌、无法升阶；回合开始耗 1 灵能从对方墓地移毒牌上场');
    void link;
  },

  /** 瞬发。将三种【罗刹念】洗入对手牌库（罗刹念是运行时注册卡，见 state.RUNTIME_DEFS） */
  async 罗刹三顾·不空劫({ st, link }) {
    const opp = other(link.caster);
    for (let i = 0; i < 3; i++) {
      const c = st.makeCard('罗刹念', opp);
      st.place(c, 'deck', opp);
    }
    st.rng.shuffle(st.p[opp].deck);
    st.say(`【罗刹三顾·不空劫】三张【罗刹念】洗入了 P${opp} 的牌库`);
  },

  /**
   * 【罗刹念】（运行时卡，抽到时释放，结算入口见 flushPoints）。
   * 三选一：已选过的不可再选；全选过后再触发 = 三种全部执行。
   * 已选记录在**对局级** luochaChosen 位掩码上：三张罗刹念、双方受害者共享。
   */
  async 罗刹念({ st, io, link }) {
    const p = link.caster;
    const ps = st.p[p];
    const ALL = 0b111;
    const allDone = (st.luochaChosen & ALL) === ALL;
    const options: string[] = [];
    const bits: number[] = [];
    if (allDone) {
      options.push('触发全部三种效果');
      bits.push(ALL);
    } else {
      if (!(st.luochaChosen & 1)) {
        options.push('1. 减少一半生命和生命上限');
        bits.push(1);
      }
      if (!(st.luochaChosen & 2)) {
        options.push('2. 减少一半手牌和手牌上限');
        bits.push(2);
      }
      if (!(st.luochaChosen & 4)) {
        options.push('3. 减少一半牌堆');
        bits.push(4);
      }
    }
    const idx = await io.askChoice(p, {
      title: '【罗刹念】释放：选择一项',
      options,
    });
    const chosen = bits[Math.max(0, Math.min(bits.length - 1, idx))];
    st.luochaChosen |= chosen;
    const exec = (bit: number): void => {
      if (bit === 1) {
        // 细则：上限向下减半，当前生命同步降低“上限减少的数值”；不是伤害。
        const loss = ps.maxHp - Math.floor(ps.maxHp / 2);
        ps.maxHp = Math.floor(ps.maxHp / 2);
        ps.hp -= loss;
        st.say(`【罗刹念】生命上限降低 ${loss}，当前生命同步降低 → ${Math.max(0, ps.hp)}/${ps.maxHp}`);
        if (ps.hp <= 0) {
          ps.hp = 0;
          st.gameOver = other(p);
          st.say(`【罗刹念】P${p} 生命归零`);
        }
      } else if (bit === 2) {
        const before = ps.hand.length;
        const halfDiscard = Math.floor(before / 2);
        ps.handLimit = Math.floor(ps.handLimit / 2);
        const discardN = Math.max(halfDiscard, before - ps.handLimit);
        // 先执行“减少一半手牌”，再执行“减少一半手牌上限”后的溢出弃置。
        // 按手牌顺序从右侧弃去；这是效果弃置，不触发弃牌余烬。
        for (let i = 0; i < discardN; i++) {
          const c = ps.hand[ps.hand.length - 1];
          if (c == null) break;
          st.toGrave(c);
        }
        st.say(`【罗刹念】弃置 ${discardN} 张手牌（原有 ${before} 张），手牌上限减半至 ${ps.handLimit}`);
      } else {
        const deck = st.p[p].deck;
        const kill = Math.floor(deck.length / 2);
        const removed = deck.splice(Math.max(0, deck.length - kill), kill);
        for (const c of removed) st.place(c, 'banished', p);
        st.say(`【罗刹念】从牌堆底部移除 ${kill} 张并除外`);
      }
    };
    if (chosen === ALL && allDone) {
      exec(1);
      exec(2);
      exec(4);
    } else {
      exec(chosen);
    }
    // 释放完的罗刹念送去墓地
    if (link.card != null) st.toGrave(link.card);
  },

  /** 被动：无视宝具上限 + 每回合首张装备免费（钩子见 placeToField / costOf） */
  async 无限武装({ st }) {
    st.say('【无限武装】在场上：可以无视装备上限；每回合第一张装备牌不消耗灵能');
  },

  /** 被动：自己场上其他牌无法被破坏、除外（收口在 state.toGrave / toBanished） */
  async 不紫衣({ st }) {
    st.say('【不紫衣】在场上：自己场上其他牌无法被破坏、除外');
  },

  /** 被动：造成攻击伤害后封印对手技能（旗标见 resolveAttack；英雄技能系统落地后生效） */
  async 龙鳞刀({ st }) {
    st.say('【龙鳞刀】在场上：造成攻击伤害后，封印对手技能直到对手回合结束');
  },

  /** 武器：月相切换（新月/弦月/满月），用主动技切换；各相效果钩子见 resolveAttack / beginTurn */
  async 月下美人({ st, link }) {
    st.cards[link.card!].moonPhase = 0;
    st.say('【月下美人】装备（新月）：迅捷、腐蚀；攻击后恢复 6 点生命。可用主动技切换月相');
  },

  /**
   * 打出：洗入对方牌堆。其余半句（抽到亮出见 state.draw；"能打出但回合
   * 结束仍在手中受 8 伤"见 endTurn；余烬半句暂未实现）。
   */
  async 魔种({ st, link }) {
    const opp = other(link.caster);
    const c = link.card;
    if (c == null) return;
    st.place(c, 'deck', opp);
    st.rng.shuffle(st.p[opp].deck);
    st.say(`【魔种】洗入了 P${opp} 的牌堆`);
  },

  /**
   * 禁制（代价写在卡效里）：发动后自身不再能发动任何状态牌（永久，见 canPlay）。
   * 除外双方墓地所有状态牌，自己获得除外数 ×2 护甲；本局受到的法术伤害减半、
   * 受到的攻击伤害翻倍（见 dealToHero）。
   * "自身不再受状态牌的效果影响"（2026-12-02 补齐）：statusImmune 标记，
   * fieldHas/fieldFind/fieldCount + recomputeAuras 对状态类别一律跳过。
   */
  async 众妙之门·玉中人({ st, link }) {
    const p = link.caster;
    const pool = [...st.p[0].grave, ...st.p[1].grave].filter((c) => st.category(c) === 'status');
    for (const c of pool) st.toBanished(c, true);
    st.p[p].noStatusForever = true;
    st.p[p].takeSpellHalf = true;
    st.p[p].takeAttackDouble = true;
    st.p[p].statusImmune = true; // "不再受状态牌的效果影响"
    st.say(`【众妙之门·玉中人】除外双方墓地 ${pool.length} 张状态牌 → 护甲 +${pool.length * 2}`);
    st.p[p].armor += pool.length * 2;
    st.say(`【众妙之门·玉中人】P${p} 本局不再能发动状态牌、不受状态牌效果影响；受到法术伤害减半、攻击伤害翻倍`);
  },

  /**
   * 【斗转星移】治疗窗口方向（2026-12-02 补齐："对方受到治疗→转化为伤害"
   * 此前没有任何入口，永远发动不了）。
   * 伤害窗口方向（自己受到伤害→转化为治疗）走 PREVENTS.斗转星移 的
   * 免疫窗口 run，两处共用一张卡。
   */
  async 斗转星移({ st, io, link }) {
    const p = link.caster;
    const ctx = st.lastPointCtx?.ctx as { actor?: number; detail?: { amount?: number } } | undefined;
    const amount = Number(ctx?.detail?.amount ?? 0);
    const healedWho = ctx?.actor as PlayerId | undefined;
    if (st.lastPointCtx?.point !== 'heal' || amount <= 0 || healedWho == null) {
      st.say('【斗转星移】没有可转化的治疗（伤害方向走免疫窗口）');
      return;
    }
    const value = link.payload.jushen === true ? amount * 2 : amount;
    // 治疗在时点开启前已落地（healPlayer 先加血后发事件）—— 转化 = 扣回 + 打伤害。
    // 聚神翻倍的是转换后的伤害，不是先扣两倍生命。
    st.p[healedWho].hp -= amount;
    st.say(`【斗转星移】将 P${healedWho} 刚才的 ${amount} 点治疗转化为 ${value} 点伤害`);
    await dealDamage(st, io, p, { kind: 'hero', player: healedWho }, value, {
      kind: 'spell',
      source: link.card ?? undefined,
    });
  },

  /**
   * 瞬发（对方恢复生命时）。"取消该次治疗，对方将一张手牌送去墓地。"
   * 治疗在时点开启前已结算 —— 取消 = 把**实际**治疗量再扣回去（事件 detail
   * 记的就是 real，不会扣过头）。圆满半句"获得那张卡牌并附加压轴"暂未实现
   * （卡实例不支持动态加关键词）。
   */
  async 伏兵({ st, io, link }) {
    // 治疗量在 st.lastPointCtx（绝处逢生同一通道）：detail.amount = 实际治疗量
    const ctx = st.lastPointCtx?.ctx as { actor?: number; detail?: { amount?: number } } | undefined;
    const amount = Number(ctx?.detail?.amount ?? 0);
    const healed = ctx?.actor;
    if (amount <= 0 || healed == null) {
      st.say('【伏兵】没有可取消的治疗');
      return;
    }
    st.p[healed].hp = Math.max(0, st.p[healed].hp - amount);
    st.say(`【伏兵】取消了刚才的 ${amount} 点治疗`);
    const hand = st.p[healed].hand;
    if (hand.length === 0) {
      st.say('【伏兵】对方没有手牌，弃牌不成立');
      return;
    }
    const picked = await io.askPick(link.caster, {
      title: '【伏兵】对方将一张手牌送去墓地',
      cards: [...hand],
      // 盲选（2026-12-02 裁定）：不公开对方手牌 —— 明文牌名等于泄密
      labels: hiddenHandLabels(hand.length),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? hand[0];
    st.say(`【伏兵】【${st.name(c)}】被送去墓地`);
    // 圆满（2026-12-02 补齐）："自己获得那张卡牌并使其附加『压轴』"
    if (isYuanman(st, link.caster)) {
      st.place(c, 'hand', link.caster);
      st.cards[c].kwAttach = [...(st.cards[c].kwAttach ?? []), '压轴'];
      st.say(`【伏兵·圆满】那张【${st.name(c)}】改为加入自己手牌，并附加「压轴」`);
    } else {
      st.toGrave(c);
    }
  },

  /** 被动：每使用两张法术牌法强 +1（钩子见 playCard）、每造成 7 点伤害回 1 灵能（钩子见 combat.dealToHero） */
  async 狂潮({ st }) {
    st.say('【狂潮】在场上：每使用两张法术牌法强 +1；每造成 7 点伤害恢复 1 点灵能');
  },

  /** 被动：每回合首次卡牌伤害 +2、第二次法术伤害 -2，圆满效果翻倍（钩子见 combat 两条管线共用计数） */
  async 分光对影仪({ st }) {
    st.say('【分光对影仪】在场上：每回合首次卡牌伤害 +2，第二次法术伤害 -2');
  },

  /** 被动：使用牌阶数与上一张严格递增/递减 → 回 1 灵能、抽 1、免灵能攻击（钩子见 playCard） */
  async 观山听潮({ st }) {
    st.say('【观山听潮】在场上：使用的牌阶数与上一张严格递增/递减时，回 1 灵能、抽 1 张并免灵能攻击一次');
  },

  /**
   * 受到的所有伤害不执行计算，改为在此状态消失时一次性总额结算
   * （拦截在 combat.dealToHero，账记在卡实例 counter；离场登记进
   * st.pendingLumpDamage，由 Engine.flushPoints 兑现）。
   */
  async 不动明王({ st }) {
    st.say('【不动明王】在场上：受到的伤害不执行计算，状态消失时一次性总额结算');
  },

  /** 被动：每次造成/受到伤害，运势点数提升/降低该伤害（钩子见 combat.dealToHero 经 st.fortuneDamageMod） */
  async 风不定({ st }) {
    st.say('【风不定】在场上：每次造成伤害运势提升等量伤害；每次受到伤害运势降低等量伤害');
  },

  /** 被动：迅捷；攻击伤害 ≥8 时可防止伤害改为除外（钩子见 rules.resolveAttack）。共鸣半句暂未实现 */
  async 慈航屠刀({ st }) {
    st.say('【慈航屠刀】在场上：迅捷；攻击伤害 ≥8 时可防止伤害，改为除外对方两张手牌和墓地一张牌');
  },

  /** 被动：双方抽牌阶段从对方牌顶抽牌（钩子见 rules.beginTurn 抽牌阶段） */
  async 交换人生({ st }) {
    st.say('【交换人生】在场上：双方抽牌阶段改为从对方牌顶抽牌');
  },

  /** 被动：不能发动吟唱/反制法术；发动速攻法术立马抽 1（每回合 5 次）（钩子见 canPlay / playCard） */
  async 拒岭中({ st }) {
    st.say('【拒岭中】在场上：不可发动吟唱类、反制类法术；发动速攻类法术时立马抽 1 张牌（一回合最多 5 次）');
  },

  /** 速攻。从对方牌河引渡 1、对方牌顶抽 1；回合结束时还在手牌就返回原位（钩子见 rules.endTurn） */
  async 随风潜夜({ st, link }) {
    const p = link.caster;
    const opp = other(p);
    const got: { card: CardId; from: 'river' | 'deck'; owner: PlayerId }[] = [];
    if (st.p[opp].river.length > 0) {
      const c = st.p[opp].river.shift()!;
      st.place(c, 'hand', p);
      got.push({ card: c, from: 'river', owner: opp });
      st.say('【随风潜夜】从对方牌河引渡 1 张');
    } else {
      st.say('【随风潜夜】对方牌河为空，引渡不成立');
    }
    if (st.p[opp].deck.length > 0) {
      const c = st.p[opp].deck.shift()!;
      st.place(c, 'hand', p);
      got.push({ card: c, from: 'deck', owner: opp });
      st.say('【随风潜夜】从对方牌顶抽 1 张');
    }
    st.sneakReturn.push(...got);
    if (got.length > 0) st.say('【随风潜夜】回合结束时若它们还在你手牌，将返回原位');
  },

  /**
   * 瞬发。将墓地所有含「易伤」字段的非法术牌移到场上，
   * 对对方造成 当前回合数 + 移入数量 的伤害。
   * （「易伤字段」按卡面文本含"易伤"判，同 fields.ts 的字段派生思路。）
   */
  async 一瞬焚心·鹤冲天({ st, io, link }) {
    const p = link.caster;
    const pool = st.p[p].grave.filter(
      (c) => st.category(c) !== 'spell' && st.def(c).text.includes('易伤'),
    );
    // 移入数量为 0 只减少额外伤害，不取消“当前回合数”的基础伤害。
    for (const c of pool) {
      st.placeToField(c, p);
      st.say(`【鹤冲天】墓地的【${st.name(c)}】移到场上`);
    }
    const dmg = st.turn + pool.length;
    st.say(`【鹤冲天】回合数 ${st.turn} + 移入 ${pool.length} → 对对方造成 ${dmg} 点伤害`);
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, dmg), dmg, {
      kind: 'spell',
      source: link.card ?? undefined,
    });
  },

  /**
   * 将所有手牌除外，抽取等量牌。之后每回合结束时，可将一张手牌与
   * 除外区的一张牌替换（回合结束钩子见 fortune.ongoingTurnEnd）。
   */
  async 芥子须弥({ st, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    if (hand.length === 0) {
      st.say('【芥子须弥】没有手牌可除外，效果不成立');
      return;
    }
    for (const c of hand) st.toBanished(c);
    st.say(`【芥子须弥】${hand.length} 张手牌除外，抽取等量的牌`);
    st.draw(p, hand.length);
  },

  /** 瞬发牌不消耗灵能（钩子见 rules.costOf） */
  async 神速({ st }) {
    st.say('【神速】在场上：瞬发牌不消耗灵能');
  },

  /**
   * 不得发动吟唱类法术（钩子见 rules.canPlay）。
   * 聚神：持续回合 +1 —— 状态卡的 dur 在实例创建时取卡面值，上场不重置，
   * 所以这里直接加在实例上即可。
   */
  async 禁言({ st, link }) {
    if (link.payload.jushen && link.card != null) {
      st.cards[link.card].dur += 1;
      st.say(`【禁言】聚神：持续回合 +1 → ${st.cards[link.card].dur}`);
    }
    st.say('【禁言】在场上：持有者不得发动吟唱类法术');
  },

  /** 无法打出状态牌，回合结束受 4（钩子见 rules.canPlay / fortune.ongoingTurnEnd） */
  async 毒燠苦({ st }) {
    st.say('【毒燠苦】在场上：无法打出状态牌，回合结束受 4 点伤害');
  },

  /** 无法攻击，回合结束受 2（钩子见 rules.attack / fortune.ongoingTurnEnd） */
  async 槐阴鬼({ st }) {
    st.say('【槐阴鬼】在场上：持有者无法攻击，回合结束受 2 点伤害');
  },

  /** 无法打出手牌，回合结束恢复 10（钩子见 rules.canPlay / fortune.ongoingTurnEnd） */
  async 抱石眠({ st }) {
    st.say('【抱石眠】在场上：无法打出手牌，回合结束恢复 10 点生命');
  },

  /** 持有者无法造成伤害，回合结束恢复 5（钩子见 combat / fortune.ongoingTurnEnd） */
  async 妙品莲花({ st }) {
    st.say('【妙品莲花】在场上：持有者无法造成伤害，回合结束恢复 5 点生命');
  },

  /** 回合结束受 2（钩子见 fortune.ongoingTurnEnd） */
  async 愁云锁暮({ st }) {
    st.say('【愁云锁暮】在场上：回合结束受到 2 点伤害');
  },

  /** 回合结束受「4 × 本回合使用牌数」（钩子见 fortune.ongoingTurnEnd） */
  async 密云锢天({ st }) {
    st.say('【密云锢天】在场上：回合结束受到「4 × 本回合使用牌数」伤害');
  },

  /** 没造成伤害则计数 +1，消失时抽「计数+1」张（钩子见 fortune / state.onLeave） */
  async 屯田({ st }) {
    st.say('【屯田】在场上：回合结束若未造成伤害则计数 +1，消失时按计数抽牌');
  },

  /** 本回合没有攻击则跳过弃牌阶段（钩子见 rules.endTurn） */
  async 藏纳宫({ st }) {
    st.say('【藏纳宫】在场上：本回合没有攻击则跳过自己的弃牌阶段');
  },

  /** 使用二阶牌攻击 +2、三阶牌耐久 +1，且无法被破坏（钩子见 rules.playCard） */
  async 伏魔金钵({ st }) {
    st.say('【伏魔金钵】在场上：使用二阶牌攻击 +2、三阶牌耐久 +1');
  },

  /** 装备期间免疫攻击伤害，攻击时占卜 1（钩子见 combat / rules.resolveAttack） */
  async 赶山覆海法剑({ st }) {
    st.say('【赶山覆海法剑】在场上：免疫攻击伤害，攻击时占卜 1');
  },

  /** 攻击后给予等量易伤（钩子见 rules.resolveAttack） */
  async 藏祸心({ st }) {
    st.say('【藏祸心】在场上：攻击后给予对手等量易伤');
  },

  /** 攻击后可将所有手牌洗入牌堆并抽等量（钩子见 rules.resolveAttack） */
  async 万宝槌({ st }) {
    st.say('【万宝槌】在场上：攻击后可将所有手牌洗入牌堆，抽等量');
  },

  /** 攻击时送墓牌堆顶与一张手牌，类型相同追加 6 伤害（钩子见 rules.resolveAttack） */
  async 骤雨梨花枪({ st }) {
    st.say('【骤雨梨花枪】在场上：攻击时送墓牌堆顶与一张手牌');
  },

  /** 回合开始支付 5 生命，对方受 5 伤害并弃 1 手牌（钩子见 fortune.ongoingTurnStart） */
  async 祸延生({ st }) {
    st.say('【祸延生】在场上：自己回合开始支付 5 生命，对方受 5 伤害并弃 1 手牌');
  },

  /** 回合开始耐久 +3；上回合有剩余灵能则本回合 +1 灵能（钩子见 fortune.ongoingTurnStart） */
  async 不堕金云({ st }) {
    st.say('【不堕金云】在场上：回合开始耐久 +3，上回合有剩余灵能则本回合 +1 灵能');
  },

  /** 回合结束可将一张手牌除外，再次获得攻击 +2（钩子见 fortune.ongoingTurnEnd） */
  async 金窍兑隅·杀收宫({ st, link }) {
    // 打出即"攻击力永久 +2"（2026-12-02 修复：之前打出时只喊口号不结算，
    // 只有之后每回合除外手牌才 +2 —— 第一句从未生效）。
    const holder = (link.payload.placeTo as PlayerId | undefined) ?? link.caster;
    st.p[holder].baseAtk += 2;
    st.say(`【金窍兑隅·杀收宫】打出：攻击力永久 +2 → P${holder} ${st.p[holder].baseAtk}`);
    st.say(`【金窍兑隅·杀收宫】在场上：回合结束可除外一张手牌，再次获得攻击 +2`);
  },

  /** 最后一回合结算时受 20（钩子见 fortune.ongoingTurnEnd） */
  async 终焉之刻({ st }) {
    st.say('【终焉之刻】在场上：最后一回合结算时受到 20 点伤害');
  },

  /** 治疗效果 +1，溢出转护甲（钩子见 combat.healPlayer） */
  async 妙道化生石({ st }) {
    st.say('【妙道化生石】在场上：所有治疗效果 +1，溢出上限的部分转为护甲');
  },

  /* ================================================================
   * 第二十四轮：读"本回合统计"的一批（stats 见 state.TurnStats）
   * ================================================================ */

  /** 瞬发。3 + 对方上回合受到伤害的一半 */
  async 痛觉残留({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const half = Math.floor(st.p[opp].stats.dmgTakenLast / 2);
    const dmg = 3 + half;
    st.say(`【痛觉残留】对方上回合受伤 ${st.p[opp].stats.dmgTakenLast} → 3+${half}=${dmg} 伤害`);
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link), dmg, {
      kind: 'spell',
      source: link.card,
    });
  },

  /** 下一次法术伤害 +50%（状态本身在造成法术伤害后消失，见 combat.fieldDamageMods） */
  async 蓄势({ st, link }) {
    st.p[link.caster].spellCharged = true;
    st.say('【蓄势】下一次法术伤害 +50%（向上取整）');
  },

  /** 贯通。8 伤害；生命 ≤10 时获得破甲并改为反制（速度见 speedOf） */
  async 潇湘八剑({ st, io, link }) {
    const p = link.caster;
    const pierce = st.p[p].hp <= 10;
    if (pierce) st.say('【潇湘八剑】生命 ≤10：此伤害获得破甲');
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link), 8, {
      kind: 'spell',
      pierce,
      trample: true,
      source: link.card,
    });
  },

  /** 对方回合结束时，对对方造成「本回合自己受到的伤害」 */
  async 其人之道({ st, io, link }) {
    const p = link.caster;
    const dmg = st.turnDmgTaken[p] ?? 0;
    st.say(`【其人之道】本回合自己受到 ${dmg} 点伤害 → 反射给对方`);
    if (dmg <= 0) {
      st.say('【其人之道】本回合没有受到伤害，伤害为 0');
      return;
    }
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, dmg), dmg, {
      kind: 'spell',
      source: link.card,
    });
  },

  /** 抽「本回合自己弃置/被破坏/被除外/被无效/被获得」的牌数，最多 3 张 */
  async 收之桑榆({ st, link }) {
    const p = link.caster;
    const n = Math.min(3, st.p[p].stats.lost);
    st.say(`【收之桑榆】本回合失去 ${st.p[p].stats.lost} 张牌 → 抽 ${n} 张`);
    if (n > 0) st.draw(p, n);
  },

  /** 对方回合结束时，抽等同对方本回合抽牌数的牌；聚神额外 +1 */
  async 有福同享({ st, link }) {
    const p = link.caster;
    const opp = other(p);
    const n = st.p[opp].stats.draws + (link.payload.jushen ? 1 : 0);
    st.say(`【有福同享】对方本回合抽了 ${st.p[opp].stats.draws} 张 → 自己抽 ${n} 张`);
    if (n > 0) st.draw(p, n);
  },

  /** 自己回合结束时，对方弃置等同自己本回合弃置数的牌 */
  async 有难同当({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const n = Math.min(st.p[opp].hand.length, st.p[p].stats.lostBy.discard);
    st.say(`【有难同当】自己本回合弃置 ${st.p[p].stats.lostBy.discard} 张 → 对方弃 ${n} 张`);
    if (n === 0) return;
    const hand = [...st.p[opp].hand];
    const picked = await io.askPick(opp, {
      title: `【有难同当】弃置 ${n} 张手牌`,
      cards: hand,
      labels: hand.map((c) => st.name(c)),
      min: n,
      max: n,
      optional: false,
    });
    for (const c of picked.length > 0 ? picked : hand.slice(0, n)) st.toGrave(c);
  },

  /** 引渡 2；它们在本回合结束时从手牌返回牌河 */
  async 急急如律({ st, io, link }) {
    const p = link.caster;
    const got = await ferry(st, p, 2, io);
    if (got.length === 0) {
      st.say('【急急如律】牌河为空，引渡不成立');
      return;
    }
    // "回合结束时返回牌河" → 本回合的 endTurn 结算（2026-12-02 相位修正）
    for (const c of got) st.delayed.push({ kind: 'toRiver', card: c, atTurn: st.turn });
    st.say(`【急急如律】引渡 ${got.length} 张，回合结束时返回牌河`);
  },

  /** 自己和对手各选牌除外（可涉及场上/手牌）；回合结束按各方被选数量混洗归还。 */
  async 袖里乾坤({ st, io, link }) {
    const p = link.caster;
    const jushen = link.payload.jushen === true;
    const wanted = jushen ? 2 : 1;
    const pool = (q: PlayerId): CardId[] => [...st.p[q].field, ...st.p[q].hand];
    const pools: Record<PlayerId, CardId[]> = { 0: pool(0), 1: pool(1) };
    const quota: [number, number] = [
      Math.min(wanted, pools[0].length),
      Math.min(wanted, pools[1].length),
    ];
    const cards = [...pools[0], ...pools[1]];
    const labels = cards.map((c) => {
      const owner = st.cards[c].zoneOwner;
      const prefix = owner === p ? '我方' : '对方';
      const hidden = st.cards[c].zone === 'hand' && owner !== p;
      return `${prefix} · ${hidden ? HIDDEN_HAND_LABEL : st.name(c)}`;
    });
    const picked = await io.askPick(p, {
      title: `【袖里乾坤】为双方各选 ${wanted} 张牌除外（聚神：双方各 2 张）`,
      cards,
      labels,
      min: quota[0] + quota[1],
      max: quota[0] + quota[1],
      optional: false,
      zones: {
        field: cards.filter((c) => st.cards[c].zone === 'field'),
        hand: cards.filter((c) => st.cards[c].zone === 'hand'),
        quota,
        owners: Object.fromEntries(cards.map((c) => [c, st.cards[c].zoneOwner])),
      },
    });
    const chosen = new Set(picked);
    const take: CardId[] = [];
    for (const q of [0, 1] as PlayerId[]) {
      const eligible = new Set(pools[q]);
      const own = [...chosen].filter((c) => eligible.has(c)).slice(0, quota[q]);
      // 非法/缺失答案的兜底：从该方剩余合法牌中补足固定配额。
      for (const c of pools[q]) {
        if (own.length >= quota[q]) break;
        if (!own.includes(c)) own.push(c);
      }
      take.push(...own);
    }
    if (take.length === 0) {
      st.say('【袖里乾坤】双方都没有可除外的牌，效果不成立');
      return;
    }
    const banished: CardId[] = [];
    const actualCounts: [number, number] = [0, 0];
    for (const c of take) {
      const before = st.cards[c].zone;
      const selectedSide = st.cards[c].zoneOwner;
      st.toBanished(c);
      if (st.cards[c].zone === 'banished' && before !== 'banished') {
        banished.push(c);
        actualCounts[selectedSide] += 1;
      }
    }
    if (banished.length === 0) {
      st.say('【袖里乾坤】所选牌均未被除外');
      return;
    }
    // 只记录实际除外成功的数量；回合结束洗乱后按该数量随机分配给双方。
    st.delayed.push({ kind: 'shuffleHand', cards: banished, atTurn: st.turn, counts: actualCounts });
    st.say(`【袖里乾坤】除外 ${banished.length} 张（P0 ${actualCounts[0]} / P1 ${actualCounts[1]}），回合结束混洗后按等量返回双方手牌`);
  },

  /** 将一张手牌置入牌河（不超上限），抽 2；本回合无法引渡（见 fortune.ferry） */
  async 源头活水({ st, io, link }) {
    const p = link.caster;
    const hand = [...st.p[p].hand];
    if (hand.length > 0) {
      const picked = await io.askPick(p, {
        title: '【源头活水】将一张手牌置入牌河',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? hand[0];
      // 牌河上限 5（不变量）：满了就放不下 —— 跳过置入，照常抽 2 + 禁引渡
      if (st.p[p].river.length >= 5) {
        st.say(`【源头活水】牌河已满（5 张），无法置入`);
      } else {
        st.place(c, 'river', p);
        st.say(`【源头活水】将【${st.name(c)}】置入牌河`);
      }
    }
    st.draw(p, 2);
    st.p[p].noFerryTurn = st.turn;
    st.say('【源头活水】本回合无法引渡');
  },

  /** 4 伤害；处于连锁中时获得破甲并额外 +3 */
  async 拨素弦({ st, io, link }) {
    const p = link.caster;
    const inChain = st.chain.length > 1;
    const dmg = inChain ? 7 : 4;
    st.say(`【拨素弦】${inChain ? '连锁中：7 点破甲伤害' : '4 点伤害'}`);
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link), dmg, {
      kind: 'spell',
      pierce: inChain,
      source: link.card,
    });
  },

  /** 回顾发动前三张牌，依次造成「其阶数+1」的伤害；三张阶数全同则恢复等阶数灵能 */
  async 疾风三刀({ st, io, link }) {
    const p = link.caster;
    const prev = Array.isArray(link.payload.recentBefore)
      ? link.payload.recentBefore as { name: string; tier: number; caster: PlayerId }[]
      : [];
    if (prev.length === 0) {
      st.say('【疾风三刀】发动前没有打出过牌，效果不成立');
      return;
    }
    const tiers: number[] = [];
    for (const r of prev) {
      const tier = r.tier;
      tiers.push(tier);
      st.say(`【疾风三刀】回顾 P${r.caster} 的【${r.name}】→ ${tier + 1} 点伤害`);
      await dealDamage(
        st,
        io,
        p,
        await linkedDamageTarget(st, io, link, tier + 1),
        tier + 1,
        { kind: 'spell', source: link.card },
      );
    }
    if (tiers.length > 0 && tiers.every((t) => t === tiers[0])) {
      // 保留既有“实际回顾的牌全部同阶”口径；是否必须凑满三张待设计裁决。
      st.restoreEnergy(p, tiers[0]);
      st.say(`【疾风三刀】回顾的 ${tiers.length} 张牌阶数全为 ${tiers[0]} → 恢复 ${tiers[0]} 点灵能`);
    }
  },

  /** R-27：随机除外牌堆一张，然后洗牌；选中的牌仍供余烬“加入手牌”使用。 */
  async 朝社参({ st, link }) {
    const p = link.caster;
    const pool = [...st.p[p].deck];
    if (pool.length === 0) {
      st.say('【朝社参】牌堆为空，效果不成立');
      return;
    }
    st.rng.shuffle(pool);
    const c = pool[0];
    st.toBanished(c);
    // 记下选定的牌：余烬"非因破坏送墓时，那张选定的牌加入手牌"读它
    // （2026-12-02 补齐，之前余烬后半句是空话）
    if (link.card != null) st.cards[link.card].chaoshePick = c;
    st.rng.shuffle(st.p[p].deck);
    st.say(`【朝社参】除外【${st.name(c)}】并洗牌`);
  },

  /** 易伤触发后不会移除（钩子见 combat.dealToHero） */
  async 万毒菱华({ st }) {
    st.say('【万毒菱华】在场上：易伤触发后不会移除');
  },

  /** 禁制：无法发动吟唱；攻击 +3、每回合额外攻击一次、攻击后 +1 灵能（钩子见 rules） */
  async 狂暴({ st }) {
    st.say('【狂暴】在场上：禁制无法发动吟唱，攻击 +3，每回合可额外攻击一次，攻击后 +1 灵能');
  },

  /** 攻击力 +「双方场上牌数差×2」，攻击后 +1 灵能（钩子见 rules.attack） */
  async 清且苦({ st }) {
    st.say('【清且苦】在场上：攻击力 + 双方场上牌数差 ×2，攻击后 +1 灵能');
  },

  /**
   * 禁制：跳过自己下次抽牌阶段。立马抽 2，圆满再 +1。
   *
   * "下次"是自己下一次（中间隔着对方回合），所以记 `st.turn + 2`：
   * 在这张牌发动的回合 T 记 T+2，到那次 beginTurn 时比对跳过。
   */
  async 预支未来({ st, link }) {
    const p = link.caster;
    const n = isYuanman(st, p) ? 3 : 2;
    st.draw(p, n);
    st.say(`【预支未来】抽 ${n} 张${n === 3 ? '（圆满 +1）' : ''}`);
    st.p[p].skipDrawTurn = st.turn + 2;
    st.say('【预支未来】禁制：跳过自己下次抽牌阶段');
  },

  /** 被动：免疫状态伤害（钩子见 combat.dealToHero） */
  async 不伤石({ st }) {
    st.say('【不伤石】在场上：免疫状态伤害');
  },

  /** 被动：状态持续期间自己造成的伤害 +2（钩子见 combat.fieldDamageMods） */
  async 明牌({ st }) {
    st.say('【明牌】在场上：手牌公开期间，自己造成的伤害 +2');
  },

  /**
   * 从自己的装备区 / 状态区 / 手牌区 / 除外区任选两张调换位置。
   * 圆满：可以调换 3 次。每次都要两张都"放得下"，否则该次不成立。
   */
  async 调杼柚({ st, io, link }) {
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

  /** 记录双方当前生命；此状态离场时把生命调回记录值（钩子见 state.onLeave） */
  async 镜花水月({ st, link }) {
    if (link.card == null) return;
    st.cards[link.card].snapshot = [st.p[0].hp, st.p[1].hp];
    st.say(`【镜花水月】记录双方生命：P0 ${st.p[0].hp} / P1 ${st.p[1].hp}`);
  },

  /** 场上：易伤不再于回合结束清空；自己回合结束给对方 +1 易伤（钩子见 rules/fortune） */
  async 南疆毒囊({ st }) {
    st.say('【南疆毒囊】在场上：易伤持续到永久，自己回合结束给对方 +1 易伤');
  },

  /** 对方本回合手牌上限 -2（钩子见 rules 弃牌阶段） */
  async 硕鼠({ st, link }) {
    const p = link.caster;
    const opp = other(p);
    /*
     * "对方本回合" —— 这张牌是反制，正常在对方回合打出；如果在自己回合打出，
     * 就顺延到对方的下一个回合（否则减的是自己的上限，卡面等于白写）。
     */
    const turn = st.active === opp ? st.turn : st.turn + 1;
    st.p[opp].handLimitPenalty = 2;
    st.p[opp].handLimitPenaltyTurn = turn;
    st.say(`【硕鼠】P${opp} 在第 ${turn} 回合手牌上限 -2`);
  },

  /** 每次造成伤害给自己等量易伤，每累计 2 次恢复 1 灵能（钩子见 combat） */
  async 花弄影({ st }) {
    st.say('【花弄影】在场上：每次造成伤害给自己等量易伤，每 2 次恢复 1 灵能');
  },

  /** 每次造成伤害给对方 +1 易伤；对方每次使用牌再 +2（钩子见 combat / rules.playCard） */
  async 脱煞胎({ st }) {
    st.say('【脱煞胎】在场上：自己造成伤害给对方 +1 易伤，对方每次使用牌再 +2');
  },

  /** 场上：自己的武器耐久归零时不被破坏，改为攻击力 0 继续装备（钩子见 rules.attack） */
  async 守成墨印({ st }) {
    st.say('【守成墨印】在场上：武器耐久归零时改为攻击力 0 继续装备');
  },

  /** 场上：自己没有手牌时攻击免疫、抽牌 +1、回合开始 +1 灵能（钩子见 combat/state/fortune） */
  async 鹤挂衣({ st }) {
    st.say('【鹤挂衣】在场上：没有手牌时免疫攻击伤害、抽牌 +1、回合开始 +1 灵能');
  },

  /** 在场上：受到伤害时可弃一张装备替代（免疫窗口见 PREVENTS） */
  async 议八辟({ st }) {
    st.say('【议八辟】在场上：受到伤害时可弃一张装备替代');
  },

  /** 在装备区：受到致命伤害时运势 4 免疫（免疫窗口见 PREVENTS） */
  async 生死簿({ st }) {
    st.say('【生死簿】在装备区：受到致命伤害时运势 4 免疫');
  },

  /* ================================================================
   * 第二十七轮：装备触发式响应（在场上的装备，被事件叫醒）
   *
   * 这些卡的 EFFECTS 条目只负责"能上场" —— 真正的效果住在 TRIGGERS 表里。
   * 与 PREVENTS 同构：EFFECTS = 打出时结算一次，TRIGGERS = 已经在场上等事件。
   * ================================================================ */

  /** 在场上：一回合一次，自己牌被无效时破坏对方随机一张手牌（触发见 TRIGGERS） */
  async 伤心奇花({ st }) {
    st.say('【伤心奇花】在场上：一回合一次，自己牌被无效时破坏对方随机一张手牌');
  },

  /** 在场上：受到攻击时运势 4 免疫本次攻击伤害（免疫窗口见 PREVENTS） */
  async 福星({ st }) {
    st.say('【福星】在场上：受到攻击时运势 4 免疫本次攻击伤害');
  },

  /** 在场上：一回合一次，对方发动【风】字段的牌时无效并破坏（触发见 TRIGGERS） */
  async 定风珠({ st }) {
    st.say('【定风珠】在场上：一回合一次，对方发动【风】字段的牌时无效并破坏');
  },

  /** 在场上：一回合一次，对方发动牌时运势 4 无效并返回手牌（触发见 TRIGGERS） */
  async 落宝金钱({ st }) {
    st.say('【落宝金钱】在场上：一回合一次，对方发动牌时运势 4 使其无效并返回手牌');
  },

  /** 在场上：受到 ≥5 伤害后运势 1 抽 1 / 运势 6 弃光手牌（触发见 TRIGGERS） */
  async 邪绝求({ st }) {
    st.say('【邪绝求】在场上：受到 ≥5 伤害后，运势 1 抽 1 张，运势 6 弃置所有手牌');
  },

  /** 在场上：每次恢复生命时运势 4 额外恢复 3 点并 +1 灵能（触发见 TRIGGERS） */
  async 蕴宝瓶({ st }) {
    st.say('【蕴宝瓶】在场上：每次恢复生命时运势 4，额外恢复 3 点并 +1 灵能');
  },

  /** 在场上：一回合一次，自己弃置手牌时抽 1 并恢复 1 灵能（触发见 TRIGGERS） */
  async 节制({ st }) {
    st.say('【节制】在场上：一回合一次，自己弃置手牌时抽 1 张并恢复 1 灵能');
  },

  /** 在场上：护主；手牌上限 +2、宝具上限 +1、受到伤害 -装备数；一回合一次从对方弃牌中取一张（触发见 TRIGGERS） */
  async 督山点灵令({ st }) {
    st.say('【督山点灵令】在场上：手牌上限 +2，宝具上限 +1，受到伤害 -装备数');
  },

  /** 瞬发：不是从牌堆送去墓地的场合抽 1 张（钩子见 state.onLeave） */
  async 朽木({ st }) {
    st.say('【朽木】不是从牌堆送去墓地的场合，抽 1 张牌');
  },

  /* ================================================================
   * 第二十八轮：把"效果早就写在钩子里、只缺一个打出入口"的卡收口
   *
   * 这批卡的共同点：规则层（combat / state / fortune / ember）早就把效果
   * 写好了，但 `EFFECTS` 里没有条目 —— 于是 `canPlay` 认为"尚未实现"，
   * 界面上标"未实现"、默认打不出去。补的就是这个入口。
   * ================================================================ */

  /** 减益：无法引渡；回合结束时若牌河已空受 5（钩子见 fortune.ferry / ongoingTurnEnd） */
  async 僵毒({ st }) {
    st.say('【僵毒】在场上：无法引渡；回合结束时若牌河已空，受到 5 点伤害');
  },

  /** 瞬发：本回合临时提升 1 个等阶（清零见 rules.endTurn） */
  async 潜能爆发({ st, link }) {
    const p = link.caster;
    st.p[p].tierBoost += 1;
    st.say(`【潜能爆发】本回合等阶临时 +1 → ${tierLabel(st.p[p].tiers)}`);
  },

  /** 武器：装备时宝具上限 −1（钩子见 state.placeToField）；余烬见 ember */
  async 愚赶山({ st }) {
    st.say('【愚赶山】装备期间宝具上限 -1；耐久归零进墓地时（余烬）直接获胜');
  },

  /** 武器：装备后获得"除外自身升阶/回灵能/回血"的余烬（见 ember） */
  async 真界起源·世界树({ st }) {
    st.say('【真界起源·世界树】装备后获得余烬：除外自身，升 1 阶、+1 灵能、恢复 4 生命');
  },

  /** 增益：双方受到的伤害 +50%；不是通过使用送墓则破坏场上一张（钩子见 combat / state.onLeave） */
  async 魔气腾腾({ st }) {
    st.say('【魔气腾腾】在场上：双方受到的伤害 +50%');
  },

  /** 宝具：所有伤害获得腐蚀；每次造成伤害除外对方三张（钩子见 combat）；余烬见 ember */
  async 毒风冲灾宝杵({ st }) {
    st.say('【毒风冲灾宝杵】在场上：所有伤害获得腐蚀，每次造成伤害除外对方牌堆底/墓地顶/手牌左各一张');
  },

  /** 武器：装备的回合获得免疫（钩子见 state.placeToField）；余烬见 ember */
  async 慈悲渡魂灵刃({ st }) {
    st.say('【慈悲渡魂灵刃】装备的回合获得免疫；对方回合受到伤害时可以在对方回合装备');
  },

  /** 速攻：造成 8 伤害；不是通过使用送墓 → 对方手牌数×2 伤害（排队见 state / rules.flushPoints） */
  async 烬彩鎏金({ st, io, link }) {
    const p = link.caster;
    await dealDamage(st, io, p, await linkedDamageTarget(st, io, link, 8), 8, {
      kind: 'spell',
      source: link.card ?? undefined,
    });
  },

  /* ================================================================
   * 第二十九轮：禁制系统落地后能做的三张禁制牌
   *
   * 「禁制：…」是发动条件，判定在 `bans.ts`（可被聚神/百无禁忌/英雄技能无视）；
   * 这里只管"条件成立之后发生什么"。
   * ================================================================ */

  /** 禁制：对方恢复生命时 → 破坏对方两张牌（手牌或场上） */
  async 不可大意({ st, io, link }) {
    const p = link.caster;
    const opp = other(p);
    const pool = [...st.p[opp].hand, ...st.p[opp].field];
    if (pool.length === 0) {
      st.say('【不可大意】对方没有可破坏的牌，效果不成立');
      return;
    }
    const picked = await io.askPick(p, {
      title: '【不可大意】破坏对方两张牌',
      cards: pool,
      // 混合池：场上的牌可见，手牌的保密（用户 2026-10-22）
      labels: pool.map((c) => (st.cards[c].zone === 'hand' ? HIDDEN_HAND_LABEL : st.name(c))),
      min: Math.min(2, pool.length),
      max: Math.min(2, pool.length),
      optional: false,
    });
    for (const c of picked.slice(0, 2)) {
      const zone = st.cards[c].zone;
      if (zone !== 'hand' && zone !== 'field') continue;
      st.say(zone === 'hand' ? '【不可大意】破坏了对方一张手牌' : `【不可大意】破坏了【${st.name(c)}】`);
      st.toGrave(c);
    }
  },

  /**
   * 禁制：本局触发禁制 >3（量化条件在 requires.ts）。
   *
   * 主效果三件事，全部是"发动后落状态、本局不过期"（法术进墓地效果仍在）：
   *  ① 双方所有牌增加禁制「只能在自己主要阶段发动」→ st.allCardsForbidden，
   *     判定收口在 bans.banStatus（没有禁制词条的牌也多出这一条）；
   *  ② 本局自己无视禁制 → ps.ignoreBans（对 ① 也豁免，所以只有自己能
   *     在对方回合用速攻/反制）；
   *  ③ 自己使用禁制牌后对对方造成 3 点伤害 → ps.forbidPayback，
   *     挂在 playCard 的禁制计数点（与 forbiddenTriggered 同一位置）。
   *
   * ⚠ 共鸣半句「发动禁制卡时，可以将此卡除外，无视其禁制」暂未实现
   *   （共鸣逐条实现是单独批次，见 README）。
   */
  async 百无禁忌({ st, link }) {
    const p = link.caster;
    st.allCardsForbidden = true;
    st.p[p].ignoreBans = true;
    st.p[p].forbidPayback = true;
    st.say('【百无禁忌】双方所有牌增加禁制：只能在自己主要阶段发动');
    st.say(`【百无禁忌】P${p} 本局无视禁制；使用禁制牌后对对方造成 3 点伤害`);
  },

  /**
   * 禁制：对方回合结束时 → 对方本回合抽牌数 >2 的场合，其所有手牌送墓。
   *
   * "对方主要回合抽取的牌数"读 `stats.draws`（本回合抽到的牌数）——
   * 抽牌阶段那几张也算在内，所以 >2 其实就是"不只靠抽牌阶段拿牌"。
   */
  async 笼鸟勿飞({ st, link }) {
    const p = link.caster;
    const opp = other(p);
    const draws = st.p[opp].stats.draws;
    if (draws <= 2) {
      st.say(`【笼鸟勿飞】对方本回合只抽了 ${draws} 张（需 >2），效果不成立`);
      return;
    }
    const hand = [...st.p[opp].hand];
    for (const c of hand) st.toGrave(c);
    st.say(`【笼鸟勿飞】对方本回合抽了 ${draws} 张 → 所有手牌（${hand.length} 张）送去墓地`);
  },

  /** 禁制：受到 ≥12 点伤害 → 受到伤害后恢复双倍伤害值的生命 */
  async 绝处逢生({ st, link }) {
    const p = link.caster;
    const amount = st.lastPointCtx?.ctx.detail?.amount ?? 0;
    if (amount <= 0) {
      st.say('【绝处逢生】没有记录到这次伤害，效果不成立');
      return;
    }
    const healed = healPlayer(st, p, amount * 2);
    st.say(`【绝处逢生】受到 ${amount} 点伤害 → 恢复 ${healed} 点生命`);
  },

  /**
   * 吟唱：自己武器耐久 +2；本回合不攻击的场合，回合结束时攻击力 +2。
   *
   * 后半个效果不能当场结算（"本回合不攻击"要等回合结束才知道），
   * 所以只登记回合数（`careTurn`），由 `rules.endTurn` 兜底。
   */
  async 精心保养({ st, link }) {
    const p = link.caster;
    const w = st.weaponOf(p);
    if (w != null) {
      st.cards[w].dur += 2;
      st.say(`【精心保养】【${st.name(w)}】耐久 +2 → ${st.cards[w].dur}`);
    }
    st.p[p].careTurn = st.turn;
    st.say('【精心保养】本回合不攻击的话，回合结束时攻击力 +2');
  },

  /**
   * 【诸武百炼·镂金石】禁制：辎重状态下才能发动（= 宝具槽满，见 bans.ts）。
   *
   * 除外双方墓地、场上所有装备牌，融合为 1 张武器牌【镂金石】装备到自己场上：
   *  - 攻击/耐久 = 所有**武器**材料当前的最高值（宝具只贡献效果与关键词）
   *  - 关键词 = 材料并集（`hasKw` 读 `fusionSources`）
   *  - "效果为融合所有装备的效果"在引擎侧的接管点：
   *      ① 卡实例记 `fused: string[]`；所有"按卡名找效果"的通道都查它
   *        —— 场上按名检查（fieldHas/fieldFind/fieldCount）、光环重算
   *        （recomputeAuras）、关键词（hasKw）；
   *      ② 触发式响应 / 主动技：`useTrigger`/`useActive` 会从融合来源里找
   *        TRIGGERS/ACTIVES 条目，每个来源独立"一回合一次"；
   *      ③ 攻击钩子：`resolveAttack` 的武器名判断读 `fusionSources`。
   */
  async 诸武百炼·镂金石({ st, link }) {
    const p = link.caster;
    // 除外双方墓地、场上所有装备牌（连锁中的牌不在这两个区域，天然排除）
    const targets: CardId[] = [];
    for (const pl of [0, 1] as PlayerId[]) {
      for (const c of [...st.p[pl].grave, ...st.p[pl].field]) {
        if (st.category(c) === 'equip') targets.push(c);
      }
    }
    const fused: string[] = [];
    let atk = 0;
    let dur = 0;
    for (const c of targets) {
      const inst = st.cards[c];
      fused.push(st.name(c));
      if (st.sub(c) === '武器') {
        atk = Math.max(atk, inst.atk);
        dur = Math.max(dur, inst.dur);
      }
      st.toBanished(c);
    }
    const w = st.makeCard('镂金石', p);
    st.cards[w].atk = atk;
    st.cards[w].dur = dur;
    st.cards[w].fused = fused;
    st.placeToField(w, p);
    st.say(
      fused.length > 0
        ? `【镂金石】融合了 ${fused.length} 件装备（${fused.map((n) => `【${n}】`).join('')}）→ 武器 ${atk}/${dur}`
        : '【镂金石】墓地与场上没有任何装备牌，融合出一柄 0/0 的白板',
    );
  },
};

// ---------------------------------------------------------------- 主动技（点卡发动）

/**
 * 装备主动技（"点卡一回合一次"）。
 *
 * 与 EFFECTS 的区别：
 *  - EFFECTS 是**打出这张牌时**结算一次，结算完牌就进墓地/场上；
 *  - ACTIVES 是牌已经在场上，由玩家主动点它发动，**每个回合一次**。
 *
 * 「一回合一次」按回合计（`st.turn` 每换行动方 +1）：
 * 同一张装备可以在自己回合发动一次、在对方回合再发动一次 —— 一轮两次。
 * 用户 2026-10-20 明确过这条，`canUseActive` 用 `activeTurn === st.turn` 实现。
 */
export interface ActiveCtx {
  st: GameState;
  io: EngineIO;
  p: PlayerId;
  card: CardId;
  /** 免灵能打出（Engine 提供，内含 canPlay 校验与费用清零） */
  castFree: (c: CardId) => Promise<boolean>;
  /**
   * 以持有者为攻击者发起一次"免费攻击"（不耗灵能/耐久，且不动本回合攻击次数）。
   * 【奇袭鬼刺】在对方回合发起攻击用这个 —— 普通 attack() 只认回合玩家。
   */
  attackAs: (t: Target, extra: number) => Promise<boolean>;
}

export interface ActiveDef {
  label: string;
  /** own = 只能在自己回合发动；any = 对方回合也能（卡面写"对方主要阶段也能发动"） */
  when: 'own' | 'any';
  /** 卡面没有“一回合一次”的启动式可在同一主要阶段反复发动（如爵制）。 */
  repeatable?: boolean;
  cost?: { hp?: number; energy?: number };
  usable?: (st: GameState, p: PlayerId, card: CardId) => { ok: boolean; why: string };
  run: (a: ActiveCtx) => Promise<void>;
}

const OK_ACTIVE = { ok: true, why: '' };

export const ACTIVES: Record<string, ActiveDef> = {
  /**
   * 【司天布序神卷】自己回合内，一回合一次：占卜 2，其中可使用的牌免灵能依次释放，
   * 然后此武器耐久 -1（归零即破坏）。
   */
  司天布序神卷: {
    label: '占卜 2，免灵能依次释放其中可用的牌',
    when: 'own',
    usable: (st, p) => (st.p[p].deck.length > 0 ? OK_ACTIVE : { ok: false, why: '牌堆为空' }),
    async run({ st, io, p, card, castFree }) {
      const res = await scry(st, io, p, 2, { label: '司天布序神卷' });
      for (const c of [...res.rest]) {
        if (st.cards[c].zone !== 'deck') continue;
        if (await castFree(c)) st.say(`【司天布序神卷】免灵能释放【${st.name(c)}】`);
        else st.say(`【司天布序神卷】【${st.name(c)}】此刻不能使用，留在牌堆顶`);
      }
      // 武器可能被刚才释放的牌换掉/破坏 —— 仍按"发动后耐久 -1"结算它自己
      if (st.cards[card].zone === 'field') {
        st.cards[card].dur -= 1;
        st.say(`【司天布序神卷】耐久 -1 → ${st.cards[card].dur}`);
        if (st.cards[card].dur <= 0) {
          st.say('【司天布序神卷】耐久归零，被破坏');
          st.toGrave(card);
        }
      }
    },
  },

  /**
   * 【唤魂铃】主要阶段：除外自己墓地最多 3 张牌，对对方造成除外数 ×2 的伤害。
   * 不扣耐久（卡面没写）。一张都不除外 = 不造成伤害（"可以"规模的选择）。
   */
  月下美人: {
    label: '切换月相（新月 → 弦月 → 满月 → 新月）',
    when: 'own',
    usable: () => OK_ACTIVE,
    async run({ st, card }) {
      const next = (st.cards[card].moonPhase + 1) % 3;
      st.cards[card].moonPhase = next;
      const cn =
        next === 0
          ? '新月（迅捷腐蚀，攻击后回 6）'
          : next === 1
            ? '弦月（抽牌结束时手牌 ≤4 额外抽 2，否则弃 1）'
            : '满月（贯通，战技攻击伤害翻倍）';
      st.say(`【月下美人】切换月相 → ${cn}`);
    },
  },

  唤魂铃: {
    label: '除外自己墓地最多 3 张牌，造成除外数 ×2 伤害',
    when: 'own',
    usable: (st, p) => (st.p[p].grave.length > 0 ? OK_ACTIVE : { ok: false, why: '墓地没有牌' }),
    async run({ st, io, p, card }) {
      const grave = [...st.p[p].grave];
      const picked = await io.askPick(p, {
        title: '【唤魂铃】除外自己墓地最多 3 张牌',
        cards: grave,
        labels: grave.map((c) => st.name(c)),
        min: 1,
        max: Math.min(3, grave.length),
        optional: true,
      });
      const take = picked.slice(0, 3);
      if (take.length === 0) {
        st.say('【唤魂铃】一张都没有除外，效果不成立');
        return;
      }
      for (const c of take) {
        st.say(`【唤魂铃】除外了【${st.name(c)}】`);
        st.toBanished(c);
      }
      const dmg = take.length * 2;
      st.say(`【唤魂铃】除外 ${take.length} 张 → 对对方造成 ${take.length}×2 = ${dmg} 点伤害`);
      await dealDamage(st, io, p, { kind: 'hero', player: other(p) }, dmg, {
        kind: 'spell',
        source: card,
      });
    },
  },

  /** 【爵制】状态持续期间，自己的主要阶段每回合一次；R-27 随机获得。 */
  爵制: {
    label: '弃两张手牌，按第一张阶数、第二张类型随机获得同阶同类型牌',
    when: 'own',
    repeatable: false,
    usable: (st, p) =>
      st.p[p].hand.length >= 2 ? OK_ACTIVE : { ok: false, why: '手牌不足 2 张' },
    async run({ st, io, p }) {
      const firstPool = [...st.p[p].hand];
      const first = await io.askPick(p, {
        title: '【爵制】选择第一张弃牌（决定阶数）',
        cards: firstPool,
        labels: firstPool.map((c) => `${st.name(c)}（${st.effectiveTier(c)} 阶）`),
        min: 1,
        max: 1,
        optional: false,
      });
      const a = first[0] ?? firstPool[0];
      const secondPool = st.p[p].hand.filter((c) => c !== a);
      if (secondPool.length === 0) return;
      const second = await io.askPick(p, {
        title: '【爵制】选择第二张弃牌（决定类型）',
        cards: secondPool,
        labels: secondPool.map((c) => `${st.name(c)}（${st.category(c)}）`),
        min: 1,
        max: 1,
        optional: false,
      });
      const b = second[0] ?? secondPool[0];
      const tier = st.effectiveTier(a);
      const cat = st.category(b);
      st.toGrave(a);
      st.toGrave(b);
      const candidates = st.p[p].deck.filter(
        (c) => st.effectiveTier(c) === tier && st.category(c) === cat,
      );
      st.say(`【爵制】弃置【${st.name(a)}】【${st.name(b)}】→ 目标：${tier} 阶 ${cat}`);
      if (candidates.length === 0) {
        st.say('【爵制】牌组里没有符合条件的牌');
        return;
      }
      st.rng.shuffle(candidates);
      const c = candidates[0];
      const deck = st.p[p].deck;
      deck.splice(deck.indexOf(c), 1);
      st.place(c, 'hand', p);
      st.rng.shuffle(st.p[p].deck);
      st.say(`【爵制】随机获得【${st.name(c)}】，洗牌`);
    },
  },

  /**
   * 【上相壶】自己回合内，一回合一次：收纳对方 2 张手牌，持续到对方回合结束。
   * 收纳期间壶被破坏 → 壶自身除外；被收纳牌暂按现有裁决留在除外区。
   */
  上相壶: {
    label: '收纳对方 2 张手牌，直到对方回合结束',
    when: 'own',
    usable: (st, p) =>
      st.p[other(p)].hand.length > 0 ? OK_ACTIVE : { ok: false, why: '对方没有手牌' },
    async run({ st, io, p, card }) {
      const opp = other(p);
      const hand = [...st.p[opp].hand];
      const n = Math.min(2, hand.length);
      const picked = await io.askPick(p, {
        title: `【上相壶】选择对方 ${n} 张手牌收纳`,
        cards: hand,
        // 对手手牌保密（用户 2026-10-22）：盲选，看不到牌名
        labels: hiddenHandLabels(hand.length),
        min: n,
        max: n,
        optional: false,
      });
      const take = picked.length > 0 ? picked : hand.slice(0, n);
      for (const c of take) {
        st.place(c, 'banished', opp);
        st.cards[card].linked.push(c);
      }
      // "直到对方回合结束" → 对方回合（st.turn + 1）的 endTurn 结算
      st.delayed.push({ kind: 'potReturn', card, atTurn: st.turn + 1 });
      st.say(`【上相壶】收纳对方 ${take.length} 张牌，直到对方回合结束`);
    },
  },

  /**
   * 【照骨鉴】一回合一次：支付 3 点生命，将对方牌堆顶送入墓地。
   * 卡面明写"对方主要阶段也能发动" → when: 'any'（一轮可以用两次）。
   */
  奇袭鬼刺: {
    label: '弃 1 张牌，在对方回合发起攻击（+2 伤害，不耗耐久与灵能）',
    when: 'any',
    usable: (st, p) => {
      if (st.active === p) return { ok: false, why: '只能在对方回合发动' };
      if (st.p[p].hand.length === 0) return { ok: false, why: '没有可弃置的手牌' };
      return OK_ACTIVE;
    },
    async run({ st, io, p, card, attackAs }) {
      const hand = [...st.p[p].hand];
      const picked = await io.askPick(p, {
        title: '【奇袭鬼刺】弃置 1 张手牌',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? hand[0];
      st.toGrave(c);
      st.say(`【奇袭鬼刺】弃置【${st.name(c)}】`);

      const opp = other(p);
      const targets: Target[] = [{ kind: 'hero', player: opp }];
      const labels = [`P${opp} 英雄 (${st.p[opp].hp}HP)`];
      for (const f of st.p[opp].field) {
        if (st.sub(f) !== '宝具') continue;
        targets.push({ kind: 'equip', card: f });
        labels.push(`【${st.name(f)}】宝具 耐久 ${Math.max(0, st.cards[f].dur)}`);
      }
      const t = await io.askTarget(p, {
        title: `【奇袭鬼刺】（${st.name(card)}）攻击哪个目标？`,
        targets,
        labels,
        optional: false,
      });
      if (t) await attackAs(t, 2);
    },
  },

  照骨鉴: {
    label: '支付 3 生命，把对方牌堆顶送入墓地',
    when: 'any',
    cost: { hp: 3 },
    usable: (st, p) =>
      st.p[other(p)].deck.length > 0 ? OK_ACTIVE : { ok: false, why: '对方牌堆为空' },
    async run({ st, p }) {
      const opp = other(p);
      const top = st.p[opp].deck[0];
      st.say(`【照骨鉴】公开对方牌堆顶：【${st.name(top)}】，送入墓地`);
      st.toGrave(top);
    },
    // 其余两句（2026-12-02）：
    //  - 牌堆顶公开 → view.ts isSecretTo（牌堆顶第一张对拥有照骨鉴的一方公开）
    //  - 共鸣"当此牌在牌河时，对方每次恢复生命必须公开手牌" → 按 2026-12-02
    //    用户裁决**不实现**（"公开手牌机制不需要，只有明牌（原窥天机）单独加"）。
  },
};

/** 圆满：三类等阶全满 3 阶，**计入临时提升**（潜能爆发那类，v2.3 明确） */
function isYuanman(st: GameState, p: PlayerId): boolean {
  const t = st.p[p].tiers;
  const b = st.p[p].tierBoost;
  return t.spell + b >= 3 && t.equip + b >= 3 && t.status + b >= 3;
}

// ---------------------------------------------------------------- 被动光环

/**
 * 场上状态牌提供的持续效果。
 * 每次区域变化后重算 —— 用"算出来的"而不是"记下来的"，
 * 这样卡离场时不需要写反向操作，也不会漏清。
 */
export function recomputeAuras(st: GameState): void {
  for (const p of [0, 1] as PlayerId[]) {
    const ps = st.p[p];
    // 融合感知：【镂金石】融合武器代表它自己 + 所有融合材料（如融合了督山点灵令 → 宝具上限 +1）
    const names = new Set<string>();
    for (const c of ps.field) {
      // 【众妙之门·玉中人】"不再受状态牌的效果影响"：状态牌的光环不生效
      if (ps.statusImmune && st.category(c) === 'status') continue;
      for (const n of st.fusionSources(c)) names.add(n);
    }
    ps.dmgReduction = names.has('安如山');
    ps.noHeal = names.has('巫毒娃娃');
    ps.immuneSpell = names.has('空城计');
    /*
     * 【督山点灵令】"宝具上限 +1"。槽位是**算出来的**（场上有它才有），
     * 所以它一走，多出来的那个宝具就没有位置了 —— 按"槽位减少"的通例
     * 破坏掉最新上场的那个。
     *
     * 收口放在这里而不是 onLeave：装备也可能被 `place` 直接移走
     * （调杼柚/上相壶这类），那条路不调 onLeave，挂在那里会漏。
     */
    const slots =
      ps.treasureSlots + (names.has('督山点灵令') ? 1 : 0) - (names.has('愚赶山') ? 1 : 0);
    const treasures = ps.field.filter((c) => st.sub(c) === '宝具');
    for (const extra of treasures.slice(slots)) {
      st.say(`宝具槽位回落（督山点灵令/愚赶山），【${st.name(extra)}】被破坏`);
      // 槽位规则校正不是"破坏"效果 —— 与 placeToField 同款 force，绕过不紫衣，
      // 否则溢出的宝具永远下不了场（stress A·局14 抓到的真 bug）。
      st.toGrave(extra, false, true);
    }
  }
}

// ---------------------------------------------------------------- 伤害免疫（生效前）

/**
 * "受到伤害才能发动，免疫该伤害"的一类卡。
 *
 * 为什么单独开一张表：这些牌的效果是**改写已经算出来的数字**，不是"发动后
 * 改变之后的事"。引擎里伤害是同步算完立刻扣血的，所以只能在 ⑦ 护甲之前
 * 插一个窗口（`GameState.interceptDamage`，由 Engine 装上 —— combat 不认识 Engine）。
 *
 * 返回值语义：`run` 返回 true 表示这次伤害被取消（护甲/生命都不再扣）。
 */
export interface PreventArgs {
  st: GameState;
  io: EngineIO;
  p: PlayerId;
  card: CardId;
  amount: number;
  opts: { kind: string; source?: CardId | null };
  attacker: PlayerId | null;
  /** 是否额外付费发动了聚神（费用已在窗口里扣掉；效果数值是否翻倍由各卡决定） */
  jushen?: boolean;
}

export interface PreventDef {
  text: string;
  /** true = 场上的牌（生死簿/议八辟）；默认 false = 手牌 */
  field?: boolean;
  /**
   * true = 这张**装备自己挨打**时也能发动（走宝具管线的免疫窗口）。
   * 目前只有【福星】—— 护主迫使对手攻击它本体，"受到攻击时"即指此。
   */
  equip?: boolean;
  /** true = 一回合一次（用 triggerTurn 记，同 TRIGGERS 的口径） */
  once?: boolean;
  /** true = 发动不消耗灵能（【底牌】"此时不消耗灵能"）；默认手牌照常收费 */
  free?: boolean;
  usable?: (
    st: GameState,
    p: PlayerId,
    card: CardId,
    amount: number,
    opts: { kind: string; source?: CardId | null },
    attacker: PlayerId | null,
  ) => { ok: boolean; why: string };
  run: (a: PreventArgs) => Promise<boolean>;
}

const OKP = { ok: true, why: '' };

export const PREVENTS: Record<string, PreventDef> = {
  /** 支付 4 生命，免疫该伤害 */
  无畏: {
    text: '支付 4 生命，免疫该伤害',
    usable: (st, p) => (st.p[p].hp > 4 ? OKP : { ok: false, why: '生命不足 4，无法支付' }),
    async run({ st, p }) {
      st.p[p].hp -= 4;
      st.say(`【无畏】支付 4 点生命 → ${st.p[p].hp}，免疫该伤害`);
      return true;
    },
  },

  /** 免疫一次伤害；伤害 >10 时抽 1 张 */
  乘风起: {
    text: '免疫该伤害；若伤害 >10 抽 1 张',
    run: async ({ st, p, amount }) => {
      if (amount > 10) {
        st.draw(p, 1);
        st.say(`【乘风起】伤害 ${amount} > 10，抽 1 张牌`);
      }
      st.say('【乘风起】免疫该伤害');
      return true;
    },
  },

  /** 免疫伤害，并让对手受到等量伤害 */
  还施彼身: {
    text: '免疫该伤害，并对对方造成等量伤害',
    run: async ({ st, io, p, card, amount }) => {
      st.say(`【还施彼身】免疫 ${amount} 点伤害，反弹给对方`);
      await dealDamage(st, io, p, { kind: 'hero', player: other(p) }, amount, {
        kind: 'spell',
        source: card,
      });
      return true;
    },
  },

  /** 受到攻击伤害才能发动：免疫，并对对方造成双方攻击力之和的攻击伤害 */
  借力打力: {
    text: '免疫这次攻击伤害，对对方造成双方攻击力之和的攻击伤害',
    usable: (_st, _p, _c, _a, opts) =>
      opts.kind === 'attack' ? OKP : { ok: false, why: '只能对应攻击伤害' },
    run: async ({ st, io, p, card, attacker }) => {
      const own = st.weaponOf(p);
      const foe = attacker != null ? st.weaponOf(attacker) : null;
      const ownAtk = own != null ? st.cards[own].atk : st.p[p].baseAtk;
      const foeAtk = attacker != null
        ? foe != null
          ? st.cards[foe].atk
          : st.p[attacker].baseAtk
        : 0;
      const dmg = ownAtk + foeAtk;
      st.say(`【借力打力】免疫该攻击伤害，反击 ${ownAtk}+${foeAtk}=${dmg}`);
      await dealDamage(st, io, p, { kind: 'hero', player: other(p) }, dmg, {
        kind: 'attack',
        trample: st.playedThisTurn.length > 0, // 连击：获得贯通
        source: card,
      });
      return true;
    },
  },

  /** 自己受到的伤害转化为等量治疗；聚神：转换后的数值翻倍 */
  斗转星移: {
    text: '免疫该伤害，改为恢复等量生命；聚神：恢复量翻倍',
    run: async ({ st, p, amount, jushen }) => {
      const value = jushen ? amount * 2 : amount;
      const healed = healPlayer(st, p, value);
      st.say(
        `【斗转星移】${jushen ? `聚神：${amount}→${value}，` : ''}伤害转化为治疗：恢复 ${healed} 点生命`,
      );
      return true;
    },
  },

  /** 受到伤害时弃一张装备替代；若弃的是武器，恢复等同其攻击的生命 */
  议八辟: {
    text: '改为将一张装备牌送去墓地替代该伤害',
    field: true,
    usable: (st, p) => {
      const pool = st.p[p].field.filter((c) => {
        const cat = st.category(c);
        return cat === 'equip';
      });
      if (pool.length > 0) return OKP;
      // 圆满：除外区的装备也能当替代
      if (
        isYuanman(st, p) &&
        st.p[p].banished.some((c) => !st.cards[c].permanentlyBanished && st.category(c) === 'equip')
      ) {
        return OKP;
      }
      return { ok: false, why: '场上没有装备牌可替代' };
    },
    run: async ({ st, io, p, amount }) => {
      // 圆满（2026-12-02 补齐）："可以改为将一张装备牌从除外区返回墓地作为替代"
      const banishedEquips = isYuanman(st, p)
        ? st.p[p].banished.filter((c) => !st.cards[c].permanentlyBanished && st.category(c) === 'equip')
        : [];
      if (banishedEquips.length > 0) {
        const mode = await io.askChoice(p, {
          title: `【议八辟·圆满】替代 ${amount} 点伤害的方式？`,
          options: ['送场上装备去墓地（常规）', '将除外区一张装备返回墓地'],
        });
        if (mode === 1) {
          const picked = await io.askPick(p, {
            title: '【议八辟·圆满】选择除外区的一张装备返回墓地',
            cards: banishedEquips,
            labels: banishedEquips.map((c) => st.name(c)),
            min: 1,
            max: 1,
            optional: false,
          });
          const c = picked[0] ?? banishedEquips[0];
          st.place(c, 'grave', st.cards[c].owner);
          st.say(`【议八辟·圆满】将【${st.name(c)}】从除外区返回墓地，替代这次伤害`);
          return true;
        }
      }
      const pool = st.p[p].field.filter((c) => st.category(c) === 'equip');
      const picked = await io.askPick(p, {
        title: `【议八辟】将一张装备送去墓地替代 ${amount} 点伤害`,
        cards: pool,
        labels: pool.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? pool[0];
      const sub = st.sub(c);
      const atk = st.cards[c].atk;
      st.toGrave(c);
      st.say(`【议八辟】将【${st.name(c)}】送去墓地，替代这次伤害`);
      if (sub === '武器' && atk > 0) {
        const healed = healPlayer(st, p, atk);
        st.say(`【议八辟】弃置的是武器，恢复 ${healed} 点生命`);
      }
      return true;
    },
  },

  /** 受到攻击时运势 4：免疫该次攻击伤害（一回合一次） */
  福星: {
    text: '受到攻击时，运势 4：免疫本次攻击伤害',
    field: true,
    equip: true,
    once: true,
    usable: (_st, _p, _c, _a, opts) =>
      opts.kind === 'attack' ? OKP : { ok: false, why: '只能在受到攻击伤害时发动' },
    run: async ({ st, io, p }) => {
      const r = await rollFortune(st, io, p, 4, { label: '福星' });
      if (!r.success) {
        st.say(`【福星】运势 ${r.final} < 4，本次无法免疫`);
        return false;
      }
      st.say(`【福星】运势 ${r.final} ≥ 4，免疫本次攻击伤害`);
      return true;
    },
  },

  /** 受到致命伤害时运势 4：免疫；一回合连续触发 3 次则直接死亡 */
  生死簿: {
    text: '受到致命伤害时，运势 4：免疫该伤害',
    field: true,
    usable: (st, p, _c, amount) =>
      amount >= st.p[p].hp ? OKP : { ok: false, why: '只在受到致命伤害时发动' },
    run: async ({ st, io, p, card }) => {
      const c = st.cards[card];
      if (c.counter >= 2) {
        st.say('【生死簿】本回合已连续触发 3 次 → 直接死亡');
        st.p[p].hp = 0;
        st.gameOver = other(p);
        return false;
      }
      c.counter += 1;
      const r = await rollFortune(st, io, p, 4, { label: '生死簿' });
      if (r.success) {
        st.say(`【生死簿】运势 ${r.final} ≥ 4，免疫该伤害`);
        return true;
      }
      st.say(`【生死簿】运势 ${r.final} < 4，本次无法免疫`);
      return false;
    },
    // 「一回合连续触发 3 次」的 counter 清零在 rules.beginTurn（同不动明王先例）：
    // PreventDef 表没有通用 turnStart 钩子，硬塞进对象字面量会破坏类型。
  },

  /**
   * 受到致命伤害时才能发动（此时不消耗灵能）：伤害被挡下，改为以 1 点
   * **虚假生命**存在 1 回合，并"立马结束对方回合"（forceEndTurn →
   * flushPoints 兑现）。该回合结束时：恢复过生命 → 复活且生命上限变为
   * 治疗值；没恢复 → 死亡（判定见 endTurn，治疗记账见 healPlayer）。
   */
  底牌: {
    text: '受到致命伤害时：以 1 点虚假生命存在 1 回合，立马结束对方回合',
    free: true,
    usable: (st, p, _c, amount) =>
      amount >= st.p[p].hp ? OKP : { ok: false, why: '只在受到致命伤害时发动' },
    run: async ({ st, p, amount }) => {
      st.p[p].hp = 1;
      st.p[p].fakeLifeTurn = st.turn;
      st.forceEndTurn = st.active;
      st.say(
        `【底牌】挡下了 ${amount} 点致命伤害，以 1 点虚假生命存在 1 回合（P${st.active} 立刻结束回合）`,
      );
      return true;
    },
  },
};

/**
 * 装备触发式响应（在场上的装备，被事件叫醒）。
 *
 * ## 与另外三张表的分工
 *
 * | 表 | 牌在哪 | 什么时候结算 | 谁发起 |
 * |---|---|---|---|
 * | `EFFECTS` | 手牌 → 连锁 | 打出时一次 | 玩家主动出牌 |
 * | `ACTIVES` | 已在场上 | 玩家点它 | 玩家主动发动 |
 * | `PREVENTS` | 手牌 / 场上 | 伤害**生效前** | 系统问防守方 |
 * | `TRIGGERS` | 已在场上 | 事件时点上 | 系统问控制者 |
 *
 * ## 为什么需要这张表
 *
 * 时点通道（`buildPointOptions`）原来只枚举**手牌** —— 于是"牌已经在场上、
 * 但卡面写的是「……的场合才能发动」"这一类（伤心奇花/落宝金钱/节制…）
 * 根本没有被问到的机会，只能标成"未实现"。
 *
 * ## 两条硬规则
 *
 * 1. **不进连锁、不换区域**：装备发动响应后仍留在装备区，效果立即结算
 *    （与 `ACTIVES` 同一条通道）。若把它推进连锁，`finalizeLink` 会按
 *    "打出的牌"处理它的去向，装备区里那张牌就会被"再上场一次"。
 * 2. **同一个时点里每张装备只问一次**：引擎在 `askAtPoint` 里用
 *    一张 `usedTriggers` 集合挡重复 —— 否则"受到 5 点伤害"这个时点
 *    可以反复发动同一张牌，直到 16 次循环上限。
 */
export interface TriggerCheck {
  st: GameState;
  /** 装备的控制者 */
  p: PlayerId;
  /** 那件装备 */
  card: CardId;
  point: TimingPoint;
  ctx: PointCtx;
}

export interface TriggerArgs extends TriggerCheck {
  io: EngineIO;
}

export interface TriggerDef {
  /** 响应提示条上的短说明（玩家看到的"这张牌会做什么"） */
  label: string;
  /** 一回合一次（按 `st.turn` 记到 `card.triggerTurn`） */
  once?: boolean;
  /**
   * 此刻能不能发动：卡面的时间条件 + 有没有实际可做的事。
   *
   * 必须把"没事可做"也判掉 —— 场上空手牌却亮着【伤心奇花】，
   * 点了之后说"对方没有手牌"，是假选项。
   */
  usable?: (a: TriggerCheck) => { ok: boolean; why: string };
  run: (a: TriggerArgs) => Promise<void>;
}

const OKT = { ok: true, why: '' };
const noT = (why: string) => ({ ok: false, why });

/** 取连锁顶（时点响应要无效的那张牌） */
const topLink = (st: GameState) => st.chain[st.chain.length - 1];

export const TRIGGERS: Record<string, TriggerDef> = {
  /**
   * 【定风珠】"一回合一次，对方发动的含有【风】字段的牌效果无效并破坏"。
   *
   * 字段按卡名派生（见 fields.ts）：卡名含"风"就算【风】。
   * 时点选 `activated`（任一张牌发动）而不是 `spellCast`：装备/状态/共鸣
   * 都可能带【风】字段，卡面写的是"牌"，不只法术。
   */
  定风珠: {
    label: '对方发动【风】字段的牌 → 无效并破坏',
    once: true,
    usable: ({ st, p, point, ctx }) => {
      if (point !== 'activated') return noT('不是卡牌发动时');
      if (ctx.actor === p) return noT('不是对方发动的牌');
      const top = topLink(st);
      if (!top || top.card == null) return noT('没有可无效的牌');
      if (top.caster === p) return noT('不能无效自己的牌');
      if (!hasField(top.name, '风')) return noT(`【${top.name}】不含【风】字段`);
      return OKT;
    },
    run: async ({ st }) => {
      const top = topLink(st);
      if (!top || top.card == null) return;
      const target = top.card;
      if (!st.negateLink(top)) {
        st.say('【定风珠】对方效果无法被无效，落空');
        return;
      }
      st.say(`【定风珠】无效了【${top.name}】并破坏`);
      st.toGrave(target);
    },
  },

  /**
   * 【落宝金钱】"一回合一次，对方发动牌时，运势 4，使其无效并返回手牌，
   * 对方本回合不可再发动同名牌"。
   *
   * 禁名记在 `bannedThisTurn`（卡名 + 回合数），由 `canPlay`/
   * `canPlayAtPoint` 拦下 —— 记回合数，跨回合自然过期。
   */
  落宝金钱: {
    label: '对方发动牌时，运势 4：无效并返回手牌',
    once: true,
    usable: ({ st, p, point, ctx }) => {
      if (point !== 'activated') return noT('不是卡牌发动时');
      if (ctx.actor === p) return noT('不是对方发动的牌');
      const top = topLink(st);
      if (!top || top.card == null) return noT('没有可无效的牌');
      if (top.caster === p) return noT('不能无效自己的牌');
      return OKT;
    },
    run: async ({ st, io, p }) => {
      const top = topLink(st);
      if (!top || top.card == null) return;
      const target = top.card;
      const r = await rollFortune(st, io, p, 4, { label: '落宝金钱' });
      if (!r.success) {
        st.say(`【落宝金钱】运势 ${r.final} < 4，本次未能无效`);
        return;
      }
      if (!st.negateLink(top)) {
        st.say('【落宝金钱】对方效果无法被无效，落空');
        return;
      }
      st.say(`【落宝金钱】无效了【${top.name}】并返回手牌`);
      st.place(target, 'hand', top.caster);
      st.p[top.caster].bannedThisTurn.push({ name: top.name, turn: st.turn });
      st.say(`【落宝金钱】P${top.caster} 本回合不可再发动【${top.name}】`);
    },
  },

  /**
   * 【伤心奇花】"一回合一次，自己牌效果被无效的场合才能发动，
   * 破坏对方随机一张手牌"。
   *
   * 听 `negated` 而不是 `lose`：`lose` 混了弃置/破坏/除外，
   * 用它会让"对手弃了张牌"也叫醒这张卡。
   */
  伤心奇花: {
    label: '自己牌被无效 → 破坏对方随机一张手牌',
    once: true,
    usable: ({ st, p, point, ctx }) => {
      if (point !== 'negated') return noT('不是被无效的场合');
      if (ctx.actor !== p) return noT('被无效的不是自己的牌');
      if (st.p[other(p)].hand.length === 0) return noT('对方没有手牌可破坏');
      return OKT;
    },
    run: async ({ st, p }) => {
      const opp = other(p);
      const hand = st.p[opp].hand;
      const c = hand[st.rng.range(hand.length)];
      st.say(`【伤心奇花】破坏对方随机一张手牌【${st.name(c)}】`);
      st.toGrave(c);
    },
  },

  /**
   * 【邪绝求】"受到 ≥5 的伤害后，运势 1：抽 1 张牌，运势 6：弃置所有手牌"。
   *
   * 只掷**一次**骰子：卡面是两个档位（≥1 抽牌 / 6 弃牌），不是两次判定。
   * 时点用 `damage`（伤害已经扣掉）—— 卡面写的是"受到伤害**后**"。
   */
  邪绝求: {
    label: '受到 ≥5 伤害后：运势 1 抽 1，运势 6 弃光手牌',
    usable: ({ p, point, ctx }) => {
      if (point !== 'damage') return noT('不是受到伤害时');
      if (ctx.actor !== p) return noT('不是自己受到的伤害');
      if ((ctx.detail?.amount ?? 0) < 5) return noT('伤害不足 5 点');
      return OKT;
    },
    run: async ({ st, io, p }) => {
      const r = await rollFortune(st, io, p, 1, { label: '邪绝求' });
      if (r.final >= 1) {
        st.draw(p, 1);
        st.say(`【邪绝求】运势 ${r.final} ≥ 1，抽 1 张牌`);
      }
      if (r.final >= 6) {
        const n = st.p[p].hand.length;
        for (const h of [...st.p[p].hand]) st.toGrave(h);
        st.say(`【邪绝求】运势 ${r.final} ≥ 6，弃置所有手牌（${n} 张）`);
      }
    },
  },

  /**
   * 【蕴宝瓶】"每次恢复生命时，运势 4，额外恢复 3 点并增加 1 点灵能"。
   *
   * 自触发防护：自己补的那 3 点治疗带 `src = 这张牌`，
   * `usable` 看到 `src === card` 就不再问 —— 否则会无限循环。
   */
  蕴宝瓶: {
    label: '恢复生命时，运势 4：额外恢复 3 点并 +1 灵能',
    usable: ({ p, card, point, ctx }) => {
      if (point !== 'heal') return noT('不是恢复生命时');
      if (ctx.actor !== p) return noT('不是自己恢复生命');
      if (ctx.detail?.src === card) return noT('这次治疗就是它自己给的');
      return OKT;
    },
    run: async ({ st, io, p, card }) => {
      const r = await rollFortune(st, io, p, 4, { label: '蕴宝瓶' });
      if (!r.success) {
        st.say(`【蕴宝瓶】运势 ${r.final} < 4，本次没有额外恢复`);
        return;
      }
      const healed = healPlayer(st, p, 3, card);
      st.gainEnergy(p, 1);
      st.say(`【蕴宝瓶】运势 ${r.final} ≥ 4，额外恢复 ${healed} 点生命，获得 1 点灵能`);
    },
  },

  /**
   * 【节制】"一回合一次，自己弃置手牌时抽一张牌并恢复 1 点灵能"。
   *
   * 判据是 `detail.from === 'hand'`：`toGrave` 在离开之前记下了来源区域，
   * 装备/场上牌被破坏不算"弃置手牌"。
   */
  节制: {
    label: '自己弃置手牌时：抽 1 张并恢复 1 点灵能',
    once: true,
    usable: ({ st, p, point, ctx }) => {
      if (point !== 'toGrave') return noT('不是牌送去墓地时');
      if (ctx.actor !== p) return noT('弃置的不是自己的牌');
      if (ctx.detail?.from !== 'hand') return noT('不是从手牌弃置的');
      return OKT;
    },
    run: async ({ st, p }) => {
      st.draw(p, 1);
      st.restoreEnergy(p, 1);
      st.say(`【节制】弃置手牌 → 抽 1 张牌，恢复 1 点灵能 → ${st.p[p].energy}/${st.p[p].energyMax}`);
    },
  },

  /**
   * 【督山点灵令】"一回合一次，双方弃置牌或牌被破坏时，自己可以支付 3 点生命
   * 从中获取一张牌加入手牌"。
   *
   * 另外三条（手牌上限 +2 / 宝具上限 +1 / 受到伤害 -装备数）是持续效果，
   * 分别住在 rules 弃牌阶段、state.placeToField、combat.fieldDamageMods。
   */
  督山点灵令: {
    label: '双方弃牌/破坏时，支付 3 生命获得其中一张',
    once: true,
    usable: ({ st, p, point, ctx }) => {
      if (point !== 'toGrave') return noT('不是牌送去墓地时');
      const from = ctx.detail?.from;
      if (from !== 'hand' && from !== 'field') return noT('不是弃置或破坏');
      if (ctx.detail?.card == null) return noT('没有可以获取的牌');
      if (st.p[p].hp <= 3) return noT('生命不足，无法支付 3 点');
      return OKT;
    },
    run: async ({ st, p, ctx }) => {
      const gone = ctx.detail?.card;
      st.p[p].hp -= 3;
      st.say(`【督山点灵令】支付 3 点生命 → ${st.p[p].hp}`);
      if (gone == null) return;
      if (st.cards[gone].zone !== 'grave') {
        st.say('【督山点灵令】那张牌已不在墓地，效果不成立');
        return;
      }
      st.place(gone, 'hand', p);
      st.say(`【督山点灵令】将【${st.name(gone)}】加入手牌`);
    },
  },
};

/**
 * 有实现的卡（用于界面标注"已实现/未实现"）。
 * 装备主动技没有 EFFECTS 条目（它的效果是"点卡发动"），同样算已实现 ——
 * 少算这一批会让它们在界面上标"未实现"，还会被 canPlay 拦下。
 * 免疫窗口里的牌同理。
 */
export const IMPLEMENTED = new Set([
  ...Object.keys(EFFECTS),
  ...Object.keys(ACTIVES),
  ...Object.keys(PREVENTS),
  ...Object.keys(TRIGGERS),
]);
