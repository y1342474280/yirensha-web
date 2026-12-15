/**
 * 对局视图模型：把「掩码状态 + 界面瞬时标志」压成一份只读、可 JSON 化的结构。
 *
 * 这一层不碰 DOM，也不发意图 —— 视图函数只认这份 VM，交互仍由 app.ts 编排。
 */

import { Engine, attackBlockedReason, attackLimit, canAttackOutOfTurn, canEndTurn, canPlay, canUseActive, costOf } from '../../core/rules';
import { heroAttackFree } from '../../core/heroMods';
import { cnLog } from './format';
import { GameState } from '../../core/state';
import { KEYWORDS, isLegendary } from '../../core/deck';
import { heroDef, isHero } from '../../core/heroes';
import { heroActives } from '../../core/heroSkills';
import { heroAtkBonus } from '../../core/heroMods';
import { ACTIVES, IMPLEMENTED } from '../../core/effects';
import { timingOf } from '../../core/timing';
import { CardId, PlayerId, Tiers, other } from '../../core/types';
import { NullIO, ResonCtx, ResponseCtx } from '../../core/io';
import { HERO_ART } from '../heroArt.gen';
import { cardImgHtml } from '../cardArt';
import { subClass } from './format';

export interface CardVM {
  id: CardId;
  name: string;
  category: string;
  sub: string;
  subClass: string;
  art: string;
  cost: number;
  enabled: boolean;
  costLabel: string;
  responsive: boolean;
  timing: boolean;
  todo: boolean;
  tip: string;
  draggable: boolean;
  legendary: boolean;
}

export interface FieldCellVM {
  id: CardId;
  name: string;
  category: string;
  sub: string;
  subClass: string;
  art: string;
  seal: string;
  stat: string;
  dur: number;
  activeLabel: string;
  activeReady: boolean;
  activeUsed: boolean;
  activeTip: string;
  juezhiReady: boolean;
  tip: string;
}

export interface SkillVM {
  name: string;
  ready: boolean;
  tip: string;
  own: boolean;
}

export interface SeatVM {
  p: PlayerId;
  side: string;
  name: string;
  hero: string;
  heroTitle: string;
  avatar: string;
  avatarText: string;
  portrait: string;
  active: boolean;
  hp: number;
  maxHp: number;
  hpPct: number;
  low: boolean;
  armor: number;
  energy: number;
  energyMax: number;
  overEnergy: number;
  atk: number;
  atkTip: string;
  tiers: Tiers;
  status: { label: string; tip: string; bad: boolean }[];
  skills: SkillVM[];
  handCount: number;
  deckCount: number;
  /** 展示用装备格：固定 5 格（武 1 + 宝 4），实际可放 1+宝具槽，超出则扩展 */
  equipSlots: number;
  /** 展示用状态格：固定 5 格；规则无上限，超出则扩展 */
  statusSlots: number;
  riverCount: number;
  riverHot: boolean;
  riverBadge: string;
  isMe: boolean;
}

export interface LogRow {
  text: string;
  cls: string;
}

export interface DockVM {
  response: {
    title: string;
    sub: string;
    options: { card: CardId; name: string; hint: string; field: boolean }[];
    pass: string;
  } | null;
  resonance: { title: string; sub: string; prompt: string; kind: 'resonance' | 'ember' } | null;
  juezhi: boolean;
  thinking: { title: string; sub: string } | null;
  handOpen: boolean;
  hand: CardVM[];
  hint: string;
  canAttack: boolean;
  atk: number;
  atkTip: string;
  canEnd: boolean;
  handCount: number;
}

export interface DuelVM {
  me: PlayerId;
  opp: PlayerId;
  turn: number;
  priority: string;
  phase: string;
  active: PlayerId;
  solo: boolean;
  gameOver: PlayerId | null;
  timingMode: 'auto' | 'manual' | 'off';
  logOpen: boolean;
  canAct: boolean;
  oppSeat: SeatVM;
  mySeat: SeatVM;
  field: {
    seat: PlayerId;
    equip: FieldCellVM[];
    status: FieldCellVM[];
  }[];
  oppHandBacks: number;
  log: LogRow[];
  logTotal: number;
  chain: { name: string; speed: number; caster: string; negated: boolean }[];
  deck: { p: PlayerId; label: string; count: number; mine: boolean }[];
  dock: DockVM;
  status: { grave: number; banished: number; graveHot: boolean; oppGrave: number; oppBanished: number };
  /** 终局小结（非终局为 null）：回合、净伤害、剩余生命、本局打出卡数 */
  summary: { turns: number; damage: number; hp: number; maxHp: number; used: number } | null;
}

export interface DuelSource {
  st: GameState;
  me: PlayerId;
  solo: boolean;
  pending: { p: PlayerId; ctx: ResponseCtx } | null;
  resonPending: { ctx: ResonCtx } | null;
  thinking: PlayerId | null;
  aiPlanning: boolean;
  busy: boolean;
  handOpen: boolean;
  logOpen: boolean;
  juezhiConfirm: CardId | null;
}

const PHASE_LABEL: Record<string, string> = {
  draw: '抽牌阶段',
  play: '出牌阶段',
  end: '结束阶段',
};

function heroAvatar(hero: string): { src: string; text: string; portrait: string } {
  const art = HERO_ART[hero];
  return { src: art?.avatar ?? '', text: hero ? hero.slice(0, 1) : '？', portrait: art?.portrait ?? '' };
}

function statusItems(st: GameState, p: PlayerId): SeatVM['status'] {
  const ps = st.p[p];
  const items: SeatVM['status'] = [];
  if (ps.armor > 0) items.push({ label: `护甲 ${ps.armor}`, tip: '受到伤害先扣护甲', bad: false });
  if (ps.spellPower > 0) items.push({ label: `法强 +${ps.spellPower}`, tip: '法术与装备伤害 +X', bad: false });
  if (ps.cardDmgBonus > 0) items.push({ label: `聚能 +${ps.cardDmgBonus}`, tip: '下一张牌伤害 +X', bad: false });
  if (ps.vuln > 0) items.push({ label: `易伤 ${ps.vuln}`, tip: '下一次受伤 +X', bad: true });
  if (ps.dmgReduction) items.push({ label: '减伤 50%', tip: '受到的伤害减半', bad: false });
  if (ps.immuneSpell) items.push({ label: '免法术', tip: '免疫法术伤害', bad: false });
  if (ps.noHeal) items.push({ label: '禁疗', tip: '无法回复生命', bad: true });
  if (ps.swiftCharge) items.push({ label: '迅捷', tip: '下一次攻击不消耗灵能', bad: false });
  if (ps.immuneTurn === st.turn) items.push({ label: '免伤', tip: '本回合免疫伤害', bad: false });
  if (ps.freeCastTurn === st.turn) items.push({ label: '免费出牌', tip: '本回合用牌不耗灵能', bad: false });
  if (ps.dmgBoostTurn === st.turn) items.push({ label: '受伤 +50%', tip: '本回合下一次受伤 +50%', bad: true });
  if (ps.ignoreBans) items.push({ label: '无视禁制', tip: '本局无视全部禁制', bad: false });
  if (ps.forbidPayback) items.push({ label: '禁制回伤', tip: '使用禁制牌后对对方造成 3 点伤害', bad: false });
  if (ps.nextTurnEnergyGain > 0) items.push({ label: `下回合 +${ps.nextTurnEnergyGain} 灵能`, tip: '回合开始额外回能', bad: false });
  return items;
}

function totalAtk(st: GameState, p: PlayerId): number {
  const w = st.weaponOf(p);
  const wAtk = w != null ? st.cards[w].atk : 0;
  return st.p[p].baseAtk + heroAtkBonus(st, p) + wAtk;
}

function atkTip(st: GameState, p: PlayerId): string {
  const ps = st.p[p];
  const w = st.weaponOf(p);
  const h = heroAtkBonus(st, p);
  const parts = [`基础 ${ps.baseAtk}`];
  if (h > 0) parts.push(`浴血 +${h}`);
  if (w != null) parts.push(`${st.name(w)} +${st.cards[w].atk}`);
  return `总攻击力 ${parts.join(' + ')} = ${totalAtk(st, p)}`;
}

function heroSkills(st: GameState, p: PlayerId, me: PlayerId, locked: boolean): SkillVM[] {
  const hero = st.p[p].hero;
  if (!isHero(hero)) return [];
  const acts = new Map(heroActives(st, p).map((a) => [a.name, a]));
  const own = p === me;
  return heroDef(hero).skills.map((s) => {
    const a = acts.get(s.name);
    if (!a) return { name: s.name, ready: false, tip: `${s.name}\n${s.desc}`, own };
    const ready = a.ok && own && !locked;
    const why = !own ? '对手技能，仅展示' : !a.ok ? a.why : locked ? '正在结算 / 等待响应' : '现在可以发动';
    return { name: a.name, ready, tip: `${a.name}\n${a.desc}\n\n${why}`, own };
  });
}

function handCard(st: GameState, p: PlayerId, c: CardId, src: DuelSource): CardVM {
  const d = st.def(c);
  const cost = costOf(st, p, c);
  const pending = src.pending;
  let enabled = false;
  let tip = d.text;
  let responsive = false;
  let timing = false;
  let todo = false;
  if (pending) {
    const opt = pending.ctx.options.find((o) => o.card === c);
    enabled = !!opt;
    responsive = !!opt;
    tip = opt ? `${opt.hint}\n\n${d.text}` : `此刻不能连锁这张牌\n\n${d.text}`;
  } else {
    const chk = canPlay(st, p, c);
    enabled = chk.ok && st.phase === 'play' && st.gameOver == null && !src.busy && st.active === src.me;
    tip = chk.ok ? d.text : chk.why;
    timing = !timingOf(d.name).proactive;
    todo = !IMPLEMENTED.has(d.name);
  }
  return {
    id: c,
    name: d.name,
    category: st.category(c),
    sub: d.sub,
    subClass: subClass(d.sub),
    art: cardImgHtml(d.name, 'cimg', true),
    cost: cost.cost,
    costLabel: cost.cost === 0 ? '免费' : `${cost.cost} 灵能`,
    enabled,
    responsive,
    timing,
    todo,
    tip,
    draggable: enabled && !pending,
    legendary: isLegendary(d.name),
  };
}

function fieldCells(st: GameState, p: PlayerId, mine: boolean, src: DuelSource): FieldCellVM[] {
  return st.p[p].field.map((c) => {
    const cat = st.category(c);
    const sub = st.sub(c);
    const isStatus = cat === 'status';
    const dur = isStatus ? st.cards[c].dur : Math.max(0, st.cards[c].dur);
    const atkVal = st.cards[c].atk;
    // 卡名已经写明是哪张牌，数值条只留玩家真正要读的数字（宽度有限，长文案会被截断）
    const statStr = isStatus
      ? `${dur} 回合`
      : atkVal
        ? `${atkVal} 攻 · ${dur} 耐`
        : `${dur} 耐`;
    const active = ACTIVES[st.name(c)];
    const fused = (st.cards[c].fused ?? []).map((n) => ACTIVES[n]).find((d) => d != null);
    const def = active ?? fused;
    let activeLabel = '';
    let activeReady = false;
    let activeUsed = false;
    let activeTip = '';
    let juezhiReady = false;
    if (mine && def) {
      const chk = canUseActive(st, p, c, null);
      activeUsed =
        !def.repeatable &&
        (st.cards[c].activeTurn === st.turn || Object.values(st.cards[c].fusedActTurn ?? {}).includes(st.turn));
      activeReady = chk.ok && !src.busy && !src.pending && !src.resonPending;
      activeTip = activeReady ? `${def.label}（${def.repeatable ? '可反复发动' : '一回合一次'}）\n\n${st.def(c).text}` : chk.why;
      activeLabel = activeUsed ? '已用' : def.label;
      juezhiReady = st.name(c) === '爵制' && activeReady;
    }
    return {
      id: c,
      name: st.name(c),
      category: cat,
      sub,
      subClass: subClass(sub),
      art: cardImgHtml(st.name(c), 'cimg', true),
      seal: cat === 'equip' ? (sub === '武器' ? '武' : '宝') : isStatus ? '态' : '法',
      stat: statStr,
      dur,
      activeLabel,
      activeReady,
      activeUsed,
      activeTip,
      juezhiReady,
      tip: st.def(c).text,
    };
  });
}

/** 战报行分类；保留旧版配色语义。所有引擎文案先过 cnLog。 */
export function logRow(raw: string, isLast: boolean): LogRow {
  const text = cnLog(raw).replace(/^\n+/, '');
  if (text.startsWith('───') || text.startsWith('===')) return { text, cls: 'head' };
  let cls = '';
  if (text.includes('伤害')) cls = 'dmg';
  else if (/恢复|治疗|回血/.test(text)) cls = 'heal';
  else if (/对局开始|游戏结束|终局|初始等阶/.test(text)) cls = 'notice';
  else if (/打出|发动|使用/.test(text)) cls = 'play';
  else if (/抽到|抽 \d|摸牌|摸 \d/.test(text)) cls = 'draw';
  else if (/弃置|破坏|除外|放入墓地|进墓地/.test(text)) cls = 'mute';
  else if (/灵能/.test(text)) cls = 'energy';
  else if (/升阶/.test(text)) cls = 'tier';
  if (isLast) cls += ' last';
  return { text, cls };
}

export const KEYWORD_LIST = KEYWORDS;

export function buildDuelVM(src: DuelSource): DuelVM {
  const st = src.st;
  const me = src.me;
  const opp = other(me);
  const locked = src.pending != null || src.busy || src.resonPending != null;
  // 只读引擎：仅用于「牌河/墓地此刻什么亮着」这类展示判断
  const eng = Engine.fromState(st, new NullIO());

  const seat = (p: PlayerId): SeatVM => {
    const ps = st.p[p];
    const hero = ps.hero;
    const av = heroAvatar(hero);
    const active = st.active === p && st.phase === 'play';
    const mine = p === me;
    const readyR = mine && st.resonReady.some((c) => ps.river.includes(c));
    const freeR = mine && eng.freeResonance(p).length > 0;
    const hot = readyR || freeR;
    const equipCount = ps.field.filter((c) => st.category(c) === 'equip').length;
    const statusCount = ps.field.filter((c) => st.category(c) === 'status').length;
    return {
      p,
      side: mine ? '我方' : '对手',
      name: `${mine ? '我方' : '对手'} · ${p === 0 ? '先手' : '后手'}`,
      hero: isHero(hero) ? hero : '未结缘',
      heroTitle: isHero(hero) ? heroDef(hero).title : '尚未绑定英雄',
      avatar: av.src,
      avatarText: av.text,
      portrait: av.portrait,
      active,
      hp: ps.hp,
      maxHp: ps.maxHp,
      hpPct: Math.max(0, Math.min(100, (ps.hp / Math.max(1, ps.maxHp)) * 100)),
      low: ps.hp <= ps.maxHp * 0.3,
      armor: ps.armor,
      energy: ps.energy,
      energyMax: ps.energyMax,
      overEnergy: Math.max(0, ps.energy - ps.energyMax),
      atk: totalAtk(st, p),
      atkTip: atkTip(st, p),
      tiers: ps.tiers,
      status: statusItems(st, p),
      skills: heroSkills(st, p, me, locked),
      handCount: ps.hand.length,
      deckCount: ps.deck.length,
      equipSlots: Math.max(5, equipCount),
      statusSlots: Math.max(5, statusCount),
      riverCount: ps.river.length,
      riverHot: hot,
      riverBadge: readyR ? '待裁决' : freeR ? '可发动' : '',
      isMe: mine,
    };
  };

  const my = seat(me);
  const op = seat(opp);
  const hand = st.p[me].hand.map((c) => handCard(st, me, c, src));
  const oppCells = fieldCells(st, opp, false, src);
  const myCells = fieldCells(st, me, true, src);

  const resp = src.pending ? src.pending.ctx : null;
  const win = resp?.window;
  const lastChain = st.chain[st.chain.length - 1];
  const casterName = (p: PlayerId): string => (p === 0 ? '先手' : '后手');
  const response = resp
    ? {
        title: win ? `时点 · ${win.label}` : '连锁响应',
        sub: win
          ? '可以发动速攻 / 反制，或场上装备的触发式响应'
          : `${lastChain ? `${casterName(lastChain.caster)}的【${lastChain.name}】` : '上一张牌'}等待结算`,
        options: resp.options.map((o) => ({ card: o.card, name: o.name, hint: o.hint, field: o.source === 'field' })),
        pass: win ? '放弃发动' : '放弃响应',
      }
    : null;

  const reson = src.resonPending
    ? {
        title: `${src.resonPending.ctx.kind === 'ember' ? '墓地余烬' : '牌河共鸣'} · ${src.resonPending.ctx.name}`,
        sub: src.resonPending.ctx.trigger,
        prompt: src.resonPending.ctx.prompt,
        kind: (src.resonPending.ctx.kind ?? 'resonance') as 'resonance' | 'ember',
      }
    : null;

  const thinking = src.solo && src.aiPlanning
    ? { title: '玄机 AI 正在思考', sub: '正在分析局面，稍候就好' }
    : src.thinking != null && src.thinking !== me
      ? { title: src.solo ? '玄机 AI 正在思考' : '对方思考中', sub: '正在决定是否响应，稍候就好' }
      : null;

  const canAttack = (() => {
    if (src.pending || src.busy) return false;
    const p = me;
    // 硬性阻断（阶段 / 跳过出牌阶段 / 槐阴鬼）与 attack() 共用 core 的一份口径
    if (attackBlockedReason(st, p) != null) return false;
    if (st.active !== p && !canAttackOutOfTurn(st, p)) return false;
    // 攻击次数口径只有 core 一份：细风扶柳剑（融合也算）、狂暴、attackLimitBonus 都在里面
    if (st.p[p].attacksUsed >= attackLimit(st, p)) return false;
    if (st.p[p].swiftCharge || heroAttackFree(st, p)) return true;
    // 迅捷武器（含月下美人月相、干将/莫邪装备回合）由 core 的 weaponHasKw 判定
    const w = st.weaponOf(p);
    return (w != null && eng.weaponHasKw(st, w, '迅捷')) || st.p[p].energy >= 1;
  })();

  const canAct =
    st.phase === 'play' && st.gameOver == null && !src.busy && !src.pending && !src.resonPending && st.active === me;

  return {
    me,
    opp,
    turn: st.turn,
    priority: st.priority === me ? '我方优先' : '对方优先',
    phase: PHASE_LABEL[st.phase] ?? st.phase,
    active: st.active,
    solo: src.solo,
    gameOver: st.gameOver,
    timingMode: st.timingMode,
    logOpen: src.logOpen,
    canAct,
    oppSeat: op,
    mySeat: my,
    field: [
      { seat: opp, equip: oppCells.filter((c) => c.category === 'equip'), status: oppCells.filter((c) => c.category !== 'equip') },
      { seat: me, equip: myCells.filter((c) => c.category === 'equip'), status: myCells.filter((c) => c.category !== 'equip') },
    ],
    oppHandBacks: Math.min(5, st.p[opp].hand.length),
    log: st.log.map((l, i) => logRow(l, i === st.log.length - 1)),
    logTotal: st.log.length,
    chain: [...st.chain].reverse().map((l) => ({
      name: l.name,
      speed: l.speed,
      caster: casterName(l.caster),
      negated: l.negated,
    })),
    deck: [
      { p: opp, label: '对方', count: st.p[opp].deck.length, mine: false },
      { p: me, label: '我方', count: st.p[me].deck.length, mine: true },
    ],
    dock: {
      response,
      resonance: reson,
      juezhi: src.juezhiConfirm != null && !src.pending && !src.resonPending,
      thinking,
      handOpen: src.handOpen || !!src.pending || !!src.resonPending,
      hand,
      hint: src.pending ? '点高亮的牌响应' : '拖过半张牌打出 · 点卡看全文',
      canAttack,
      atk: totalAtk(st, me),
      atkTip: atkTip(st, me),
      canEnd:
        canEndTurn(st, me) &&
        !src.pending &&
        !src.resonPending &&
        !src.busy,
      handCount: hand.length,
    },
    status: {
      grave: st.p[me].grave.length,
      banished: st.p[me].banished.length,
      graveHot: st.emberReady.some((c) => st.p[me].grave.includes(c)) || eng.freeEmber(me).length > 0,
      oppGrave: st.p[opp].grave.length,
      oppBanished: st.p[opp].banished.length,
    },
    summary:
      st.gameOver == null
        ? null
        : {
            turns: st.turn,
            // 净伤害 = 对方生命的损失；治疗会把数字拉回来，所以是「净」而不是累计
            damage: Math.max(0, st.p[opp].maxHp - st.p[opp].hp),
            hp: st.p[me].hp,
            maxHp: st.p[me].maxHp,
            // 只数战报里自己「打出 / 发动」的牌（战报本身是尾部，长局可能略少）
            used: st.log.filter((l) => new RegExp(`P${me} (打出|发动)【`).test(l)).length,
          },
  };
}
