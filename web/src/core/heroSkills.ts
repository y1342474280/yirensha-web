/**
 * 英雄技能实现（2026-10-21）。
 *
 * ## 为什么单独一个文件
 *
 * `effects.ts` 是「卡牌效果」（键 = 卡名，吃 ChainLink）；英雄技能不是卡，
 * 没有 ChainLink、不进连锁、不占手牌 —— 硬塞进 EFFECTS 会让那张表的语义
 * 从"卡"变成"卡或技能"，之后每个读它的人都要重新判断一遍。
 *
 * 所以这里按**时机**分组：`heroTurnStart` / `heroPlayed` / `heroEndTurn` …
 * 由 `rules.ts` 在固定位置调用一次，函数内部再按"这个座位是谁"分发。
 * 加英雄只改本文件，`rules.ts` 一行都不用动。
 *
 * ## 派生数值 vs 状态变更
 *
 * 能被"重算"的一律重算（`heroAtkBonus` 读当前生命，不记标志位）——
 * 记标志位就必须在每一条改生命的路径上写反向操作，漏一条就是永久脏数据。
 * 只有**时序相关**的（一回合一次、本轮交了几张）才进 `HeroState`。
 *
 * ## 与卡面原文的偏差
 *
 * 凡是"按我的理解"落地的（用户 2026-10-21 授权），代码里都标了
 * `⚠ 裁定`，日志里也会写清楚做了什么 —— 不做静默简化。
 */

import type { Engine } from './rules';
import { registerBanWaiver } from './bans';
import { healPlayer } from './combat';
import { EFFECTS, recomputeAuras } from './effects';
import { HIDDEN_HAND_LABEL } from './io';
import { HEROES as HERO_TABLE } from './heroes';
import {
  bumpTier,
  hasHeroSkill,
  heroHuairouN,
  heroWenxinTrigger,
  markUsed,
  usedThisTurn,
} from './heroMods';
import { heroSk, type GameState } from './state';
import { CardId, Category, ChainLink, PlayerId, other, tierLabel } from './types';

const CAT_CN: Record<Category, string> = { spell: '法术', equip: '装备', status: '状态' };
const CATS: Category[] = ['spell', 'equip', 'status'];

/**
 * 笺所在区域。
 *
 * 卡面写「正面向下放置在场上视为笺」，但把法术/装备卡塞进 `p.field` 会
 * 撑爆武器槽/宝具槽的计数（`field.filter(category==='equip')` 会把装备笺
 * 当成装备算）。笺有自己的生命周期（最多 3 张、可被女书消耗），
 * 所以单独记在 `HeroState.jian` 里，牌本体放进 `banished`（不属于任何
 * 常规区域，不参与手牌数/场上数/墓地读取）。
 */
const JIAN_ZONE = 'banished' as const;

// ---------------------------------------------------------------- 基础查询（见 heroMods.ts）
//
// `hasHeroSkill` / `usedThisTurn` / `markUsed` / `bumpTier` / 各种派生数值
// 都在 `heroMods.ts` —— 那边不 import combat，所以 combat 可以安全地读它们。

/** 弃一张手牌（统一出口：记账 + 事件） */
function discardFromHand(st: GameState, p: PlayerId, card: CardId, why: string): void {
  if (st.cards[card].zone !== 'hand') return;
  if (st.category(card) === 'equip') heroSk(st, p).equipDiscarded += 1;
  st.say(`【${why}】P${p} 弃置【${st.name(card)}】`);
  st.toGrave(card);
}

// ---------------------------------------------------------------- 主动技清单

export interface HeroActiveView {
  name: string;
  desc: string;
  ok: boolean;
  why: string;
}

/** 界面用：这个座位现在能点哪些英雄主动技 */
export function heroActives(st: GameState, p: PlayerId): HeroActiveView[] {
  const hero = st.p[p].hero;
  const def = HERO_TABLE[hero];
  if (!def) return [];
  const out: HeroActiveView[] = [];
  for (const s of def.skills) {
    if (!s.active) continue;
    const chk = activeCheck(st, p, s.name);
    out.push({ name: s.name, desc: s.desc, ok: chk.ok, why: chk.why });
  }
  return out;
}

function activeCheck(st: GameState, p: PlayerId, skill: string): { ok: boolean; why: string } {
  const ps = st.p[p];
  const sk = heroSk(st, p);
  // 【龙鳞刀】封印词条（2026-12-02 补齐，此前是只写不读的死旗标）：
  // 封印发生时的回合号记在 sealSkillTurn（T，攻击者的回合），
  // 被封印者自己的回合是 T+1 —— "封印直到对手回合结束" = T 和 T+1 都不能发动。
  if (ps.sealSkillTurn >= 0 && st.turn <= ps.sealSkillTurn + 1) {
    return { ok: false, why: '技能被封印（龙鳞刀），到对方回合结束为止' };
  }
  const needPlay = (): string | null =>
    st.phase !== 'play'
      ? '只能在出牌阶段发动'
      : st.active !== p
        ? '不是你的回合'
        : ps.noPlayTurn === st.turn
          ? '本回合跳过出牌阶段'
          : null;
  const onceTurn = (): string | null =>
    usedThisTurn(st, p, skill) ? '本回合已发动过' : null;
  switch (skill) {
    case '活祭': {
      const w = needPlay() ?? onceTurn();
      if (w) return { ok: false, why: w };
      if (ps.hp >= 20 && ps.hp <= 8) return { ok: false, why: '生命不足以支付 8 点' };
      return { ok: true, why: '' };
    }
    case '心灯': {
      const w = needPlay() ?? onceTurn();
      if (w) return { ok: false, why: w };
      // 「不可指定 0 阶」
      if (CATS.every((c) => ps.tiers[c] <= 0)) return { ok: false, why: '三类等阶都是 0，无法指定' };
      return { ok: true, why: '' };
    }
    case '背水': {
      const w = needPlay();
      if (w) return { ok: false, why: w };
      if (sk.once['背水']) return { ok: false, why: '限定技，本局已用过' };
      if (ps.field.every((c) => st.category(c) !== 'equip')) {
        return { ok: false, why: '自己场上没有装备牌' };
      }
      return { ok: true, why: '' };
    }
    case '战绝': {
      const w = needPlay() ?? onceTurn();
      if (w) return { ok: false, why: w };
      if (ps.hand.length === 0) return { ok: false, why: '没有手牌可弃' };
      return { ok: true, why: '' };
    }
    case '红笺': {
      const w = needPlay() ?? onceTurn();
      if (w) return { ok: false, why: w };
      if (sk.jian.length >= 3) return { ok: false, why: '笺已满 3 张' };
      if (ps.hand.length === 0) return { ok: false, why: '没有手牌可放' };
      return { ok: true, why: '' };
    }
    case '女书': {
      const w = needPlay() ?? onceTurn();
      if (w) return { ok: false, why: w };
      if (sk.jian.length === 0) return { ok: false, why: '场上没有笺' };
      if (ps.grave.length === 0) return { ok: false, why: '墓地没有牌' };
      return { ok: true, why: '' };
    }
    case '开物': {
      const w = needPlay() ?? onceTurn();
      if (w) return { ok: false, why: w };
      if (!ps.grave.some((c) => st.sub(c) === '宝具')) {
        return { ok: false, why: '墓地没有宝具牌' };
      }
      if (!ps.field.some((c) => st.category(c) === 'status')) {
        return { ok: false, why: '自己场上没有状态牌' };
      }
      return { ok: true, why: '' };
    }
    default:
      return { ok: false, why: '不是主动技' };
  }
}

/** 发动英雄主动技（界面点技能按钮 / 联机 intent） */
export async function useHeroSkill(eng: Engine, p: PlayerId, skill: string): Promise<boolean> {
  const st = eng.st;
  const chk = activeCheck(st, p, skill);
  if (!chk.ok) {
    st.say(`⚠【${skill}】无法发动：${chk.why}`);
    eng.io.refresh();
    return false;
  }
  const ok = await ACTIVE_IMPL[skill]?.(eng, p);
  if (ok !== false) markUsed(st, p, skill);
  eng.io.refresh();
  return ok !== false;
}

// ---------------------------------------------------------------- 主动技实现

const ACTIVE_IMPL: Record<string, (eng: Engine, p: PlayerId) => Promise<boolean>> = {
  /** 白起·活祭：支付 8 生命，+1 灵能并抽 1；生命不足 20 免费 */
  async 活祭(eng, p) {
    const st = eng.st;
    const ps = st.p[p];
    if (ps.hp < 20) {
      st.say('【活祭】生命不足 20，无需支付生命');
    } else {
      // 生命是**代价**不是伤害：直接扣，不走伤害管线（不触发易伤/护甲/受伤事件）
      ps.hp -= 8;
      st.say(`【活祭】支付 8 点生命 → ${ps.hp} HP`);
    }
    st.gainEnergy(p, 1);
    st.draw(p, 1);
    st.say(`【活祭】获得 1 点灵能并抽 1 张 → ${ps.energy} 灵能`);
    return true;
  },

  /** 红拂女·心灯：+1 灵能；指定一类永久 -2；另两类直到自己下回合开始 +1 且无视禁制 */
  async 心灯(eng, p) {
    const st = eng.st;
    const io = eng.io;
    const ps = st.p[p];
    const sk = heroSk(st, p);
    const idx = await io.askChoice(p, {
      title: '【心灯】指定哪一类等阶永久 -2？（另外两类临时 +1 且无视禁制）',
      options: CATS.map((c) => `${CAT_CN[c]}（${ps.tiers[c]} → ${Math.max(0, ps.tiers[c] - 2)}）`),
      hints: CATS.map((c) => (ps.tiers[c] <= 0 ? '⚠ 0 阶不可指定' : `另外两类获得临时 +1`)),
      note: '只能指定 1 阶及以上的类别',
    });
    const pick = CATS[Math.max(0, Math.min(2, idx))];
    if (ps.tiers[pick] <= 0) {
      st.say(`⚠【心灯】${CAT_CN[pick]}是 0 阶，不能指定`);
      return false;
    }
    ps.tiers = bumpTier(ps.tiers, pick, -2);
    st.say(`【心灯】${CAT_CN[pick]}等阶永久 -2 → ${tierLabel(ps.tiers)}`);
    const others = CATS.filter((c) => c !== pick);
    for (const c of others) ps.tiers = bumpTier(ps.tiers, c, 1);
    sk.xindengCats = others;
    // st.turn 每半回合 +1；自己的下一个回合在两方各行动一次之后。
    sk.xindengRevertTurn = st.turn + 2;
    st.gainEnergy(p, 1);
    st.say(
      `【心灯】${others.map((c) => CAT_CN[c]).join('、')}临时 +1（直到自己下个回合开始）并可使用无视禁制，获得 1 点灵能`,
    );
    // 无视禁制：只对这两类生效，挂在豁免策略上（`once` 通道按类别放行）
    registerBanWaiver(st, {
      id: '红拂女·心灯',
      once: (s, who, card) =>
        who === p &&
        heroSk(s, who).xindengCats.length > 0 &&
        (heroSk(s, who).xindengRevertTurn > s.turn
          || (heroSk(s, who).xindengRevertTurn === s.turn && s.active !== who)) &&
        heroSk(s, who).xindengCats.includes(s.category(card)),
    });
    return true;
  },

  /** 项羽·背水：限定技。破坏自己所有装备，摸取数量 2 倍的牌 */
  async 背水(eng, p) {
    const st = eng.st;
    const equips = st.p[p].field.filter((c) => st.category(c) === 'equip');
    for (const c of equips) st.toGrave(c);
    heroSk(st, p).once['背水'] = true;
    st.say(`【背水】破坏自己 ${equips.length} 件装备，摸 ${equips.length * 2} 张`);
    if (equips.length > 0) st.draw(p, equips.length * 2);
    return true;
  },

  /** 项羽·战绝：弃一类全部手牌换等量灵能，另两类本回合获得增益 */
  async 战绝(eng, p) {
    const st = eng.st;
    const io = eng.io;
    const ps = st.p[p];
    const sk = heroSk(st, p);
    const have = CATS.filter((c) => ps.hand.some((h) => st.category(h) === c));
    if (have.length === 0) {
      st.say('⚠【战绝】手里没有任何类别的牌');
      return false;
    }
    const idx = await io.askChoice(p, {
      title: '【战绝】弃置哪一类的全部手牌？',
      options: have.map((c) => {
        const n = ps.hand.filter((h) => st.category(h) === c).length;
        return `${CAT_CN[c]}（${n} 张 → ${n} 灵能）`;
      }),
      hints: have.map((c) => `另两类：${CATS.filter((x) => x !== c).map((x) => CAT_CN[x]).join('、')} 获得本回合增益`),
    });
    const pick = have[Math.max(0, Math.min(have.length - 1, idx))];
    const cards = ps.hand.filter((h) => st.category(h) === pick);
    for (const c of cards) st.toGrave(c);
    st.gainEnergy(p, cards.length);
    st.say(`【战绝】弃置 ${cards.length} 张${CAT_CN[pick]}，获得 ${cards.length} 点灵能`);
    sk.zhanjueCats = CATS.filter((c) => c !== pick);
    sk.zhanjueTurn = st.turn;
    st.say(
      `【战绝】本回合 ${sk.zhanjueCats.map((c) => CAT_CN[c]).join('、')} 获得增益（法术+5伤害/回复，状态持续-1并摸2，装备可弃对方牌并获得战技）`,
    );
    return true;
  },

  /** 薛涛·红笺：一张手牌里侧放场上为笺（最多 3） */
  async 红笺(eng, p) {
    const st = eng.st;
    const io = eng.io;
    const ps = st.p[p];
    const sk = heroSk(st, p);
    const hand = [...ps.hand];
    const picked = await io.askPick(p, {
      title: `【红笺】选择一张手牌放成「笺」（已有 ${sk.jian.length}/3）`,
      cards: hand,
      labels: hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const c = picked[0] ?? hand[0];
    if (c == null) return false;
    // 笺不在任何常规区域里：见 heroSkills 头部说明（不放 field，避免撑爆武器/宝具槽）
    st.place(c, JIAN_ZONE, p);
    sk.jian.push(c);
    st.say(`【红笺】P${p} 将 1 张手牌里侧放成「笺」（笺 ${sk.jian.length}/3）`);
    if (ps.hand.length < sk.jian.length) {
      st.draw(p, 1);
      st.say(`【红笺】手牌 ${ps.hand.length} < 笺 ${sk.jian.length} → 抽 1 张`);
    }
    return true;
  },

  /** 薛涛·女书：把一张笺视为墓地一张牌发动其效果 */
  async 女书(eng, p) {
    const st = eng.st;
    const io = eng.io;
    const ps = st.p[p];
    const sk = heroSk(st, p);
    // 笺等阶全同 → 无视阶数限制
    const sameTier = new Set(sk.jian.map((c) => st.effectiveTier(c))).size <= 1;
    const grave = ps.grave.filter((c) => {
      if (sameTier) return true;
      return st.effectiveTier(c) <= ps.tiers[st.category(c)];
    });
    if (grave.length === 0) {
      st.say('⚠【女书】墓地没有等阶够得着的牌（笺等阶不全同，无法无视阶数）');
      return false;
    }
    const picked = await io.askPick(p, {
      title: `【女书】用一张笺发动墓地哪张牌的效果？${sameTier ? '（笺等阶全同 → 无视阶数）' : ''}`,
      cards: grave,
      labels: grave.map((c) => `${st.name(c)}（${st.effectiveTier(c)} 阶）`),
      min: 1,
      max: 1,
      optional: false,
    });
    const src = picked[0] ?? grave[0];
    const jian = sk.jian[0];
    if (src == null || jian == null) return false;
    sk.jian.shift();
    st.place(jian, 'grave', p);
    st.say(`【女书】用笺发动【${st.name(src)}】的效果`);
    const link: ChainLink = {
      id: st.nextLinkId++,
      caster: p,
      card: src,
      name: st.name(src),
      speed: 0,
      negateTarget: null,
      target: { kind: 'hero', player: other(p) },
      negated: false,
      payload: { chainDepth: 1, category: st.category(src) },
    };
    const fn = EFFECTS[st.name(src)];
    if (fn) await fn({ st, io, link });
    else st.say(`⚠【${st.name(src)}】的效果尚未实现`);
    return true;
  },

  /** 鲁班·开物①：除外墓地一张宝具，把它的效果附加到自己场上一张状态卡 */
  async 开物(eng, p) {
    const st = eng.st;
    const io = eng.io;
    const ps = st.p[p];
    const treasures = ps.grave.filter((c) => st.sub(c) === '宝具');
    const statuses = ps.field.filter((c) => st.category(c) === 'status');
    const tp = await io.askPick(p, {
      title: '【开物①】除外墓地哪张宝具？',
      cards: treasures,
      labels: treasures.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const t = tp[0] ?? treasures[0];
    if (t == null) return false;
    const sp = await io.askPick(p, {
      title: '【开物①】把它的效果附加到自己场上哪张状态卡？',
      cards: statuses,
      labels: statuses.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const s = sp[0] ?? statuses[0];
    if (s == null) return false;
    const tName = st.name(t);
    st.toBanished(t);
    /*
     * 复用【诸武百炼·镂金石】的融合机制：`fused` 里的名字会被
     * `fusionSources()` 带出来，所有按卡名查效果的通道（fieldHas /
     * recomputeAuras / hasKw / ACTIVES / 攻击钩子）立刻认得这张宝具。
     */
    st.cards[s].fused = [...(st.cards[s].fused ?? []), tName];
    st.say(`【开物①】【${tName}】的效果附加到【${st.name(s)}】上（无视阶数）`);
    recomputeAuras(st);
    return true;
  },
};

// ---------------------------------------------------------------- 开局

/** 开局：英雄入场（面板已在 assignHero 写好，这里只跑"游戏开始时"的技能） */
export function heroSetup(eng: Engine, p: PlayerId): void {
  const st = eng.st;
  const sk = heroSk(st, p);

  // 祖冲之·九玄：游戏开始时将牌顶四张加入牌河（用户 Q3：在初始抽 4 之前）
  if (hasHeroSkill(st, p, '九玄')) {
    const moved: CardId[] = [];
    for (let i = 0; i < 4; i++) {
      const c = st.p[p].deck.shift();
      if (c == null) break;
      st.place(c, 'river', p);
      moved.push(c);
    }
    st.say(`【九玄】牌顶 ${moved.length} 张加入牌河 → 牌河 ${st.p[p].river.length} 张`);
  }

  // 红拂女·巧慧：首次升阶额外一次（标记位在首次升阶时消费）
  sk.firstUpgrade = hasHeroSkill(st, p, '巧慧') ? false : true;
}

// ---------------------------------------------------------------- 回合开始

export async function heroTurnStart(eng: Engine, p: PlayerId): Promise<void> {
  const st = eng.st;
  const io = eng.io;
  const ps = st.p[p];
  const sk = heroSk(st, p);

  // 红拂女·心灯：临时 +1 到期还原（自己下个回合开始）
  if (sk.xindengCats.length > 0 && sk.xindengRevertTurn <= st.turn) {
    for (const c of sk.xindengCats) ps.tiers = bumpTier(ps.tiers, c, -1);
    st.say(`【心灯】临时 +1 到期 → ${tierLabel(ps.tiers)}`);
    sk.xindengCats = [];
    sk.xindengRevertTurn = -1;
  }

  // 柳如是·托举：本回合弃置装备计数清零
  sk.equipDiscarded = 0;
  sk.fupingNoDraw = false;
  // 李通崖·殚精：上一回合没兑现完的标记作废（正常路径下 heroDanjinApply 已经清过）
  sk.danjinPending = -1;

  // 晏婴·怀柔：回合开始时可以交一张手牌给对方
  if (hasHeroSkill(st, p, '怀柔')) {
    sk.huairouUntilTurn = st.turn;
    if (ps.hand.length > 0) {
      const yes = await io.askChoice(p, {
        title: `【怀柔】是否交一张手牌给对方？（本轮每交 1 张：摸牌 +1、灵能 +1；已交 ${sk.huairouN} 张）`,
        options: ['交出 1 张', '不交'],
      });
      if (yes === 0) {
        const hand = [...ps.hand];
        const picked = await io.askPick(p, {
          title: '【怀柔】交出哪一张手牌？',
          cards: hand,
          labels: hand.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? hand[0];
        if (c != null) {
          sk.huairouN += 1;
          st.place(c, 'hand', other(p));
          st.say(`【怀柔】交给对方【${st.name(c)}】（本轮第 ${sk.huairouN} 张：摸牌 +${sk.huairouN}、灵能 +${sk.huairouN}）`);
        }
      }
    }
    // 灵能 +n（用"获得"语义：回合开始已经回满，这里叠在上面）
    const n = heroHuairouN(st, p);
    if (n > 0) {
      st.gainEnergy(p, n);
      st.say(`【怀柔】灵能 +${n} → ${ps.energy}`);
    }
  }

  // 祖冲之·九玄：回合开始可与牌河交换 1 张手牌
  if (hasHeroSkill(st, p, '九玄') && ps.river.length > 0 && ps.hand.length > 0) {
    const yes = await io.askChoice(p, {
      title: `【九玄】是否用一张手牌与牌河中的牌交换？（牌河 ${ps.river.length} 张）`,
      options: ['交换', '跳过'],
      hints: ['', `牌河顶：${ps.river.slice(0, 3).map((c) => st.name(c)).join('、')}${ps.river.length > 3 ? '…' : ''}`],
    });
    if (yes === 0) {
      const hand = [...ps.hand];
      const hp = await io.askPick(p, {
        title: '【九玄】交出手牌中的哪一张？',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const river = [...ps.river];
      const rp = await io.askPick(p, {
        title: '【九玄】取牌河中的哪一张？',
        cards: river,
        labels: river.map((c, i) => `${i + 1}. ${st.name(c)}`),
        min: 1,
        max: 1,
        optional: false,
      });
      const h = hp[0] ?? hand[0];
      const r = rp[0] ?? river[0];
      if (h != null && r != null) {
        st.place(h, 'river', p);
        st.place(r, 'hand', p);
        st.say(`【九玄】用【${st.name(h)}】换到牌河里的【${st.name(r)}】`);
      }
    }
  }
}

// ---------------------------------------------------------------- 抽牌阶段结束

/** 萧何·攀龙：摸牌结束后可弃一张非状态牌，本回合造成伤害 +50% */
export async function heroAfterDraw(eng: Engine, p: PlayerId): Promise<void> {
  const st = eng.st;
  const io = eng.io;
  if (!hasHeroSkill(st, p, '攀龙')) return;
  const hand = st.p[p].hand.filter((c) => st.category(c) !== 'status');
  if (hand.length === 0) return;
  const yes = await io.askChoice(p, {
    title: '【攀龙】是否弃置一张非状态牌，令本回合造成的伤害 +50%（向上取整）？',
    options: ['弃置一张', '不弃'],
  });
  if (yes !== 0) return;
  const picked = await io.askPick(p, {
    title: '【攀龙】弃置哪一张？（非状态牌）',
    cards: hand,
    labels: hand.map((c) => st.name(c)),
    min: 1,
    max: 1,
    optional: false,
  });
  const c = picked[0] ?? hand[0];
  if (c == null) return;
  heroSk(st, p).dmgUpTurn = st.turn;
  discardFromHand(st, p, c, '攀龙');
  st.say('【攀龙】本回合造成的伤害 +50%');
}

// ---------------------------------------------------------------- 出牌阶段开始

export async function heroPlayStart(eng: Engine, p: PlayerId): Promise<void> {
  const st = eng.st;
  const io = eng.io;

  // 谢道韫·采音①：看牌堆底 3 张，用任意张手牌替换等量
  if (hasHeroSkill(st, p, '采音')) {
    await caiyinPlayStart(eng, p);
  }
  void io;
  void st;
}

async function caiyinPlayStart(eng: Engine, p: PlayerId): Promise<void> {
  const st = eng.st;
  const io = eng.io;
  const ps = st.p[p];
  const sk = heroSk(st, p);
  const n = Math.min(3, ps.deck.length);
  if (n === 0 || ps.hand.length === 0) return;
  const bottom = ps.deck.slice(ps.deck.length - n);
  const yes = await io.askChoice(p, {
    title: `【采音】是否用任意张手牌替换牌堆底的 ${n} 张牌？`,
    options: ['使用', '跳过'],
    hints: [
      `牌堆底：${bottom.map((c) => st.name(c)).join('、')}`,
      '以此法置入牌堆底的牌数 < 2 会失去 5 生命',
    ],
  });
  if (yes !== 0) return;

  const hand = [...ps.hand];
  const picked = await io.askPick(p, {
    title: `【采音】选要放到牌堆底的手牌（最多 ${n} 张）`,
    cards: hand,
    labels: hand.map((c) => st.name(c)),
    min: 0,
    max: Math.min(n, hand.length),
    optional: true,
  });
  const k = picked.length;
  let take: CardId[] = [];
  if (k === n) {
    take = [...bottom];
  } else if (k > 0) {
    const tp = await io.askPick(p, {
      title: `【采音】从牌堆底的 ${n} 张里取哪 ${k} 张？`,
      cards: bottom,
      labels: bottom.map((c) => st.name(c)),
      min: k,
      max: k,
      optional: false,
    });
    take = tp.slice(0, k);
  }
  for (const c of picked) st.place(c, 'deck', p);
  for (const c of take) st.place(c, 'hand', p);
  sk.used['采音·张数'] = st.turn;
  sk.used[`采音·累计`] = (sk.used[`采音·累计`] ?? 0) + k;
  st.say(`【采音】置入牌堆底 ${k} 张，取回 ${take.length} 张`);
}

// ---------------------------------------------------------------- 连锁响应

/**
 * 英雄的**连锁响应**：某张牌刚被宣告、还没问连锁的这个窗口。
 *
 * 两条：
 *  - 谢道韫【妙弦·法术】：**任意玩家**打出法术牌后，若自己手牌只剩 1 张法术，
 *    可把它当作【神风】打出 —— 目标必定存在（连锁里的某张法术牌）。
 *    用户 2026-10-21 原话：「此时就必定有目标——目标就是连锁中的任意一张法术牌」。
 *  - 鲁班【机巧】：**对方**打出任意牌后，可把手里一张装备牌视为一阶【速攻】法术打出。
 *    用户要求「必须做成对方回合也能打出的触发技/响应技」。
 *
 * 返回**最后推入连锁项的玩家**（作为 `runChain` 的 opener，优先权交给对方）；
 * 没人发动则返回 null。
 */
export async function heroChainResponses(
  eng: Engine,
  caster: PlayerId,
  played: CardId,
): Promise<PlayerId | null> {
  const st = eng.st;
  const io = eng.io;
  let opener: PlayerId | null = null;

  // ① 妙弦·法术分支（任意玩家打出法术牌后）
  if (st.category(played) === 'spell') {
    for (const q of [0, 1] as PlayerId[]) {
      if (!hasHeroSkill(st, q, '妙弦')) continue;
      if (usedThisTurn(st, q, '妙弦·spell')) continue;
      const hand = st.p[q].hand;
      if (hand.length !== 1) continue;
      const only = hand[0];
      if (st.category(only) !== 'spell') continue;
      // 目标 = 连锁里的法术牌（可以包括刚打出的这张）
      const targets = st.chain.filter(
        (l) => l.card != null && !l.negated && st.category(l.card) === 'spell',
      );
      if (targets.length === 0) continue;

      const yes = await io.askChoice(q, {
        title: `【妙弦】只剩【${st.name(only)}】：是否当作【神风】打出，无效连锁中一张法术牌？`,
        options: ['当作【神风】打出', '不发动'],
        hints: [
          `可指定：${targets.map((l) => l.name).join('、')}`,
          '【神风】= 无效该效果并破坏那张牌',
        ],
      });
      if (yes !== 0) continue;

      const picked = await io.askPick(q, {
        title: '【妙弦·神风】无效哪一张法术牌？',
        cards: targets.map((l) => l.card as CardId),
        labels: targets.map((l) => l.name),
        min: 1,
        max: 1,
        optional: false,
      });
      const target =
        targets.find((l) => l.card === picked[0]) ?? targets[targets.length - 1];
      markUsed(st, q, '妙弦·spell');
      st.place(only, 'chain', q);
      st.chain.push({
        id: st.nextLinkId++,
        caster: q,
        card: only,
        // 名字取【神风】：效果分发按 link.name 查表，这样结算走的是神风的效果
        name: '神风',
        speed: 2,
        negateTarget: target.id,
        target: null,
        negated: false,
        payload: { chainDepth: st.chain.length + 1, category: 'spell', heroSkill: '妙弦' },
      });
      st.say(`\nP${q} 【妙弦】把【${st.name(only)}】当作【神风】打出，指定【${target.name}】`);
      opener = q;
    }
  }

  // ② 机巧（对方打出任意牌后）
  const q = other(caster);
  if (hasHeroSkill(st, q, '机巧')) {
    const equips = st.p[q].hand.filter((c) => st.category(c) === 'equip');
    const free = !st.p[q].instantUsedThisTurn;
    if (equips.length > 0 && (free || st.p[q].energy >= 1)) {
      const yes = await io.askChoice(q, {
        title: '【机巧】对方打出了牌：是否把一张装备牌视为一阶【速攻】法术打出？（抽 1 张，恢复 1 点灵能）',
        options: ['发动', '不发动'],
        hints: [
          free ? '瞬发：本次不消耗灵能' : '消耗 1 点灵能',
          `手里装备牌 ${equips.length} 张`,
        ],
      });
      if (yes === 0) {
        const picked = await io.askPick(q, {
          title: '【机巧】把哪张装备牌当作法术打出？',
          cards: equips,
          labels: equips.map((c) => st.name(c)),
          min: 1,
          max: 1,
          optional: false,
        });
        const c = picked[0] ?? equips[0];
        if (free) st.p[q].instantUsedThisTurn = true;
        else st.p[q].energy -= 1;
        st.place(c, 'chain', q);
        st.chain.push({
          id: st.nextLinkId++,
          caster: q,
          card: c,
          name: '机巧',
          speed: 2,
          negateTarget: null,
          target: null,
          negated: false,
          payload: { chainDepth: st.chain.length + 1, category: 'equip', heroSkill: '机巧' },
        });
        st.say(
          `\nP${q} 【机巧】将【${st.name(c)}】视为一阶速攻法术打出${free ? '（瞬发：不消耗灵能）' : '（消耗 1 点灵能）'}`,
        );
        opener = q;
      }
    }
  }

  return opener;
}

/** 英雄技能连锁项的效果结算（由 `rules.resolveChain` 调） */
export function resolveHeroLink(eng: Engine, link: ChainLink): void {
  const st = eng.st;
  const kind = String(link.payload.heroSkill ?? '');
  if (kind === '机巧') {
    st.draw(link.caster, 1);
    st.restoreEnergy(link.caster, 1);
    st.say('【机巧】抽 1 张并恢复 1 点灵能');
  }
}

// ---------------------------------------------------------------- 李通崖

/**
 * 长鲸：自己回合结束后恢复 1 点灵能。
 *
 * 这笔钱是**回合外**用的（对手回合里反制/响应要花灵能），所以必须放在
 * "灵能不结转、清零"**之后** —— 放在 heroEndTurn 里会被清零盖掉。
 * 调用点见 rules.endTurn 里 `st.p[p].energy = 0;` 之后那几行。
 */
export function heroPostEnergy(eng: Engine, p: PlayerId): void {
  const st = eng.st;
  if (!hasHeroSkill(st, p, '长鲸')) return;
  st.restoreEnergy(p, 1);
  st.say(`【长鲸】回合结束后恢复 1 点灵能（回合外可用）→ ${st.p[p].energy}/${st.effectiveEnergyMax(p)}`);
}

/** 殚精这次会给这张牌什么效果（询问框里要用） */
export function danjinLabel(st: GameState, card: CardId): string {
  const cat = st.category(card);
  const sub = st.sub(card);
  if (cat === 'spell') return '法术：使用后下回合自己回合开始时从墓地返回手牌';
  if (sub === '武器') return '武器：获得 +1/+1';
  if (sub === '宝具') return '宝具：耐久 +5';
  if (cat === 'status') return '状态：持续回合 +1';
  return '装备：耐久 +5';
}

/**
 * 殚精：询问是否多付 1 点灵能。
 *
 * 时机与聚神完全一致（都是"额外 1 灵能换效果"），所以挂在同一个位置：
 * `playCard` 算完聚神费用、还没真正扣钱之前。
 * 返回 true = 玩家选了发动（调用方要把总费用 +1）。
 */
export async function heroDanjinAsk(
  eng: Engine,
  p: PlayerId,
  card: CardId,
  baseCost: number,
): Promise<boolean> {
  const st = eng.st;
  if (!hasHeroSkill(st, p, '殚精')) return false;
  if (usedThisTurn(st, p, '殚精')) return false;
  if (st.p[p].energy < baseCost + 1) return false; // 付不起就不问
  if (st.gameOver != null) return false;

  const label = danjinLabel(st, card);
  const answer = await eng.io.askChoice(p, {
    title: `殚精：额外消耗 1 点灵能，令【${st.name(card)}】${label}？`,
    options: [`额外 1 灵能 —— ${label}`, '不发动'],
    note: '一回合一次',
  });
  if (answer !== 0) return false;

  markUsed(st, p, '殚精');
  // 记下是哪张牌"吃了"这个加成：效果要等它真正落位（上场/进墓地）才生效
  heroSk(st, p).danjinPending = card;
  st.say(`【殚精】额外消耗 1 点灵能：${label}`);
  return true;
}

/**
 * 殚精的额外效果兑现。
 *
 * 在连锁**全部结算完之后**跑（heroPlayed 里调）：
 *  - 武器/宝具/状态要确认它真的留在场上（被无效了就不生效，但灵能已经付了 ——
 *    代价发生在"使用"这一刻，这正是卡面写"使用卡牌时可以"的原因）
 *  - 法术要确认它真的进了墓地（【回响】会回手，那就不返）
 */
export function heroDanjinApply(eng: Engine, p: PlayerId, card: CardId): void {
  const st = eng.st;
  const sk = heroSk(st, p);
  if (sk.danjinPending !== card) return;
  sk.danjinPending = -1;

  const name = st.name(card);
  const zone = st.cards[card].zone;

  if (st.category(card) === 'spell') {
    if (zone !== 'grave') {
      st.say(`⚠【殚精】【${name}】没有进入墓地（在${ZONE_CN[zone] ?? zone}），返回手牌的效果不生效`);
      return;
    }
    /*
     * "下回合自己回合开始时" = 下一次轮到我。回合数是奇偶交替的
     * （beginTurn 里 `active = turn % 2 === 1 ? 0 : 1`），所以：
     *   现在是我回合 → +2；现在是对方回合 → +1。
     */
    const at = st.active === p ? st.turn + 2 : st.turn + 1;
    st.delayedToHand.push({ card, p, atTurn: at });
    st.say(`【殚精】法术：【${name}】将在第 ${at} 回合（自己的回合开始时）从墓地返回手牌`);
    return;
  }

  if (zone !== 'field') {
    st.say(`⚠【殚精】【${name}】没有留在场上（在${ZONE_CN[zone] ?? zone}），额外效果不生效`);
    return;
  }
  const sub = st.sub(card);
  if (sub === '武器') {
    st.cards[card].atk += 1;
    st.cards[card].dur += 1;
    st.say(`【殚精】武器：【${name}】获得 +1/+1 → 攻 ${st.cards[card].atk} / 耐 ${st.cards[card].dur}`);
  } else if (sub === '宝具') {
    st.cards[card].dur += 5;
    st.say(`【殚精】宝具：【${name}】耐久 +5 → ${st.cards[card].dur}`);
  } else if (st.category(card) === 'status') {
    st.cards[card].dur += 1;
    st.say(`【殚精】状态：【${name}】持续回合 +1 → ${st.cards[card].dur}`);
  }
}

const ZONE_CN: Record<string, string> = {
  deck: '牌堆',
  river: '牌河',
  hand: '手牌',
  field: '场上',
  grave: '墓地',
  banished: '除外区',
  chain: '连锁中',
};

// ---------------------------------------------------------------- 打出牌前

/**
 * 鲁班·开物②：打出法术牌时，除外墓地一张武器，该法术 +武器攻击力并获得其战技。
 *
 * 必须在**结算之前**问 —— 伤害已经结算完再加就是回溯修改历史。
 */
export async function heroPrePlay(eng: Engine, p: PlayerId, card: CardId): Promise<void> {
  const st = eng.st;
  const io = eng.io;
  if (st.category(card) !== 'spell') return;
  if (!hasHeroSkill(st, p, '开物')) return;
  const sk = heroSk(st, p);
  if (usedThisTurn(st, p, '开物·兵')) return;
  const weapons = st.p[p].grave.filter((c) => st.sub(c) === '武器');
  if (weapons.length === 0) return;
  const yes = await io.askChoice(p, {
    title: `【开物②】是否除外墓地一张武器，令此法术 +其攻击力并获得其战技？`,
    options: ['除外一张武器', '不用'],
    hints: [`墓地武器：${weapons.map((c) => `${st.name(c)}(${st.def(c).atk ?? 0})`).join('、')}`, ''],
  });
  if (yes !== 0) return;
  const picked = await io.askPick(p, {
    title: '【开物②】除外哪张武器？',
    cards: weapons,
    labels: weapons.map((c) => `${st.name(c)}（攻 ${st.def(c).atk ?? 0}）`),
    min: 1,
    max: 1,
    optional: false,
  });
  const w = picked[0] ?? weapons[0];
  if (w == null) return;
  const bonus = st.def(w).atk ?? 0;
  const wName = st.name(w);
  st.toBanished(w);
  sk.kaiwuWeapon = w;
  // 一次性法术强度：挂在 spellPower 之外，伤害结算后清（见 heroConsumeKaiwu）
  st.p[p].spellPower += bonus;
  /*
   * 「并获得战技：触发该武器的攻击时效果」——
   * 战技是**宣告攻击**时的特效（用户 2026-10-21 明确），所以这里不碰这次法术，
   * 只是把武器名挂到玩家身上，下一次攻击时由 `resolveAttack` 的 wNames 认它。
   * 不需要虚拟武器实例：那些钩子（吸血/制蛮/月相…）本来就是按名字查的。
   */
  st.p[p].warTechWeapon = wName;
  markUsed(st, p, '开物·兵');
  st.say(`【开物②】除外【${wName}】→ 本次法术伤害 +${bonus}，并获得战技：下次攻击附带它的攻击时效果`);
  eng.pendingKaiwu = { p, bonus, weapon: wName };
}

/** 开物②的伤害加成用完就撤（避免变成永久法术强度） */
export function heroConsumeKaiwu(eng: Engine): void {
  const k = eng.pendingKaiwu;
  if (k == null) return;
  eng.pendingKaiwu = null;
  eng.st.p[k.p].spellPower = Math.max(0, eng.st.p[k.p].spellPower - k.bonus);
  eng.st.say(`【开物②】【${k.weapon}】的法术伤害加成已用掉`);
}

// ---------------------------------------------------------------- 打出牌后

/** 从手牌打出一张牌、且连锁全部结算完之后调用 */
export async function heroPlayed(eng: Engine, p: PlayerId, card: CardId): Promise<void> {
  const st = eng.st;
  const io = eng.io;
  const ps = st.p[p];
  const sk = heroSk(st, p);
  const cat = st.category(card);

  heroConsumeKaiwu(eng);
  // 李通崖·殚精：额外效果要等连锁结算完、牌真正落位才生效
  heroDanjinApply(eng, p, card);

  // ---- 祖冲之·精算：某类型手牌数 = 牌河中该类型数 → 引渡 1 张并回 1 灵能
  if (hasHeroSkill(st, p, '精算')) {
    for (const c of CATS) {
      const inHand = ps.hand.filter((h) => st.category(h) === c).length;
      const inRiver = ps.river.filter((r) => st.category(r) === c).length;
      if (inHand === 0 || inRiver === 0 || inHand !== inRiver) continue;
      // 牌河顶部往下依次找第一张该类型（用户 Q1）
      const idx = ps.river.findIndex((r) => st.category(r) === c);
      if (idx < 0) continue;
      const yes = await io.askChoice(p, {
        title: `【精算】${CAT_CN[c]}：手牌 ${inHand} 张 = 牌河 ${inRiver} 张 → 是否引渡 1 张并恢复 1 灵能？`,
        options: ['引渡', '不发动'],
        hints: [`牌河第 ${idx + 1} 张：${st.name(ps.river[idx])}`, ''],
      });
      if (yes !== 0) continue;
      const target = ps.river[idx];
      st.place(target, 'hand', p);
      st.restoreEnergy(p, 1);
      st.say(`【精算】引渡【${st.name(target)}】并恢复 1 点灵能`);
    }
  }

  // ---- 柳如是·浮萍：转换技（阳=法术触发，阴=状态触发，互斥循环）
  if (hasHeroSkill(st, p, '浮萍')) {
    const form = sk.fuping;
    const want: Category = form === 'yang' ? 'spell' : 'status';
    const match = cat === want || sk.tuojuIgnoreType;
    if (match) {
      if (sk.tuojuIgnoreType) st.say('【托举】本次浮萍无视类型限制');
      sk.tuojuIgnoreType = false;
      if (form === 'yang') {
        st.say('【浮萍·阳】使用法术牌后：摸 2 张，弃 1 张非状态牌');
        st.draw(p, 2);
        const pool = ps.hand.filter((c) => st.category(c) !== 'status');
        if (pool.length > 0) {
          const picked = await io.askPick(p, {
            title: '【浮萍·阳】弃置一张非状态牌',
            cards: pool,
            labels: pool.map((c) => st.name(c)),
            min: 1,
            max: 1,
            optional: false,
          });
          const d = picked[0] ?? pool[0];
          if (d != null) discardFromHand(st, p, d, '浮萍');
        } else {
          st.say('【浮萍·阳】没有非状态牌可弃');
        }
        sk.fuping = 'yin';
        st.say('【浮萍】转为「阴」形态（下次由状态牌触发）');
      } else {
        st.say('【浮萍·阴】使用状态牌后：弃 1 张牌并 +1 灵能');
        if (ps.hand.length > 0) {
          const hand = [...ps.hand];
          const picked = await io.askPick(p, {
            title: '【浮萍·阴】弃置一张牌',
            cards: hand,
            labels: hand.map((c) => st.name(c)),
            min: 1,
            max: 1,
            optional: false,
          });
          const d = picked[0] ?? hand[0];
          if (d != null) discardFromHand(st, p, d, '浮萍');
        }
        st.gainEnergy(p, 1);
        // 托举：阴形态弃了牌却没摸牌 → 下次浮萍无视类型
        if (hasHeroSkill(st, p, '托举')) {
          sk.fupingNoDraw = true;
          sk.tuojuIgnoreType = true;
          st.say('【托举】本回合弃过牌但没有因此摸牌 → 下次浮萍无视类型限制');
        }
        sk.fuping = 'yang';
        st.say('【浮萍】转为「阳」形态（下次由法术牌触发）');
      }
    }
  }

  // ---- 柳如是·才绝：打出最后一张手牌立刻抽 1
  if (hasHeroSkill(st, p, '才绝') && ps.hand.length === 0) {
    st.draw(p, 1);
    st.say('【才绝】打出了最后一张手牌 → 抽 1 张');
  }

  // ---- 项羽·战绝的增益（本回合有效）
  if (sk.zhanjueTurn === st.turn && sk.zhanjueCats.includes(cat)) {
    if (cat === 'status') {
      // "当你使用状态牌时，你使其持续回合-1并摸2张牌"
      const f = ps.field.find((c) => c === card) ?? ps.field[ps.field.length - 1];
      if (f != null) {
        st.cards[f].dur -= 1;
        st.say(`【战绝】【${st.name(f)}】持续回合 -1 → ${st.cards[f].dur}`);
        if (st.cards[f].dur <= 0) {
          st.say(`【战绝】【${st.name(f)}】持续回合归零，送入墓地`);
          st.toGrave(f);
        }
      }
      st.draw(p, 2);
      st.say('【战绝】使用状态牌 → 摸 2 张');
    } else if (cat === 'equip') {
      // "当你使用装备牌时，你可以弃置对手的一张牌并获得战技：武器攻击力翻倍"
      const opp = other(p);
      const field = [...st.p[opp].field];
      const hand = [...st.p[opp].hand];
      if (field.length + hand.length > 0) {
        const pool = [...field, ...hand];
        const picked = await io.askPick(p, {
          title: '【战绝】弃置对手的一张牌（对手手牌保密）',
          cards: pool,
          labels: pool.map((c) => (field.includes(c) ? `场上·${st.name(c)}` : HIDDEN_HAND_LABEL)),
          min: 1,
          max: 1,
          optional: false,
        });
        const d = picked[0] ?? pool[0];
        if (d != null) {
          st.say(
            st.cards[d].zone === 'hand'
              ? '【战绝】弃置对方一张手牌'
              : `【战绝】弃置对方【${st.name(d)}】`,
          );
          st.toGrave(d);
        }
      }
      ps.warTechDouble = true;
      st.say('【战绝】获得战技：下次攻击武器攻击力翻倍');
    }
  }

  // ---- 李世民·控局（第 2 条）：手牌 < 上限时使用手牌，可令上限 -1 并摸 1
  if (hasHeroSkill(st, p, '控局') && ps.hand.length < ps.handLimit) {
    const yes = await io.askChoice(p, {
      title: `【控局】手牌 ${ps.hand.length} < 上限 ${ps.handLimit}：是否令上限 -1 并摸 1 张？`,
      options: ['上限 -1，摸 1 张', '不用'],
    });
    if (yes === 0) {
      ps.handLimit -= 1;
      sk.kongjuDown += 1;
      st.draw(p, 1);
      st.say(`【控局】手牌上限 → ${ps.handLimit}，抽 1 张`);
    }
  }
  // ---- 李世民·控局（第 3 条）：手牌 > 上限时可弃 1 张重置上限并跳过本回合弃牌
  if (hasHeroSkill(st, p, '控局') && ps.hand.length > ps.handLimit && ps.hand.length > 0) {
    const yes = await io.askChoice(p, {
      title: `【控局】手牌 ${ps.hand.length} > 上限 ${ps.handLimit}：是否弃 1 张重置上限并跳过本回合弃牌？`,
      options: ['弃 1 张，重置上限', '不用'],
    });
    if (yes === 0) {
      const hand = [...ps.hand];
      const picked = await io.askPick(p, {
        title: '【控局】弃置哪一张？',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const d = picked[0] ?? hand[0];
      if (d != null) discardFromHand(st, p, d, '控局');
      ps.handLimit = 6;
      sk.kongjuDown = 0;
      sk.kongjuSkipTurn = st.turn;
      st.say('【控局】手牌上限重置为 6，本回合跳过弃牌阶段');
    }
  }

  // ---- 谢道韫·妙弦（装备 / 状态两分支）：使用手牌后若只剩 1 张
  //      法术分支不在"自己出牌后"触发 —— 它是连锁响应，见 miaoxianFeng()
  if (hasHeroSkill(st, p, '妙弦') && ps.hand.length === 1) {
    await miaoxian(eng, p);
  }

  // ---- 薛涛·红笺：手牌数 < 笺数时抽 1
  if (hasHeroSkill(st, p, '红笺') && ps.hand.length < sk.jian.length) {
    st.draw(p, 1);
    st.say(`【红笺】手牌 ${ps.hand.length} < 笺 ${sk.jian.length} → 抽 1 张`);
  }

  // ---- 红拂女·巧慧：三类全 3 阶时抽 3
  checkTrio(st, p);
}

/**
 * 谢道韫·妙弦（**装备 / 状态**两分支）。
 *
 * 法术分支不在这里：它要指定"连锁中的一张法术牌"作为【神风】的目标，
 * 所以触发点是"任意玩家打出法术牌后"，见 `miaoxianFeng()`。
 * 三个分支**一回合各一次**（用户 Q9）。
 */
async function miaoxian(eng: Engine, p: PlayerId): Promise<void> {
  const st = eng.st;
  const io = eng.io;
  const ps = st.p[p];
  const only = ps.hand[0];
  if (only == null) return;
  const cat = st.category(only);
  if (cat === 'spell') return; // 法术分支走连锁响应
  const key = `妙弦·${cat}`;
  if (usedThisTurn(st, p, key)) return;

  const label =
    cat === 'equip'
      ? '装备：弃置它，摸 1 张并恢复 6 点生命'
      : '状态：弃置 1 张牌，把墓地 1 张牌加入手牌';
  const yes = await io.askChoice(p, {
    title: `【妙弦】只剩【${st.name(only)}】：是否发动？`,
    options: [label, '不发动'],
  });
  if (yes !== 0) return;
  markUsed(st, p, key);

  if (cat === 'equip') {
    st.toGrave(only);
    st.draw(p, 1);
    healPlayer(st, p, 6);
    st.say(`【妙弦】弃置【${st.name(only)}】→ 抽 1 张并恢复 6 点生命`);
  } else {
    if (ps.grave.length === 0) {
      st.say('【妙弦】墓地没有牌');
      return;
    }
    const hand = [...ps.hand];
    const dp = await io.askPick(p, {
      title: '【妙弦】弃置一张牌',
      cards: hand,
      labels: hand.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const d = dp[0] ?? hand[0];
    if (d != null) discardFromHand(st, p, d, '妙弦');
    const grave = [...ps.grave];
    const gp = await io.askPick(p, {
      title: '【妙弦】把墓地哪张牌加入手牌？',
      cards: grave,
      labels: grave.map((c) => st.name(c)),
      min: 1,
      max: 1,
      optional: false,
    });
    const g = gp[0] ?? grave[0];
    if (g != null) {
      st.place(g, 'hand', p);
      st.say(`【妙弦】弃 1 张，把墓地【${st.name(g)}】加入手牌`);
    }
  }
}

/** 红拂女·巧慧：三类全部 ≥3 阶时抽 3（一局一次） */
function checkTrio(st: GameState, p: PlayerId): void {
  if (!hasHeroSkill(st, p, '巧慧')) return;
  const sk = heroSk(st, p);
  if (sk.trioReward) return;
  const t = st.p[p].tiers;
  if (t.spell < 3 || t.equip < 3 || t.status < 3) return;
  sk.trioReward = true;
  st.draw(p, 3);
  st.say('【巧慧】三类等阶全部达到 3 阶 → 抽 3 张');
}

/** 巧慧：首次升阶时额外升一次（由 beginTurn 的升阶分支调用） */
export function heroExtraUpgrade(st: GameState, p: PlayerId): boolean {
  if (!hasHeroSkill(st, p, '巧慧')) return false;
  const sk = heroSk(st, p);
  if (sk.firstUpgrade) return false;
  sk.firstUpgrade = true;
  return true;
}

// ---------------------------------------------------------------- 回合结束

export async function heroEndTurn(eng: Engine, p: PlayerId): Promise<void> {
  const st = eng.st;
  const io = eng.io;
  const ps = st.p[p];
  const sk = heroSk(st, p);

  /*
   * 谢道韫·采音②（用户 2026-10-21 更正）：
   *   先把牌堆底的 3 张**取出来** → 把所有手牌放进牌堆底 → 再把那 3 张放回手牌。
   * 所以无论触发前手牌几张，触发后手牌**必定是牌堆底的那 3 张**。
   * 手牌 0 张也能发动（等于花 5 点生命换 3 张牌）。
   */
  if (hasHeroSkill(st, p, '采音') && ps.deck.length > 0) {
    const n = Math.min(3, ps.deck.length);
    // 必须在动任何牌之前抓快照：手牌一旦进牌堆底，牌堆底就换了人
    const bottom = ps.deck.slice(ps.deck.length - n);
    const yes = await io.askChoice(p, {
      title: `【采音】结束阶段：是否把全部 ${ps.hand.length} 张手牌放进牌堆底，再把牌堆底的 ${n} 张取回手牌？`,
      options: ['发动', '不发动'],
      hints: [
        `牌堆底：${bottom.map((c) => st.name(c)).join('、')}`,
        `手牌会变成这 ${n} 张，并恢复 1 点灵能`,
      ],
    });
    if (yes === 0) {
      const cnt = ps.hand.length;
      for (const c of [...ps.hand]) st.place(c, 'deck', p);
      for (const c of bottom) st.place(c, 'hand', p);
      st.restoreEnergy(p, 1);
      sk.used['采音·累计'] = (sk.used['采音·累计'] ?? 0) + cnt;
      st.say(`【采音】${cnt} 张手牌放进牌堆底，取回牌堆底 ${n} 张，恢复 1 点灵能`);
    }
  }
  // 采音："若以此法置入牌堆底的牌数小于 2，你失去 5 生命"
  if (hasHeroSkill(st, p, '采音') && sk.used['采音·张数'] === st.turn) {
    const total = sk.used['采音·累计'] ?? 0;
    if (total < 2) {
      ps.hp -= 5;
      st.say(`【采音】以此法置入牌堆底只有 ${total} 张（<2）→ 失去 5 点生命 → ${ps.hp} HP`);
      if (ps.hp <= 0) st.gameOver = other(p);
    }
    sk.used['采音·张数'] = -1;
    sk.used['采音·累计'] = 0;
  }

  // 柳如是·托举：回合结束摸「本回合弃置的装备数」张
  if (hasHeroSkill(st, p, '托举') && sk.equipDiscarded > 0) {
    st.draw(p, sk.equipDiscarded);
    st.say(`【托举】本回合弃置 ${sk.equipDiscarded} 件装备 → 摸 ${sk.equipDiscarded} 张`);
  }

  // 晏婴·怀柔：加成到自己回合结束为止
  if (sk.huairouN > 0 && sk.huairouUntilTurn <= st.turn) {
    st.say(`【怀柔】本轮共交出 ${sk.huairouN} 张，加成到期`);
    sk.huairouN = 0;
    sk.huairouUntilTurn = -1;
  }

  // 萧何·攀龙：+50% 只活本回合
  sk.dmgUpTurn = -1;
  // 项羽·战绝：增益只活本回合
  sk.zhanjueCats = [];
  sk.zhanjueTurn = -1;
  // 薛涛·女书 / 罪资免阶：本回合
  sk.ignoreTierTurn = -1;

  // 李世民·控局：手牌上限重置回 6（"重置"在弃牌阶段之后自然完成）
  if (sk.kongjuDown > 0) {
    ps.handLimit += sk.kongjuDown;
    sk.kongjuDown = 0;
  }

  // 红拂女·巧慧：三类全 3 阶的奖励在回合结束也查一次
  checkTrio(st, p);
}

/** 回合结束时"跳过弃牌阶段"的判定（控局第 3 条） */
export function heroSkipDiscard(st: GameState, p: PlayerId): boolean {
  return heroSk(st, p).kongjuSkipTurn === st.turn;
}

// ---------------------------------------------------------------- 受到伤害

/** 受到伤害之后（英雄管线 ⑧ 之后） */
export async function heroDamaged(
  eng: Engine,
  victim: PlayerId,
  amount: number,
  kind: string,
  attacker: PlayerId | null,
): Promise<void> {
  const st = eng.st;
  const io = eng.io;
  const ps = st.p[victim];
  const sk = heroSk(st, victim);

  // 晏婴·怀柔：受到 ≥8 的伤害时可以交一张手牌
  if (hasHeroSkill(st, victim, '怀柔') && amount >= 8 && ps.hand.length > 0) {
    const yes = await io.askChoice(victim, {
      title: `【怀柔】受到 ${amount} 点伤害（≥8）：是否交一张手牌给对方？（摸牌 +1、灵能 +1）`,
      options: ['交出 1 张', '不交'],
    });
    if (yes === 0) {
      const hand = [...ps.hand];
      const picked = await io.askPick(victim, {
        title: '【怀柔】交出哪一张手牌？',
        cards: hand,
        labels: hand.map((c) => st.name(c)),
        min: 1,
        max: 1,
        optional: false,
      });
      const c = picked[0] ?? hand[0];
      if (c != null) {
        sk.huairouN += 1;
        sk.huairouUntilTurn = Math.max(sk.huairouUntilTurn, st.turn + 1);
        st.place(c, 'hand', other(victim));
        st.say(`【怀柔】交给对方【${st.name(c)}】（本轮第 ${sk.huairouN} 张）`);
      }
    }
  }

  // 薛涛·十离：受到卡牌伤害时，牌顶 1 张进墓地，按类型获得效果
  if (hasHeroSkill(st, victim, '十离') && kind !== 'status' && ps.deck.length > 0) {
    const yes = await io.askChoice(victim, {
      title: '【十离】受到卡牌伤害：是否将牌顶一张牌送去墓地，按其类型获得效果？',
      options: ['送去墓地', '不用'],
    });
    if (yes === 0) {
      const top = ps.deck[0];
      const cat = st.category(top);
      const name = st.name(top);
      st.toGrave(top);
      st.say(`【十离】牌顶【${name}】送去墓地（${CAT_CN[cat]}）`);
      if (cat === 'spell') {
        if (sk.jian.length < 3) {
          st.place(top, JIAN_ZONE, victim);
          sk.jian.push(top);
          st.say(`【十离】加入笺（笺 ${sk.jian.length}/3）`);
        } else {
          const idx = await io.askChoice(victim, {
            title: '【十离】笺已满 3 张：是否改为发动一次女书？',
            options: ['发动女书', '不发动'],
          });
          if (idx === 0) await useHeroSkill(eng, victim, '女书');
        }
      } else if (cat === 'equip') {
        st.draw(victim, 2);
        st.say('【十离】装备 → 摸 2 张');
      } else {
        const opp = other(victim);
        const pool = [...st.p[opp].field, ...st.p[opp].hand];
        if (pool.length > 0) {
          const picked = await io.askPick(victim, {
            title: '【十离】弃置对方一张牌',
            cards: pool,
            labels: pool.map((c) =>
              st.p[opp].field.includes(c) ? `场上·${st.name(c)}` : HIDDEN_HAND_LABEL,
            ),
            min: 1,
            max: 1,
            optional: false,
          });
          const d = picked[0] ?? pool[0];
          if (d != null) {
            st.say(
              st.cards[d].zone === 'hand'
                ? '【十离】弃置对方一张手牌'
                : `【十离】弃置对方【${st.name(d)}】`,
            );
            st.toGrave(d);
          }
        }
        st.p[opp].energy = Math.max(0, st.p[opp].energy - 1);
        st.say('【十离】对方扣除 1 点灵能');
      }
    }
  }

  // 萧何·文心：累计到 18 触发
  heroWenxinTrigger(st, victim);
  if (attacker != null) heroWenxinTrigger(st, attacker);
}

// ---------------------------------------------------------------- 对方获得你的牌

/**
 * 晏婴·罪资：对方获得你的牌后，按那张牌的等阶结算。
 *
 * 由 `state.place()` 在"进手牌且换了主人"时回调（同步）——
 * 三种效果都不搬牌，所以可以在 place 的同步路径里跑完，不会递归。
 */
export function heroGainedCard(st: GameState, owner: PlayerId, card: CardId): void {
  if (!hasHeroSkill(st, owner, '罪资')) return;
  const tier = st.effectiveTier(card);
  const name = st.name(card);
  if (tier <= 1) {
    healPlayer(st, owner, 6);
    st.say(`【罪资】对方获得你的 1 阶【${name}】→ 你恢复 6 点生命`);
  } else if (tier === 2) {
    st.grantVuln(other(owner), 5, '罪资');
    st.say(`【罪资】对方获得你的 2 阶【${name}】→ 对方下次受到伤害 +5`);
  } else {
    heroSk(st, owner).ignoreTierTurn = st.turn;
    st.say(`【罪资】对方获得你的 3 阶【${name}】→ 本回合无视阶数限制（每类型限一张）`);
  }
}

// ---------------------------------------------------------------- 连锁（绵绵）

/**
 * 李世民·绵绵：自己回合外，连锁 1 时回 1 灵能，连锁 2 时抽 1 张。
 *
 * 由 `resolveChain` 在**每一项结算之前**调用（`depth` = 该项的连锁数）。
 */
export function heroChainResolve(st: GameState, p: PlayerId, depth: number): void {
  if (!hasHeroSkill(st, p, '绵绵')) return;
  if (st.active === p) return; // 只看自己回合外
  if (depth === 1) {
    st.restoreEnergy(p, 1);
    st.say('【绵绵】回合外连锁 1 → 恢复 1 点灵能');
  } else if (depth === 2) {
    st.draw(p, 1);
    st.say('【绵绵】回合外连锁 2 → 抽 1 张');
  }
}
