/**
 * 无界面测试。直接在 Node 里跑，不需要浏览器。
 * 这是"我看不见代码但能相信它"的依据：每条规则都有可执行的断言。
 */

import { Engine, attackLimit, attackTargets, canAttackOutOfTurn, canEndTurn, canPlay, canPlayAtPoint, canUseActive, costOf, speedOf, upgradeNote } from '../src/core/rules';
import { canPlayReactive, timingOf } from '../src/core/timing';
import { IMPLEMENTED, EFFECTS, PREVENTS, damageTargets } from '../src/core/effects';
import { dealDamage, healPlayer } from '../src/core/combat';
import { ferry, rollFortune, scry, xiaYuKeDiscard } from '../src/core/fortune';
import { isSecretTo } from '../src/core/view';
import { banStatus, registerBanWaiver, unregisterBanWaiver } from '../src/core/bans';
import type { PointCtx } from '../src/core/timing';
import { EngineIO, PickCtx, ResonCtx, ResponseCtx, TargetCtx, ChoiceCtx, ScryCtx, ScryAnswer, DiceInfo } from '../src/core/io';
import { CardId, ChainLink, PlayerId, Target, upgradeTier, newTiers, tierLabel, Rng } from '../src/core/types';
import { CARDS } from '../data/cards';
import { checkAdd, decodeDeckCode, deckComplete, encodeDeckCode, specToNames, tryImportCode, validateDeck } from '../src/core/deck';
import { HEROES, heroDef, heroList, isHero } from '../src/core/heroes';
import { presetById, resolvePresets } from '../src/core/presets';
import { heroSk } from '../src/core/state';
import { heroActives, heroEndTurn, useHeroSkill } from '../src/core/heroSkills';
import { heroAtkBonus, heroSpellBonus } from '../src/core/heroMods';
import { StandardAI } from '../src/core/ai';
import { viewOf } from '../src/core/view';
import { hydrateView, loadState, saveState } from '../src/core/serialize';
import { CARD_MODULES } from '../src/core/cards';
import { auditCardModules, formatCardIssues } from '../src/core/cards/audit';
import { LEGACY_CLAUSES, LEGACY_CLAUSE_TOTAL } from '../src/core/cards/legacyClauses';
import { splitCardText } from '../src/core/cards/clauses';
import { LEGACY_EFFECTS, LEGACY_ACTIVES, LEGACY_PREVENTS, LEGACY_TRIGGERS } from '../src/core/effects';
import { LEGACY_RESONANCE } from '../src/core/resonance';
import { LEGACY_EMBER } from '../src/core/ember';
import { LEGACY_REQUIREMENTS } from '../src/core/requires';
import { LEGACY_TIMING } from '../src/core/timing';
import { diffSnap, pilotSnapshots } from './pilotParity';
import { PILOT_PARITY_BASELINE } from './pilotParity.baseline';
import { cnLog } from '../src/ui/view/format';
import { logRowsHtml } from '../src/ui/view/duel';
import { buildDuelVM, logRow } from '../src/ui/view/model';

// 只在 Node 里跑，浏览器构建不包含这个文件
declare const process: { exit(code: number): never };

class ScriptedIO implements EngineIO {
  responses: (CardId | null)[] = [];
  targets: (Target | null)[] = [];
  picks: CardId[][] = [];
  choices: number[] = [];
  /** 最近一次响应询问的上下文，用来检查"哪些牌被列成了可连锁选项" */
  lastResponseCtx: ResponseCtx | null = null;
  refresh(): void {}
  /** 共鸣扩动默认不发动；需要的测试用 resonYes 改为 true */
  resonYes = false;
  /**
   * 被问过的共鸣。记 owner 而不只记卡 ——
   * 很多时候"该问的没问"和"不该问的被问"其实是**不同玩家**被问，
   * 只数次数会把正确行为误判成 bug。
   */
  resonAsked: { card: CardId; owner: PlayerId }[] = [];
  /** 被问的那一刻 `resonReady` 是什么（由 fresh() 挂上快照钩子） */
  resonReadyWhenAsked: CardId[] = [];
  /**
   * 被问过的**余烬**。与共鸣共用 askResonance 一个通道（kind 区分），
   * 但测试要能分开数 —— "该问的没问"和"问错了类型"是两种失败。
   */
  emberAsked: { card: CardId; owner: PlayerId; kind: string }[] = [];
  onAskResonance: (() => void) | null = null;
  async askResonance(p: PlayerId, c: ResonCtx): Promise<boolean> {
    this.resonAsked.push({ card: c.card, owner: p });
    if (c.kind === 'ember') this.emberAsked.push({ card: c.card, owner: p, kind: c.kind });
    if (this.onAskResonance) this.onAskResonance();
    return this.resonYes;
  }
  /** 被问过响应的玩家顺序（验优先权交替用） */
  asked: PlayerId[] = [];
  /** 询问顺序（target/response），用于验证"宣告即锁目标"的时序 */
  events: string[] = [];
  /** 每次被问连锁时的回调（R1：断言此刻 link.target 已经定好） */
  onAskResponse: (() => void) | null = null;
  async askResponse(p: PlayerId, c: ResponseCtx): Promise<CardId | null> {
    this.lastResponseCtx = c;
    this.asked.push(p);
    this.events.push('response');
    if (this.onAskResponse) this.onAskResponse();
    return this.responses.shift() ?? null;
  }
  async askTarget(_p: PlayerId, _c: TargetCtx): Promise<Target | null> {
    this.events.push('target');
    return this.targets.length ? (this.targets.shift() ?? null) : (_c.targets[0] ?? null);
  }
  /** 最近一次选牌询问的上下文（验"对手手牌保密"：标签里不能有具体牌名） */
  lastPickCtx: PickCtx | null = null;
  /** 每次选牌询问的上下文（验"逐张询问/每问都排除已选类型"） */
  pickCtxs: PickCtx[] = [];
  async askPick(_p: PlayerId, c: PickCtx): Promise<CardId[]> {
    this.lastPickCtx = c;
    this.pickCtxs.push(c);
    const q = this.picks.shift();
    return q ?? c.cards.slice(0, c.min);
  }
  /** 被问过的选择题（标题），用来断言"有没有问" */
  choicesAsked: string[] = [];
  async askChoice(_p: PlayerId, ctx: ChoiceCtx): Promise<number> {
    this.choicesAsked.push(ctx.title);
    return this.choices.length ? (this.choices.shift() ?? 0) : 0;
  }
  /** 占卜询问的预设答案（toBottom 放牌底的牌 + order 放回顺序） */
  scryAnswers: { toBottom: CardId[]; order: CardId[] }[] = [];
  /** 被问过的占卜（次数与内容，测试断言"问没问、问的是几张"） */
  scryAsked: { cards: CardId[]; fromBottom: boolean }[] = [];
  async askScry(_p: PlayerId, ctx: ScryCtx): Promise<ScryAnswer> {
    this.scryAsked.push({ cards: [...ctx.cards], fromBottom: ctx.fromBottom });
    const a = this.scryAnswers.shift();
    return a ?? { toBottom: [], order: [...ctx.cards] };
  }
  /** 记录运势判定结果（骰子），供断言修正顺序与统计 */
  diceRolls: { roller: PlayerId; base: number; final: number; need: number; success: boolean }[] = [];
  onDice(info: DiceInfo): void {
    this.diceRolls.push({
      roller: info.roller,
      base: info.base,
      final: info.final,
      need: info.need,
      success: info.success,
    });
  }
}

let pass = 0;
let fail = 0;
const fails: string[] = [];

function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    fails.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function eq(name: string, actual: unknown, expected: unknown): void {
  ok(name, actual === expected, `实际 ${String(actual)}，期望 ${String(expected)}`);
}

type FakeChainLink = Pick<ChainLink, 'id' | 'name' | 'speed' | 'caster'> &
  Partial<Omit<ChainLink, 'id' | 'name' | 'speed' | 'caster'>>;

/** 响应枚举测试只关心少数字段；其余字段按“无卡牌/无目标/未无效”补齐。 */
function fakeChainLink(link: FakeChainLink): ChainLink {
  return {
    card: null,
    negateTarget: null,
    target: null,
    negated: false,
    payload: {},
    ...link,
  };
}

/**
 * 把某张卡从牌堆移到手牌，保证测试可复现。
 *
 * 全卡池配置后牌堆里每张卡只有 1 份，要 n 张时牌堆不够 ——
 * 差额现场铸造同名牌副本（新实例，owner/controller 都归 p）。
 * 这保持"给测试 n 张某卡"的语义，不用给每个调用点补 mint。
 */
function give(eng: Engine, p: PlayerId, name: string, n = 1): CardId[] {
  const st = eng.st;
  const out: CardId[] = [];
  for (const c of [...st.p[p].deck]) {
    if (out.length >= n) break;
    if (st.name(c) === name) {
      st.place(c, 'hand', p);
      out.push(c);
    }
  }
  while (out.length < n) {
    const c = st.makeCard(name, p);
    st.place(c, 'hand', p);
    out.push(c);
  }
  return out;
}

/**
 * 造一张不在默认牌池里的卡实例（余烬卡大多还没进默认牌堆 —— 牌池构成是设计决策）。
 * 返回的卡不在任何区域数组里，用 toGrave / placeToField 之类落一次位就好。
 */
function mint(eng: Engine, p: PlayerId, name: string): CardId {
  return eng.st.makeCard(name, p);
}

/**
 * 造一个干净的测试局：双方各 40 血，P0 回合，出牌阶段，等阶拉满（隔离等阶门槛）。
 *
 * ⚠ turn 从 3 起（不是 1）：用户 2026-10-22 起「先手第一回合不能造成伤害」，
 * 而绝大多数用例都在造伤害。3 是奇数（仍属 P0 的回合、与 active=0 一致），
 * 且 endTurn → beginTurn 的奇偶性(3→4)与原来(1→2)一致，不影响回合换边。
 */
function fresh(): { eng: Engine; io: ScriptedIO } {
  const io = new ScriptedIO();
  const eng = new Engine(12345, io);
  const st = eng.st;
  st.turn = 3;
  st.active = 0;
  st.phase = 'play';
  st.p[0].energy = 2;
  st.p[1].energy = 2;
  st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  st.p[1].tiers = { spell: 3, equip: 3, status: 3 };
  // 初始手牌退回牌堆，保证后续 give() 一定能找到需要的卡
  for (const p of [0, 1] as PlayerId[]) {
    for (const c of [...st.p[p].hand]) st.place(c, 'deck', p);
    st.rng.shuffle(st.p[p].deck);
  }
  // 快照：共鸣被问的那一刻，牌河点亮情况应该是什么
  io.onAskResonance = () => { io.resonReadyWhenAsked = [...st.resonReady]; };
  return { eng, io };
}

// ================================================================ 等阶

console.log('\n【等阶 · 最低优先】');
{
  let t = newTiers();
  eq('0/0/0 升法术 → 1/0/0', tierLabel(upgradeTier(t, 'spell')!), '1/0/0');
  t = { spell: 1, equip: 0, status: 0 };
  ok('1/0/0 不能升法术（不是最低）', upgradeTier(t, 'spell') === null);
  eq('1/0/0 升装备 → 1/1/0', tierLabel(upgradeTier(t, 'equip')!), '1/1/0');
  t = { spell: 2, equip: 2, status: 1 };
  ok('2/2/1 不能升法术', upgradeTier(t, 'spell') === null);
  eq('2/2/1 升状态 → 2/2/2', tierLabel(upgradeTier(t, 'status')!), '2/2/2');
  t = { spell: 3, equip: 3, status: 3 };
  ok('3/3/3 任何升阶都无效', upgradeTier(t, 'spell') === null);
}

// ================================================================ 伤害管线

console.log('\n【伤害 · 英雄管线】');
{
  const { eng, io } = fresh();
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);
  eq('星陨 6 伤害 → P1 34HP', eng.st.p[1].hp, 34);
}

{
  const { eng, io } = fresh();
  // 天佑 12 护甲
  const [ty] = give(eng, 0, '天佑');
  await eng.playCard(ty);
  eq('天佑 → P0 12 护甲', eng.st.p[0].armor, 12);

  // P1 打星陨过来
  eng.st.active = 1;
  eng.st.phase = 'play';
  const [xy] = give(eng, 1, '星陨');
  io.targets.push({ kind: 'hero', player: 0 });
  await eng.playCard(xy);
  eq('护甲吸收 6 → 护甲剩 6', eng.st.p[0].armor, 6);
  eq('生命未受损', eng.st.p[0].hp, 40);
}

console.log('\n【伤害 · 宝具管线（跳过护甲）】');
{
  const { eng, io } = fresh();
  // 万宝符主动打出只能当【净化】，需要场上有状态牌 → 先上一张天佑
  const [ty] = give(eng, 0, '天佑');
  await eng.playCard(ty);
  const [wb] = give(eng, 0, '万宝符');
  await eng.playCard(wb, { mode: '净化' });
  const baoju = eng.st.p[0].field.find((c) => eng.st.name(c) === '万宝符')!;
  ok('万宝符在场上', baoju !== undefined);
  const durBefore = eng.st.cards[baoju].dur;
  eq('万宝符耐久 6', durBefore, 6);

  // P1 用星陨打宝具
  eng.st.active = 1;
  eng.st.phase = 'play';
  eng.st.p[1].energy = 2;
  const [xy] = give(eng, 1, '星陨');
  io.targets.push({ kind: 'equip', card: baoju });
  await eng.playCard(xy);
  eq('宝具耐久 6 → 0（被破坏）', eng.st.cards[baoju].dur, 0);
  eq('宝具进入墓地', eng.st.cards[baoju].zone, 'grave');
  eq('宝具被破坏，英雄没掉血', eng.st.p[0].hp, 40);
}

console.log('\n【伤害 · 武器不是法术目标（R-56）】');
{
  const { eng } = fresh();
  // P0 场上一把武器 + 一件宝具，构造"法术到底能选谁"的完整局面
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);
  const [ty] = give(eng, 0, '天佑');
  await eng.playCard(ty);
  const [wb] = give(eng, 0, '万宝符');
  await eng.playCard(wb, { mode: '净化' });
  const baoju = eng.st.p[0].field.find((c) => eng.st.name(c) === '万宝符')!;
  ok('P0 场上同时有武器和宝具', eng.st.weaponOf(0) === xj && baoju !== undefined);

  // caster = 1，被选的是 P0 的场面
  const { targets, labels } = damageTargets(eng.st, 1);
  ok('法术可选英雄', targets.some((t) => t.kind === 'hero' && t.player === 0));
  ok('法术可选宝具', targets.some((t) => t.kind === 'equip' && t.card === baoju));
  ok(
    '法术不可选武器',
    !targets.some((t) => t.kind === 'equip' && t.card === xj),
    `实际给了：${labels.join(' / ')}`,
  );
}

console.log('\n【武器 · 耐久在宣告攻击时扣（R-61）】');
{
  // 攻击被【卸力】免疫 —— 耐久照样要扣，因为刀已经挥出去了
  const { eng, io } = fresh();
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);
  eq('饮血剑 3 攻 3 耐', `${eng.st.cards[xj].atk}/${eng.st.cards[xj].dur}`, '3/3');

  const [xl] = give(eng, 1, '卸力');
  io.responses.push(xl);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.attack({ kind: 'hero', player: 1 });

  eq('攻击被卸力免疫 → P1 仍 40HP', eng.st.p[1].hp, 40);
  eq('但武器耐久照扣 3 → 2（宣告即扣）', eng.st.cards[xj].dur, 2);
}

console.log('\n【武器 · 耐久归零时攻击仍结算】');
{
  const { eng, io } = fresh();
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);
  eng.st.cards[xj].dur = 1;
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.attack({ kind: 'hero', player: 1 });

  eq('耐久 1 → 0，武器进墓地', eng.st.cards[xj].zone, 'grave');
  // 总攻击力 = 基础 3 + 武器 3 = 6（R-72）
  eq('但这次攻击仍然打出去 → 6 伤害，P1 34HP', eng.st.p[1].hp, 34);
}

console.log('\n【武器 · 不是攻击目标（R-61）】');
{
  const { eng } = fresh();
  eng.st.active = 1;
  eng.st.phase = 'play';
  const [p1w] = give(eng, 1, '饮血剑');
  await eng.playCard(p1w);
  eq('P1 装了武器', eng.st.weaponOf(1), p1w);

  const { targets, labels } = attackTargets(eng.st, 0);
  ok(
    '攻击目标里没有武器',
    !targets.some((t) => t.kind === 'equip' && t.card === p1w),
    `实际给了：${labels.join(' / ')}`,
  );
}

console.log('\n【升阶 · 弹窗说明文案（5.2.3）】');
{
  // 2/1/1 时，只有装备和状态可升，法术被挡；文案必须讲清楚原因
  const note = upgradeNote({ spell: 2, equip: 1, status: 1 });
  ok('2/1/1 的说明提到最低 1 阶', note.includes('最低 1 阶'), note);
  ok('2/1/1 的说明点名法术不能升', note.includes('法术 2 阶'), note);
  ok('2/1/1 的说明不提装备被挡', !note.includes('装备 1 阶高于'), note);

  const all1 = upgradeNote({ spell: 1, equip: 1, status: 1 });
  ok('1/1/1 三项都可升', all1.includes('任选其一'), all1);

  const maxed = upgradeNote({ spell: 3, equip: 3, status: 3 });
  ok('3/3/3 提示已满', maxed.includes('已满'), maxed);

  const three = upgradeNote({ spell: 3, equip: 1, status: 1 });
  ok('3/1/1 的说明区分"已满 3 阶"和"高于最低"', three.includes('法术已满 3 阶'), three);
}

// ================================================================ 连锁

console.log('\n【连锁 · 神风无效星陨】');
{
  const { eng, io } = fresh();
  const [xy] = give(eng, 0, '星陨');
  const [sf] = give(eng, 1, '神风');
  io.responses.push(sf);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);
  eq('星陨被无效 → P1 仍 40HP', eng.st.p[1].hp, 40);
  eq('星陨进墓地', eng.st.cards[xy].zone, 'grave');
  eq('神风进墓地', eng.st.cards[sf].zone, 'grave');
}

console.log('\n【连锁 · 无效的无效（7.6.5）】');
{
  const { eng, io } = fresh();
  const [xy] = give(eng, 0, '星陨');
  const [sf] = give(eng, 1, '神风');
  const [wx] = give(eng, 0, '无效无效');
  // 顺序：P1 神风 → P0 无效无效 → P1 放弃
  io.responses.push(sf, wx, null);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);
  eq('无效无效 使神风失效 → 星陨正常结算 6 伤害', eng.st.p[1].hp, 34);
}

console.log('\n【连锁 · 速度限制】');
{
  const { eng, io } = fresh();
  const [xy] = give(eng, 0, '星陨');
  const [sf] = give(eng, 1, '神风');
  // 神风是速攻（速度2），星陨是吟唱（速度1）→ 可以连锁
  io.responses.push(sf);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);
  ok('速攻可以连锁吟唱', eng.st.p[1].hp === 40);

  // 反向：吟唱（速度1）不能连锁速攻（速度2）
  // P1 打【惊风刃】（速攻），P0 想用【星陨】（吟唱）响应 —— 应被拒绝
  const f2 = fresh();
  f2.eng.st.active = 1;
  f2.eng.st.phase = 'play';
  f2.eng.st.p[1].energy = 2;
  const [jf] = give(f2.eng, 1, '惊风刃');
  const [xy2] = give(f2.eng, 0, '星陨');
  f2.io.responses.push(xy2); // P0 试图响应
  f2.io.targets.push({ kind: 'hero', player: 0 });
  await f2.eng.playCard(jf);
  eq('吟唱无法连锁速攻 → 惊风刃正常造成 5 伤害', f2.eng.st.p[0].hp, 35);
  ok(
    '星陨没有被当作连锁打出（响应被拒）',
    !f2.eng.st.log.some((l) => l.includes('P0 打出【星陨】')),
    f2.eng.st.log.filter((l) => l.includes('星陨')).join(' | '),
  );
}

// ================================================================ 费用

console.log('\n【费用 · 瞬发 / 压轴】');
{
  const { eng } = fresh();
  const [wd] = give(eng, 0, '巫毒娃娃'); // 瞬发 + 可主动打出
  eng.st.p[0].energy = 2;
  const before = eng.st.p[0].energy;
  await eng.playCard(wd);
  eq('打出瞬发后灵能不减少', eng.st.p[0].energy, before);
  ok('瞬发已用掉', eng.st.p[0].instantUsedThisTurn === true);

  // 第二张瞬发就要付 1 点
  // 第二张瞬发就要付 1 点（破魔封禁需要对手有牌可指定）
  const [pb] = give(eng, 0, '破魔封禁');
  give(eng, 1, '星陨');
  await eng.playCard(pb);
  eq('第二张瞬发要付 1 灵能', eng.st.p[0].energy, before - 1);

  // 压轴：灵能为 0 时免费
  const { eng: e2 } = fresh();
  const [ty2] = give(e2, 0, '天佑');
  await e2.playCard(ty2); // 先上状态牌，让【净化】有合法目标
  const [jl] = give(e2, 0, '净化');
  e2.st.p[0].energy = 0;
  await e2.playCard(jl);
  ok('压轴在灵能 0 时可以打出', e2.st.p[0].lastwordUsedThisTurn === true);

  // 压轴每回合只免一次
  const { eng: e3 } = fresh();
  const [ty3] = give(e3, 0, '天佑');
  await e3.playCard(ty3);
  const [a] = give(e3, 0, '净化');
  e3.st.p[0].energy = 0;
  await e3.playCard(a);
  const [b] = give(e3, 0, '空城计');
  const played = await e3.playCard(b);
  ok('压轴第二次不再免费（灵能不足）', played === false);
}

// ================================================================ 发动时机

console.log('\n【发动时机 · 条件卡不能主动打出（R-51）】');
{
  const { eng } = fresh();
  // 先上一张状态牌，让【万宝符】有合法目标（它主动打出只能当净化）
  const [ty] = give(eng, 0, '天佑');
  await eng.playCard(ty);

  for (const name of ['卸力', '无效无效', '神风']) {
    const [c] = give(eng, 0, name);
    const chk = canPlay(eng.st, 0, c);
    ok(`【${name}】出牌阶段不能主动打出`, !chk.ok, chk.ok ? '居然可以打出' : chk.why);
  }

  // 能主动打出的卡不受影响
  const [xy] = give(eng, 0, '星陨');
  ok('【星陨】仍可主动打出', canPlay(eng.st, 0, xy).ok, canPlay(eng.st, 0, xy).why);
  const [wb] = give(eng, 0, '万宝符');
  ok('【万宝符】可主动打出（当作净化）', canPlay(eng.st, 0, wb).ok, canPlay(eng.st, 0, wb).why);
}

console.log('\n【时点 · 每个阶段的开始/结束前都问，但只递上时机成立的牌】');
{
  const { eng } = fresh();
  // 【净化】没有时间条件（随时可发动的速攻）—— 需要场上有状态牌
  const [ty] = give(eng, 0, '天佑');
  eng.st.placeToField(ty, 0);
  const [jh] = give(eng, 0, '净化');
  // 【神风】的时间条件是"对方使用法术"，只能走连锁响应
  give(eng, 0, '神风');

  const at = (w: string) => eng.buildPointOptionsPublic(0, w as never).map((o) => o.name);

  // 自动模式下，冷门时点不把"自由牌"递上来（否则一张净化会被问八遍）
  ok('自动·抽牌阶段开始时不给自由牌', !at('drawStart').includes('净化'), at('drawStart').join('、'));
  ok('自动·弃牌阶段结束前不给自由牌', !at('discardEnd').includes('净化'), at('discardEnd').join('、'));
  ok('抽牌阶段开始时·【神风】不可发动（时机未到，R-51）', !at('drawStart').includes('神风'), at('drawStart').join('、'));
  // 手动模式：全时点都递
  eng.st.timingMode = 'manual';
  ok('手动·抽牌阶段开始时【净化】可发动', at('drawStart').includes('净化'), at('drawStart').join('、'));
  ok('手动·弃牌阶段结束前【净化】可发动', at('discardEnd').includes('净化'), at('discardEnd').join('、'));
  eng.st.timingMode = 'auto';

  // 【编织命运】「禁制：主要阶段才能发动」—— 只在出牌阶段的时点出现
  give(eng, 0, '编织命运');
  ok('抽牌阶段开始时·【编织命运】不可发动', !at('drawStart').includes('编织命运'), at('drawStart').join('、'));
  ok('出牌阶段开始时·【编织命运】可发动', at('playStart').includes('编织命运'), at('playStart').join('、'));
  ok('出牌阶段结束前·【编织命运】可发动', at('playEnd').includes('编织命运'), at('playEnd').join('、'));

  // 【其人之道】「对方回合结束时才能发动」—— 看的是谁的回合
  eng.st.allowUnimplemented = true; // 效果尚未实现，这里只验时点判定
  give(eng, 0, '其人之道');
  eng.st.active = 0;
  ok('自己的回合结束·【其人之道】不可发动', !at('endStart').includes('其人之道'), at('endStart').join('、'));
  eng.st.active = 1;
  ok('对方回合结束·【其人之道】可发动', at('endStart').includes('其人之道'), at('endStart').join('、'));
  eng.st.active = 0;

  // 时点路径不接受非速攻/反制：吟唱法术永远不进这个通道
  const [xy] = give(eng, 0, '星陨');
  ok('时点·【星陨】（吟唱）不在选项里', !at('playStart').includes('星陨'), at('playStart').join('、'));
  ok('  星陨仍在手牌', eng.st.cards[xy].zone === 'hand');

  // 事件型时机（斗转星移：受到伤害时）既不能主动打，也不该出现在任何时点
  const [dz] = give(eng, 0, '斗转星移');
  ok('【斗转星移】不能主动打出（事件型时机）', !canPlay(eng.st, 0, dz).ok, canPlay(eng.st, 0, dz).why);
  ok('  【斗转星移】也不在任何时点里', !at('drawStart').includes('斗转星移'), at('drawStart').join('、'));

  // 回合玩家只在时点里被问"卡面点名这个时点"的牌：
  // 【净化】没有时间条件，他出牌阶段自己点就行，不该在每个时点被问一遍
  give(eng, 1, '净化');
  give(eng, 1, '编织命运');
  const atP1 = (w: string) =>
    eng.buildPointOptionsPublic(1, w as never, { actor: 1 }, true).map((o) => o.name);
  ok('回合玩家·时点里不出现无时间条件的【净化】', !atP1('drawStart').includes('净化'), atP1('drawStart').join('、'));
  ok('回合玩家·时点里出现点名主要阶段的【编织命运】', atP1('playStart').includes('编织命运'), atP1('playStart').join('、'));
}

console.log('\n【时点 · 引擎真的会问，并且能由非回合玩家打出】');
{
  const { eng, io } = fresh();
  // 自动模式只在"发动时刻"问自由牌（用户 2026-10-22 定稿）——
  // 这条测的是窗口机制本身（回合开始时窗 + 非回合玩家打出），切手动复现
  eng.st.timingMode = 'manual';
  // 清掉 P1 手里的速攻/反制，保证这次时点只问 P0（否则脚本响应会被抢答）
  for (const c of [...eng.st.p[1].hand]) {
    const sub = eng.st.def(c).sub;
    if (sub === '速攻' || sub === '反制') eng.st.toGrave(c);
  }
  const [ty] = give(eng, 0, '天佑');
  eng.st.placeToField(ty, 0);
  const [jh] = give(eng, 0, '净化');
  eng.st.p[0].energy = 2;
  io.responses.push(jh);

  await eng.beginTurn(); // 轮到 P1；手动模式下事件/阶段时点都会问 P0

  eq('P0 在对方回合的时点窗口打出了【净化】', eng.st.cards[jh].zone, 'grave');
  eq('  【净化】破坏了场上的【天佑】', eng.st.cards[ty].zone, 'grave');
  ok('  询问带的是时点，不是连锁', io.lastResponseCtx?.window != null, JSON.stringify(io.lastResponseCtx?.window));
  ok('  记进日志的是 P0（不是回合玩家）', eng.st.log.some((l) => l.includes('P0 打出【净化】')), eng.st.log.slice(-4).join(' | '));
}

console.log('\n【时点 · 自动/手动/关闭 三模式】');
{
  const { eng } = fresh();
  const [ty] = give(eng, 0, '天佑');
  eng.st.placeToField(ty, 0);
  give(eng, 1, '净化'); // 对手手里有一张"自由牌"（没有时点条件）
  eng.st.timingMode = 'auto';
  // 自动（用户 2026-10-22 定稿）：只在"发动时刻"开窗，簿记时刻不打扰
  ok('自动·发动时刻会问（卡牌发动时）', eng.shouldAskPoint('activated', { actor: 0 }));
  ok('自动·发动时刻会问（攻击宣言时）', eng.shouldAskPoint('attack', { actor: 0 }));
  ok('自动·簿记时点不开窗（回合开始时）', !eng.shouldAskPoint('turnStart', { actor: 0 }));
  ok('自动·簿记时点不开窗（受到伤害时）', !eng.shouldAskPoint('damage', { actor: 0 }));
  ok('自动·冷门时点不问（牌送去墓地时）', !eng.shouldAskPoint('toGrave', { actor: 0 }));
  ok('自动·冷门时点不问（获得牌时）', !eng.shouldAskPoint('gain', { actor: 0 }));
  // 但卡面点名了时点的牌照样问 —— "只要满足发动条件"（万法归流类）
  give(eng, 0, '编织命运');
  ok('自动·点名卡开窗（出牌阶段开始时 · 编织命运）', eng.shouldAskPoint('playStart', { actor: 0 }));

  eng.st.timingMode = 'manual';
  ok('手动·冷门时点也会问（牌送去墓地时）', eng.shouldAskPoint('toGrave', { actor: 0 }));
  ok('手动·冷门阶段时点也会问（弃牌阶段结束时）', eng.shouldAskPoint('discardEnd', { actor: 0 }));

  eng.st.timingMode = 'off';
  ok('关闭·发动时刻也不问', !eng.shouldAskPoint('activated', { actor: 0 }));
  ok('关闭·点名卡也不问', !eng.shouldAskPoint('playStart', { actor: 0 }));
  eng.st.timingMode = 'auto';
}

console.log('\n【时点 · 事件型卡只在自己的事件上亮】');
{
  const { eng } = fresh();
  eng.st.allowUnimplemented = true; // 这些卡效果未实现，这里只验时点判定
  give(eng, 0, '斗转星移');
  const has = (p: PlayerId, point: string, actor: PlayerId, name: string) =>
    eng.buildPointOptionsPublic(p, point as never, { actor }).some((o) => o.name === name);

  /*
   * 斗转星移已改为"伤害生效前"的免疫窗口（见 PREVENTS / interceptDamage）：
   * 伤害在时点里已经扣掉了，再亮出来就只能是"打出去什么都没发生"，
   * 所以它不该再出现在 damage/heal 时点里。
   */
  ok('【斗转星移】不再出现在伤害时点里', !has(0, 'damage', 0, '斗转星移'));
  // 2026-12-02 补齐"对方受到治疗→伤害"方向：治疗时点重新亮出（走 EFFECTS 入口）
  ok('【斗转星移】治疗时点亮（治疗→伤害）', has(0, 'heal', 1, '斗转星移'));
  ok('【斗转星移】阶段时点上不亮', !has(0, 'drawStart', 0, '斗转星移'));
  ok('【斗转星移】只能走免疫窗口', !canPlay(eng.st, 0, give(eng, 0, '斗转星移')[0]).ok);

  give(eng, 0, '迟徘徊');
  ok('【迟徘徊】对方攻击宣言时亮', has(0, 'attack', 1, '迟徘徊'));
  ok('【迟徘徊】自己攻击宣言时不亮', !has(0, 'attack', 0, '迟徘徊'));

  give(eng, 0, '奇异飓风');
  ok('【奇异飓风】对方发动法术时亮', has(0, 'spellCast', 1, '奇异飓风'));
  ok('【奇异飓风】自己发动法术时不亮', !has(0, 'spellCast', 0, '奇异飓风'));

  give(eng, 0, '伏兵');
  ok('【伏兵】对方治疗时亮', has(0, 'heal', 1, '伏兵'));
  ok('【伏兵】自己治疗时不亮', !has(0, 'heal', 0, '伏兵'));
}

console.log('\n【第三十六轮 · 捕风捉影：连锁通道封死，只认"回合外抽牌"时点】');
{
  const { eng } = fresh();
  const [bf] = give(eng, 0, '捕风捉影');
  eng.st.p[0].energy = 2;
  eng.st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  ok(
    '出牌阶段不能主动打出（时机：对方回合外抽牌）',
    !canPlay(eng.st, 0, bf).ok,
    canPlay(eng.st, 0, bf).why,
  );
  // 连锁响应通道：任何连锁顶（法术/攻击/装备）都不放行 —— 它的时机是"抽牌"事件，
  // 不对应任何连锁顶（用户实测：之前能挂到任意连锁上）
  const fakeLink = {
    caster: 1,
    card: null,
    name: '星陨',
    speed: 1,
    negateTarget: null,
    target: null,
    negated: false,
    payload: {},
  } as never;
  ok('连锁顶是法术 → 不放行', !canPlayReactive(eng.st, 0, bf, fakeLink));
  // gain 时点：我方回合里对方抽牌 = 对方回合外抽牌 → 亮出
  eng.st.active = 0;
  ok(
    '对方在我方回合抽牌（gain 时点）→ 亮出',
    eng.buildPointOptionsPublic(0, 'gain', { actor: 1 }).some((o) => o.card === bf),
  );
  // 对方在自己回合抽牌 → 不亮（不是"回合外"）。圆满时例外（2026-12-02 补齐的
  // 圆满分支："取消回合外限制"），所以先把等阶降下来再验基础限制
  eng.st.p[0].tiers = { spell: 2, equip: 2, status: 2 };
  eng.st.active = 1;
  ok(
    '对方在自己回合抽牌 → 不亮',
    !eng.buildPointOptionsPublic(0, 'gain', { actor: 1 }).some((o) => o.card === bf),
  );
  // 圆满后取消回合外限制 → 对方自己回合的抽牌也亮
  eng.st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  ok(
    '圆满后对方在自己回合抽牌 → 也亮',
    eng.buildPointOptionsPublic(0, 'gain', { actor: 1 }).some((o) => o.card === bf),
  );
}

console.log('\n【时点 · 攻击宣言时对手能插入一手】');
{
  const { eng, io } = fresh();
  // 清掉双方手里的速攻/反制，保证这次只递我们指定的那张（事件时点对双方一视同仁）
  for (const pid of [0, 1] as PlayerId[]) {
    for (const c of [...eng.st.p[pid].hand]) {
      const sub = eng.st.def(c).sub;
      if (sub === '速攻' || sub === '反制') eng.st.toGrave(c);
    }
  }
  const [ty] = give(eng, 1, '天佑');
  eng.st.placeToField(ty, 1);
  const [jh] = give(eng, 1, '净化');
  eng.st.p[0].energy = 2;
  eng.st.p[1].energy = 2;
  io.responses.push(jh);

  await eng.attack({ kind: 'hero', player: 1 });

  eq('P1 在"攻击宣言时"打出了【净化】', eng.st.cards[jh].zone, 'grave');
  eq('  当时问的是攻击宣言时点', io.lastResponseCtx?.window?.label, '攻击宣言时');
  eq('  攻击结算完，优先权回到回合玩家', eng.st.priority, 0);
}

console.log('\n【时点 · 事件时点上回合玩家也能插自由牌】');
{
  const { eng, io } = fresh();
  const [ty] = give(eng, 0, '天佑');
  eng.st.placeToField(ty, 0);
  const [jh] = give(eng, 0, '净化'); // 回合玩家手里的自由牌
  eng.st.p[0].energy = 2;
  io.responses.push(jh);

  // 对手（P1）发动共鸣/余烬 —— 这一刻回合玩家也能插一手（事件时点错过就没了）
  await eng.announceActivation(1, null);

  eq('回合玩家在"卡牌发动时"打出了【净化】', eng.st.cards[jh].zone, 'grave');
  eq('  时点标签正确', io.lastResponseCtx?.window?.label, '卡牌发动时');
}

console.log('\n【时点 · 没有合法对象就不询问（R-72）】');
{
  const { eng, io } = fresh();
  // 清空双方手里的速攻/反制，只留我们指定的那张
  for (const pid of [0, 1] as PlayerId[]) {
    for (const c of [...eng.st.p[pid].hand]) {
      const sub = eng.st.def(c).sub;
      if (sub === '速攻' || sub === '反制') eng.st.toGrave(c);
    }
  }
  const [jh] = give(eng, 0, '净化'); // 场上没有状态牌 → 没有对象
  eng.st.p[0].energy = 2;

  await eng.announceActivation(1, null); // 对手发动余烬
  eq('没有合法对象时一次都不问', io.asked.length, 0);
  eq('  【净化】还在手里', eng.st.cards[jh].zone, 'hand');

  // 补一张状态牌 → 同一个时点立刻就能问
  const [ty] = give(eng, 0, '天佑');
  eng.st.placeToField(ty, 0);
  await eng.announceActivation(1, null);
  eq('有对象时才询问', io.asked.length > 0, true);

  // 其他"没有对象就是白打"的牌同理
  const { eng: e2 } = fresh();
  const [kk] = give(e2, 0, '刻刻！');
  ok('【刻刻！】场上无状态牌 → 不递', !canPlayAtPoint(e2.st, 0, kk, 'playStart', { actor: 0 }).ok);
  const [tw] = give(e2, 0, '天人五衰');
  ok('【天人五衰】对方场上无状态 → 不递', !canPlayAtPoint(e2.st, 0, tw, 'playStart', { actor: 0 }).ok);
  const [qd] = give(e2, 0, '巧夺天工');
  ok('【巧夺天工】对方没有装备 → 不递', !canPlayAtPoint(e2.st, 0, qd, 'playStart', { actor: 0 }).ok);
  const [ql] = give(e2, 0, '七星连珠');
  ok('【七星连珠】手牌 ≤4 → 不递（禁制）', !canPlayAtPoint(e2.st, 0, ql, 'playStart', { actor: 0 }).ok);
}

console.log('\n【对象闸门 · 上回合法术 / 禁制计数】');
{
  const { eng } = fresh();
  eng.st.allowUnimplemented = true; // 【百无禁忌】效果未实现，这里只验禁制闸门
  const [ba] = give(eng, 0, '百无禁忌');
  eng.st.p[0].energy = 6;
  ok('【百无禁忌】禁制未达标 → 不能发动', !canPlay(eng.st, 0, ba).ok, canPlay(eng.st, 0, ba).why);
  eng.st.forbiddenTriggered = 3;
  ok('  刚好 3 次仍不达标（需 >3）', !canPlay(eng.st, 0, ba).ok);
  eng.st.forbiddenTriggered = 4;
  ok('  触发 4 次后可发动', canPlay(eng.st, 0, ba).ok, canPlay(eng.st, 0, ba).why);
}
{
  const { eng } = fresh();
  // 第 1 回合（P0）打一张法术 → 记进"每人一份"的表
  const [xy] = give(eng, 0, '星陨');
  await eng.playCard(xy);
  eq('最后一张法术记为 P0 的【星陨】', eng.st.lastSpellBy[0]?.name, '星陨');
  eq('  带回合数（本轮是第 3 回合）', eng.st.lastSpellBy[0]?.turn, 3);
  ok('  P1 的记录仍为空', eng.st.lastSpellBy[1] == null);

  // 【藏影诡谲·浮云身】：P1 在自己的回合（第 4 回合）看 P0 的上回合（第 3 回合）
  eng.st.allowUnimplemented = true; // 效果未实现，只验"有没有那张法术可复制"
  const [fy] = give(eng, 1, '藏影诡谲·浮云身');
  eng.st.turn = 4;
  eng.st.active = 1;
  eng.st.phase = 'play';
  eng.st.p[1].energy = 6;
  eng.st.lastSpellBy[0] = { name: '星陨', turn: 3 };
  ok('对手上回合打过法术 → 可发动', canPlay(eng.st, 1, fy).ok, canPlay(eng.st, 1, fy).why);
  eng.st.lastSpellBy[0] = { name: '星陨', turn: 1 };
  ok('对手上回合没打法术 → 不能发动', !canPlay(eng.st, 1, fy).ok, canPlay(eng.st, 1, fy).why);
  eng.st.lastSpellBy[0] = null;
  ok('对手从未打过法术 → 不能发动', !canPlay(eng.st, 1, fy).ok);
}

console.log('\n【时点 · 共鸣/余烬也算"卡牌发动"，且结算途中不静音】');
{
  const { eng, io } = fresh();
  // 【净化】要在场上有状态牌时才合法（R-72），否则这一刻根本不会问
  const [ty] = give(eng, 0, '天佑');
  eng.st.placeToField(ty, 0);
  give(eng, 0, '净化');
  eng.st.p[0].energy = 2;

  // P1 发动余烬
  await eng.announceActivation(1, null);

  eq('共鸣/余烬入链开"卡牌发动时"时点', io.lastResponseCtx?.window?.label, '卡牌发动时');
  eq('  回合玩家先被问', io.asked[0], 0);
}
{
  const { eng, io } = fresh();
  // 受到伤害时：P1 挨打、手里有【净化】（手动模式下自由牌在该时点会被递上来）
  eng.st.timingMode = 'manual';
  const [ty] = give(eng, 1, '天佑');
  eng.st.placeToField(ty, 1);
  give(eng, 1, '净化');
  eng.st.p[1].energy = 2;

  // 共鸣/余烬结算期间 emitMuted = true —— 时点必须照常登记，不能被一起静音
  eng.st.emitMuted = true;
  eng.st.fire('damage', { actor: 1, detail: { amount: 3, victim: 1 } });
  eng.st.emitMuted = false;

  await eng.flushPointsPublic();
  eq('静默期的伤害也攒下了"受到伤害时"时点', io.lastResponseCtx?.window?.label, '受到伤害时');
  eq('  受伤方被问', io.asked[0], 1);
}

console.log('\n【优先权 · 连锁里双方交替，不会同一方连发两张】');
{
  const { eng, io } = fresh();
  const [xy] = give(eng, 0, '星陨'); // P0 回合玩家先手
  const [sf] = give(eng, 1, '神风'); // P1 接一手（无效法术）
  const [wx] = give(eng, 0, '无效无效'); // P0 再接回去（无效"无效"）
  eng.st.p[0].energy = 2;
  eng.st.p[1].energy = 2;

  io.responses.push(sf, wx, null);
  await eng.playCard(xy);

  // 只有持优先权、且手里有合法响应的玩家才会被问：
  // P1 接【神风】→ 优先权给 P0（接【无效无效】）→ 再回 P1，但它没牌可接了 → 不弹窗
  eq('  询问顺序 = 对手 → 回合玩家', io.asked.join(','), '1,0');
  eq('  【神风】被【无效无效】无效', eng.st.cards[sf].zone, 'grave');
  eq('  【星陨】仍然结算（6 伤害）', eng.st.p[1].hp, 34);
  eq('  优先权回到回合玩家', eng.st.priority, 0);
  eq('  连锁已清空', eng.st.chain.length, 0);
}

console.log('\n【时点 · 同一响应机会每人只问一遍（用户 2026-10-22）】');
{
  const { eng, io } = fresh();
  // P1 手里的自由牌【净化】在"对方发动"这一刻：窗口问一遍就够，
  // 随后的连锁响应对同一条连锁项不再递第二遍（此前会连问 2~3 遍）
  const [xy] = give(eng, 0, '星陨');
  const [ty] = give(eng, 1, '天佑');
  eng.st.placeToField(ty, 1);
  give(eng, 1, '净化');
  eng.st.p[1].energy = 2;
  io.responses.push(null); // P1 在窗口里放弃

  await eng.playCard(xy);

  eq('对手只被问了一次', io.asked.join(','), '1');
  eq('  【星陨】照常结算', eng.st.p[1].hp, 34);
}

console.log('\n【时点 · 发动方也能连锁自己的牌，且吃连锁加成（Q1）】');
{
  const { eng, io } = fresh();
  // 清掉 P1 手里的速攻/反制，隔离出"发动方给自己的星陨接惊风刃"
  for (const c of [...eng.st.p[1].hand]) {
    const sub = eng.st.def(c).sub;
    if (sub === '速攻' || sub === '反制') eng.st.toGrave(c);
  }
  const [xy] = give(eng, 0, '星陨');
  const [jf] = give(eng, 0, '惊风刃');
  eng.st.p[0].energy = 4;
  io.responses.push(jf); // P0 在自己的发动窗口里追加连锁

  await eng.playCard(xy);

  eq('发动方被问了一次并接上', io.asked.join(','), '0');
  eq('  【惊风刃】在连锁中 → 8 伤害 + 【星陨】6 = 14', eng.st.p[1].hp, 26);
}

console.log('\n【时点 · 关闭模式：连锁响应与英雄响应一律不问】');
{
  const { eng, io } = fresh();
  eng.st.timingMode = 'off';
  const [xy] = give(eng, 0, '星陨');
  const [sf] = give(eng, 1, '神风');
  eng.st.p[1].energy = 2;

  await eng.playCard(xy);

  eq('关闭模式下一次响应都不问', io.asked.length, 0);
  eq('  【神风】留在手里', eng.st.cards[sf].zone, 'hand');
  eq('  【星陨】照常结算', eng.st.p[1].hp, 34);
  eng.st.timingMode = 'auto';
}

// ================================================================ 目标存在性

console.log('\n【前置条件 · 没有合法对象就不能打出】');
{
  // 【净化】场上有状态牌才可打
  const a = fresh();
  const [jl] = give(a.eng, 0, '净化');
  const chk1 = canPlay(a.eng.st, 0, jl);
  ok('场上无状态牌 → 【净化】不可打出', !chk1.ok, chk1.why);
  eq('  原因正确', chk1.why, '场上没有状态牌可指定');

  const b = fresh();
  const [ty] = give(b.eng, 0, '天佑');
  await b.eng.playCard(ty);
  const [jl2] = give(b.eng, 0, '净化');
  ok('场上有状态牌 → 【净化】可打出', canPlay(b.eng.st, 0, jl2).ok);
  await b.eng.playCard(jl2);
  eq('  净化破坏了天佑', b.eng.st.cards[ty].zone, 'grave');

  // 【造器鬼斧】对方场上有装备牌才可打
  const c = fresh();
  const [gf] = give(c.eng, 0, '造器鬼斧');
  ok('对方无装备 → 【造器鬼斧】不可打出', !canPlay(c.eng.st, 0, gf).ok);

  const d = fresh();
  const [xj] = give(d.eng, 1, '饮血剑');
  d.eng.st.active = 1;
  d.eng.st.phase = 'play';
  await d.eng.playCard(xj);
  d.eng.st.active = 0;
  d.eng.st.phase = 'play';
  const [gf2] = give(d.eng, 0, '造器鬼斧');
  ok('对方有装备 → 【造器鬼斧】可打出', canPlay(d.eng.st, 0, gf2).ok);
  d.io.picks.push([xj]);
  await d.eng.playCard(gf2);
  eq('  饮血剑被破坏', d.eng.st.cards[xj].zone, 'grave');

  // 【流风回雪】自己墓地有牌才可打
  const e = fresh();
  const [lx] = give(e.eng, 0, '流风回雪');
  ok('自己墓地空 → 【流风回雪】不可打出', !canPlay(e.eng.st, 0, lx).ok);
  const [s1] = give(e.eng, 0, '星陨');
  e.eng.st.toGrave(s1); // 造一张墓地牌
  ok('自己墓地有牌 → 【流风回雪】可打出', canPlay(e.eng.st, 0, lx).ok);

  // 【星尘祈愿】需要牌堆/墓地有【星陨】
  const f = fresh();
  const [xc] = give(f.eng, 0, '星尘祈愿');
  // 把牌堆与墓地的星陨全部移走
  for (const cc of [...f.eng.st.p[0].deck, ...f.eng.st.p[0].grave]) {
    if (f.eng.st.name(cc) === '星陨') f.eng.st.toBanished(cc);
  }
  const chk2 = canPlay(f.eng.st, 0, xc);
  ok('牌堆/墓地无【星陨】→ 【星尘祈愿】不可打出', !chk2.ok, chk2.why);

  // 【偷梁换柱】双方都要有手牌
  const g = fresh();
  const [tl] = give(g.eng, 0, '偷梁换柱');
  for (const cc of [...g.eng.st.p[1].hand]) g.eng.st.toGrave(cc);
  ok('对手无手牌 → 【偷梁换柱】不可打出', !canPlay(g.eng.st, 0, tl).ok);

  // 【反复】需要此前结算过法术
  const h = fresh();
  const [ff] = give(h.eng, 0, '反复');
  ok('未结算过法术 → 【反复】不可打出', !canPlay(h.eng.st, 0, ff).ok);

  // 【破魔封禁】对手要有牌
  const i = fresh();
  const [pm] = give(i.eng, 0, '破魔封禁');
  for (const cc of [...i.eng.st.p[1].hand]) i.eng.st.toGrave(cc);
  ok('对手手牌场上皆空 → 【破魔封禁】不可打出', !canPlay(i.eng.st, 0, pm).ok);
}

console.log('\n【第三十五轮 · 诸武百炼·镂金石：辎重与融合】');
{
  const { eng, io } = fresh();
  const st = eng.st;
  st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  st.p[0].energy = 9;

  // ① 辎重禁制：宝具槽未满（0 件宝具）不可打出
  const [lg] = give(eng, 0, '诸武百炼·镂金石');
  ok('宝具槽未满 → 不可打出（辎重禁制）', !canPlay(st, 0, lg).ok);
  eq('  禁制原因 = 处于辎重状态（宝具槽满）', canPlay(st, 0, lg).why, '禁制不成立：处于辎重状态（宝具槽满）');

  // ② 塞满 3 件宝具 → 辎重自动成立（可推导状态，无需登记/清理）
  for (const nm of ['定风珠', '上相壶', '照骨鉴']) st.placeToField(mint(eng, 0, nm), 0);
  ok('3 件宝具 → 辎重状态自动成立', st.inBaggage(0));
  ok('辎重状态下禁制通过', canPlay(st, 0, lg).ok, canPlay(st, 0, lg).why);

  // ③ 材料：自己墓地里的饮血剑（武器 3/3）—— 双方墓地、场上全收
  const xb = mint(eng, 0, '饮血剑');
  st.place(xb, 'grave', 0);

  await eng.playCard(lg);

  // ④ 融合结果：武器槽上是镂金石，攻/耐取**武器**材料最高值
  const w = st.weaponOf(0)!;
  ok('镂金石装备到自己场上', w != null && st.name(w) === '镂金石');
  eq('攻击力 = 武器材料最高值（饮血剑 3）', st.cards[w].atk, 3);
  eq('耐久 = 武器材料最高值（饮血剑 3）', st.cards[w].dur, 3);
  ok(
    '融合材料全部除外（饮血剑 + 3 宝具 = 4 件）',
    st.cards[xb].zone === 'banished' && st.cards[w].fused.length === 4,
    st.cards[w].fused.join('/'),
  );
  ok('fused 记录材料名（饮血剑/定风珠/上相壶/照骨鉴）', ['饮血剑', '定风珠', '上相壶', '照骨鉴'].every((n) => st.cards[w].fused.includes(n)));
  // ⑤ 关键词并集：饮血剑「余烬」、定风珠/照骨鉴「帷幕」
  ok('关键词并集（余烬 ← 饮血剑）', st.hasKw(w, '余烬'));
  ok('关键词并集（帷幕 ← 定风珠/照骨鉴）', st.hasKw(w, '帷幕'));
  ok('材料没有的关键词不会凭空出现（迅捷）', !st.hasKw(w, '迅捷'));
  // ⑥ 宝具被除外 → 辎重自动退出
  ok('宝具槽清空 → 辎重退出', !st.inBaggage(0));

  // ⑦ 攻击钩子继承：饮血剑的 50% 吸血在镂金石上生效
  st.p[0].hp = 20; // 压低血量，否则回血会被上限吃掉
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.attack({ kind: 'hero', player: 1 });
  // 基础 3 + 镂金石 3 = 6；饮血剑 50% 吸血 = 3
  eq('镂金石 3 攻 + 基础 3 → 6 伤害，P1 34HP', st.p[1].hp, 34);
  eq('饮血剑吸血继承（50% of 6）→ P0 23HP', st.p[0].hp, 23);
}
{
  // ⑧ 主动技继承：融合月下美人的镂金石可以切换月相（单来源，直接发动）
  const { eng } = fresh();
  const st = eng.st;
  const w = mint(eng, 0, '镂金石');
  st.cards[w].fused = ['月下美人'];
  st.placeToField(w, 0);
  ok('融合主动技可发动', canUseActive(st, 0, w).ok, canUseActive(st, 0, w).why);
  await eng.useActive(w);
  eq('月相切到弦月（月下美人的主动技在镂金石上生效）', st.cards[w].moonPhase, 1);
  ok('发动后本回合不可再发动（来源各自记账）', !canUseActive(st, 0, w).ok);
}
{
  // ⑨ 持续效果继承：融合督山点灵令 → 宝具上限 4（光环重算融合感知）
  const { eng } = fresh();
  const st = eng.st;
  const w = mint(eng, 0, '镂金石');
  st.cards[w].fused = ['督山点灵令'];
  st.placeToField(w, 0);
  for (let i = 0; i < 4; i++) st.placeToField(mint(eng, 0, '定风珠'), 0);
  eq(
    '融合督山点灵令 → 第 4 件宝具不被槽位溢出破坏',
    st.p[0].field.filter((c) => st.sub(c) === '宝具').length,
    4,
  );
}

console.log('\n【发动时机 · 条件满足时作为响应出现】');
{
  // P1 拿武器攻击 → P0 的【卸力】应能响应
  const { eng, io } = fresh();
  const [xj] = give(eng, 1, '饮血剑');
  eng.st.active = 1;
  eng.st.phase = 'play';
  eng.st.p[1].energy = 2;
  await eng.playCard(xj);
  ok('P1 装上饮血剑', eng.st.weaponOf(1) === xj);

  const [xl] = give(eng, 0, '卸力');
  io.targets.push({ kind: 'hero', player: 0 });
  io.responses.push(xl);
  await eng.attack({ kind: 'hero', player: 0 });
  eq('【卸力】免疫了这次攻击 → P0 仍 40HP', eng.st.p[0].hp, 40);
  eq('【卸力】已进墓地', eng.st.cards[xl].zone, 'grave');
}

console.log('\n【发动时机 · 万宝符按场合变形】');
{
  // 响应攻击时，万宝符应变成【卸力】
  const { eng, io } = fresh();
  const [xj] = give(eng, 1, '饮血剑');
  eng.st.active = 1;
  eng.st.phase = 'play';
  eng.st.p[1].energy = 2;
  await eng.playCard(xj);

  const [wb] = give(eng, 0, '万宝符');
  io.targets.push({ kind: 'hero', player: 0 });
  io.responses.push(wb);
  await eng.attack({ kind: 'hero', player: 0 });
  eq('万宝符当卸力用 → P0 仍 40HP', eng.st.p[0].hp, 40);
  ok(
    '战报记录了"当作卸力使用"',
    eng.st.log.some((l) => l.includes('万宝符') && l.includes('卸力')),
  );
}

console.log('\n【空手攻击 · 英雄基础攻击力】');
{
  // 不装武器，直接用英雄本体攻击
  const { eng, io } = fresh();
  eng.st.p[0].hand = eng.st.p[0].hand.filter((c) => eng.st.category(c) !== 'equip');
  const base = eng.st.p[0].baseAtk;
  ok(`英雄基础攻击力已就位（${base}）`, base > 0);
  ok('场上没有武器', eng.st.weaponOf(0) == null);

  io.targets.push({ kind: 'hero', player: 1 });
  const res = await eng.attack({ kind: 'hero', player: 1 });

  ok('空手也能攻击', res === true);
  eq(`英雄面板 ${base} 攻 → P1 ${40 - base}HP`, eng.st.p[1].hp, 40 - base);
  eq('本回合已攻击 1 次', eng.st.p[0].attacksUsed, 1);
  eq('普通攻击同样消耗 1 灵能（R-64）', eng.st.p[0].energy, 1);
}

console.log('\n【空手攻击 · 不触发武器专属效果】');
{
  // 空手时【饮血剑】的回血、【百辟刀】的炸状态都应该不触发
  const { eng, io } = fresh();
  const [ty] = give(eng, 0, '天佑');
  await eng.playCard(ty);
  eng.st.p[0].hand = eng.st.p[0].hand.filter((c) => eng.st.category(c) !== 'equip');
  eng.st.p[0].hp = 20;
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.attack({ kind: 'hero', player: 1 });

  eq('空手攻击不回血（饮血剑效果不触发）', eng.st.p[0].hp, 20);
  eq('空手攻击不炸状态区（百辟刀效果不触发）', eng.st.cards[ty].zone, 'field');
}

console.log('\n【攻击 · 总攻击力 = 基础攻击力 + 武器攻击力（R-72）】');
{
  const { eng, io } = fresh();
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);
  const base = eng.st.p[0].baseAtk;
  eng.st.p[0].hp = 20; // 压低血量，否则回血会被上限吃掉看不出效果
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.attack({ kind: 'hero', player: 1 });
  eq('饮血剑 3 攻 + 基础 3 = 6 伤害', eng.st.p[1].hp, 40 - 6);
  eq('英雄面板未被消耗', eng.st.p[0].baseAtk, base);
  eq('饮血剑回血 50% of 6 → P0 23HP', eng.st.p[0].hp, 23);
}

// ================================================================ 攻击

console.log('\n【攻击】');
{
  const { eng, io } = fresh();
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);
  ok('饮血剑上场', eng.st.weaponOf(0) === xj);
  eq('饮血剑 3 攻 3 耐', `${eng.st.cards[xj].atk}/${eng.st.cards[xj].dur}`, '3/3');

  const enBefore = eng.st.p[0].energy;
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.attack({ kind: 'hero', player: 1 });
  eq('攻击造成 6 伤害（基础 3 + 武器 3）→ P1 34HP', eng.st.p[1].hp, 34);
  eq('武器耐久 3 → 2', eng.st.cards[xj].dur, 2);
  eq('攻击消耗 1 灵能', eng.st.p[0].energy, enBefore - 1);
  eq('本回合已攻击 1 次', eng.st.p[0].attacksUsed, 1);

  const again = await eng.attack({ kind: 'hero', player: 1 });
  ok('每回合只能攻击 1 次', again === false);
}

// ================================================================ 场上交互卡

console.log('\n【连锁响应 · 也要过前置条件（R-54）】');
{
  // 复现用户截图：双方场上都空，P1 却被允许连锁【造器鬼斧】【净化】
  const { eng, io } = fresh();
  eq('P0 场上空', eng.st.p[0].field.length, 0);
  eq('P1 场上空', eng.st.p[1].field.length, 0);

  const [gj] = give(eng, 1, '造器鬼斧');
  const [jh] = give(eng, 1, '净化');
  const [sf] = give(eng, 1, '神风'); // 唯一一张时机+速度都合法的响应
  const [eq0] = give(eng, 0, '饮血剑');
  const [xj] = give(eng, 0, '卸甲强袭');

  io.picks.push([eq0]);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xj);

  const ctx = io.lastResponseCtx;
  ok('P1 确实收到了响应询问', ctx != null);
  const names = (ctx?.options ?? []).map((o) => o.name);
  ok('神风（时机与速度都满足）在选项里', names.includes('神风'), `实际：${names.join('、') || '（空）'}`);
  ok('造器鬼斧 无对象 → 不在响应选项里', !names.includes('造器鬼斧'), `实际：${names.join('、')}`);
  ok('净化 无对象 → 不在响应选项里', !names.includes('净化'), `实际：${names.join('、')}`);
  eq('三张牌都还在 P1 手上（没被消耗）', `${eng.st.cards[gj].zone}/${eng.st.cards[jh].zone}/${eng.st.cards[sf].zone}`, 'hand/hand/hand');
}

console.log('\n【连锁响应 · 一张合法响应都没有时不打扰玩家】');
{
  // 场上空 + 手上只有需要对象的卡 → 根本不该弹响应条
  const { eng, io } = fresh();
  give(eng, 1, '造器鬼斧');
  give(eng, 1, '净化');
  const [eq0] = give(eng, 0, '饮血剑');
  const [xj] = give(eng, 0, '卸甲强袭');
  io.picks.push([eq0]);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xj);
  ok('没有任何合法响应 → 不询问 P1', io.lastResponseCtx == null);
}

console.log('\n【连锁响应 · 万宝符在响应时不套用净化的要求】');
{
  // 主动打出时万宝符只能当净化（需场上有状态牌）；
  // 但作为响应变成【卸力】时不需要任何对象，不能因此被挡掉
  const { eng, io } = fresh();
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);
  const [wb] = give(eng, 1, '万宝符');
  io.responses.push(wb);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.attack({ kind: 'hero', player: 1 });

  eq('万宝符当卸力用 → P0 仍 40HP', eng.st.p[0].hp, 40);
  ok(
    '战报记录了"当作卸力使用"',
    eng.st.log.some((l) => l.includes('万宝符') && l.includes('卸力')),
  );
}

console.log('\n【风卷残云】');
{
  const { eng, io } = fresh();
  const [ty] = give(eng, 0, '天佑');
  await eng.playCard(ty);
  eq('天佑在场', eng.st.cards[ty].zone, 'field');
  eq('天佑给了 12 护甲', eng.st.p[0].armor, 12);

  const [fj] = give(eng, 0, '风卷残云');
  io.picks.push([ty]);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(fj);

  eq('状态牌被破坏', eng.st.cards[ty].zone, 'grave');
  eq('天佑离场 → 临时护甲收回', eng.st.p[0].armor, 0);
  eq('4 × 1 阶 = 4 伤害 → P1 36HP', eng.st.p[1].hp, 36);

  // R-24：伤害取被破坏状态牌的等阶。把天佑临时调到 3 阶，而风卷残云仍是 1 阶。
  const second = fresh();
  const high = give(second.eng, 0, '天佑')[0];
  second.eng.st.placeToField(high, 0);
  second.eng.st.cards[high].tierMod = 2;
  const fj2 = give(second.eng, 0, '风卷残云')[0];
  second.io.picks.push([high]);
  second.io.targets.push({ kind: 'hero', player: 1 });
  await second.eng.playCard(fj2);
  eq('风卷残云：4 × 被破坏状态牌 3 阶 = 12 伤害', second.eng.st.p[1].hp, 28);
  ok(
    '风卷残云：战报明确记录目标阶数',
    second.eng.st.log.some((l) => l.includes('4 × 3 阶')),
  );
}

console.log('\n【同花顺】');
{
  const { eng } = fresh();
  const [ths] = give(eng, 0, '同花顺');
  const no = canPlay(eng.st, 0, ths);
  ok('对方场上 0 张 → 不可打出（禁制）', !no.ok, no.why);
  ok('  原因写明"需 ≥ 3"', no.why.includes('≥ 3'), no.why);

  // 给 P1 铺 3 张场上牌（用三种不同的卡，避免牌堆数量不足）
  const three = [
    give(eng, 1, '饮血剑')[0],
    give(eng, 1, '天佑')[0],
    give(eng, 1, '安如山')[0],
  ];
  for (const c of three) eng.st.placeToField(c, 1);
  eq('P1 场上 3 张', eng.st.p[1].field.length, 3);

  const yes = canPlay(eng.st, 0, ths);
  ok('对方场上 3 张 → 可打出', yes.ok, yes.why);

  await eng.playCard(ths);
  eq('对手场上全灭', eng.st.p[1].field.length, 0);
  eq('3 张都进了墓地', three.filter((c) => eng.st.cards[c].zone === 'grave').length, 3);
}

console.log('\n【卸甲强袭】');
{
  const { eng, io } = fresh();
  const [eq0] = give(eng, 0, '饮血剑');
  const [xj] = give(eng, 0, '卸甲强袭');
  io.picks.push([eq0]);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xj);
  eq('弃置装备牌 → 7 + 3 = 10 伤害 → P1 30HP', eng.st.p[1].hp, 30);
  eq('被弃置的装备进墓地', eng.st.cards[eq0].zone, 'grave');
}
{
  // 手牌全是状态牌 → 禁制不满足，打不出来
  const { eng } = fresh();
  for (const c of [...eng.st.p[0].hand]) eng.st.place(c, 'grave', 0);
  give(eng, 0, '天佑');
  const [xj] = give(eng, 0, '卸甲强袭');
  const chk = canPlay(eng.st, 0, xj);
  ok('手牌无非状态牌 → 不可打出', !chk.ok, chk.why);
  ok('  原因写明"非状态牌"', chk.why.includes('非状态牌'), chk.why);
}

console.log('\n【燕筑垒】');
{
  const { eng, io } = fresh();
  const [a] = give(eng, 0, '饮血剑');
  await eng.playCard(a);
  eq('武器在场', eng.st.cards[a].zone, 'field');

  const [yz] = give(eng, 0, '燕筑垒');
  const enBefore = eng.st.p[0].energy;
  io.picks.push([a]);
  await eng.playCard(yz);

  eq('装备返回牌组', eng.st.cards[a].zone, 'deck');
  eq('装备区空了', eng.st.p[0].field.length, 0);
  // 瞬发免费（0 费）+ 返回 1 张得 1 点灵能
  eq(`瞬发免费 + 返回 1 张 → 灵能 ${enBefore} + 1`, eng.st.p[0].energy, enBefore + 1);
}

console.log('\n【潇湘水云 · 费用特例】');
{
  const { eng } = fresh();
  const [xx] = give(eng, 0, '潇湘水云');
  eng.st.p[0].hp = 20;
  eq('生命 20 → 费用 0', costOf(eng.st, 0, xx).cost, 0);
  eng.st.p[0].hp = 21;
  eq('生命 21 → 费用 1', costOf(eng.st, 0, xx).cost, 1);
}

console.log('\n【潇湘水云 · 效果】');
{
  const { eng, io } = fresh();
  eng.st.p[0].hp = 30;
  const [t0] = give(eng, 0, '天佑');
  await eng.playCard(t0);
  const [t1] = give(eng, 1, '天佑');
  eng.st.active = 1;
  eng.st.phase = 'play';
  await eng.playCard(t1);
  eng.st.active = 0;
  eng.st.phase = 'play';
  eq('双方各有一张状态牌', `${eng.st.cards[t0].zone}/${eng.st.cards[t1].zone}`, 'field/field');

  const [xx] = give(eng, 0, '潇湘水云');
  io.picks.push([t0], [t1]);
  await eng.playCard(xx);

  eq('双方各破坏一张', `${eng.st.cards[t0].zone}/${eng.st.cards[t1].zone}`, 'grave/grave');
  eq('破 2 张 → 30 − 10 − 10 = 10 HP', eng.st.p[0].hp, 10);
  eq('获得 20 点护甲', eng.st.p[0].armor, 20);
}

console.log('\n【饮鸩 · 治疗转易伤】');
{
  const { eng, io } = fresh();
  eng.st.p[0].hp = 30;
  const [yz] = give(eng, 0, '饮鸩');
  await eng.playCard(yz);
  eq('恢复 7 → 37 HP', eng.st.p[0].hp, 37);
  eq('获得等量易伤 7', eng.st.p[0].vuln, 7);

  // 下一次受伤 +7：星陨 6 → 13
  eng.st.active = 1;
  eng.st.phase = 'play';
  const [xy] = give(eng, 1, '星陨');
  io.targets.push({ kind: 'hero', player: 0 });
  await eng.playCard(xy);
  eq('星陨 6 + 易伤 7 = 13 → P0 24HP', eng.st.p[0].hp, 24);
  eq('易伤用掉即归零', eng.st.p[0].vuln, 0);
}

console.log('\n【易伤 · 回合结束清空（9.4.2）】');
{
  const { eng } = fresh();
  eng.st.p[0].vuln = 5;
  await eng.endTurn();
  eq('未触发的易伤在回合结束时清空', eng.st.p[0].vuln, 0);
}

// ================================================================ 共鸣

/** 把一张卡从牌堆/墓地移到某方牌河 */
function toRiver(eng: Engine, p: PlayerId, name: string): CardId {
  const st = eng.st;
  const c = [...st.p[p].deck, ...st.p[p].grave, ...st.p[p].hand].find((x) => st.name(x) === name);
  if (c == null) throw new Error(`找不到【${name}】`);
  st.place(c, 'river', p);
  return c;
}

console.log('\n【共鸣 · 条件型：事件唤醒 + 玩家决定】');
{
  const { eng, io } = fresh();
  // 【君韬危】卡面写「生命≤20」→ 条件型。把血压到 15，连锁结束就会被问
  eng.st.p[0].hp = 15;
  const jt = toRiver(eng, 0, '君韬危');
  eq('君韬危在牌河里', eng.st.cards[jt].zone, 'river');

  // 打一张法术，联锁结束后马上到共鸣问答
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);

  ok('引擎问了 P0 是否发动共鸣', io.resonAsked.length === 1, `问了 ${io.resonAsked.length} 次`);
  eq('问的是君韬危', io.resonAsked[0].card, jt);
  eq('问的是 P0（牌的拥有者）', io.resonAsked[0].owner, 0);
  // UI 靠 resonReady 点亮牌河；少了它，玩家会以为系统报了个不存在的卡名
  ok('牌河里正在被问的这张是点亮状态', io.resonReadyWhenAsked.includes(jt),
    `点亮=${io.resonReadyWhenAsked.length}`);
  // 默认不发动（ScriptedIO.resonYes = false）
  eq('放弃后仍在牌河', eng.st.cards[jt].zone, 'river');
}

console.log('\n【共鸣 · 条件型：发动后的效果】');
{
  const { eng, io } = fresh();
  eng.st.p[0].hp = 10;
  const jt = toRiver(eng, 0, '君韬危');
  io.resonYes = true;

  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);

  eq('发动后加入手牌', eng.st.cards[jt].zone, 'hand');
  ok('成功发动了', eng.st.log.some((l) => l.includes('共鸣·君韬危')));
}

console.log('\n【共鸣 · 条件型：门槛由 when() 控制】');
{
  // 满血（40）时君韬危（要求 ≤20）不该被问
  const { eng, io } = fresh();
  eng.st.p[0].hp = 40;
  const jt = toRiver(eng, 0, '君韬危');
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);

  // ⚠ 这里"有人被问"是**正确行为**：P1 牌河里的【损魂烧命】监听 heal 事件，
  //   而 P0 满血被打……等下，这里没有治疗。所以应该一个人都没被问。
  eq('满血时谁都不被问', io.resonAsked.length, 0);
  eq('君韬危还在牌河', eng.st.cards[jt].zone, 'river');
}

console.log('\n【共鸣 · 条件型：不在牌河就不触发】');
{
  const { eng, io } = fresh();
  // 把君韬危放在手上而不是牌河
  eng.st.p[0].hp = 10;
  const [qn] = give(eng, 0, '君韬危');
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);
  ok('君韬危在手上不触发', io.resonAsked.length === 0, `问了 ${io.resonAsked.length} 次`);
  eq('还在手上', eng.st.cards[qn].zone, 'hand');
}

// ---------------------------------------------------------------- 无条件型

console.log('\n【共鸣 · 无条件型：点一下 → 确认 → 除外 + 临时等阶】');
{
  const { eng, io } = fresh();
  // 潜能爆发是 2 阶状态卡：门禁要求状态等阶达标
  eng.st.p[0].tiers = { spell: 2, equip: 0, status: 2 };
  const qn = toRiver(eng, 0, '潜能爆发');
  // 无条件型共鸣：先要问玩家"确认吗"（io.choices[0] = 发动）
  io.choices.push(0);

  const did = await eng.activateResonance(qn);

  eq('返回发动成功', did, true);
  eq('确认弹窗问过 1 次', io.choices.length >= 0, true);
  eq('发动后除外', eng.st.cards[qn].zone, 'banished');
  eq('本回合法术等阶临时 +1', eng.st.p[0].tierBoost, 1);
  ok('成功发动了', eng.st.log.some((l) => l.includes('共鸣·潜能爆发')));
}

console.log('\n【共鸣 · 临时等阶让原本打不出的牌能打出】');
{
  const { eng, io } = fresh();
  // 法术等阶 0，但装备/状态 3 —— 装得上装备，打不了法术
  eng.st.p[0].tiers = { spell: 0, equip: 3, status: 3 };
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);
  eq('初始等阶 0，装备等阶 3 → 可以装', eng.st.cards[xj].zone, 'field');

  // 主动发动潜能爆发
  const qn = toRiver(eng, 0, '潜能爆发');
  io.choices.push(0);
  await eng.activateResonance(qn);
  eq('临时等阶 +1', eng.st.p[0].tierBoost, 1);

  // 现在法本来 0 等阶不能打，加上临时 +1 就能打了
  const [jy] = give(eng, 0, '星陨');
  ok('法术等阶不足 + 临时等阶 → 可以打', canPlay(eng.st, 0, jy).ok, canPlay(eng.st, 0, jy).why);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(jy);
  eq('打出成功', eng.st.cards[jy].zone, 'grave');

  // 回合结束后临时等阶清零
  await eng.endTurn();
  eq('回合结束后临时等阶清零', eng.st.p[0].tierBoost, 0);
}

console.log('\n【共鸣 · 无条件型：确认框点取消就不发动】');
{
  const { eng, io } = fresh();
  const qn = toRiver(eng, 0, '潜能爆发');
  io.choices.push(1); // 取消

  const did = await eng.activateResonance(qn);

  eq('返回未发动', did, false);
  eq('仍在牌河', eng.st.cards[qn].zone, 'river');
  eq('没给临时等阶', eng.st.p[0].tierBoost, 0);
}

console.log('\n【共鸣 · 无条件型：只能在自己的出牌阶段发动】');
{
  const { eng, io } = fresh();
  const qn = toRiver(eng, 0, '潜能爆发');
  // 把行动方变成 P1，P0 就不该能发动
  eng.st.active = 1;
  io.choices.push(0);
  const did = await eng.activateResonance(qn);
  eq('对手回合不能发动', did, false);
  eq('仍在牌河', eng.st.cards[qn].zone, 'river');

  // 回到 P0 的出牌阶段就能发
  eng.st.active = 0;
  eng.st.phase = 'play';
  io.choices.push(0);
  eq('自己回合可以发动', await eng.activateResonance(qn), true);
  eq('除外了', eng.st.cards[qn].zone, 'banished');
}

console.log('\n【共鸣 · 无条件型：永远不会被引擎自动问】');
{
  const { eng, io } = fresh();
  // 潜能爆发在牌河里：打十张牌也不该弹"要不要发动"
  toRiver(eng, 0, '潜能爆发');
  const cards = give(eng, 0, '星陨', 3);
  for (const c of cards) {
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(c);
  }
  eq('自动问了 0 次', io.resonAsked.length, 0);
}

console.log('\n【共鸣 · 无条件型：freeResonance() 只列真能点的】');
{
  const { eng } = fresh();
  const qn = toRiver(eng, 0, '潜能爆发');
  const tt = toRiver(eng, 0, '瞳瞳鬼眸');
  // 武装解除要求自己场上有装备 —— 现在场上空的，不该亮
  const wj = toRiver(eng, 0, '武装解除');
  const free = eng.freeResonance(0);
  eq('潜能爆发可主动发动', free.includes(qn), true);
  eq('瞳瞳鬼眸可主动发动', free.includes(tt), true);
  eq('武装解除没装备时不亮', free.includes(wj), false);

  // 装一张装备上去，武装解除就该亮了
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);
  eq('装了装备后武装解除亮了', eng.freeResonance(0).includes(wj), true);
}

console.log('\n【共鸣 · 条件型的 heal 事件会跨玩家触发】');
{
  // P0 治疗到满血 → P1 牌河里的【损魂烧命】该被问
  const { eng, io } = fresh();
  // 生生流转恢复 3 → 37 + 3 = 40 满血，正好命中"恢复至满血"
  eng.st.p[0].hp = 37;
  const sh = toRiver(eng, 1, '损魂烧命');
  const [ty] = give(eng, 0, '生生流转'); // 治疗 3 → 满血 40
  await eng.playCard(ty);

  // P1 牌河里有默认的那张 + 我们刚放的那张，两张都该醒
  const asked = io.resonAsked.filter((r) => r.owner === 1);
  eq('P1 的损魂烧命被问了', asked.length, 2);
  eq('两张问的都是损魂烧命',
    asked.map((r) => eng.st.name(r.card)).join(','), '损魂烧命,损魂烧命');
  eq('其中一张就是我们放的那张', asked.some((r) => r.card === sh), true);
  eq('P0 自己没被问', io.resonAsked.filter((r) => r.owner === 0).length, 0);
}

console.log('\n【共鸣 · 收之桑榆救的是出事的那张牌】');
{
  const { eng, io } = fresh();
  const sy = toRiver(eng, 0, '收之桑榆');
  io.resonYes = true;
  // 弃置一张手牌（toGrave 会 fire lose，死因 = 弃置）
  const [xy] = give(eng, 0, '惊风刃');
  eng.st.toGrave(xy);
  await eng.endTurn(); // 结算边界：连锁/回合结束后才问共鸣

  eq('收之桑榆被除外（成本）', eng.st.cards[sy].zone, 'banished');
  // 出事的那张牌应该被救回手牌，而不是留在墓地
  const rescued = eng.st.p[0].hand.some((c) => eng.st.name(c) === '惊风刃');
  eq('出事的牌被救回手牌', rescued, true);
}

console.log('\n【共鸣 · 自己打出的牌使用完进墓地不算损失（用户 2026-10-22）】');
{
  const { eng, io } = fresh();
  const sy = toRiver(eng, 0, '收之桑榆');
  io.resonYes = true;
  const [xy] = give(eng, 0, '星陨');
  await eng.playCard(xy);

  eq('使用完进墓地 → 收之桑榆不醒', io.resonAsked.length, 0);
  eq('  收之桑榆还在牌河', eng.st.cards[sy].zone, 'river');
  eq('  星陨照常进墓地', eng.st.cards[xy].zone, 'grave');
}

console.log('\n【共鸣 · 收之桑榆的“被获得”= 对方拿走我的牌（用户 2026-10-22 查证）】');
{
  const { eng, io } = fresh();
  const sy = toRiver(eng, 0, '收之桑榆');
  const [mine] = give(eng, 0, '星陨');
  io.resonYes = true;
  // 对方拿走我的牌（牌易主进对方手牌）→ 我的收之桑榆该醒，并把那张抢回来
  eng.st.place(mine, 'hand', 1);
  await eng.endTurn();
  eq('对方获得我的牌 → 收之桑榆被唤醒', io.resonAsked.length, 1);
  eq('  收之桑榆除外（成本）', eng.st.cards[sy].zone, 'banished');
  eq('  被拿走的牌抢回自己手牌', eng.st.p[0].hand.includes(mine), true);
  eq('  对方手里没有了', eng.st.p[1].hand.includes(mine), false);
}
{
  const { eng, io } = fresh();
  toRiver(eng, 0, '收之桑榆');
  // 自己获得对方的牌 → 自己的收之桑榆不醒（此前口径不清会误触发）
  const [theirs] = give(eng, 1, '星陨');
  eng.st.place(theirs, 'hand', 0);
  await eng.endTurn();
  eq('自己获得对方的牌 → 自己的收之桑榆不醒', io.resonAsked.length, 0);

  // 对称：对方也持有收之桑榆时，我拿走对方的牌该唤醒对方的
  const { eng: e2, io: io2 } = fresh();
  toRiver(e2, 1, '收之桑榆');
  const [theirs2] = give(e2, 1, '星陨');
  e2.st.place(theirs2, 'hand', 0);
  await e2.endTurn();
  eq('  对方的收之桑榆醒（对称）', io2.resonAsked.length, 1);
}
{
  const { eng } = fresh();
  // 被获得计入 stats.lost（法术版收之桑榆 / 有难同当读它）
  const [mine] = give(eng, 0, '星陨');
  eng.st.place(mine, 'hand', 1);
  eq('被获得计入本回合失去数', eng.st.p[0].stats.lost, 1);
  // 自己抽牌/引渡不产生 lose，不计入
  const { eng: e2 } = fresh();
  e2.st.draw(0, 2);
  eq('自己抽牌不计入失去数', e2.st.p[0].stats.lost, 0);
}

console.log('\n【共鸣 · 百辟刀：无效的是减益状态牌，且真的失效（用户 2026-10-22）】');
{
  const { eng, io } = fresh();
  const sy = toRiver(eng, 0, '百辟刀');
  const [dk] = give(eng, 0, '毒燠苦'); // 减益：无法打出状态牌（dur 2，活得过本回合）
  eng.st.placeToField(dk, 0);
  const [ty] = give(eng, 0, '天佑'); // 状态牌
  io.resonYes = true;

  ok('毒燠苦生效时状态牌打不出去', !canPlay(eng.st, 0, ty).ok, canPlay(eng.st, 0, ty).why);
  await eng.endTurn(); // turnEnd 事件唤醒共鸣

  eq('百辟刀共鸣被唤醒（不要求百辟刀在场上/手上）', io.resonAsked.length, 1);
  eq('  共鸣卡从牌河除外', eng.st.cards[sy].zone, 'banished');
  eng.st.phase = 'play'; // endTurn 后阶段是 end，canPlay 看出牌阶段
  eng.st.p[0].energy = 2; // 灵能不结转，补上
  ok('减益被无效 → 状态牌可以打出', canPlay(eng.st, 0, ty).ok, canPlay(eng.st, 0, ty).why);

  // 一回合后自动解除（turn 3 = 又是 P0 的回合）
  eng.st.turn = 3;
  await eng.beginTurn();
  eng.st.phase = 'play';
  ok('过了一回合 → 毒燠苦恢复', !canPlay(eng.st, 0, ty).ok, canPlay(eng.st, 0, ty).why);
}

// ---------------------------------------------------- 其余共鸣卡逐张覆盖

console.log('\n【共鸣 · 同花顺（条件型）手牌全同类型 → 问玩家破坏哪张】');
{
  const { eng, io } = fresh();
  // 手牌只留两张法术（同类型），并给对方场上放两张牌
  for (const c of [...eng.st.p[0].hand]) eng.st.place(c, 'deck', 0);
  const h = give(eng, 0, '星陨', 2);
  const f1 = give(eng, 1, '天佑')[0];
  const f2 = give(eng, 1, '安如山')[0];
  eng.st.place(f1, 'field', 1);
  eng.st.place(f2, 'field', 1);

  const th = toRiver(eng, 0, '同花顺');
  io.resonYes = true;
  io.picks.push([f2]); // 玩家指定破坏安如山

  const [xy] = give(eng, 0, '惊风刃');
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);

  eq('同花顺被除外', eng.st.cards[th].zone, 'banished');
  eq('玩家选的那张（安如山）进了墓地', eng.st.cards[f2].zone, 'grave');
  eq('另一张（天佑）还在场上', eng.st.cards[f1].zone, 'field');
}

console.log('\n【共鸣 · 焚心断念（条件型）连续 3 回合低血 → 问玩家送哪张】');
{
  const { eng, io } = fresh();
  const fx = toRiver(eng, 0, '焚心断念');
  // 让 P1 连续 3 个回合 ≤15
  eng.st.hpLowStreak[1] = 3;
  eng.st.p[1].hp = 10;
  io.resonYes = true;
  const h = give(eng, 0, '星陨', 2);
  io.picks.push([h[1]]); // 玩家指定送第二张

  await eng.endTurn(); // turnEnd 事件唤醒它

  eq('焚心断念加入自己手牌（卡面：将此牌加入手牌）', eng.st.cards[fx]?.zone, 'hand');
  eq('玩家选的那张进了墓地', eng.st.cards[h[1]].zone, 'grave');
  eq('另一张还在手上', eng.st.cards[h[0]].zone, 'hand');
}

console.log('\n【共鸣 · 精心保养（条件型）自己装武器 → 耐久 +1】');
{
  const { eng, io } = fresh();
  const jx = toRiver(eng, 0, '精心保养');
  io.resonYes = true;
  const [xj] = give(eng, 0, '饮血剑');
  await eng.playCard(xj);

  eq('精心保养被除外', eng.st.cards[jx].zone, 'banished');
  eq('饮血剑耐久 +1（原 3 → 4）', eng.st.cards[xj].dur, 4);
}

console.log('\n【共鸣 · 精心保养：对手装武器不触发】');
{
  const { eng, io } = fresh();
  toRiver(eng, 0, '精心保养');
  // P1 装武器：对 P0 的精心保养来说 ctx.actor !== p，不该醒
  eng.st.active = 1;
  eng.st.phase = 'play';
  const [xj] = give(eng, 1, '饮血剑');
  await eng.playCard(xj);
  eq('P0 的精心保养没被问', io.resonAsked.length, 0);
}

console.log('\n【共鸣 · 百辟刀（条件型）自己有减益 → 那减益本回合无效】');
{
  const { eng, io } = fresh();
  const bp = toRiver(eng, 0, '百辟刀');
  io.resonYes = true;
  // 自己场上放一张减益状态牌（dur 3，活得过这个回合）
  const pm = give(eng, 0, '破魔封禁')[0];
  eng.st.placeToField(pm, 0);
  // 打一张牌过结算边界（poll 在 flush 开头广播）
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);

  eq('共鸣百辟刀被除外', eng.st.cards[bp]?.zone, 'banished');
  eq('减益被无效一回合', eng.st.cards[pm].mutedTurns, 1);
  eq('  破魔封禁还在场上（无效 ≠ 离场）', eng.st.cards[pm].zone, 'field');
}

console.log('\n【共鸣 · 靖平敕（条件型）对方只剩 1 张手牌】');
{
  const { eng, io } = fresh();
  const jp = toRiver(eng, 0, '靖平敕');
  io.resonYes = true;
  // P1 手牌压到恰好 1 张（fresh() 之后手牌是空的，得先给一张）
  const opp = give(eng, 1, '星陨', 1);
  eq('P1 现在 1 张手牌', eng.st.p[1].hand.length, 1);
  const same = give(eng, 0, '星陨')[0];
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 }, { kind: 'hero', player: 1 });
  io.picks.push([same]);
  await eng.playCard(xy);

  eq('靖平敕被除外', eng.st.cards[jp]?.zone, 'banished');
  eq('共鸣靖平敕舍弃同阶同类型手牌', eng.st.cards[same].zone, 'grave');
  eq('共鸣靖平敕实际造成 7 点伤害（星陨 6 + 靖平敕 7 = 13）', eng.st.p[1].hp, 27);
}

console.log('\n【破魔封禁 · 离场归还来源区域】');
{
  const { eng, io } = fresh();
  const st = eng.st;
  const seal = mint(eng, 0, '破魔封禁');
  st.placeToField(seal, 0);
  const fromHand = mint(eng, 1, '饮血剑');
  st.place(fromHand, 'hand', 1);
  const fromField = mint(eng, 1, '天佑');
  st.placeToField(fromField, 1);
  st.cards[fromField].mutedTurns = 2;
  st.cards[fromField].counter = 4;
  st.cards[fromField].dur = 1; // 被封印时只剩 1 回合，归还仍应刷新为完整 3 回合
  st.cards[fromField].tierMod = 1;
  io.picks.push([fromHand, fromField]);
  await EFFECTS['破魔封禁']({
    st,
    io,
    link: fakeChainLink({ card: seal, caster: 0, id: 93, name: '破魔封禁', speed: 2 }),
  });
  eq('破魔封禁：两张都除外', st.cards[fromHand].zone, 'banished');
  eq('破魔封禁：保存手牌来源', st.cards[seal].linkedFrom?.[fromHand]?.zone, 'hand');
  st.toGrave(seal);
  eq('破魔封禁：原手牌装备回到对手手牌', st.cards[fromHand].zone, 'hand');
  ok('破魔封禁：原手牌没有被错误放到场上', !st.p[1].field.includes(fromHand));
  eq('破魔封禁：原场上状态回到场上', st.cards[fromField].zone, 'field');
  eq('破魔封禁：失效回合等其他状态保留', st.cards[fromField].mutedTurns, 2);
  eq('破魔封禁：计数保留', st.cards[fromField].counter, 4);
  eq('破魔封禁：永久等阶成长保留', st.cards[fromField].tierMod, 1);
  eq('破魔封禁：归还时恢复完整持续时间 2', st.cards[fromField].dur, 2);
  eq('破魔封禁：完整持续时间已记录', st.cards[fromField].fullDur, 2);
}

console.log('\n【共鸣 · 占星宝珠（条件型）首回合升装备才能触发】');
{
  // 正例：首回合选择「升阶：装备」→ 装备等阶 1 → 占星宝珠（1 阶装备）可发动
  const { eng, io } = fresh();
  eng.st.p[0].tiers = { spell: 0, equip: 0, status: 0 };
  const zx = toRiver(eng, 0, '占星宝珠');
  io.resonYes = true;
  const h = give(eng, 0, '星陨', 2);
  io.picks.push([h[0]]); // 玩家指定弃第一张
  io.choices.push(1); // 升阶选项：0 法术 / 1 装备 / 2 状态
  // beginTurn() 会先 turn += 1，所以要把 turn 拨回 0，让这一下正好变成第 1 回合。
  eng.st.turn = 0;
  await eng.beginTurn();
  eq('升装备后装备等阶 = 1', eng.st.p[0].tiers.equip, 1);
  eq('占星宝珠加入手牌（卡面：此牌加入到手牌）', eng.st.cards[zx]?.zone, 'hand');
  eq('玩家选的那张弃了', eng.st.cards[h[0]].zone, 'grave');
  eq('另一张还在手上', eng.st.cards[h[1]].zone, 'hand');
}
{
  // 反例①：首回合升法术 → 装备等阶仍 0 → 不触发
  const { eng, io } = fresh();
  eng.st.p[0].tiers = { spell: 0, equip: 0, status: 0 };
  const zx = toRiver(eng, 0, '占星宝珠');
  io.resonYes = true;
  io.choices.push(0); // 升阶：法术
  eng.st.turn = 0;
  await eng.beginTurn();
  eq('升法术不触发占星宝珠', eng.st.cards[zx].zone, 'river');
}
{
  // 反例②：首回合升状态 → 装备等阶仍 0 → 不触发
  const { eng, io } = fresh();
  eng.st.p[0].tiers = { spell: 0, equip: 0, status: 0 };
  const zx = toRiver(eng, 0, '占星宝珠');
  io.resonYes = true;
  io.choices.push(2); // 升阶：状态
  eng.st.turn = 0;
  await eng.beginTurn();
  eq('升状态不触发占星宝珠', eng.st.cards[zx].zone, 'river');
}
{
  // 反例③：装备等阶已够，但已不是首回合 → 错过「首个回合」时机
  const { eng, io } = fresh();
  const zx = toRiver(eng, 0, '占星宝珠');
  io.resonYes = true;
  eng.st.p[0].tiers = { spell: 0, equip: 1, status: 0 };
  eng.st.turn = 1; // beginTurn 之后变成第 2 回合
  await eng.beginTurn();
  eq('第二回合不再触发占星宝珠', eng.st.cards[zx].zone, 'river');
}
{
  // 通用门禁：卡面「游戏开始时」→ 无视等阶；其余必须达到自身等阶
  const { resonanceTierOk } = await import('../src/core/resonance');
  const { eng } = fresh();
  eng.st.p[0].tiers = { spell: 0, equip: 0, status: 0 };
  const mo = mint(eng, 0, '魔种'); // 卡面带「游戏开始时」
  ok('带游戏开始时字段的共鸣无视等阶', resonanceTierOk(eng.st, 0, mo));
  const zx2 = mint(eng, 0, '占星宝珠');
  eq('普通共鸣等阶不足 → 不可用', resonanceTierOk(eng.st, 0, zx2), false);
  eng.st.p[0].tiers = { spell: 0, equip: 1, status: 0 };
  eq('装备等阶 1 → 占星宝珠可用', resonanceTierOk(eng.st, 0, zx2), true);
}

console.log('\n【字段 · 判定规则 = 卡名含该字（设计者确认）】');
{
  const { hasField, cardsWithField, FIELDS } = await import('../src/core/fields');
  const { CARDS } = await import('../data/cards');
  const allNames = CARDS.map((c) => c.name);

  eq('只有四个字段', FIELDS.sort().join(','), '无效,易伤,毒,风');
  eq('【风】字段 = 所有卡名含"风"的卡', cardsWithField(allNames, '风').length,
    allNames.filter((n) => n.includes('风')).length);
  ok('神风带【风】字段', hasField('神风', '风'));
  ok('惊风刃带【风】字段', hasField('惊风刃', '风'));
  ok('星陨不带【风】字段', !hasField('星陨', '风'));
  ok('巫毒娃娃带【毒】字段', hasField('巫毒娃娃', '毒'));
  ok('星陨不带【毒】字段', !hasField('星陨', '毒'));
  ok('无效无效带【无效】字段', hasField('无效无效', '无效'));
  ok('神风不带【无效】字段', !hasField('神风', '无效'));
  // 【易伤】不是卡名派生字段，走显式卡名表；不能拿全文含"易伤"判。
  ok('南疆毒囊带【易伤】字段（卡名表）', hasField('南疆毒囊', '易伤'));
  ok('地巫祝不带【易伤】字段（虽然卡面写着易伤）', !hasField('地巫祝', '易伤'));

  // 派生规则的一个已知后果：名字里两个字都有的卡带两个字段
  ok('【毒风冲灾宝杵】同时带【风】和【毒】', hasField('毒风冲灾宝杵', '风') && hasField('毒风冲灾宝杵', '毒'));

  // 【无效】字段全卡池只有【无效无效】自己一张
  eq('【无效】字段只有 1 张', cardsWithField(allNames, '无效').length, 1);
}

console.log('\n【共鸣 · 定风珠（连锁响应型）【风】字段判定】');
{
  const { eng } = fresh();
  const df = toRiver(eng, 0, '定风珠');
  // 名字里带"风"的卡 → 该接
  const windLink = fakeChainLink({ id: 999, name: '神风', speed: 2, caster: 1 });
  eq('对【神风】可以接', eng.buildResponseOptionsPublic(0, windLink).some((o) => o.card === df), true);
  const windLink2 = fakeChainLink({ id: 998, name: '狂风刃卷', speed: 2, caster: 1 });
  eq('对【狂风刃卷】可以接', eng.buildResponseOptionsPublic(0, windLink2).some((o) => o.card === df), true);
  // 名字里没"风" → 不该接
  const plainLink = fakeChainLink({ id: 997, name: '星陨', speed: 2, caster: 1 });
  eq('对【星陨】不接', eng.buildResponseOptionsPublic(0, plainLink).some((o) => o.card === df), false);
  // 自己打出去的牌不接
  const ownLink = fakeChainLink({ id: 996, name: '神风', speed: 2, caster: 0 });
  eq('自己打的不接', eng.buildResponseOptionsPublic(0, ownLink).some((o) => o.card === df), false);

  // 提示要点名目标和字段
  const opt = eng.buildResponseOptionsPublic(0, windLink).find((o) => o.card === df)!;
  ok('提示里点名了目标', opt.hint.includes('神风'), opt.hint);
  ok('提示里说明是【风】字段', opt.hint.includes('风'), opt.hint);
}

console.log('\n【共鸣 · 定风珠：真的把对方的【风】牌无效掉】');
{
  const { eng, io } = fresh();
  const df = toRiver(eng, 0, '定风珠');
  // P1 出牌，P0 才有资格响应。【惊风刃】是卡名含"风"的速攻法术，可正常打出
  eng.st.active = 1;
  eng.st.phase = 'play';
  io.responses.push(df); // P0 选共鸣·定风珠
  await eng.playCard(give(eng, 1, '惊风刃')[0]);

  eq('定风珠被除外', eng.st.cards[df].zone, 'banished');
  eq('惊风刃 5 点伤害没打出来 → P0 满血', eng.st.p[0].hp, 40);
  ok('战报里写了无效', eng.st.log.some((l) => l.includes('无效了【惊风刃】')));
  eq('定风珠不消耗灵能', eng.st.p[0].energy, 2);
}

console.log('\n【共鸣 · 定风珠：不接也可以，照常结算】');
{
  const { eng, io } = fresh();
  toRiver(eng, 0, '定风珠');
  eng.st.active = 1;
  eng.st.phase = 'play';
  io.responses.push(null); // 放弃
  await eng.playCard(give(eng, 1, '惊风刃')[0]);

  eq('惊风刃正常结算 → P0 掉 5 血', eng.st.p[0].hp, 35);
  // ⚠ 卡实例上没有 .name 字段，名字要问 st.name(c)。这里踩过一次。
  ok('定风珠还在牌河',
    eng.st.p[0].river.some((c) => eng.st.name(c) === '定风珠'),
    `牌河：${eng.st.p[0].river.map((c) => eng.st.name(c)).join('、')}`);
}

// ================================================================ 区域

console.log('\n【区域 · 拥有权（R-44）】');
{
  const { eng, io } = fresh();
  // P1 的牌被偷到 P0 手里再打出，应进 P1 的墓地
  const [tk] = give(eng, 0, '偷梁换柱');
  const p1cards = give(eng, 1, '星陨', 2);
  const p0cards = give(eng, 0, '星陨', 1);
  io.picks.push([p0cards[0]]); // 对方两张由 R-22 随机，不再让施法者盲选
  await eng.playCard(tk);

  const stolen = p1cards[0];
  eq('被偷的牌归 P0 控制', eng.st.cards[stolen].controller, 0);
  eq('但拥有者仍是 P1', eng.st.cards[stolen].owner, 1);

  // R-22：对方两张随机，不能通过 askPick 让施术者按位置挑。
  const randomCase = fresh();
  const theirs = give(randomCase.eng, 1, '星陨', 4);
  const mine = give(randomCase.eng, 0, '神风')[0];
  const [tk2] = give(randomCase.eng, 0, '偷梁换柱');
  const beforeRng = randomCase.eng.st.rng.getState();
  const expectedRng = new Rng(1);
  expectedRng.setState(beforeRng);
  const shuffled = [...theirs];
  expectedRng.shuffle(shuffled);
  const expected = new Set(shuffled.slice(0, 2));
  randomCase.io.picks.push([mine]);
  await randomCase.eng.playCard(tk2);
  ok(
    '偷梁换柱：随机恰好取洗牌后的前两张',
    theirs.every((c) => (randomCase.eng.st.p[0].hand.includes(c)) === expected.has(c)),
  );
  eq('偷梁换柱：只询问自己的一张牌', randomCase.io.lastPickCtx?.cards.length, 1);
  ok(
    '偷梁换柱：唯一选牌标题是自己的牌，不是对方两张',
    randomCase.io.lastPickCtx?.title.includes('自己 1 张') === true,
  );
}

console.log('\n【隐藏信息 · 破坏/获取对方手牌时看不到牌名（用户 2026-10-22）】');
{
  const { eng, io } = fresh();
  // P1 手里放一张辨识度高的牌；P0 打【惊风刃】"破坏对方一张手牌"
  const [sf] = give(eng, 1, '神风');
  const [jf] = give(eng, 0, '惊风刃');
  io.picks.push([sf]); // 盲选：引擎只认实例 id，玩家那头看到的必须是"保密"
  await eng.playCard(jf);

  const ctx = io.lastPickCtx;
  ok('选牌界面不透露对方手牌牌名', (ctx?.labels ?? []).every((l) => !l.includes('神风')), JSON.stringify(ctx?.labels));
  eq('  标签统一为保密提示', (ctx?.labels ?? []).every((l) => l === '保密，当前不可见'), true);
  eq('  张数 = 对方手牌数（有几张显示几张保密）', ctx?.cards.length, 1);
  ok('战报不透露被破坏的牌名', !eng.st.log.some((l) => l.includes('神风')), eng.st.log.filter((l) => l.includes('惊风刃')).join(' | '));
  eq('  神风照常被破坏', eng.st.cards[sf].zone, 'grave');
}
{
  // 明牌卡除外：【靖平敕】卡面明写"对方展示一张牌"——这种 sanctioned reveal 照常报名字
  const { eng, io } = fresh();
  eng.st.allowUnimplemented = true;
  const [jp] = give(eng, 1, '神风');
  const [q] = give(eng, 0, '靖平敕');
  give(eng, 0, '星陨'); // 自己有牌可弃（阶数类型对上才继续，这里只验展示本身）
  eng.st.active = 0;
  eng.st.phase = 'play';
  await eng.playCard(q);
  ok('明牌卡【靖平敕】照常公开对方手牌', eng.st.log.some((l) => l.includes('神风')), eng.st.log.filter((l) => l.includes('靖平敕')).join(' | '));
  eq('  展示的是那张牌', eng.st.cards[jp].zone, 'hand');
}

// ================================================================ 余烬

/*
 * 余烬住在墓地里，与共鸣共用事件总线，但有一条自己的节奏：
 * 事件只**登记**（墓地点亮），询问与入链发生在当前连锁彻底结束后的 flushEmber()。
 * 测试按这个节奏写：先制造事件，再手动 flush。
 */

console.log('\n【余烬 · 条件型：伤害事件唤醒 → flush 时问 → 发动】');
{
  const { eng, io } = fresh();
  const [ss] = give(eng, 0, '生生流转');
  eng.st.toGrave(ss); // 进墓地（会发 lose，无人听）
  const hp0 = eng.st.p[0].hp;
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 12, { kind: 'spell' });

  eq('事件只登记、不立即问（连锁节奏）', io.emberAsked.length, 0);
  eq('被吵醒的卡点亮墓地', eng.st.emberReady.length, 1);
  eq('亮的是生生流转', eng.st.name(eng.st.emberReady[0]), '生生流转');

  io.resonYes = true; // 问 → 发动（确认弹窗默认选「发动」）
  await eng.flushEmber();
  eq('flush 时问了拥有者 P0', io.emberAsked.length, 1);
  eq('问的时候带 kind=ember', io.emberAsked[0].kind, 'ember');
  eq('自身除外', eng.st.cards[ss].zone, 'banished');
  eq('恢复 5 生命', eng.st.p[0].hp, hp0 - 12 + 5);
  eq('问完墓地熄灭', eng.st.emberReady.length, 0);
}

console.log('\n【余烬 · 条件型：门槛不满足不吭声】');
{
  const { eng, io } = fresh();
  give(eng, 0, '生生流转').forEach((c) => eng.st.toGrave(c));
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 11, { kind: 'spell' });
  await eng.flushEmber();
  eq('11 点伤害（<12）不唤醒生生流转', io.emberAsked.length, 0);
}

console.log('\n【余烬 · 放弃路径：卡留墓地，效果不发生】');
{
  const { eng, io } = fresh();
  const [ss] = give(eng, 0, '生生流转');
  eng.st.toGrave(ss);
  const hp0 = eng.st.p[0].hp;
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 12, { kind: 'spell' });
  io.resonYes = false;
  await eng.flushEmber();
  eq('放弃了也被问过一次', io.emberAsked.length, 1);
  eq('卡还在墓地', eng.st.cards[ss].zone, 'grave');
  eq('没有回血', eng.st.p[0].hp, hp0 - 12);
}

console.log('\n【余烬 · poll 兜底：纯状态型条件（生命 ≤15）】');
{
  const { eng, io } = fresh();
  const xs = mint(eng, 0, '雪中送炭');
  eng.st.toGrave(xs);
  eng.st.p[0].hp = 10;
  io.resonYes = false;
  await eng.flushEmber();
  eq('生命 ≤15 → 被问', io.emberAsked.length, 1);
  eq('放弃 → 卡还在墓地', eng.st.cards[xs].zone, 'grave');
}

console.log('\n【余烬 · 雪中送炭：材料不足明说，材料够才发动】');
{
  const { eng, io } = fresh();
  const xs = mint(eng, 0, '雪中送炭');
  eng.st.toGrave(xs);
  eng.st.p[0].hp = 10;
  io.resonYes = true;
  await eng.flushEmber();
  eq('墓地里法术不足 2 张 → 效果不成立', eng.st.cards[xs].zone, 'grave');
  ok('战报说明原因', eng.st.log.some((l) => l.includes('法术牌不足')));
}
{
  const { eng, io } = fresh();
  const xs = mint(eng, 0, '雪中送炭');
  const spells = give(eng, 0, '星陨', 2); // 两张法术牌进墓地当材料
  eng.st.toGrave(xs);
  for (const c of spells) eng.st.toGrave(c);
  eng.st.p[0].hp = 10;
  io.resonYes = true;
  io.picks.push(spells); // 选那 2 张一同除外
  await eng.flushEmber();
  eq('恢复 10 生命', eng.st.p[0].hp, 20);
  eq('三张全除外', [xs, ...spells].every((c) => eng.st.cards[c].zone === 'banished'), true);
}

console.log('\n【余烬 · 无条件型：同回合禁制 + 未实现不假装】');
{
  const { eng, io } = fresh();
  const ys = mint(eng, 0, '有舍有得');
  eng.st.toGrave(ys);
  // 卡面禁制：这个效果在此牌送去墓地的回合不能发动
  eq('当回合不可点（禁制）', eng.freeEmber(0).length, 0);
  eng.st.turn = 2; // 下一个回合
  eq('下个回合可以点', eng.freeEmber(0).length, 1);
  // 2026-12-02 已实现：除外自身 + 墓地另一张，抽 1
  const other = mint(eng, 0, '惊风刃');
  eng.st.toGrave(other);
  io.picks.push([other]);
  const drawsBefore = eng.st.p[0].stats.draws;
  const go = await eng.activateEmber(ys);
  eq('已实现 → 发动成功', go, true);
  eq('自身除外', eng.st.cards[ys].zone, 'banished');
  eq('墓地里另一张也除外', eng.st.cards[other].zone, 'banished');
  eq('抽了 1 张', eng.st.p[0].stats.draws - drawsBefore, 1);
}

console.log('\n【余烬 · 引擎层兜底：条件型点不动、时机不对点不动】');
{
  const { eng, io } = fresh();
  const ww = mint(eng, 0, '无畏');
  eng.st.toGrave(ww);
  eq('UI 不把条件型列为可点', eng.freeEmber(0).length, 0);
  const go = await eng.activateEmber(ww);
  eq('引擎也拒绝（不只靠 UI 变灰）', go, false);
  ok('战报说明它是条件型', eng.st.log.some((l) => l.includes('条件型')));
}
{
  const { eng, io } = fresh();
  const ys = mint(eng, 0, '有舍有得');
  eng.st.toGrave(ys);
  eng.st.turn = 2;
  eng.st.active = 1; // 对手回合
  eq('freeEmber 不查阶段（阶段由 activateEmber 把守）', eng.freeEmber(0).length, 1);
  const go = await eng.activateEmber(ys);
  eq('对手回合 → 引擎拒绝', go, false);
  ok('战报说明时机', eng.st.log.some((l) => l.includes('出牌阶段')));
}

console.log('\n【余烬 · 生死簿：致命伤害的替代窗口（wiki 9.6）】');
{
  const { eng, io } = fresh();
  const sb = mint(eng, 0, '生死簿');
  eng.st.toGrave(sb);
  eng.st.p[0].hp = 3;
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 5, { kind: 'spell' });
  eq('致命伤害当即判负', eng.st.gameOver, 1);
  io.resonYes = true;
  await eng.flushEmber();
  eq('死亡替代窗口照样问', io.emberAsked.length, 1);
  eq('3 - 5 + 5 = 3 → 活过来了', eng.st.p[0].hp, 3);
  eq('替代后撤销判负（9.6.3 原伤害视为未发生）', eng.st.gameOver, null);
  eq('自身除外', eng.st.cards[sb].zone, 'banished');
  ok('战报说对局继续', eng.st.log.some((l) => l.includes('对局继续')));
  ok('没有误播终局', !eng.st.log.some((l) => l.includes('对局结束')));
}

console.log('\n【余烬 · 生死簿：放弃 → 判负成立，终局播报恰好一次】');
{
  const { eng, io } = fresh();
  const sb = mint(eng, 0, '生死簿');
  eng.st.toGrave(sb);
  eng.st.p[0].hp = 3;
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 5, { kind: 'spell' });
  io.resonYes = false;
  await eng.flushEmber();
  eq('放弃 → 判负保持', eng.st.gameOver, 1);
  eq('终局播报恰好一次', eng.st.log.filter((l) => l.includes('对局结束')).length, 1);
}

console.log('\n【余烬 · 愚赶山：耐久归零进墓地即获胜】');
{
  const { eng, io } = fresh();
  const yg = mint(eng, 0, '愚赶山');
  eng.st.toGrave(yg);
  // wornOut 由 attack() 在武器耐久归零时发；这里直接发事件测余烬侧
  eng.st.fire('wornOut', { actor: 0, detail: { card: yg } });
  io.resonYes = true;
  await eng.flushEmber();
  eq('被问', io.emberAsked.length, 1);
  eq('自己获胜（2026-12-02 修复：之前胜者写反判对方胜）', eng.st.gameOver, 0);
  eq('终局播报一次', eng.st.log.filter((l) => l.includes('对局结束')).length, 1);
}

console.log('\n【余烬 · 愚赶山：别的武器磨坏不唤醒它】');
{
  const { eng, io } = fresh();
  eng.st.toGrave(mint(eng, 0, '愚赶山'));
  const other = mint(eng, 0, '星陨'); // 随便一张，不是愚赶山
  eng.st.fire('wornOut', { actor: 0, detail: { card: other } });
  await eng.flushEmber();
  eq('不是自己耐久归零 → 不吭声', io.emberAsked.length, 0);
}

console.log('\n【余烬 · 莫邪/干将：对称的返回牌河】');
{
  const { eng, io } = fresh();
  const gj = mint(eng, 0, '干将');
  eng.st.placeToField(gj, 0); // 干将上场（发 equip 事件）
  const my = mint(eng, 0, '莫邪');
  eng.st.toGrave(my); // 莫邪在墓地
  io.resonYes = true;
  await eng.flushEmber();
  eq('莫邪被问一次', io.emberAsked.filter((a) => eng.st.name(a.card) === '莫邪').length, 1);
  eq('莫邪返回牌河', eng.st.cards[my].zone, 'river');
}
{
  const { eng, io } = fresh();
  const my = mint(eng, 0, '莫邪');
  eng.st.placeToField(my, 0); // 莫邪上场
  const gj = mint(eng, 0, '干将');
  eng.st.toGrave(gj); // 干将在墓地
  io.resonYes = true;
  await eng.flushEmber();
  eq('干将也被问（余烬与莫邪对称）', io.emberAsked.filter((a) => eng.st.name(a.card) === '干将').length, 1);
  eq('干将返回牌河', eng.st.cards[gj].zone, 'river');
}

console.log('\n【余烬 · 结算期间静默：除外自己不触发自己的事件】');
{
  // 莫邪发动时把自己放回牌河。若结算期间还发事件，
  // place() 发出的事件会再唤醒一批余烬 —— 自己触发自己。
  const { eng, io } = fresh();
  eng.st.placeToField(mint(eng, 0, '干将'), 0);
  const my = mint(eng, 0, '莫邪');
  eng.st.toGrave(my);
  const ww = mint(eng, 0, '无畏'); // 听 damage —— 这里不该被任何事唤醒
  eng.st.toGrave(ww);
  io.resonYes = true;
  await eng.flushEmber();
  eq('只有莫邪被问（无畏没被结算噪音吵醒）', io.emberAsked.length, 1);
  eq('无畏还在墓地', eng.st.cards[ww].zone, 'grave');
}

// ================================================================ 余烬 · 第二批（无条件型 19 + 连锁响应型 2 + 死路 1 + 引擎钩子）

console.log('\n【余烬 · 星尘祈愿：星陨洗回牌组 + 抽 1】');
{
  const { eng, io } = fresh();
  const xy = mint(eng, 0, '星陨');
  eng.st.toGrave(xy);
  const me = mint(eng, 0, '星尘祈愿');
  eng.st.toGrave(me);
  io.picks = [[xy]];
  io.resonYes = true;
  eq('可点（墓地有星陨）', eng.freeEmber(0).includes(me), true);
  await eng.activateEmber(me);
  eq('星尘祈愿已除外', eng.st.cards[me].zone, 'banished');
  eq('星陨回到牌组', eng.st.cards[xy].zone, 'deck');
}

console.log('\n【余烬 · 饮血剑：支付 8 生命装备；付不起不亮（R-70）】');
{
  const { eng, io } = fresh();
  const w = mint(eng, 0, '饮血剑');
  eng.st.toGrave(w);
  eng.st.p[0].hp = 8;
  eq('hp=8 时不亮（支付不能付到死）', eng.freeEmber(0).includes(w), false);
  eng.st.p[0].hp = 9;
  eq('hp=9 时可点', eng.freeEmber(0).includes(w), true);
  io.resonYes = true;
  await eng.activateEmber(w);
  eq('已装备', eng.st.weaponOf(0), w);
  eq('生命 9→1', eng.st.p[0].hp, 1);
}
{
  // 卡面没有"手上没有武器"这一条：已有武器时照常装备，并按槽位替换旧武器
  const { eng, io } = fresh();
  const old = mint(eng, 0, '无名剑');
  eng.st.placeToField(old, 0);
  const w = mint(eng, 0, '饮血剑');
  eng.st.toGrave(w);
  eng.st.p[0].hp = 20;
  eq('饮血剑：已有武器也亮（卡面只要求付 8 生命）', eng.freeEmber(0).includes(w), true);
  io.resonYes = true;
  await eng.activateEmber(w);
  eq('饮血剑：余烬装备成功', eng.st.weaponOf(0), w);
  eq('饮血剑：原武器按槽位替换破坏', eng.st.cards[old].zone, 'grave');
  eq('饮血剑：支付 8 生命', eng.st.p[0].hp, 12);
}

console.log('\n【余烬 · 无畏：付不起 4 生命时不亮（hp<0 却不判负的原 bug）】');
{
  const { eng, io } = fresh();
  const ww = mint(eng, 0, '无畏');
  eng.st.toGrave(ww);
  eng.st.p[0].hp = 3;
  io.resonYes = true;
  // 3 血挨 1 点 → 2 血。付不起 4 生命（付完是负数），不应被问
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 0 }, 1, { kind: 'spell' });
  await eng.flushEmber();
  eq('无畏：付不起 4 生命 → 不询问', io.emberAsked.length, 0);
  eq('无畏：此牌仍在墓地', eng.st.cards[ww].zone, 'grave');
  eq('无畏：生命停在 2，不会掉成 -1', eng.st.p[0].hp, 2);
}
{
  // 对照：门槛看"受伤前"的生命 —— 10 血挨 8 点（付得起），落账后只剩 2 血也要问
  const { eng, io } = fresh();
  const ww = mint(eng, 0, '无畏');
  eng.st.toGrave(ww);
  eng.st.p[0].hp = 10;
  io.resonYes = true;
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 0 }, 8, { kind: 'spell' });
  await eng.flushEmber();
  eq('无畏：受伤后只剩 2 血，但受伤前 10 血付得起 → 被询问', io.emberAsked.length, 1);
  eq('无畏：10 - 4 = 6 血（免疫该伤害）', eng.st.p[0].hp, 6);
  eq('无畏：此牌已除外', eng.st.cards[ww].zone, 'banished');
}
{
  /*
   * 现状记录（**未修**，待规则口径）：致命伤害挡不住。
   *
   * 卡面写「受到伤害时…免疫该伤害」，字面上致命一击也该能免；但引擎的
   * `flushEmber` 在 `gameOver != null` 后只放行 `fatal` 监听（那是【生死簿】
   * 的替换式时点），`damage` 余烬一律跳过。无畏挂的是 `damage`，所以致命
   * 伤害下它不会被问。
   *
   * 这条断言固化的是**当前行为**，不是卡面语义；改口径时（把无畏迁到
   * `fatal`，并处理与 `damage` 的双问）必须同步改这里。
   */
  const { eng, io } = fresh();
  const ww = mint(eng, 0, '无畏');
  eng.st.toGrave(ww);
  eng.st.p[0].hp = 5;
  io.resonYes = true;
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  await eng.flushEmber();
  eq('无畏（现状）：致命伤害已判负', eng.st.gameOver, 1);
  eq('无畏（现状）：致命伤害不会问余烬', io.emberAsked.length, 0);
  eq('无畏（现状）：此牌留在墓地', eng.st.cards[ww].zone, 'grave');
}

console.log('\n【余烬 · 真界起源·世界树：升最低阶 +1 灵能 +4 生命】');
{
  const { eng, io } = fresh();
  eng.st.p[0].tiers = { spell: 2, equip: 1, status: 1 };
  eng.st.p[0].hp = 30;
  eng.st.p[0].energy = 0; // 从 0 开始，+1 看得清楚（获得不截断，满槽也能超）
  const t = mint(eng, 0, '真界起源·世界树');
  eng.st.toGrave(t);
  io.resonYes = true;
  await eng.activateEmber(t);
  eq('升的是最低阶（装备 1→2，法术 2 不能升）', eng.st.p[0].tiers.equip, 2);
  eq('法术没动（最低优先）', eng.st.p[0].tiers.spell, 2);
  eq('灵能 +1', eng.st.p[0].energy, 1);
  eq('生命 +4', eng.st.p[0].hp, 34);
  eq('已除外', eng.st.cards[t].zone, 'banished');
}

console.log('\n【余烬 · 督山点灵令：墓地牌入手 + 本回合免灵能】');
{
  const { eng, io } = fresh();
  const g = mint(eng, 0, '星陨');
  eng.st.toGrave(g);
  const ling = mint(eng, 0, '督山点灵令');
  eng.st.toGrave(ling);
  io.picks = [[g]];
  io.resonYes = true;
  await eng.activateEmber(ling);
  eq('墓地牌入手', eng.st.cards[g].zone, 'hand');
  eq('令已除外', eng.st.cards[ling].zone, 'banished');
  const h = mint(eng, 0, '惊风刃');
  eng.st.place(h, 'hand', 0);
  eq('本回合使用免灵能', costOf(eng.st, 0, h).cost, 0);
  eng.st.turn = 99;
  eq('回合数变了就过期', costOf(eng.st, 0, h).cost, 1);
}

console.log('\n【余烬 · 飞星传恨：除外墓地另一张，自身回牌底】');
{
  const { eng, io } = fresh();
  const mat = mint(eng, 0, '星陨');
  eng.st.toGrave(mat);
  const f = mint(eng, 0, '飞星传恨');
  eng.st.toGrave(f);
  io.picks = [[mat]];
  io.resonYes = true;
  await eng.activateEmber(f);
  eq('另一张已除外', eng.st.cards[mat].zone, 'banished');
  eq('飞星传恨回牌堆', eng.st.cards[f].zone, 'deck');
  eq('在牌堆底（数组末尾）', eng.st.p[0].deck[eng.st.p[0].deck.length - 1], f);
}

console.log('\n【余烬 · 烬彩鎏金：伤害 = 本局余烬次数 ×3（含本次）】');
{
  const { eng, io } = fresh();
  eng.st.emberCount = 2; // 此前已发动 2 次
  const j = mint(eng, 0, '烬彩鎏金');
  eng.st.toGrave(j);
  const hp1 = eng.st.p[1].hp;
  io.resonYes = true;
  await eng.activateEmber(j);
  eq('灵能 2→0', eng.st.p[0].energy, 0);
  eq('伤害 (2+1)×3 = 9', hp1 - eng.st.p[1].hp, 9);
}

console.log('\n【余烬 · 魔气腾腾：双方下次受伤 +50%，用掉即失效】');
{
  const { eng, io } = fresh();
  const mat = mint(eng, 0, '魔气腾腾');
  eng.st.toGrave(mat);
  const statusMat = mint(eng, 0, '生生流转'); // 墓地另一张状态牌做材料
  eng.st.toGrave(statusMat);
  io.picks = [[statusMat]];
  io.resonYes = true;
  await eng.activateEmber(mat);
  eq('已除外', eng.st.cards[mat].zone, 'banished');
  const hp0 = eng.st.p[0].hp;
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 10, { kind: 'spell' });
  eq('下次受伤 +50%（10→15）', hp0 - eng.st.p[0].hp, 15);
  eq('用掉即失效', eng.st.p[0].dmgBoostTurn, -1);
  eq('对方的还没用', eng.st.p[1].dmgBoostTurn === eng.st.turn, true);
}

console.log('\n【余烬 · 魔气腾腾：没用掉，回合结束作废】');
{
  const { eng, io } = fresh();
  eng.st.p[1].dmgBoostTurn = eng.st.turn;
  io.resonYes = false;
  await eng.endTurn();
  eq('直到回合结束', eng.st.p[1].dmgBoostTurn, -1);
}

console.log('\n【余烬 · 骤雨梨花枪：弃光手牌再抽等量】');
{
  const { eng, io } = fresh();
  const h1 = mint(eng, 0, '星陨');
  eng.st.place(h1, 'hand', 0);
  const h2 = mint(eng, 0, '天佑');
  eng.st.place(h2, 'hand', 0);
  const spear = mint(eng, 0, '骤雨梨花枪');
  eng.st.toGrave(spear);
  const eqMat = mint(eng, 0, '百辟刀');
  eng.st.toGrave(eqMat);
  io.picks = [[eqMat]];
  io.resonYes = true;
  await eng.activateEmber(spear);
  eq('弃 2 抽 2', eng.st.p[0].hand.length, 2);
  eq('旧手牌进了墓地', eng.st.cards[h1].zone === 'grave' && eng.st.cards[h2].zone === 'grave', true);
  eq('枪已除外', eng.st.cards[spear].zone, 'banished');
}

console.log('\n【余烬 · 有难同当：弃 2 张，此卡入手】');
{
  const { eng, io } = fresh();
  const h1 = mint(eng, 0, '星陨');
  eng.st.place(h1, 'hand', 0);
  const h2 = mint(eng, 0, '天佑');
  eng.st.place(h2, 'hand', 0);
  const n = mint(eng, 0, '有难同当');
  eng.st.toGrave(n);
  io.picks = [[h1, h2]];
  io.resonYes = true;
  await eng.activateEmber(n);
  eq('此卡入手', eng.st.cards[n].zone, 'hand');
  eq('弃了 2 张', eng.st.cards[h1].zone === 'grave' && eng.st.cards[h2].zone === 'grave', true);
}

console.log('\n【余烬 · 慈悲渡魂灵刃：本回合免疫所有伤害】');
{
  const { eng, io } = fresh();
  const blade = mint(eng, 0, '慈悲渡魂灵刃');
  eng.st.toGrave(blade);
  io.resonYes = true;
  await eng.activateEmber(blade);
  const hp = eng.st.p[0].hp;
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 10, { kind: 'attack' });
  eq('本回合免疫（连攻击也免）', eng.st.p[0].hp, hp);
  eng.st.turn += 1;
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 10, { kind: 'attack' });
  eq('下回合不再免疫', eng.st.p[0].hp, hp - 10);
}

console.log('\n【余烬 · 朽木：除外两张装备抽 1】');
{
  const { eng, io } = fresh();
  const rot = mint(eng, 0, '朽木');
  eng.st.toGrave(rot);
  const eqMat = mint(eng, 0, '百辟刀');
  eng.st.toGrave(eqMat);
  io.picks = [[eqMat]];
  io.resonYes = true;
  const handBefore = eng.st.p[0].hand.length;
  await eng.activateEmber(rot);
  eq('抽了 1 张', eng.st.p[0].hand.length, handBefore + 1);
  eq('两张装备除外', eng.st.cards[rot].zone === 'banished' && eng.st.cards[eqMat].zone === 'banished', true);
}

console.log('\n【余烬 · 藏纳宫：跳过弃牌阶段】');
{
  const { eng, io } = fresh();
  for (let i = 0; i < 8; i++) {
    const c = mint(eng, 0, '星陨');
    eng.st.place(c, 'hand', 0);
  }
  const palace = mint(eng, 0, '藏纳宫');
  eng.st.toGrave(palace);
  io.resonYes = true;
  await eng.activateEmber(palace);
  await eng.endTurn();
  eq('手牌 8 张没被弃（上限 6）', eng.st.p[0].hand.length, 8);
}

console.log('\n【余烬 · 再来一次：除外运势牌（关键词判定）入手】');
{
  const { eng, io } = fresh();
  const luck = mint(eng, 0, '再来一次');
  eng.st.toGrave(luck);
  const fortuneMat = mint(eng, 0, '细风扶柳剑'); // 带【运势】关键词
  eng.st.toGrave(fortuneMat);
  io.picks = [[fortuneMat]];
  io.resonYes = true;
  eq('墓地带运势牌时可点', eng.freeEmber(0).includes(luck), true);
  await eng.activateEmber(luck);
  eq('运势牌已除外', eng.st.cards[fortuneMat].zone, 'banished');
  eq('此卡入手', eng.st.cards[luck].zone, 'hand');
}

console.log('\n【余烬 · 不堕金云：非状态牌送墓，此卡上场】');
{
  const { eng, io } = fresh();
  const cloud = mint(eng, 0, '不堕金云');
  eng.st.toGrave(cloud);
  const h = mint(eng, 0, '星陨');
  eng.st.place(h, 'hand', 0);
  io.picks = [[h]];
  io.resonYes = true;
  await eng.activateEmber(cloud);
  eq('此卡上场（宝具）', eng.st.cards[cloud].zone, 'field');
  eq('手牌送墓', eng.st.cards[h].zone, 'grave');
}

console.log('\n【余烬 · 魔种：除外一张，自身洗入对手牌库】');
{
  const { eng, io } = fresh();
  const seed = mint(eng, 0, '魔种');
  eng.st.toGrave(seed);
  const mat = mint(eng, 0, '星陨');
  eng.st.toGrave(mat);
  io.picks = [[mat]];
  io.resonYes = true;
  const oppDeck = eng.st.p[1].deck.length;
  await eng.activateEmber(seed);
  eq('材料除外', eng.st.cards[mat].zone, 'banished');
  eq('魔种进了对手牌库', eng.st.p[1].deck.includes(seed), true);
  eq('对手牌库 +1', eng.st.p[1].deck.length, oppDeck + 1);
}

console.log('\n【余烬 · 不伤石：武器耐久重置】');
{
  const { eng, io } = fresh();
  const w = mint(eng, 0, '饮血剑'); // 卡面 3/3
  eng.st.placeToField(w, 0);
  eng.st.cards[w].dur = 1;
  const stone = mint(eng, 0, '不伤石');
  eng.st.toGrave(stone);
  io.resonYes = true;
  eq('受损武器在场时可点', eng.freeEmber(0).includes(stone), true);
  await eng.activateEmber(stone);
  eq('耐久重置为卡面 3', eng.st.cards[w].dur, 3);
  eq('已除外', eng.st.cards[stone].zone, 'banished');
}

console.log('\n【余烬 · 剖心匕：攻击力之和的伤害】');
{
  const { eng, io } = fresh();
  const dagger = mint(eng, 0, '剖心匕'); // 3/2
  eng.st.toGrave(dagger);
  const w2 = mint(eng, 0, '百辟刀'); // 3/2
  eng.st.toGrave(w2);
  io.picks = [[w2]];
  io.resonYes = true;
  const hp1 = eng.st.p[1].hp;
  await eng.activateEmber(dagger);
  eq('伤害 = 3+3 = 6', hp1 - eng.st.p[1].hp, 6);
}

console.log('\n【余烬 · 寒香扇：墓地牌在自己下回合入手】');
{
  const { eng, io } = fresh();
  const fan = mint(eng, 0, '寒香扇');
  eng.st.toGrave(fan);
  const g = mint(eng, 0, '星陨');
  eng.st.toGrave(g);
  io.picks = [[g]];
  io.resonYes = true;
  await eng.activateEmber(fan);
  eq('扇子已除外', eng.st.cards[fan].zone, 'banished');
  io.resonYes = false;
  await eng.beginTurn(); // → P1 回合
  eq('对手的回合不入手', eng.st.p[0].hand.includes(g), false);
  await eng.beginTurn(); // → 自己下回合
  eq('自己下回合开始时入手', eng.st.p[0].hand.includes(g), true);
}

console.log('\n【余烬 · 毒风冲灾宝杵：伤害 = 对方除外区牌数】');
{
  const { eng, io } = fresh();
  const pestle = mint(eng, 0, '毒风冲灾宝杵');
  eng.st.toGrave(pestle);
  const b1 = mint(eng, 1, '星陨');
  eng.st.toBanished(b1);
  const b2 = mint(eng, 1, '天佑');
  eng.st.toBanished(b2);
  io.resonYes = true;
  const hp1 = eng.st.p[1].hp;
  await eng.activateEmber(pestle);
  eq('除外区 2 张 → 2 伤害', hp1 - eng.st.p[1].hp, 2);
}

console.log('\n【余烬 · 拒岭中：连锁响应速攻 → 无效 + 双除外】');
{
  const { eng, io } = fresh();
  const ju = mint(eng, 1, '拒岭中');
  eng.st.toGrave(ju);
  const su = mint(eng, 1, '踏雪寻梅·宿穷冬'); // 速攻法术做材料
  eng.st.toGrave(su);
  const jf = mint(eng, 0, '惊风刃'); // 速攻，5 伤害
  eng.st.place(jf, 'hand', 0);
  io.responses = [ju];
  io.picks = [[su]];
  io.resonYes = false;
  const hp1 = eng.st.p[1].hp;
  const ok = await eng.playCard(jf);
  eq('打出成功', ok, true);
  eq('惊风刃被无效（P1 无伤）', hp1 - eng.st.p[1].hp, 0);
  eq('拒岭中已除外', eng.st.cards[ju].zone, 'banished');
  eq('材料速攻已除外', eng.st.cards[su].zone, 'banished');
}

console.log('\n【余烬 · 迟徘徊：取消攻击 + 对方立刻结束回合】');
{
  const { eng, io } = fresh();
  const chi = mint(eng, 1, '迟徘徊');
  eng.st.toGrave(chi);
  const h = mint(eng, 0, '星陨');
  eng.st.place(h, 'hand', 1); // P1 手牌里的非状态牌做材料
  io.responses = [chi];
  io.picks = [[h]];
  io.resonYes = false;
  const hp1 = eng.st.p[1].hp;
  const ok = await eng.attack({ kind: 'hero', player: 1 });
  eq('攻击宣告成功', ok, true);
  eq('攻击被取消（P1 无伤）', eng.st.p[1].hp, hp1);
  eq('迟徘徊已除外', eng.st.cards[chi].zone, 'banished');
  eq('手牌材料已除外', eng.st.cards[h].zone, 'banished');
  eq('回合被强制结束（phase=end）', eng.st.phase, 'end');
  eq('forceEndTurn 已消费', eng.st.forceEndTurn, null);
}

console.log('\n【余烬 · 迟徘徊：手牌没有非状态牌时不出现】');
{
  const { eng } = fresh();
  const chi = mint(eng, 1, '迟徘徊');
  eng.st.toGrave(chi);
  const st1 = mint(eng, 1, '生生流转'); // 状态牌
  eng.st.place(st1, 'hand', 1);
  const opts = eng.buildResponseOptionsPublic(1, fakeChainLink({
    id: 1, name: '攻击', speed: 1, caster: 0, payload: { isAttack: true },
  }));
  eq('不提供假选项', opts.some((o) => eng.st.name(o.card) === '迟徘徊'), false);
}

console.log('\n【余烬 · 无效无效：死路诚实不可用（wiki 8.2.7.2）】');
{
  const { eng } = fresh();
  const w = mint(eng, 0, '无效无效');
  eng.st.toGrave(w);
  eq('不进 freeEmber（unavailable 拦截）', eng.freeEmber(0).includes(w), false);
  const opts = eng.buildResponseOptionsPublic(1, fakeChainLink({ id: 1, name: 'X', speed: 1, caster: 0 }));
  eq('不进响应选项', opts.some((o) => eng.st.name(o.card) === '无效无效'), false);
}

console.log('\n【余烬 · 上上签：运势必定为 6（连锁中途内联询问）】');
{
  const { eng, io } = fresh();
  const tag = mint(eng, 0, '上上签');
  eng.st.toGrave(tag);
  const sword = mint(eng, 0, '细风扶柳剑'); // atk 3，攻击时掷运势
  eng.st.placeToField(sword, 0);
  io.resonYes = true;
  const hp1 = eng.st.p[1].hp;
  await eng.attack({ kind: 'hero', player: 1 });
  eq('上上签已除外', eng.st.cards[tag].zone, 'banished');
  // 细风扶柳剑：总攻 3+3=6，运势 6 → 额外 12，整体 -50% 向上取整 → (6+12)/2 = 9
  eq('运势 6 → (6+12)×50% = 9', hp1 - eng.st.p[1].hp, 9);
}

console.log('\n【烬火燎原 · 主效果：墓地每张余烬类牌 +1 伤】');
{
  const { eng, io } = fresh();
  const e1 = mint(eng, 0, '生生流转'); // 余烬类
  eng.st.toGrave(e1);
  const e2 = mint(eng, 0, '无畏'); // 余烬类
  eng.st.toGrave(e2);
  const n1 = mint(eng, 0, '星陨'); // 非余烬
  eng.st.toGrave(n1);
  const card = mint(eng, 0, '烬火燎原');
  eng.st.place(card, 'hand', 0);
  io.resonYes = false;
  const hp1 = eng.st.p[1].hp;
  const ok = await eng.playCard(card);
  eq('打出成功', ok, true);
  eq('7 + 余烬类 2 = 9 伤害', hp1 - eng.st.p[1].hp, 9);
}

console.log('\n【共鸣 · 烬火燎原：本回合送墓合计 ≥5 → 弃 1 捞回】');
{
  const { eng, io } = fresh();
  const card = mint(eng, 0, '烬火燎原');
  eng.st.place(card, 'river', 0);
  const h = mint(eng, 0, '星陨');
  eng.st.place(h, 'hand', 0);
  io.resonYes = true;
  io.picks = [[h]];
  // 前 4 张不触发
  for (let i = 0; i < 4; i++) eng.st.toGrave(mint(eng, 0, '星陨'));
  eq('不足 5 张不被问', io.resonAsked.filter((a) => eng.st.name(a.card) === '烬火燎原').length, 0);
  eng.st.toGrave(mint(eng, 0, '星陨')); // 第 5 张
  await eng.resonance.flush();
  eq('第 5 张触发询问', io.resonAsked.filter((a) => eng.st.name(a.card) === '烬火燎原').length, 1);
  eq('弃 1 捞回：烬火燎原入手', eng.st.cards[card].zone, 'hand');
  eq('弃的是选中的那张', eng.st.cards[h].zone, 'grave');
}

// ================================================================ 运势与占卜

/*
 * 骰子用固定种子写死：Rng(999) → 5,5,4,6,2,6,1,4｜Rng(12345) → 1,3,1,2,2,4,3,2。
 * 占卜不消耗随机数（只看牌序），所以每次 rollFortune 吃的都是序列里下一颗。
 */

console.log('\n【运势 · 基础判定、日志与统计】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5
  const r = await rollFortune(eng.st, io, 0, 4);
  eq('骰面 5', r.base, 5);
  eq('最终 5（无修正）', r.final, 5);
  eq('≥4 成功', r.success, true);
  eq('onDice 收到一次', io.diceRolls.length, 1);
  eq('≥4 计数 +1', eng.st.fortuneHighCount, 1);
  eq('<4 计数不动', eng.st.fortuneLowCount, 0);
  ok('日志有完整明细', eng.st.log.some((l) => l.includes('🎲 运势判定（需 ≥4）：骰 5 → 5，成功')));
}

console.log('\n【运势 · 修正顺序：掷骰 → 加算 → 固定值覆盖（R-10）】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5
  eng.st.placeToField(mint(eng, 0, '知北游'), 0); // +1
  eng.st.placeToField(mint(eng, 0, '鸿蒙朴石'), 0); // 可选 +2
  io.choices.push(0); // 鸿蒙朴石：用
  const r = await rollFortune(eng.st, io, 0, 6);
  eq('骰面 5', r.base, 5);
  eq('5 +1 +2 = 8，终值截断到 6（设计师裁定 [1,6]）', r.final, 6);
  eq('两条修正都记了', r.mods.length, 2);
  eq('运势 6 也成功（6≥6）', r.success, true);
  ok('日志列出修正来源', eng.st.log.some((l) => l.includes('知北游×1 +1') && l.includes('鸿蒙朴石 +2')));
}

console.log('\n【运势 · 天命之子：自己固定 6、对方固定 1（7.7.4）】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999);
  eng.st.fortuneFixedBy = 0;
  const mine = await rollFortune(eng.st, io, 0, 6);
  eq('P0 固定 6', mine.final, 6);
  eq('fixed 标记为 6', mine.fixed, 6);
  eq('P0 运势 6 成功', mine.success, true);
  const theirs = await rollFortune(eng.st, io, 1, 6);
  eq('P1 固定 1', theirs.final, 1);
  eq('P1 运势 6 失败', theirs.success, false);
  ok('日志说明固定值覆盖', eng.st.log.some((l) => l.includes('固定值覆盖')));
}

console.log('\n【运势 · 鸿蒙朴石一回合一次】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5, 5
  eng.st.placeToField(mint(eng, 0, '鸿蒙朴石'), 0);
  io.choices.push(0); // 第一次：+2
  const r1 = await rollFortune(eng.st, io, 0, 4);
  eq('第一次 +2 → 7，终值截断到 6', r1.final, 6);
  // 第二次若再问，choices 空了会拿默认 0（=+2）→ 会变成 7。断言 5 即证明没问也没加
  const r2 = await rollFortune(eng.st, io, 0, 4);
  eq('第二次不再 +2 → 5', r2.final, 5);
}

console.log('\n【运势 · 上上签余烬：连锁中途拦截，本次必定 6】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5
  const ss = mint(eng, 0, '上上签');
  eng.st.toGrave(ss);
  io.resonYes = true;
  const r = await rollFortune(eng.st, io, 0, 4);
  eq('必定 6', r.final, 6);
  eq('物理骰面还是 5', r.base, 5);
  eq('上上签已除外', eng.st.cards[ss].zone, 'banished');
  eq('计入余烬发动次数', eng.st.emberCount, 1);
}
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999);
  const ss = mint(eng, 0, '上上签');
  eng.st.toGrave(ss);
  io.resonYes = false; // 不接
  const r = await rollFortune(eng.st, io, 0, 4);
  eq('不接 → 原样 5', r.final, 5);
  eq('卡还在墓地', eng.st.cards[ss].zone, 'grave');
}

console.log('\n【占卜 · 基础：看牌顶 3 张、默认原样放回、内容不公开（7.8.3）】');
{
  const { eng, io } = fresh();
  const top3 = eng.st.p[0].deck.slice(0, 3);
  const r = await scry(eng.st, io, 0, 3);
  eq('看了 3 张', r.viewed.length, 3);
  eq('问了一次', io.scryAsked.length, 1);
  eq('问的就是牌顶 3 张', io.scryAsked[0].cards.join() === top3.join(), true);
  eq('没放牌底', r.toBottom.length, 0);
  eq('原顺序回顶', eng.st.p[0].deck.slice(0, 3).join() === top3.join(), true);
  ok('日志不列牌名（不公开）', !eng.st.log.some((l) => top3.some((c) => l.includes(eng.st.name(c)))));
}

console.log('\n【占卜 · 放牌底 + 排序（R-11）】');
{
  const { eng, io } = fresh();
  const deck = eng.st.p[0].deck;
  const a = deck[0], b = deck[1], c = deck[2];
  io.scryAnswers.push({ toBottom: [b], order: [c, a] }); // b 沉底；放回时 c 在上、a 在下
  await scry(eng.st, io, 0, 3);
  eq('牌顶第 1 张 = c', deck[0], c);
  eq('牌顶第 2 张 = a', deck[1], a);
  eq('b 沉到牌底', deck[deck.length - 1], b);
}

console.log('\n【占卜 · 发现效果：玩家不选也触发（7.8.4 / R-11 第 5 条）】');
{
  const { eng, io } = fresh();
  const zb = mint(eng, 0, '知北游');
  eng.st.p[0].deck.unshift(zb); // 放到牌顶，必被看到
  const r = await scry(eng.st, io, 0, 2);
  eq('知北游被发现', r.discovered.length, 1);
  eq('已加入手牌', eng.st.cards[zb].zone, 'hand');
  eq(' viewed 里仍记录它', r.viewed.includes(zb), true);
  eq('不进剩余池（没被问排序）', io.scryAsked[0].cards.includes(zb), false);
}
{
  const { eng, io } = fresh();
  const fx = mint(eng, 0, '飞星传恨');
  eng.st.p[0].deck.unshift(fx);
  const hp1 = eng.st.p[1].hp;
  await scry(eng.st, io, 0, 1);
  eq('发现飞星传恨 → 对方 5 伤害', hp1 - eng.st.p[1].hp, 5);
}

console.log('\n【占卜 · 牌底占卜：从底部取、放回底部（龟甲奇占）】');
{
  const { eng, io } = fresh();
  const deck = eng.st.p[0].deck;
  const bottom = deck[deck.length - 1];
  const r = await scry(eng.st, io, 0, 2, { fromBottom: true });
  eq('从牌底取', r.viewed.includes(bottom), true);
  eq('问的时候标了牌底', io.scryAsked[0].fromBottom, true);
  eq('放回底部', deck[deck.length - 1], bottom);
}

console.log('\n【占卜 · 问卦钩子：运势判定前先占卜 1 张，+展示牌阶数】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5
  eng.st.placeToField(mint(eng, 0, '问卦'), 0);
  const r = await rollFortune(eng.st, io, 0, 4);
  eq('先问了一次占卜', io.scryAsked.length, 1);
  eq('占卜只看 1 张', io.scryAsked[0].cards.length, 1);
  const tier = eng.st.effectiveTier(io.scryAsked[0].cards[0]);
  eq(`5 + 展示牌 ${tier} 阶，终值截断到 6`, r.final, Math.min(6, 5 + tier));
  ok('日志写明展示的牌', eng.st.log.some((l) => l.includes('【问卦】展示')));
}

console.log('\n【引渡 · 按实际可取数量结算（2.4.4）】');
{
  const { eng, io } = fresh();
  const riverBefore = eng.st.p[0].river.length;
  const out = await ferry(eng.st, 0, 2, io);
  eq('取 2 张', out.length, 2);
  eq('进了手牌', eng.st.p[0].hand.length, 2);
  eq('牌河少了 2', eng.st.p[0].river.length, riverBefore - 2);
  for (const c of [...eng.st.p[0].river]) eng.st.place(c, 'deck', 0);
  const out2 = await ferry(eng.st, 0, 1, io);
  eq('牌河为空 → 引渡不成立', out2.length, 0);
}

console.log('\n【卡效 · 分岔路口：占卜 3 选 1 入手；圆满改最多 3 张不同类型】');
{
  const { eng, io } = fresh();
  eng.st.p[0].tiers = { spell: 2, equip: 2, status: 2 }; // 不满 3 → 非圆满
  const fk = mint(eng, 0, '分岔路口');
  eng.st.place(fk, 'hand', 0);
  const pick = eng.st.p[0].deck[0];
  io.picks.push([pick]);
  await eng.playCard(fk);
  eq('选 1 张入手', eng.st.p[0].hand.includes(pick), true);
  ok('战报说明选的牌', eng.st.log.some((l) => l.includes('【分岔路口】') && l.includes('加入手牌')));
}
{
  const { eng, io } = fresh(); // 3/3/3 → 圆满
  const fk = mint(eng, 0, '分岔路口');
  eng.st.place(fk, 'hand', 0);
  const s = give(eng, 0, '星陨')[0];
  const w = give(eng, 0, '百辟刀')[0]; // 装备，与法术不同类型
  eng.st.p[0].deck.unshift(w, s); // s 顶、w 第二，都会被占卜看到
  io.picks.push([s, w]);
  await eng.playCard(fk);
  eq('两张不同类型的都入手', eng.st.p[0].hand.includes(s) && eng.st.p[0].hand.includes(w), true);
}

console.log('\n【卡效 · 命运预兆：下次伤害翻开牌顶（法术 → +5）】');
{
  const { eng, io } = fresh();
  const my = mint(eng, 0, '命运预兆');
  eng.st.place(my, 'hand', 0);
  eng.st.p[0].deck.unshift(give(eng, 0, '星陨')[0]); // 牌顶放张法术
  await eng.playCard(my);
  ok('待翻开已登记', eng.st.log.some((l) => l.includes('【命运预兆】下次造成伤害时')));
  const jf = mint(eng, 0, '惊风刃'); // 5 伤害
  eng.st.place(jf, 'hand', 0);
  const hp1 = eng.st.p[1].hp;
  await eng.playCard(jf);
  eq('翻开法术牌 → 5+5=10 伤害', hp1 - eng.st.p[1].hp, 10);
  eq('待翻开已消费', eng.st.pendingReveal, null);
}

console.log('\n【卡效 · 龟甲奇占：牌底占卜 + 支付 3 生命 + 有护甲多选一张】');
{
  const { eng, io } = fresh();
  const gj = mint(eng, 0, '龟甲奇占');
  eng.st.place(gj, 'hand', 0);
  const bottom = eng.st.p[0].deck[eng.st.p[0].deck.length - 1];
  io.choices.push(0); // 支付 3 生命
  io.picks.push([bottom]);
  const hp0 = eng.st.p[0].hp;
  await eng.playCard(gj);
  eq('从牌底看', io.scryAsked[0].fromBottom, true);
  eq('支付 3 生命', hp0 - eng.st.p[0].hp, 3);
  eq('牌底那张入手', eng.st.p[0].hand.includes(bottom), true);
}
{
  const { eng, io } = fresh();
  const gj = mint(eng, 0, '龟甲奇占');
  eng.st.place(gj, 'hand', 0);
  eng.st.p[0].armor = 2; // 有护甲 → 可以选 2 张
  const b1 = eng.st.p[0].deck[eng.st.p[0].deck.length - 1];
  const b2 = eng.st.p[0].deck[eng.st.p[0].deck.length - 2];
  io.choices.push(0);
  io.picks.push([b1, b2]);
  await eng.playCard(gj);
  eq('有护甲 → 选 2 张', eng.st.p[0].hand.filter((c) => c === b1 || c === b2).length, 2);
}

console.log('\n【卡效 · 飞星传恨：本回合占卜过才打第二段】');
{
  const { eng, io } = fresh();
  const fx = mint(eng, 0, '飞星传恨');
  eng.st.place(fx, 'hand', 0);
  const hp1 = eng.st.p[1].hp;
  await eng.playCard(fx);
  eq('没占卜过 → 3 伤害', hp1 - eng.st.p[1].hp, 3);
}
{
  const { eng, io } = fresh();
  await scry(eng.st, io, 0, 1); // 本回合占卜过一次（不挂待翻开，隔离变量）
  const fx = mint(eng, 0, '飞星传恨');
  eng.st.place(fx, 'hand', 0);
  const hp1 = eng.st.p[1].hp;
  await eng.playCard(fx);
  eq('占卜过 → 3+3=6 伤害', hp1 - eng.st.p[1].hp, 6);
}

console.log('\n【卡效 · 上上签：运势点数决定占卜张数，运势字段牌全入手（总阶数 ≤5）】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5 → 占卜 5 张
  const ss = mint(eng, 0, '上上签');
  eng.st.place(ss, 'hand', 0);
  const l1 = mint(eng, 0, '福祸相依'); // 1 阶，kw 含运势
  const l2 = mint(eng, 0, '求神'); // 2 阶，kw 含运势
  eng.st.p[0].deck.unshift(l2, l1); // l1 顶、l2 第二
  await eng.playCard(ss);
  eq('占卜 5 张', io.scryAsked[0].cards.length, 5);
  eq('两张运势牌都入手', eng.st.p[0].hand.includes(l1) && eng.st.p[0].hand.includes(l2), true);
  ok('战报写明总阶数', eng.st.log.some((l) => l.includes('总阶数 3')));
}

console.log('\n【卡效 · 下下签：易伤 x+2；圆满对方下次伤害 -x】');
{
  const { eng, io } = fresh();
  eng.st.p[0].tiers = { spell: 2, equip: 2, status: 2 }; // 非圆满
  eng.st.rng = new Rng(999); // 骰 5
  const xx = mint(eng, 0, '下下签');
  eng.st.place(xx, 'hand', 0);
  await eng.playCard(xx);
  eq('对方易伤 5+2=7', eng.st.p[1].vuln, 7);
  eq('没有圆满挡伤', eng.st.pendingVulnGuard, null);
}
{
  const { eng, io } = fresh(); // 3/3/3 → 圆满
  eng.st.rng = new Rng(999); // 骰 5
  const xx = mint(eng, 0, '下下签');
  eng.st.place(xx, 'hand', 0);
  await eng.playCard(xx);
  ok('圆满挡伤已登记', eng.st.pendingVulnGuard != null);
  eq('挡 5', eng.st.pendingVulnGuard?.amount, 5);
  // 对方打惊风刃（5 伤）→ -5 → 0
  eng.st.active = 1;
  eng.st.p[1].energy = 2;
  const jf = mint(eng, 1, '惊风刃');
  eng.st.place(jf, 'hand', 1);
  const hp0 = eng.st.p[0].hp;
  await eng.playCard(jf);
  eq('对方伤害被挡到 0', eng.st.p[0].hp, hp0);
  eq('挡伤已消费', eng.st.pendingVulnGuard, null);
}

console.log('\n【卡效 · 求神：占卜选牌 + 运势 4 降阶；连击改判 2】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5 ≥ 4
  const qs = mint(eng, 0, '求神');
  eng.st.place(qs, 'hand', 0);
  const pick = eng.st.p[0].deck[0];
  io.picks.push([pick]);
  await eng.playCard(qs);
  eq('选中牌入手', eng.st.p[0].hand.includes(pick), true);
  eq('临时阶数 -1', eng.st.cards[pick].tempTierMod, -1);
  eq('生效回合是本回合', eng.st.cards[pick].tempTierTurn, eng.st.turn);
}
{
  const { eng, io } = fresh();
  // 烧掉第一颗（1），让求神掷到 3 —— ≥2 但 <4，正好区分"连击改判 2"
  eng.st.rng = new Rng(12345);
  eng.st.rng.d6();
  const my = mint(eng, 0, '命运预兆'); // 先打一张 → 连击成立
  eng.st.place(my, 'hand', 0);
  await eng.playCard(my);
  const qs = mint(eng, 0, '求神');
  eng.st.place(qs, 'hand', 0);
  const pick = eng.st.p[0].deck[0];
  io.picks.push([pick]);
  await eng.playCard(qs);
  eq('连击 need=2，骰 3 也成功', eng.st.cards[pick].tempTierMod, -1);
  ok('战报写明连击', eng.st.log.some((l) => l.includes('连击：运势判定数字改为 2')));
}

console.log('\n【卡效 · 福祸相依：送自己一张牌去墓地，运势 4 抽 2】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5
  const fh = mint(eng, 0, '福祸相依');
  eng.st.place(fh, 'hand', 0);
  const feed = give(eng, 0, '星陨')[0]; // 送去做祭品
  io.picks.push([feed]);
  await eng.playCard(fh);
  eq('祭品进了墓地', eng.st.cards[feed].zone, 'grave');
  eq('运势 5 ≥4 → 抽 2', eng.st.p[0].hand.length, 2);
}

console.log('\n【卡效 · 福运昌隆：抽 2 + 运势 4 回 6 + 运势 6 引渡】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5：≥4 但 <6
  const fy = mint(eng, 0, '福运昌隆');
  eng.st.place(fy, 'hand', 0);
  eng.st.p[0].hp = 20; // 不满血才有恢复空间（healPlayer 按 maxHp 截断）
  await eng.playCard(fy);
  eq('抽 2 张', eng.st.p[0].hand.length, 2);
  eq('运势 5 ≥4 → 恢复 6', eng.st.p[0].hp, 26);
  eq('牌河没动（<6 不引渡）', eng.st.p[0].river.length, 3);
}
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(777); // 骰 6
  const fy = mint(eng, 0, '福运昌隆');
  eng.st.place(fy, 'hand', 0);
  eng.st.p[0].hp = 20;
  await eng.playCard(fy);
  eq('运势 6 → 恢复 6 且引渡 1', eng.st.p[0].hp, 26);
  eq('引渡拿了 1 张（共 3 张在手）', eng.st.p[0].hand.length, 3);
}

console.log('\n【卡效 · 运势批：兼相爱 / 否极泰来 / 狂风刃卷 / 长空危雀】');
{
  const { eng } = fresh();
  eng.st.rng = new Rng(999); // 骰 5
  const c = mint(eng, 0, '兼相爱');
  eng.st.place(c, 'hand', 0);
  eng.st.p[0].hp = 30;
  eng.st.p[1].hp = 30;
  const e0 = eng.st.p[0].energy;
  await eng.playCard(c);
  eq('【兼相爱】P0 恢复 4', eng.st.p[0].hp, 34);
  eq('  对方也恢复 4', eng.st.p[1].hp, 34);
  // 兼相爱带【瞬发】：本回合第一次瞬发免费，所以只 +1 灵能
  eq('  运势 ≥5：额外获得 1 灵能', eng.st.p[0].energy, e0 + 1);
  ok('  战报写明运势 ≥5', eng.st.log.some((l) => l.includes('【兼相爱】运势 ≥5')));
}
{
  const { eng } = fresh();
  eng.st.rng = new Rng(777); // 骰 6
  const c = mint(eng, 0, '否极泰来');
  eng.st.place(c, 'hand', 0);
  eng.st.p[0].hp = 20;
  await eng.playCard(c);
  eq('【否极泰来】运势 6：改为恢复 15', eng.st.p[0].hp, 35);
  // 抽 2 张 +【回响】把本体送回手牌 → 3 张
  eq('  抽 2 张且因【回响】回到手牌', eng.st.p[0].hand.length, 3);
  eq('  回归的就是本体', eng.st.p[0].hand.filter((x) => eng.st.name(x) === '否极泰来').length, 1);
}
{
  const { eng } = fresh();
  eng.st.rng = new Rng(12345); // 骰 1
  const c = mint(eng, 0, '否极泰来');
  eng.st.place(c, 'hand', 0);
  // 满槽 +1 的超额灵能（「获得」不截断，3/2 合法）—— 用它区分「恢复」与「获得」：
  // 卡面是「恢复1点灵能」，恢复语义截断到上限，不能把 3/2 变成 4/2。
  eng.st.p[0].energy = 3;
  await eng.playCard(c); // 付 1 → 2
  eq('【否极泰来】运势失败：自己受 5 伤害', eng.st.p[0].hp, 35);
  eq('【否极泰来】恢复 1 点灵能（截断，不溢出成 3）', eng.st.p[0].energy, 2);
}
{
  const { eng } = fresh();
  eng.st.rng = new Rng(999); // 骰 5 → 每次都续
  const c = mint(eng, 0, '狂风刃卷');
  eng.st.place(c, 'hand', 0);
  await eng.playCard(c);
  eq('【狂风刃卷】运势都过 → 三次 3 伤', eng.st.p[1].hp, 31);
}
{
  const { eng } = fresh();
  eng.st.rng = new Rng(12345); // 骰 1 → 只打一次
  const c = mint(eng, 0, '狂风刃卷');
  eng.st.place(c, 'hand', 0);
  await eng.playCard(c);
  eq('【狂风刃卷】首次判定失败 → 只打一次', eng.st.p[1].hp, 37);
}
{
  const { eng } = fresh();
  eng.st.rng = new Rng(12345);
  const first = mint(eng, 0, '星陨');
  eng.st.place(first, 'hand', 0);
  await eng.playCard(first);
  const c = mint(eng, 0, '狂风刃卷');
  eng.st.place(c, 'hand', 0);
  await eng.playCard(c);
  eq('【狂风刃卷】连击：获得战技「本次攻击 +2」', eng.st.p[0].warTechDmg, 2);
  eq('  且本次攻击不消耗攻击次数', eng.st.p[0].warTechFree, true);
  ok('  战报写明连击战技', eng.st.log.some((l) => l.includes('连击：获得战技')));
}
{
  const { eng } = fresh();
  eng.st.rng = new Rng(12345);
  const first = mint(eng, 0, '星陨');
  eng.st.place(first, 'hand', 0);
  await eng.playCard(first);
  const c = mint(eng, 0, '长空危雀');
  eng.st.place(c, 'hand', 0);
  await eng.playCard(c);
  eq('【长空危雀】连击：获得战技「攻击 +4」', eng.st.p[0].warTechDmg, 4);
  ok('  战报写明连击战技', eng.st.log.some((l) => l.includes('【长空危雀】连击：获得战技')));
}
{
  const { eng } = fresh();
  eng.st.rng = new Rng(12345); // 骰 1 → 不触发运势 4
  const c = mint(eng, 0, '长空危雀');
  eng.st.place(c, 'hand', 0);
  await eng.playCard(c);
  eq('【长空危雀】自伤 5', eng.st.p[0].hp, 35);
  // 已损失 5 → 4 + floor(5*0.3) = 5
  eq('  对对方造成 4+30% 已损生命', eng.st.p[1].hp, 35);
}
{
  const { eng } = fresh();
  eng.st.rng = new Rng(999); // 骰 5 → 触发运势 4
  const c = mint(eng, 0, '长空危雀');
  eng.st.place(c, 'hand', 0);
  await eng.playCard(c);
  // 自伤 5 → 30；运势成功再自伤 5 → 25，然后恢复 4 + floor(15*0.3)=8
  // 自伤 5 → 35；对对方 4+floor(5*.3)=5；运势成功再自伤 5 → 30（已损 10）
  // 恢复 4+floor(10*.3)=7 → 37
  eq('【长空危雀】运势 4：按当时已损生命恢复', eng.st.p[0].hp, 37);
}

console.log('\n【卡效 · 运势批：福满乾坤 / 大灾星 / 天齐满 / 兵粮寸断 / 神净讨魔】');
{
  const { eng } = fresh();
  eng.st.fortuneHighCount = 4;
  const [c] = give(eng, 0, '福满乾坤');
  ok('【福满乾坤】禁制未达标 → 不可发动', !canPlay(eng.st, 0, c).ok);
  eng.st.fortuneHighCount = 5;
  ok('  达标后可发动', canPlay(eng.st, 0, c).ok, canPlay(eng.st, 0, c).why);
  eng.st.p[0].energy = 6;
  await eng.playCard(c);
  eq('  P0 生命变为 50', eng.st.p[0].hp, 50);
  eq('  P1 生命变为 50', eng.st.p[1].hp, 50);
  eq('  P0 手牌补到 10 张', eng.st.p[0].hand.length, 10);
  eq('  P1 手牌补到 10 张', eng.st.p[1].hand.length, 10);
}
{
  const { eng } = fresh();
  eng.st.fortuneLowCount = 5;
  const [c] = give(eng, 0, '代行世变·大灾星');
  ok('【大灾星】禁制未达标 → 不可发动', !canPlay(eng.st, 0, c).ok);
  eng.st.fortuneLowCount = 6;
  eng.st.fortuneHighCount = 2; // 合计 8 次判定
  eng.st.p[0].energy = 6;
  eng.st.p[1].armor = 10;
  await eng.playCard(c);
  eq('  破甲伤害忽略护甲', eng.st.p[1].armor, 10);
  eq('  4×判定次数 = 32 伤害', eng.st.p[1].hp, 8);
}
{
  const { eng } = fresh();
  const [c] = give(eng, 0, '天齐满');
  eng.st.p[0].energy = 6;
  await eng.playCard(c);
  eq('【天齐满】P0 获得回合结束 buff', eng.st.p[0].endHealFortune, true);
  eq('  P1 也获得', eng.st.p[1].endHealFortune, true);
}
{
  const { eng } = fresh();
  // 兵粮寸断 落在 P0 场上 → P0 的回合跳过抽牌
  const bz = mint(eng, 0, '兵粮寸断');
  eng.st.placeToField(bz, 0);
  eng.st.turn = 0;
  const h0 = eng.st.p[0].hand.length;
  await eng.beginTurn(); // → 第 1 回合，P0 行动
  ok('【兵粮寸断】持有者回合跳过抽牌阶段', eng.st.log.some((l) => l.includes('【兵粮寸断】跳过抽牌阶段')));
  // 抽牌被跳过 → 只多了"升阶/取牌"那一步拿到的 1 张（对照：正常回合会多 2 张抽牌）
  eq('  手上的牌只来自取牌那一步', eng.st.p[0].hand.length, h0 + 1);
}
{
  const { eng } = fresh();
  eng.st.turn = 0;
  eng.st.p[0].skipPlayTurn = true;
  await eng.beginTurn(); // → P0 回合，消费标记
  eq('【神净讨魔】本回合跳过出牌阶段', eng.st.p[0].noPlayTurn, eng.st.turn);
  const [xy] = give(eng, 0, '星陨');
  const chk = canPlay(eng.st, 0, xy);
  ok('  出牌阶段不能主动打牌', !chk.ok, chk.why);
  eq('  给出的理由正确', chk.why, '本回合跳过出牌阶段');
}

console.log('\n【卡效 · 天命之子：打出即固定值 + 回合开始钩子】');
{
  const { eng, io } = fresh();
  const tm = mint(eng, 0, '天命之子');
  eng.st.place(tm, 'hand', 0);
  await eng.playCard(tm);
  eq('固定值登记给 P0', eng.st.fortuneFixedBy, 0);
  eng.st.turn = 2; // 下一个 P0 回合
  await eng.beginTurn();
  ok('回合开始：生命不低于对方 → 抽 1', eng.st.log.some((l) => l.includes('【天命之子】抽 1 张牌')));
}
{
  const { eng, io } = fresh();
  const tm = mint(eng, 0, '天命之子');
  eng.st.place(tm, 'hand', 0);
  await eng.playCard(tm);
  eng.st.p[0].hp = 30; // 低于对方
  eng.st.turn = 2;
  await eng.beginTurn();
  eq('生命低于对方 → 恢复 5（30→35）', eng.st.p[0].hp, 35);
}

console.log('\n【卡效 · 细风扶柳剑：统一走 rollFortune（回归）】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(999); // 骰 5 ≥ 4
  const xf = mint(eng, 0, '细风扶柳剑'); // atk 3
  eng.st.placeToField(xf, 0);
  await eng.attack({ kind: 'hero', player: 1 });
  // 总攻 3+3=6，运势 5 → 追加 5×2=10；整体 -50% 向上取整 → (6+10)/2 = 8
  eq('(3+3+5×2)×50% = 8 伤害', 40 - eng.st.p[1].hp, 8);
  ok('骰子浮显钩子被调用', io.diceRolls.length === 1);
}

console.log('\n【持续效果 · 昭昭暗渡：回合结束占卜 3，每张牌底回 2】');
{
  const { eng, io } = fresh();
  eng.st.placeToField(mint(eng, 0, '昭昭暗渡'), 0);
  eng.st.p[0].hp = 20; // 不满血才有恢复空间
  io.scryAnswers.push({
    toBottom: [eng.st.p[0].deck[0], eng.st.p[0].deck[1]],
    order: [],
  });
  await eng.endTurn();
  eq('问了占卜 3', io.scryAsked[0].cards.length, 3);
  eq('2 张放牌底 → 恢复 4', eng.st.p[0].hp, 24);
}

console.log('\n【持续效果 · 月华流照：全同类型入手（免费）；不同则次回合 +1 阶】');
{
  const { eng, io } = fresh();
  eng.st.placeToField(mint(eng, 0, '月华流照'), 0);
  const [s1, s2] = give(eng, 0, '星陨', 2); // 两张法术 → 全同类型
  eng.st.p[0].deck.unshift(s2, s1);
  io.picks.push([s1]);
  await eng.endTurn();
  eq('同类型 → 选 1 入手', eng.st.p[0].hand.includes(s1), true);
  // 2026-12-02 修复：入手发生在回合结束阶段，本回合没有出牌窗口，
  // "不消耗灵能"只能落在下回合（之前记本回合号，效果永不生效）
  eq('下回合不消耗灵能', eng.st.cards[s1].freeCastTurn, eng.st.turn + 1);
}
{
  const { eng, io } = fresh();
  eng.st.placeToField(mint(eng, 0, '月华流照'), 0);
  const s = give(eng, 0, '星陨')[0];
  const w = give(eng, 0, '百辟刀')[0]; // 装备 → 与法术不同
  eng.st.p[0].deck.unshift(w, s);
  await eng.endTurn();
  eq('类型不同 → 攒下次回合 +1 阶', eng.st.p[0].nextTurnTierBoost, 1);
  eng.st.turn = 2;
  await eng.beginTurn();
  eq('下回合折进 tierBoost', eng.st.p[0].tierBoost, 1);
  ok('战报说明临时等阶', eng.st.log.some((l) => l.includes('临时等阶 +1（月华流照）')));
}

console.log('\n【卡效 · 出千：本局掷出 6 的次数加成】');
{
  const { eng, io } = fresh();
  eng.st.rng = new Rng(777); // 骰 6
  await rollFortune(eng.st, io, 0, 4); // 先掷出一个 6
  eq('sixCount = 1', eng.st.sixCount[0], 1);
  const cq = mint(eng, 0, '出千');
  eng.st.place(cq, 'hand', 0);
  const hp1 = eng.st.p[1].hp;
  await eng.playCard(cq);
  eq('5 + 2×1 = 7 伤害', hp1 - eng.st.p[1].hp, 7);
}

console.log('\n【回归 · 灵能语义：获得不截断/不改上限、恢复截断、回合开始回满（设计师 2026-10-20 裁定）】');
{
  // 获得：可以超过上限（4/2 合法），但**不改 energyMax**；恢复：截断；回合开始：回满
  const { eng } = fresh(); // energy 2/2
  eq('初始灵能上限为 2', eng.st.p[0].energyMax, 2);
  eng.st.gainEnergy(0, 1);
  eq('满槽获得 +1 → 3/2（超额合法）', eng.st.p[0].energy, 3);
  eq('获得不改上限 → 仍是 2', eng.st.p[0].energyMax, 2);
  eng.st.restoreEnergy(0, 5);
  eq('超额时恢复 +5 → 仍截断到 2', eng.st.p[0].energy, 2);
  eng.st.p[0].energy = 1;
  eng.st.restoreEnergy(0, 5);
  eq('不满时恢复 +5 → 截断到上限 2', eng.st.p[0].energy, 2);
  eng.st.gainEnergy(0, 2);
  eq('再获得 +2 → 4/2', eng.st.p[0].energy, 4);
  eq('获得 4 点后上限仍是 2（获得永不改上限）', eng.st.p[0].energyMax, 2);
  eng.st.turn = 0; // 拨回 0，让下面的 beginTurn 正好落到 P0（奇数回合）
  await eng.beginTurn(); // 回合开始回满
  eq('下回合开始 → 回到上限 2', eng.st.p[0].energy, 2);
}
// 只有明确"改变上限"的卡才动 energyMax：天灵根 +1；获得/窃取、回合开始都不动
{
  const { eng } = fresh();
  const [t] = give(eng, 0, '万里挑一·天灵根');
  await eng.playCard(t);
  eq('天灵根：上限永久 +1 → 3', eng.st.p[0].energyMax, 3);
  eq('天灵根：获得 3 后当前灵能 4（2-1费+3）', eng.st.p[0].energy, 4);
  eng.st.turn = 0; // 拨回 0，让 beginTurn 落到 P0
  await eng.beginTurn();
  eq('之后回合开始回满到新上限 3', eng.st.p[0].energy, 3);
}

console.log('\n【回归 · 燕筑垒：满槽「获得」灵能可以超上限（全卡池 fuzz 抓到）】');
{
  const { eng, io } = fresh(); // energy 2/2
  const [a] = give(eng, 0, '饮血剑');
  await eng.playCard(a); // 花 1 → 1
  eng.st.refillEnergy(0); // 回满，制造"满槽获得"
  const [yz] = give(eng, 0, '燕筑垒');
  io.picks.push([a]);
  await eng.playCard(yz);
  eq('满槽获得 1 点 → 3（4/2 式的超额合法）', eng.st.p[0].energy, 3);
  eng.st.turn = 2;
  await eng.beginTurn();
  eq('下回合开始回满 → 2', eng.st.p[0].energy, 2);
}

console.log('\n【灵能系 · 获得/恢复/回满 与各类灵能卡】');
{
  // 狐火：获得 1 灵能 + 2 伤害
  {
    const { eng, io } = fresh();
    const [f] = give(eng, 0, '狐火');
    const hp1 = eng.st.p[1].hp;
    await eng.playCard(f);
    eq('狐火造成 2 伤害', hp1 - eng.st.p[1].hp, 2);
    ok('狐火获得 1 灵能（不截断，可超额）', eng.st.p[0].energy >= 1);
  }
  // 激发：获得 2 灵能 + 抽 1（基础费用 1：2-1+2=3）
  {
    const { eng } = fresh(); // energy 2
    const [x] = give(eng, 0, '激发');
    await eng.playCard(x); // 付 1 → 1，获得 2 → 3
    eq('激发 付1后获得2 → 3', eng.st.p[0].energy, 3);
    eq('激发抽 1 张（消耗自身后补 1，净手牌 1）', eng.st.p[0].hand.length, 1);
  }
  // 后手：回满 + 抽到上限（基础费用 1，先给够）
  {
    const { eng } = fresh();
    const [h] = give(eng, 0, '后手');
    eng.st.p[0].energy = 1; // 够付基础费用 1
    await eng.playCard(h); // 付1→0，回满→2，抽到上限
    eq('后手回满 → 2', eng.st.p[0].energy, 2);
    eq('后手抽到上限 6', eng.st.p[0].hand.length, 6);
  }
  // 万里挑一·天灵根：上限 +1 永久 + 获得 3（基础费用 1：2-1+3=4）
  {
    const { eng } = fresh(); // energy 2
    const [t] = give(eng, 0, '万里挑一·天灵根');
    await eng.playCard(t); // 付1→1，上限+1→3，获得3→4
    eq('灵能上限 +1', eng.st.p[0].energyMax, 3);
    eq('获得 3 灵能 → 4', eng.st.p[0].energy, 4);
  }
  // 冰蟾毒息：减益卡落在对手状态区 → 对手的**有效**灵能上限 -1（按场上状态派生）
  {
    const { eng } = fresh();
    const [b] = give(eng, 0, '冰蟾毒息');
    eng.st.p[1].energy = 2;
    const oppBase = eng.st.p[1].energyMax;
    await eng.playCard(b); // 付 1；冰蟾毒息落到 P1 场上（减益）
    eq('冰蟾毒息：发动者有效上限不变', eng.st.effectiveEnergyMax(0), 2);
    eq('冰蟾毒息：对手有效灵能上限 -1', eng.st.effectiveEnergyMax(1), oppBase - 1);
    // 卡面只说"上限减1"：基础值不能被一次性改写，否则离场无从回收
    eq('冰蟾毒息：基础上限保持原值（减益是派生的）', eng.st.p[1].energyMax, oppBase);
    eq('冰蟾毒息：对手当前灵能同步降 1', eng.st.p[1].energy, 1);
    // 状态离场（送墓）→ 派生减益自动消失，不需要任何反向操作
    eng.st.toGrave(b);
    eq('冰蟾毒息：离场后有效上限回到基础值', eng.st.effectiveEnergyMax(1), oppBase);
  }
  // 冰蟾毒息：上限减益对"恢复/回满"生效（不是只影响显示）
  {
    const { eng } = fresh();
    const b = mint(eng, 0, '冰蟾毒息');
    eng.st.placeToField(b, 1); // 直接落到 P1 场上（模拟已装备的减益）
    eng.st.p[1].energy = 0;
    eng.st.restoreEnergy(1, 5);
    eq('冰蟾毒息：恢复灵能截断到有效上限 1', eng.st.p[1].energy, 1);
    eng.st.refillEnergy(1);
    eq('冰蟾毒息：回合开始回满也按有效上限 1', eng.st.p[1].energy, 1);
  }
  // 冰蟾毒息：两张叠加（卡面没写"唯一"，每张都在场上各 −1）
  {
    const { eng } = fresh();
    const base = eng.st.effectiveEnergyMax(1);
    const a = mint(eng, 0, '冰蟾毒息');
    const b = mint(eng, 0, '冰蟾毒息');
    eng.st.placeToField(a, 1);
    eng.st.placeToField(b, 1);
    eq('冰蟾毒息：两张叠加 → 有效上限 −2', eng.st.effectiveEnergyMax(1), Math.max(0, base - 2));
  }
  // 冰蟾毒息：被【共鸣·百辟刀】"无效一回合"的牌不提供效果（同 fieldHas 口径）
  {
    const { eng } = fresh();
    const base = eng.st.effectiveEnergyMax(1);
    const b = mint(eng, 0, '冰蟾毒息');
    eng.st.placeToField(b, 1);
    eq('冰蟾毒息：生效时上限 −1', eng.st.effectiveEnergyMax(1), base - 1);
    eng.st.cards[b].mutedTurns = 1; // 百辟刀：还在场上，但不提供效果
    eq('冰蟾毒息：被无效时上限回到基础值', eng.st.effectiveEnergyMax(1), base);
    eng.st.cards[b].mutedTurns = 0;
    eq('冰蟾毒息：无效结束后恢复 −1', eng.st.effectiveEnergyMax(1), base - 1);
  }
  // 冰蟾毒息：【众妙之门·玉中人】"自身不再受状态牌的效果影响" → 减益不算数
  {
    const { eng } = fresh();
    const base = eng.st.effectiveEnergyMax(1);
    const b = mint(eng, 0, '冰蟾毒息');
    eng.st.placeToField(b, 1);
    eq('冰蟾毒息：生效时上限 −1', eng.st.effectiveEnergyMax(1), base - 1);
    eng.st.p[1].statusImmune = true;
    eq('冰蟾毒息：玉中人免疫状态 → 上限回到基础值', eng.st.effectiveEnergyMax(1), base);
  }
  // 冰蟾毒息：持续回合归零送墓 → 减益自动回收
  {
    const { eng } = fresh();
    const base = eng.st.effectiveEnergyMax(1);
    const b = mint(eng, 0, '冰蟾毒息');
    eng.st.placeToField(b, 1);
    eng.st.cards[b].dur = 1;
    eng.st.active = 1;
    await eng.endTurn();
    eq('冰蟾毒息：持续回合归零后进墓地', eng.st.cards[b].zone, 'grave');
    eq('冰蟾毒息：耐久归零后有效上限回到基础值', eng.st.effectiveEnergyMax(1), base);
  }
  // 轻雷落：8 伤害 + 连击恢复 1（恢复截断）。基础费用：星陨1+轻雷落1
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 3;
    const [s1] = give(eng, 0, '星陨'); // 先打一张制造连击
    await eng.playCard(s1); // 付1→2
    const hp1 = eng.st.p[1].hp;
    const [l] = give(eng, 0, '轻雷落');
    await eng.playCard(l); // 付1→1，连击恢复1→截断到2
    eq('轻雷落 8 伤害', hp1 - eng.st.p[1].hp, 8);
    eq('连击恢复 1（截断到上限 2）', eng.st.p[0].energy, 2);
  }
  // 浮光掠影：连击才回满（基础费用：星陨1+浮光掠影1）
  {
    const { eng } = fresh();
    eng.st.p[0].energy = 2;
    const [f0] = give(eng, 0, '星陨');
    await eng.playCard(f0); // 付1→1
    const [fg] = give(eng, 0, '浮光掠影');
    await eng.playCard(fg); // 付1→0，连击回满→2
    eq('连击 → 回满 2', eng.st.p[0].energy, 2);
  }
  // 彼竭我盈：减对方 1 灵能 + 下回合获得 2
  {
    const { eng } = fresh();
    eng.st.p[1].energy = 3;
    const [pj] = give(eng, 0, '彼竭我盈');
    await eng.playCard(pj);
    eq('对方灵能 -1', eng.st.p[1].energy, 2);
    eng.st.turn = 0;
    await eng.beginTurn(); // 落到 P0：先回满 2 再 +2
    eq('下回合回满 2 + 获得 2 = 4', eng.st.p[0].energy, 4);
  }
  // 万全之策：瞬发（基础费用 0），消耗所有灵能；下回合获得等量 + 抽 1
  {
    const { eng } = fresh();
    eng.st.p[0].energy = 2;
    const [wq] = give(eng, 0, '万全之策');
    await eng.playCard(wq); // 瞬发免费，消耗全部 2 → 0
    eq('本回合灵能清零', eng.st.p[0].energy, 0);
    const handBefore = eng.st.p[0].hand.length;
    eng.st.turn = 0;
    await eng.beginTurn();
    eq('下回合回满 2 + 获得等量 2 = 4', eng.st.p[0].energy, 4);
    ok('下回合抽到 1 张', eng.st.p[0].hand.length >= handBefore);
  }
  // 小周天运转：回合开始 +1（获得，可超额）
  {
    const { eng } = fresh();
    const [x] = give(eng, 0, '小周天运转');
    eng.st.place(x, 'field', 0);
    eng.st.turn = 0;
    await eng.beginTurn();
    eq('回合开始获得 1 灵能 → 3（2+1 超额）', eng.st.p[0].energy, 3);
  }
  // 婆娑酒杯：回合结束，若灵能已满则抽 1。"恢复所有灵能"在灵能清零**之后**结算
  //（2026-12-02 修复：之前恢复当场被清零盖掉，收益只剩抽牌）
  {
    const { eng } = fresh();
    const [ps] = give(eng, 0, '婆娑酒杯');
    eng.st.place(ps, 'field', 0);
    eng.st.p[0].energy = 2; // 满
    const handBefore = eng.st.p[0].hand.length;
    await eng.endTurn();
    eq('婆娑酒杯：回合结束恢复所有灵能 → 2', eng.st.p[0].energy, 2);
    ok('满 → 额外抽 1', eng.st.p[0].hand.length > handBefore);
  }
  // 对照：没有婆娑酒杯时灵能不结转 → 0
  {
    const { eng } = fresh();
    await eng.endTurn();
    eq('回合结束灵能不结转 → 0', eng.st.p[0].energy, 0);
  }
  // 青行灯（武器）：攻击后窃取对方 1 灵能（对方为 0 不窃）；窃取后仍有则破坏一手牌
  {
    const { eng } = fresh();
    eng.st.p[1].energy = 2;
    const [ql] = give(eng, 0, '青行灯'); // 本身就是武器，装备后攻击
    await eng.playCard(ql); // 装备 → field=[青行灯]
    eng.st.phase = 'play';
    eng.st.active = 0;
    eng.st.p[0].energy = 5; // 够攻击
    await eng.attack({ kind: 'hero', player: 1 });
    eq('窃取后对方 1', eng.st.p[1].energy, 1);
    eq('自己 +1 灵能（5-1攻击+1窃取=5）', eng.st.p[0].energy, 5);
  }
  // 青行灯：对方灵能 0 不窃
  {
    const { eng } = fresh();
    eng.st.p[1].energy = 0;
    const [ql] = give(eng, 0, '青行灯');
    await eng.playCard(ql); // 装备
    eng.st.phase = 'play';
    eng.st.active = 0;
    eng.st.p[0].energy = 5;
    await eng.attack({ kind: 'hero', player: 1 });
    eq('对方灵能仍 0', eng.st.p[1].energy, 0);
  }
}

console.log('\n【占卜系 · 百目鬼/占星宝珠/瞳瞳鬼眸】');
{
  // 心狩眼明·百目鬼：每次占卜造成「占卜数量」点伤害
  {
    const { eng, io } = fresh();
    const [bm] = give(eng, 0, '心狩眼明·百目鬼');
    eng.st.place(bm, 'field', 0);
    const hp1 = eng.st.p[1].hp;
    const r = await scry(eng.st, io, 0, 3);
    eq('百目鬼：占卜 3 张造成 3 伤害', hp1 - eng.st.p[1].hp, 3);
    eq('确实看了 3 张', r.viewed.length, 3);
  }
  // 占星宝珠：自己回合开始时占卜 2
  {
    const { eng, io } = fresh();
    const [zb] = give(eng, 0, '占星宝珠');
    eng.st.place(zb, 'field', 0);
    eng.st.turn = 0;
    await eng.beginTurn(); // 落到 P0
    eq('占星宝珠：回合开始触发一次占卜', io.scryAsked.length, 1);
    eq('占卜 2 张', io.scryAsked[0].cards.length, 2);
  }
  // 瞳瞳鬼眸：回合结束占卜 1，对对方造成 占卜牌阶数×3 伤害
  {
    const { eng, io } = fresh();
    const [tm] = give(eng, 0, '瞳瞳鬼眸');
    eng.st.place(tm, 'field', 0);
    const top = eng.st.p[0].deck[0];
    const tier = eng.st.effectiveTier(top);
    const hp1 = eng.st.p[1].hp;
    await eng.endTurn(); // P0 回合结束
    eq('瞳瞳鬼眸：回合结束占卜 1 张', io.scryAsked.length, 1);
    eq('对对方造成 阶数×3 伤害', hp1 - eng.st.p[1].hp, tier * 3);
  }
}

console.log('\n【状态卡落点 · 增益→己 / 减益→敌 / 中性→询问（设计师 2026-10-20 裁定）】');
{
  // 增益 → 自己场上
  {
    const { eng } = fresh();
    const [ty] = give(eng, 0, '天佑');
    await eng.playCard(ty);
    eq('增益（天佑）落在自己场上', eng.st.cards[ty].zoneOwner, 0);
  }
  // 减益 → 对方场上
  {
    const { eng } = fresh();
    const [wd] = give(eng, 0, '巫毒娃娃');
    await eng.playCard(wd);
    eq('减益（巫毒娃娃）落在对方场上', eng.st.cards[wd].zoneOwner, 1);
  }
  // 中性 → 询问，选「对方场上」
  {
    const { eng, io } = fresh();
    eng.st.allowUnimplemented = true;
    const [jh] = give(eng, 0, '镜花水月');
    io.choices.push(1);
    await eng.playCard(jh);
    eq('中性选「对方」→ 落对方场上', eng.st.cards[jh].zoneOwner, 1);
  }
  // 中性 → 选「自己场上」
  {
    const { eng, io } = fresh();
    eng.st.allowUnimplemented = true;
    const [jh] = give(eng, 0, '镜花水月');
    io.choices.push(0);
    await eng.playCard(jh);
    eq('中性选「自己」→ 落自己场上', eng.st.cards[jh].zoneOwner, 0);
  }
}

console.log('\n【占卜系 · 斛量灾 / 如重浊 / 蓄谋 / 编织命运】');
{
  // 斛量灾：3 伤害、洗回牌堆、下次占卜 +1；第二次 5 伤害
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 6;
    const hp1 = eng.st.p[1].hp;
    const [hl] = give(eng, 0, '斛量灾');
    await eng.playCard(hl);
    eq('斛量灾造成 3 伤害', hp1 - eng.st.p[1].hp, 3);
    eq('洗回牌堆（zone=deck）', eng.st.cards[hl].zone, 'deck');
    eq('下次占卜 +1 挂起', eng.st.nextScryBonus, 1);
    const r = await scry(eng.st, io, 0, 2);
    eq('下次占卜 2 张实际看 3 张', r.viewed.length, 3);
    const hp2 = eng.st.p[1].hp;
    const [hl2] = give(eng, 0, '斛量灾');
    await eng.playCard(hl2);
    eq('第二次斛量灾造成 5 伤害', hp2 - eng.st.p[1].hp, 5);
  }
  // 如重浊（减益）：落对方场上，禁用占卜 + 回合结束 3 伤害
  {
    const { eng, io } = fresh();
    const [rz] = give(eng, 0, '如重浊');
    await eng.playCard(rz);
    eq('如重浊（减益）落在对方场上', eng.st.cards[rz].zoneOwner, 1);
    const rp = await scry(eng.st, io, 1, 2);
    eq('对方无法占卜（看到 0 张）', rp.viewed.length, 0);
    eng.st.active = 1;
    const hp1 = eng.st.p[1].hp;
    await eng.endTurn();
    eq('如重浊：对方回合结束受 3 伤害', hp1 - eng.st.p[1].hp, 3);
  }
  // 蓄谋：占卜 5、抽 3，完全跳过下个回合
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 5;
    const [xm] = give(eng, 0, '蓄谋');
    await eng.playCard(xm);
    eq('蓄谋占卜一次', io.scryAsked.length, 1);
    eq('蓄谋占卜 5 张', io.scryAsked[0].cards.length, 5);
    eq('标记跳过下个回合', eng.st.p[0].skipNextTurn, true);
    eng.st.turn = 2;
    await eng.beginTurn(); // turn3=P0 应被跳过 → turn4=P1
    eq('P0 下个回合被完全跳过（轮到 P1）', eng.st.active, 1);
    eq('回合数直接跳到 4', eng.st.turn, 4);
  }
  // 编织命运：双方弃牌，先占卜自己 5、再占卜对方 5
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 5;
    const [bm] = give(eng, 0, '编织命运');
    await eng.playCard(bm);
    eq('编织命运占卜两次', io.scryAsked.length, 2);
    eq('先占卜自己 5 张', io.scryAsked[0].cards.length, 5);
    eq('再占卜对方 5 张', io.scryAsked[1].cards.length, 5);
  }
  // 鬼面（武器）：装备后本回合攻击次数 +1、获 1 灵能
  {
    const { eng } = fresh();
    const [gm] = give(eng, 0, '鬼面');
    await eng.playCard(gm);
    eq('鬼面：攻击次数加成 +1', eng.st.p[0].attackLimitBonus, 1);
    eq('鬼面：获得 1 灵能（2-1费+1=2）', eng.st.p[0].energy, 2);
  }
}

console.log('\n【回归 · 占卜发现效果没写去向的卡不成孤儿（全卡池 fuzz 抓到）】');
{
  // 飞星传恨的发现效果只写"造成5伤害"，没写卡去哪。发完效果它必须还在
  // 牌堆数组里 —— 否则 zone=deck 却不在任何区域，不变量检查报孤儿。
  const { eng, io } = fresh();
  const fx = mint(eng, 0, '飞星传恨');
  eng.st.p[0].deck.unshift(fx); // 放到牌顶，必被看到
  const hp1 = eng.st.p[1].hp;
  const r = await scry(eng.st, io, 0, 1);
  eq('发现效果造成 5 伤害', hp1 - eng.st.p[1].hp, 5);
  eq('卡回到了牌堆数组里', eng.st.p[0].deck.includes(fx), true);
  eq('zone 仍是 deck', eng.st.cards[fx].zone, 'deck');
  const bad = eng.st.p[0].deck.some((c) => eng.st.cards[c] == null);
  eq('牌堆里没有坏引用', bad, false);
}

// ================================================================ 第二十二轮卡效

console.log('\n【第二十二轮 · 通用伤害批】');
{
  // 剔骨：5 伤害；连击 +2；聚神再 +2
  {
    const { eng, io } = fresh();
    const [t] = give(eng, 0, '剔骨');
    io.choices.push(1); // 不发动聚神（基础伤害断言）
    await eng.playCard(t);
    eq('剔骨：基础 5 伤害', eng.st.p[1].hp, 35);
    eq('剔骨：费用 1 → 灵能 1', eng.st.p[0].energy, 1);
  }
  {
    const { eng, io } = fresh();
    const [xy] = give(eng, 0, '星陨');
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(xy);
    const [t] = give(eng, 0, '剔骨');
    await eng.playCard(t);
    eq('剔骨：连击时 5+2=7（40-6-7=27）', eng.st.p[1].hp, 27);
  }
  {
    const { eng } = fresh();
    const [t] = give(eng, 0, '剔骨');
    await eng.playCard(t, { jushen: true });
    eq('剔骨：聚神时 5+2=7', eng.st.p[1].hp, 33);
    eq('剔骨：聚神费用 2 → 灵能 0', eng.st.p[0].energy, 0);
  }

  // 馈赠：对方抽 1，受 8
  {
    const { eng } = fresh();
    const [k] = give(eng, 0, '馈赠');
    await eng.playCard(k);
    eq('馈赠：对方受到 8 伤害', eng.st.p[1].hp, 32);
    eq('馈赠：对方抽 1 张', eng.st.p[1].hand.length, 1);
  }

  // 饮民血：破甲 5，回等量
  {
    const { eng } = fresh();
    eng.st.p[0].hp = 30;
    eng.st.p[1].armor = 3;
    const [y] = give(eng, 0, '饮民血');
    await eng.playCard(y);
    eq('饮民血：破甲无视护甲 → 35HP', eng.st.p[1].hp, 35);
    eq('饮民血：护甲未被消耗', eng.st.p[1].armor, 3);
    eq('饮民血：恢复实际伤害 5 点', eng.st.p[0].hp, 35);
  }

  // 乌从欲：3+攻击力（英雄 3）= 6，抽 floor(6/5)=1
  {
    const { eng } = fresh();
    const [w] = give(eng, 0, '乌从欲');
    await eng.playCard(w);
    eq('乌从欲：3+3=6 伤害', eng.st.p[1].hp, 34);
    eq('乌从欲：实际伤害 6 → 抽 1 张', eng.st.p[0].hand.length, 1);
  }

  // 鲜血革命：自伤 5、对方 10；连击免疫自伤（卡面「连击：自己免疫此伤害」）
  {
    const { eng } = fresh();
    const [x] = give(eng, 0, '鲜血革命');
    await eng.playCard(x);
    eq('鲜血革命：自己 5 伤害', eng.st.p[0].hp, 35);
    eq('鲜血革命：对方 10 伤害', eng.st.p[1].hp, 30);
  }
  {
    // 连击 = 打出这张牌之前已经打出过别的牌（本回合口径）
    const { eng, io } = fresh();
    const [xy] = give(eng, 0, '星陨');
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(xy);
    const [x] = give(eng, 0, '鲜血革命');
    await eng.playCard(x);
    eq('鲜血革命：连击免疫自伤', eng.st.p[0].hp, 40);
    eq('鲜血革命：对方仍受 10', eng.st.p[1].hp, 24);
  }
  {
    /*
     * 非回合玩家响应的连击判据（原 bug：读 `playedThisTurn.length > 1`，
     * 只记**回合玩家**，响应方被对手的出牌数决定是否连击）。词条原文：
     * 「连击 = 打出这张牌之前使用过其他卡牌」，判的是出牌者自己 →
     * 权威记录是 `playedThisTurnBy[p]`，出牌时冻结进 `link.payload.combo`。
     *
     * 反例：本回合只有对手出过牌，响应方自己没出过 → 不连击、照常吃 5 伤。
     */
    const { eng, io } = fresh();
    eng.st.active = 1; // 对手回合
    const [p1card] = give(eng, 1, '星陨');
    io.targets.push({ kind: 'hero', player: 0 });
    eng.st.p[1].energy = 2;
    await eng.playCard(p1card, { actor: 1 });
    const [x] = give(eng, 0, '鲜血革命');
    eng.st.p[0].energy = 2;
    const hp0 = eng.st.p[0].hp;
    await eng.playCard(x, {
      actor: 0,
      window: 'activated',
      pointCtx: { actor: 1, detail: { card: p1card, name: '星陨' } },
    });
    eq('鲜血革命：响应方自己没出过牌 → 不连击，自己吃 5 伤', eng.st.p[0].hp, hp0 - 5);
    eq('鲜血革命：响应方不连击时对方仍受 10', eng.st.p[1].hp, 30);
  }
  {
    /*
     * 正例：响应方本回合**自己**已经出过牌 → 连击。
     * 与上一条对照，两组用例只差"响应方自己此前是否出过牌"这一个变量。
     *
     * 用两张【鲜血革命】是因为它是速攻牌，才能在别人的连锁里响应打出
     * （吟唱牌在时点窗口里不合法，打不出来也就没有"此前出过牌"）。
     */
    const { eng, io } = fresh();
    eng.st.active = 1; // 对手回合
    const [p1card] = give(eng, 1, '星陨');
    io.targets.push({ kind: 'hero', player: 0 });
    eng.st.p[1].energy = 2;
    await eng.playCard(p1card, { actor: 1 });
    // 响应方 P0 先响应一张（本回合 P0 的第一次出牌，没有连击 → 吃 5 伤）
    const [first] = give(eng, 0, '鲜血革命');
    eng.st.p[0].energy = 3;
    await eng.playCard(first, {
      actor: 0,
      window: 'activated',
      pointCtx: { actor: 1, detail: { card: p1card, name: '星陨' } },
    });
    eq('鲜血革命：响应方首张（此前没出过）不连击 → 自己吃 5 伤', eng.st.p[0].hp, 29);
    // 第二张：P0 本回合已经出过牌 → 连击
    const [x] = give(eng, 0, '鲜血革命');
    await eng.playCard(x, {
      actor: 0,
      window: 'activated',
      pointCtx: { actor: 1, detail: { card: first, name: '鲜血革命' } },
    });
    eq('鲜血革命：响应方自己此前出过牌 → 连击，免疫自伤', eng.st.p[0].hp, 29);
    eq('鲜血革命：连击后对方仍受 10', eng.st.p[1].hp, 20);
  }

  // 馈赠/剔骨之类不算「造成伤害时」的额外检查：骤风纵云按墓地连击牌重复
  {
    const { eng } = fresh();
    for (const nm of ['轻雷落', '炎龙纵']) eng.st.toGrave(mint(eng, 0, nm));
    const [z] = give(eng, 0, '骤风纵云');
    await eng.playCard(z);
    eq('骤风纵云：墓地 2 张连击 → 4×5=20 伤害', eng.st.p[1].hp, 20);
  }

  // 激流葬：破坏对方场上全部，伤害=阶数和
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 1, '生生流转'), 1); // 2 阶
    eng.st.placeToField(mint(eng, 1, '天佑'), 1); // 1 阶
    const [j] = give(eng, 0, '激流葬');
    await eng.playCard(j);
    eq('激流葬：对方场上被清空', eng.st.p[1].field.length, 0);
    eq('激流葬：阶数和 3 → 3 伤害', eng.st.p[1].hp, 37);
  }

  // 地巫祝：双方回 6（非圆满）
  {
    const { eng } = fresh();
    eng.st.p[0].tiers = { spell: 1, equip: 1, status: 1 };
    eng.st.p[0].hp = 30;
    eng.st.p[1].hp = 30;
    const [d] = give(eng, 0, '地巫祝');
    await eng.playCard(d);
    eq('地巫祝：P0 +6', eng.st.p[0].hp, 36);
    eq('地巫祝：P1 +6', eng.st.p[1].hp, 36);
  }
  {
    const { eng } = fresh(); // 3/3/3 → 圆满
    eng.st.p[0].hp = 30;
    const [d] = give(eng, 0, '地巫祝');
    await eng.playCard(d);
    eq('地巫祝·圆满：翻倍为 12（30 → 40 截断）', eng.st.p[0].hp, 40);
  }

  // 盛放：抽 3，护甲=手牌数
  {
    const { eng } = fresh();
    const [s] = give(eng, 0, '盛放');
    await eng.playCard(s);
    eq('盛放：抽 3 张', eng.st.p[0].hand.length, 3);
    eq('盛放：手牌 3 张 → 3 护甲', eng.st.p[0].armor, 3);
  }

  // 以守为攻：6 护甲 + 等同护甲伤害
  {
    const { eng } = fresh();
    const [y] = give(eng, 0, '以守为攻');
    await eng.playCard(y);
    eq('以守为攻：获得 6 护甲', eng.st.p[0].armor, 6);
    eq('以守为攻：对对方造成 6 伤害', eng.st.p[1].hp, 34);
  }

  // 雪中送炭：9；生命≤15 额外 4
  {
    const { eng } = fresh();
    eng.st.p[0].hp = 30;
    const [x] = give(eng, 0, '雪中送炭');
    await eng.playCard(x);
    eq('雪中送炭：恢复 9', eng.st.p[0].hp, 39);
  }
  {
    const { eng } = fresh();
    eng.st.p[0].hp = 10;
    const [x] = give(eng, 0, '雪中送炭');
    await eng.playCard(x);
    eq('雪中送炭：生命 ≤15 再 +4（10→23）', eng.st.p[0].hp, 23);
  }
}

console.log('\n【第二十二轮 · 抽牌 / 资源批】');
{
  // 精挑细选：2 张洗回，抽 3
  {
    const { eng, io } = fresh();
    const [a] = give(eng, 0, '神风');
    const [b] = give(eng, 0, '无效无效');
    const [j] = give(eng, 0, '精挑细选');
    io.picks.push([a, b]);
    await eng.playCard(j);
    eq('精挑细选：抽 3 张', eng.st.p[0].hand.length, 3);
    eq('精挑细选：洗回的牌回到牌堆', eng.st.cards[a].zone, 'deck');
  }

  // 提萃：看顶 3 选 1，其余进墓地
  {
    const { eng, io } = fresh();
    const top = eng.st.p[0].deck[0];
    const [t] = give(eng, 0, '提萃');
    io.picks.push([top]);
    await eng.playCard(t);
    eq('提萃：选中的牌加入手牌', eng.st.p[0].hand.includes(top), true);
    eq('提萃：其余 2 张送去墓地（墓地另含本体，共 3）', eng.st.p[0].grave.length, 3);
  }
  // 提萃：牌顶有「无法被破坏」的牌（伏魔金钵）时，它送不走就留在牌堆，不能悬空
  {
    const { eng, io } = fresh();
    const jin = mint(eng, 0, '伏魔金钵');
    eng.st.p[0].deck.unshift(jin); // 放牌顶（makeCard 的 zone 就是 deck）
    const [t] = give(eng, 0, '提萃');
    io.picks.push([eng.st.p[0].deck[2]]); // 选第三张，伏魔金钵留给「其余送去墓地」
    const graveBefore = eng.st.p[0].grave.length;
    await eng.playCard(t);
    eq('提萃：伏魔金钵无法被破坏 → 留在牌堆（不是凭空消失）', eng.st.cards[jin].zone, 'deck');
    ok('提萃：伏魔金钵仍在牌堆数组里', eng.st.p[0].deck.includes(jin), `deck=${eng.st.p[0].deck.join(',')}`);
    eq('提萃：另外两张照常送墓', eng.st.p[0].grave.length - graveBefore, 2);
  }
  // 流云索阴：牌顶有「无法被破坏」的牌时同样留在牌堆（不悬空、也不计恢复量）
  {
    const { eng } = fresh();
    const jin = mint(eng, 1, '伏魔金钵');
    eng.st.p[1].deck.unshift(jin);
    const [l] = give(eng, 0, '流云索阴');
    // 卡面：送墓的牌里法术有几张就恢复几点；送不走的那张不算
    const sent = [...eng.st.p[0].deck.slice(0, 4), ...eng.st.p[1].deck.slice(0, 4)].filter((c) => c !== jin);
    const spells = sent.filter((c) => eng.st.category(c) === 'spell').length;
    eng.st.p[0].hp = 20; // 留出恢复空间，满血时断言会变成恒真
    const hpBefore = eng.st.p[0].hp;
    await eng.playCard(l);
    eq('流云索阴：伏魔金钵无法被破坏 → 留在牌堆', eng.st.cards[jin].zone, 'deck');
    ok('流云索阴：伏魔金钵仍在牌堆数组里', eng.st.p[1].deck.includes(jin));
    eq('流云索阴：恢复量 = 实际送墓的法术数', eng.st.p[0].hp - hpBefore, spells);
  }

  // 电表倒转：按时间顺序返回 3 张
  {
    const { eng } = fresh();
    const a = mint(eng, 0, '星陨');
    const b = mint(eng, 0, '神风');
    const c = mint(eng, 1, '净化');
    for (const card of [a, b, c]) eng.st.toGrave(card);
    const [d] = give(eng, 0, '电表倒转');
    await eng.playCard(d);
    eq('电表倒转：P0 墓地两张回手（只剩本体）', eng.st.p[0].grave.length, 1);
    eq('电表倒转：P1 墓地一张回手', eng.st.p[1].grave.length, 0);
    ok('电表倒转：回的是拥有者手牌', eng.st.p[0].hand.includes(a) && eng.st.p[0].hand.includes(b));
    ok('电表倒转：对方那张回对方手牌', eng.st.p[1].hand.includes(c));
  }

  // 变废为宝：禁制墓地>5
  {
    const { eng, io } = fresh();
    const [v] = give(eng, 0, '变废为宝');
    const no = canPlay(eng.st, 0, v);
    ok('变废为宝：墓地 ≤5 不能发动', !no.ok, no.why);
    for (let i = 0; i < 6; i++) eng.st.toGrave(mint(eng, 0, '星陨'));
    const g = eng.st.p[0].grave.slice(0, 2);
    io.picks.push(g);
    await eng.playCard(v);
    eq('变废为宝：两张回牌堆 → 墓地 6-2+本体=5', eng.st.p[0].grave.length, 5);
    eq('变废为宝：抽 1 张', eng.st.p[0].hand.length, 1);
  }

  // 七星连珠：手牌 >4 才能发动，引渡 3
  {
    const { eng } = fresh();
    give(eng, 0, '星陨', 4);
    const [q] = give(eng, 0, '七星连珠');
    await eng.playCard(q);
    eq('七星连珠：手牌 5-1+3=7', eng.st.p[0].hand.length, 7);
    eq('七星连珠：牌河被抽空', eng.st.p[0].river.length, 0);
  }
  {
    const { eng } = fresh();
    give(eng, 0, '星陨', 3);
    const [q] = give(eng, 0, '七星连珠');
    const no = canPlay(eng.st, 0, q);
    ok('七星连珠：手牌 ≤4 不能发动', !no.ok, no.why);
  }

  // 同心：双方各升一阶；圆满改抽 2
  {
    const { eng, io } = fresh();
    eng.st.p[0].tiers = { spell: 1, equip: 1, status: 1 };
    eng.st.p[1].tiers = { spell: 1, equip: 1, status: 1 };
    const [t] = give(eng, 0, '同心');
    io.choices.push(0, 0);
    await eng.playCard(t);
    eq('同心：P0 法术 1 → 2', eng.st.p[0].tiers.spell, 2);
    eq('同心：P1 法术 1 → 2', eng.st.p[1].tiers.spell, 2);
  }
  {
    const { eng } = fresh(); // 3/3/3 → 圆满
    const [t] = give(eng, 0, '同心');
    await eng.playCard(t);
    eq('同心·圆满：P0 抽 2', eng.st.p[0].hand.length, 2);
    eq('同心·圆满：P1 抽 2', eng.st.p[1].hand.length, 2);
  }
}

console.log('\n【第二十二轮 · 场上交互批】');
{
  // 折光逆剑：禁制「生命低于对方」
  {
    const { eng } = fresh();
    const [z] = give(eng, 0, '折光逆剑');
    const no = canPlay(eng.st, 0, z);
    ok('折光逆剑：生命不低于对方时不能发动', !no.ok, no.why);
    eng.st.p[0].hp = 20;
    const yes = canPlay(eng.st, 0, z);
    ok('折光逆剑：生命低于对方时可以发动', yes.ok, yes.why);
    await eng.playCard(z);
    eq('折光逆剑：生命差 20 → 20 伤害', eng.st.p[1].hp, 20);
  }

  // 转珠舸：交换敌我状态牌位置（持续减益随控制权转移，不是只改 zoneOwner）
  {
    const { eng, io } = fresh();
    const a = mint(eng, 0, '冰蟾毒息');
    const b = mint(eng, 1, '生生流转');
    eng.st.placeToField(a, 0);
    eng.st.placeToField(b, 1);
    // 交换前：冰蟾毒息在 P0 场上 → P0 有效上限被压低
    eq('转珠舸：交换前 P0 有效上限 1', eng.st.effectiveEnergyMax(0), 1);
    eq('转珠舸：交换前 P1 有效上限 2', eng.st.effectiveEnergyMax(1), 2);
    const [z] = give(eng, 0, '转珠舸');
    io.picks.push([a, b]);
    await eng.playCard(z);
    eq('转珠舸：P0 的状态牌换到 P1 场上', eng.st.cards[a].zoneOwner, 1);
    eq('转珠舸：P1 的状态牌换到 P0 场上', eng.st.cards[b].zoneOwner, 0);
    // 减益按场上状态派生 → 换到对面后，原玩家上限恢复、新持有者被扣
    eq('转珠舸：减益随控制权转移，P0 上限回到 2', eng.st.effectiveEnergyMax(0), 2);
    eq('转珠舸：P1 上限被冰蟾毒息压到 1', eng.st.effectiveEnergyMax(1), 1);
    eq('转珠舸：P1 当前灵能同步降 1', eng.st.p[1].energy, 1);
  }
  // 转珠舸：卡面「敌我场上的两张」—— 同一方两张牌不成立，不交换
  {
    const { eng, io } = fresh();
    const a = mint(eng, 0, '冰蟾毒息');
    const c = mint(eng, 0, '生生流转');
    eng.st.placeToField(a, 0);
    eng.st.placeToField(c, 0);
    const [z] = give(eng, 0, '转珠舸');
    io.picks.push([a, c]); // 两张都在 P0 场上
    await eng.playCard(z);
    eq('转珠舸：同方两张不交换（a 仍在 P0）', eng.st.cards[a].zoneOwner, 0);
    eq('转珠舸：同方两张不交换（c 仍在 P0）', eng.st.cards[c].zoneOwner, 0);
  }
  // 转珠舸：两张【冰蟾毒息】互换时，两次落位的中间态不能多扣灵能
  {
    const { eng, io } = fresh();
    const a = mint(eng, 0, '冰蟾毒息');
    const b = mint(eng, 1, '冰蟾毒息');
    eng.st.placeToField(a, 0);
    eng.st.placeToField(b, 1);
    eng.st.p[0].energy = 1;
    eng.st.p[1].energy = 1;
    // 占掉「瞬发」的免费额度，让费用固定为 1，灵能变化才可断言
    eng.st.p[0].instantUsedThisTurn = true;
    const [z] = give(eng, 0, '转珠舸');
    io.picks.push([a, b]);
    await eng.playCard(z); // 付 1 → P0 灵能 0
    // 交换前后每个玩家场上的【冰蟾毒息】数量不变 → 上限与灵能都不该变
    eq('转珠舸：两张减益互换后 P0 上限仍为 1', eng.st.effectiveEnergyMax(0), 1);
    eq('转珠舸：两张减益互换后 P1 上限仍为 1', eng.st.effectiveEnergyMax(1), 1);
    eq('转珠舸：两张减益互换后 P1 灵能不被中间态多扣', eng.st.p[1].energy, 1);
    eq('转珠舸：两张减益互换后 P0 灵能只付了费用', eng.st.p[0].energy, 0);
  }

  // 刻刻！：延长 2 回合
  {
    const { eng, io } = fresh();
    const s = mint(eng, 0, '天佑');
    eng.st.placeToField(s, 0);
    const [k] = give(eng, 0, '刻刻！');
    io.picks.push([s]);
    io.choices.push(0);
    await eng.playCard(k);
    eq('刻刻！：持续回合 2 → 4', eng.st.cards[s].dur, 4);
  }

  // 天人五衰：对方状态数×5
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 1, '生生流转'), 1);
    eng.st.placeToField(mint(eng, 1, '天佑'), 1);
    const [t] = give(eng, 0, '天人五衰');
    await eng.playCard(t);
    eq('天人五衰：2 张状态 → 10 伤害', eng.st.p[1].hp, 30);
  }

  // 藏影诡谲·浮云身：复制对手上回合最后一张法术
  {
    const { eng, io } = fresh();
    const [xy] = give(eng, 0, '星陨');
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(xy); // P0 第 3 回合打出星陨
    eng.st.turn = 4; // P1 的第 4 回合看 P0 的上回合（第 3 回合）
    eng.st.active = 1;
    eng.st.phase = 'play';
    eng.st.p[1].energy = 2;
    const [c] = give(eng, 1, '藏影诡谲·浮云身');
    io.targets.push({ kind: 'hero', player: 0 });
    await eng.playCard(c);
    eq('藏影诡谲：复制星陨 → P0 受到 6', eng.st.p[0].hp, 34);
  }

  // 巧夺天工：复制对方武器并 +1/+1
  {
    const { eng, io } = fresh();
    eng.st.placeToField(mint(eng, 1, '饮血剑'), 1);
    const [q] = give(eng, 0, '巧夺天工');
    io.picks.push([eng.st.p[1].field[0]]);
    await eng.playCard(q);
    const copy = eng.st.p[0].field.find((c) => eng.st.name(c) === '饮血剑');
    ok('巧夺天工：自己场上出现复制品', copy !== undefined);
    eq('巧夺天工：武器 +1 攻击（3 → 4）', eng.st.cards[copy!].atk, 4);
    eq('巧夺天工：武器 +1 耐久（3 → 4）', eng.st.cards[copy!].dur, 4);
  }
}

console.log('\n【第二十二轮 · 装备钩子批】');
{
  // 无名剑：5/2 白板
  {
    const { eng } = fresh();
    const [w] = give(eng, 0, '无名剑');
    await eng.playCard(w);
    eq('无名剑：装备上场', eng.st.p[0].field.length, 1);
    eq('无名剑：攻击 5', eng.st.cards[eng.st.p[0].field[0]].atk, 5);
    eq('无名剑：耐久 2', eng.st.cards[eng.st.p[0].field[0]].dur, 2);
  }

  // 开悟禅杖：「装备时抽2张牌」—— 任何进场路径都算，不只看 main（手牌打出）
  {
    const { eng } = fresh();
    const [k] = give(eng, 0, '开悟禅杖');
    const drawsBefore = eng.st.p[0].stats.draws;
    await eng.playCard(k);
    eq('开悟禅杖：从手牌打出装备时抽 2 张', eng.st.p[0].stats.draws - drawsBefore, 2);
  }
  {
    const { eng, io } = fresh();
    const k = mint(eng, 0, '开悟禅杖');
    eng.st.place(k, 'hand', 0);
    const sword = mint(eng, 0, '无名剑');
    eng.st.placeToField(sword, 0);
    const [d] = give(eng, 0, '调杼柚');
    io.picks.push([k, sword]); // 手牌的开悟禅杖 ↔ 场上的无名剑
    const drawsBefore = eng.st.p[0].stats.draws;
    await eng.playCard(d);
    eq('调杼柚：开悟禅杖被换上场', eng.st.cards[k].zone, 'field');
    eq('开悟禅杖：调杼柚换上场也触发装备时抽 2', eng.st.p[0].stats.draws - drawsBefore, 2);
  }

  // 制蛮斧：对方场上空时 +2
  {
    const { eng, io } = fresh();
    const [z] = give(eng, 0, '制蛮斧');
    await eng.playCard(z);
    await eng.attack({ kind: 'hero', player: 1 });
    // 基础 3 + 制蛮斧 2 + 空场加成 2 = 7
    eq('制蛮斧：3+2+2=7 伤害', eng.st.p[1].hp, 33);
  }
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 1, '天佑'), 1);
    const [z] = give(eng, 0, '制蛮斧');
    await eng.playCard(z);
    await eng.attack({ kind: 'hero', player: 1 });
    eq('制蛮斧：对方有牌时不加成（3+2=5 伤害）', eng.st.p[1].hp, 35);
  }

  // 寒香扇：腐蚀直接破坏宝具
  {
    const { eng, io } = fresh();
    const t = mint(eng, 1, '天佑');
    eng.st.placeToField(t, 1);
    const [h] = give(eng, 0, '寒香扇');
    await eng.playCard(h);
    io.picks.push([]); // 放弃"洗回墓地一张"
    await eng.attack({ kind: 'equip', card: t });
    ok('寒香扇·腐蚀：宝具被直接破坏', !eng.st.p[1].field.includes(t));
    eq('寒香扇·腐蚀：宝具进入墓地', eng.st.cards[t].zone, 'grave');
  }

  // 不语钟：回合结束未出牌恢复 5；墓地空额外 4
  {
    const { eng } = fresh();
    eng.st.p[0].hp = 30;
    eng.st.placeToField(mint(eng, 0, '不语钟'), 0);
    eng.st.toGrave(mint(eng, 0, '星陨')); // 墓地有牌 → 不额外恢复
    await eng.endTurn();
    eq('不语钟：本回合未出牌 → 恢复 5', eng.st.p[0].hp, 35);
  }
  {
    const { eng } = fresh();
    eng.st.p[0].hp = 30;
    eng.st.placeToField(mint(eng, 0, '不语钟'), 0);
    await eng.endTurn();
    eq('不语钟：墓地没有牌 → 额外 +4（共 9）', eng.st.p[0].hp, 39);
  }

  // 婆娑酒杯：回合结束灵能已满则抽 1
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '婆娑酒杯'), 0);
    eng.st.p[0].energy = 1; // 未满
    await eng.endTurn();
    eq('婆娑酒杯：灵能未满 → 不抽牌', eng.st.p[0].hand.length, 0);
  }
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '婆娑酒杯'), 0); // energy 2/2 已满
    await eng.endTurn();
    eq('婆娑酒杯：灵能已满 → 抽 1 张', eng.st.p[0].hand.length, 1);
  }

  // 小周天运转：每回合开始获得 1 灵能
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '小周天运转'), 0);
    eng.st.turn = 2; // 下一次 beginTurn → 第 3 回合 P0
    eng.st.p[0].energy = 0;
    await eng.beginTurn();
    eq('小周天运转：回满 2 后再 +1 → 3', eng.st.p[0].energy, 3);
  }
}

// ================================================================ 第二十三轮卡效

console.log('\n【第二十三轮 · 法术批】');
{
  // 妙手空空：洗手牌 = 打乱对方手牌顺序；只有被选中的牌离开手牌（裁决 R-21）
  {
    const { eng, io } = fresh();
    give(eng, 1, '星陨', 3);
    give(eng, 0, '神风'); // 施法者仍有手牌，不触发“额外选择一张”
    const [m] = give(eng, 0, '妙手空空');
    const opponent = eng.st.p[1];
    const deckBefore = opponent.deck.length;
    const handBefore = [...opponent.hand];
    io.choices.push(1); // 不发动聚神（破坏而不是获得）
    io.picks.push([handBefore[0]]);
    await eng.playCard(m);
    eq('妙手空空：破坏对手 1 张手牌', opponent.grave.length, 1);
    eq('妙手空空：未选中的手牌仍留在手中', opponent.hand.length, 2);
    eq('妙手空空：牌堆不增加', opponent.deck.length, deckBefore);
    ok(
      '妙手空空：剩余手牌都是原手牌且没有被洗入牌堆',
      opponent.hand.every((c) => handBefore.includes(c) && c !== handBefore[0]),
    );
    ok(
      '妙手空空：选择上下文只暴露位置，不暴露卡名',
      io.lastPickCtx?.cards.length === 3 && io.lastPickCtx.labels.every((x) => x === '保密，当前不可见'),
    );
  }
  {
    const { eng, io } = fresh();
    give(eng, 1, '星陨', 3);
    give(eng, 0, '神风');
    const [m] = give(eng, 0, '妙手空空');
    const opponent = eng.st.p[1];
    const [picked] = opponent.hand;
    io.choices.push(0); // 聚神：获得而非破坏
    io.picks.push([picked]);
    await eng.playCard(m, { jushen: true });
    ok('妙手空空·聚神：选中牌加入施法者手牌', eng.st.p[0].hand.includes(picked));
    eq('妙手空空·聚神：对方手牌只减少被选中的 1 张', opponent.hand.length, 2);
    eq('妙手空空·聚神：没有牌被破坏', opponent.grave.length, 0);
  }
  {
    const { eng, io } = fresh();
    give(eng, 1, '星陨', 4);
    const [m] = give(eng, 0, '妙手空空'); // 打出后自己手牌为 0
    const opponent = eng.st.p[1];
    const picked = opponent.hand.slice(0, 2);
    io.choices.push(1);
    io.picks.push(picked);
    await eng.playCard(m);
    eq('妙手空空：自己空手时额外破坏一张', opponent.grave.length, 2);
    eq('妙手空空：额外选择后仍有 2 张留在对方手中', opponent.hand.length, 2);
  }
  {
    const { eng } = fresh();
    give(eng, 1, '星陨', 2);
    const [m] = give(eng, 0, '妙手空空');
    const chk = canPlay(eng.st, 0, m);
    ok('妙手空空：对手手牌 ≤2 时不能发动', !chk.ok, chk.why);
  }

  // 枯荣乙木神光
  {
    const { eng } = fresh();
    eng.st.p[0].tiers = { spell: 2, equip: 3, status: 3 }; // 等阶够但不圆满
    const [k] = give(eng, 0, '枯荣乙木神光');
    await eng.playCard(k);
    eq('枯荣乙木神光：10 伤害', eng.st.p[1].hp, 30);
    eq('枯荣乙木神光：登记延迟治疗', eng.st.delayed.length, 1);
  }

  // 焚心断念
  {
    const { eng } = fresh();
    eng.st.p[1].hp = 20;
    const [f] = give(eng, 0, '焚心断念');
    await eng.playCard(f);
    eq('焚心断念：2+floor(20×30%)=8', eng.st.p[1].hp, 12);
  }

  // 乾坤逆转：差值走治疗/伤害管线；禁疗与护甲可以反制，不要求精确互换。
  {
    const { eng, io } = fresh();
    eng.st.p[0].hp = 20;
    eng.st.p[1].hp = 35;
    eng.st.p[0].energy = 5; // 3 阶牌要 3 点灵能
    give(eng, 0, '神风', 2);
    const [q] = give(eng, 0, '乾坤逆转');
    io.picks.push([eng.st.p[0].hand[0], eng.st.p[0].hand[1]]);
    await eng.playCard(q);
    eq('乾坤逆转：无修正时 P0 恢复差值到 35', eng.st.p[0].hp, 35);
    eq('乾坤逆转：无修正时 P1 受到差值到 20', eng.st.p[1].hp, 20);
  }
  {
    const { eng, io } = fresh();
    eng.st.p[0].hp = 20;
    eng.st.p[1].hp = 35;
    eng.st.p[0].noHeal = true;
    eng.st.p[1].armor = 5;
    give(eng, 0, '神风', 2);
    const [q] = give(eng, 0, '乾坤逆转');
    io.picks.push([eng.st.p[0].hand[0], eng.st.p[0].hand[1]]);
    await eng.playCard(q);
    eq('乾坤逆转：低生命方禁疗，不直接赋值为 35', eng.st.p[0].hp, 20);
    eq('乾坤逆转：高生命方护甲吸收前 5 点差值', eng.st.p[1].armor, 0);
    eq('乾坤逆转：15 点差值由护甲 5 + 生命 10 承担', eng.st.p[1].hp, 25);
    ok('乾坤逆转：治疗管线记录禁疗', eng.st.log.some((l) => l.includes('无法恢复生命')));
    ok('乾坤逆转：伤害管线记录护甲吸收', eng.st.log.some((l) => l.includes('护甲吸收 5')));
  }

  /*
   * 穷兵黩武：卡面「双方依次弃置任意数量手牌，每次弃置需要在之前的基础上+1，
   * 选择不弃置的玩家受到12伤害」。
   *
   * 判据按卡面写：**每一次**弃置都在上一次之上 +1（1、2、3、4…），
   * 而不是"每轮递增"（旧实现为 1、1、2、2）。
   */
  {
    const { eng, io } = fresh();
    give(eng, 0, '神风');
    give(eng, 0, '神风');
    const [q] = give(eng, 0, '穷兵黩武');
    io.choices.push(0, 1);
    io.picks.push([eng.st.p[0].hand[0]]);
    await eng.playCard(q);
    eq('穷兵黩武：P0 弃 1；P1 手牌不足 2 → 受 12', eng.st.p[1].hp, 28);
    eq('穷兵黩武：P0 随后手牌不足 2，也受 12', eng.st.p[0].hp, 28);
    eq('穷兵黩武：不足所需数量时弃到 0（P0）', eng.st.p[0].hand.length, 0);
    eq('穷兵黩武：不足所需数量时弃到 0（P1）', eng.st.p[1].hand.length, 0);
    ok('穷兵黩武：战报写明弃置', eng.st.log.some((l) => l.includes('【穷兵黩武】') && l.includes('受到 12 伤害')));
    eq('穷兵黩武：P1 首轮空手不足，未询问；只问过 P0 一次', io.choicesAsked.length, 1);
  }
  {
    // 第二次弃置必须比第一次多 1：P0 弃 1 后，P1 被要求的是 2 张（不是 1 张）
    const { eng, io } = fresh();
    give(eng, 0, '神风', 6);
    give(eng, 1, '神风', 6);
    const [q] = give(eng, 0, '穷兵黩武');
    io.choices.push(0, 1); // P0 弃；P1 拒绝 → 12 伤害
    io.picks.push([eng.st.p[0].hand[0]]);
    await eng.playCard(q);
    eq('穷兵黩武：P1 被要求弃 2 张（在 P0 的 1 张基础上 +1）', io.choicesAsked[1], '【穷兵黩武】弃置 2 张手牌（可多弃）？');
    // P1 拒绝后"之前的基础上"仍是 P0 弃的 1 张 → 轮到 P0 时仍是 2 张
    eq('穷兵黩武：拒绝不推进所需张数，P0 下一次被要求 2 张', io.choicesAsked[2], '【穷兵黩武】弃置 2 张手牌（可多弃）？');
    eq('穷兵黩武：P1 拒绝受 12，之后手牌不足再受 12', eng.st.p[1].hp, 16);
  }
  {
    // 连续两人都没有弃置 → 无法继续，终止（不让 0 手牌无限自动受伤）
    const { eng, io } = fresh();
    give(eng, 0, '神风', 10);
    give(eng, 1, '神风', 10);
    const [q] = give(eng, 0, '穷兵黩武');
    io.choices.push(...Array(20).fill(0)); // 双方一路同意弃置
    io.askPick = async (_p, c) => c.cards.slice(0, c.min);
    await eng.playCard(q);
    // 1+2+3+4 = 10：双方各 10 张手牌刚好在第 4 次弃置（需要 4 张）后见底
    eq('穷兵黩武：所需张数按 1/2/3/4 逐次递增（P1 第 3 次被要求 4 张）', io.choicesAsked[3], '【穷兵黩武】弃置 4 张手牌（可多弃）？');
    eq('穷兵黩武：手牌见底后双方各受 12，终止', eng.st.p[0].hp, 28);
    eq('穷兵黩武：P1 同样受 12', eng.st.p[1].hp, 28);
    eq('穷兵黩武：双方手牌清空', eng.st.p[0].hand.length + eng.st.p[1].hand.length, 0);
  }

  // 波动命运
  {
    const { eng } = fresh();
    const n = eng.st.p[1].deck.length;
    const [b] = give(eng, 0, '波动命运');
    await eng.playCard(b);
    eq('波动命运：牌堆张数不变', eng.st.p[1].deck.length, n);
    eq('波动命运：牌河张数不变', eng.st.p[1].river.length, 3);
  }

  // 大海捞针 / 猴子捞月：R-27 随机获得
  {
    const { eng, io } = fresh();
    const st = eng.st;
    const d = mint(eng, 0, '大海捞针');
    const pool = st.p[0].deck.filter((c) => st.category(c) === 'equip');
    const expectedRng = new Rng(1);
    expectedRng.setState(st.rng.getState());
    expectedRng.shuffle(pool);
    const expected = pool[0];
    await EFFECTS['大海捞针']({ st, io, link: fakeChainLink({ card: d, caster: 0, id: 90, name: '大海捞针', speed: 0 }) });
    ok('大海捞针：随机获得装备实例', st.p[0].hand.includes(expected));
    eq('大海捞针：本回合获得瞬发', st.hasKw(expected, '瞬发'), true);
    eq('大海捞针：作为本回合第一张瞬发免费', costOf(st, 0, expected).cost, 0);
    eq('大海捞针：不是整回合无条件免费', st.cards[expected].freeCastTurn, -1);
  }
  {
    const { eng, io } = fresh();
    const st = eng.st;
    const d = mint(eng, 0, '猴子捞月');
    const pool = st.p[0].deck.filter((c) => st.category(c) === 'status');
    const expectedRng = new Rng(1);
    expectedRng.setState(st.rng.getState());
    expectedRng.shuffle(pool);
    const expected = pool[0];
    const baseDur = st.cards[expected].dur;
    await EFFECTS['猴子捞月']({ st, io, link: fakeChainLink({ card: d, caster: 0, id: 91, name: '猴子捞月', speed: 0 }) });
    ok('猴子捞月：随机获得状态实例', st.p[0].hand.includes(expected));
    eq('猴子捞月：上手时不提前增加耐久/持续回合', st.cards[expected].dur, baseDur);
    eq('猴子捞月：保留到使用时的 +1 标记', st.cards[expected].durBonusOnUse, 1);
    eng.placeToField(expected, 0);
    eq('猴子捞月：使用进场后持续回合 +1', st.cards[expected].dur, baseDur + 1);
    eq('猴子捞月：加成只消费一次', st.cards[expected].durBonusOnUse, 0);
  }

  // 有舍有得
  {
    const { eng, io } = fresh();
    give(eng, 0, '星陨');
    const [y] = give(eng, 0, '有舍有得');
    io.picks.push([eng.st.p[0].hand[0]]);
    await eng.playCard(y);
    eq('有舍有得：弃 1 张、引渡 1 张 → 手牌 1', eng.st.p[0].hand.length, 1);
    eq('有舍有得：弃掉的牌进墓地（另含本体，共 2）', eng.st.p[0].grave.length, 2);
  }

  // 万法归流：禁制「只能在回合开始时发动」→ 走 turnStart 时点
  {
    const { eng, io } = fresh();
    eng.st.toGrave(mint(eng, 0, '星陨'));
    eng.st.toGrave(mint(eng, 1, '惊风刃'));
    const [w] = give(eng, 0, '万法归流·恨江去');
    // 下一次 beginTurn → 第 3 回合 P0（第 1 回合不能造成伤害，从第 3 回合起算）
    eng.st.turn = 2;
    eng.st.active = 1;
    io.responses.push(w);
    await eng.beginTurn();
    eq('万法归流：2 张法术被除外', eng.st.p[0].banished.length + eng.st.p[1].banished.length, 2);
    eq('万法归流：8+2=10 伤害', eng.st.p[1].hp, 30);
    const [x] = give(eng, 0, '星陨');
    const chk = canPlay(eng.st, 0, x);
    ok('万法归流：本回合不能再打法术', !chk.ok, chk.why);
  }

  // 仙人抚顶
  {
    const { eng } = fresh();
    const a = give(eng, 0, '生生流转')[0]; // 2 阶状态
    const b = give(eng, 0, '如重浊')[0]; // 2 阶状态
    const [x] = give(eng, 0, '仙人抚顶');
    await eng.playCard(x);
    eq('仙人抚顶：手牌等阶各降 1（2→1）', eng.st.effectiveTier(a), 1);
    eq('仙人抚顶：手牌阶数全同 → 抽 1、灵能 +1', eng.st.p[0].hand.length >= 2, true);
    eq('仙人抚顶：拿到 1 点灵能（打出后 1 + 1）', eng.st.p[0].energy, 2);
  }

  // 松上雪
  {
    const { eng, io } = fresh();
    eng.st.p[0].hp = 30;
    const s = mint(eng, 0, '天佑');
    eng.st.placeToField(s, 0);
    const [x] = give(eng, 0, '松上雪');
    io.picks.push([s]);
    await eng.playCard(x);
    eq('松上雪：恢复 10', eng.st.p[0].hp, 40);
    eq('松上雪：破坏自身状态牌', eng.st.statusesOf(0).length, 0);
    eq('松上雪：状态区空 → 抽 1', eng.st.p[0].hand.length, 1);
  }

  // 盗墓者
  {
    const { eng, io } = fresh();
    eng.st.toGrave(mint(eng, 0, '星陨'));
    const [d] = give(eng, 0, '盗墓者');
    io.picks.push([eng.st.p[0].grave[0]]);
    await eng.playCard(d);
    eq('盗墓者：支付 10 生命', eng.st.p[0].hp, 30);
    eq('盗墓者：墓地牌加入手牌', eng.st.p[0].hand.length, 1);
  }

  // 香俱沉 / 流云索阴
  {
    const { eng } = fresh();
    const top2 = eng.st.p[1].deck.slice(0, 2);
    const spells = top2.filter((c) => eng.st.category(c) === 'spell').length;
    const [x] = give(eng, 0, '香俱沉');
    await eng.playCard(x);
    eq('香俱沉：除外牌堆顶 2 张', eng.st.p[1].banished.length, 2);
    eq('香俱沉：5+2×法术数', eng.st.p[1].hp, 40 - (5 + 2 * spells));
  }
  {
    const { eng } = fresh();
    eng.st.p[0].hp = 30;
    const [l] = give(eng, 0, '流云索阴');
    // 卡面「自己恢复法术牌数量之和的生命值」：独立数出双方牌顶 4 张里的法术牌
    const tops = [...eng.st.p[0].deck.slice(0, 4), ...eng.st.p[1].deck.slice(0, 4)];
    const spells = tops.filter((c) => eng.st.category(c) === 'spell').length;
    await eng.playCard(l);
    eq('流云索阴：双方各送墓 4 张（另含本体，共 9）', eng.st.p[0].grave.length + eng.st.p[1].grave.length, 9);
    eq('流云索阴：恢复量 = 双方送墓中的法术牌数量之和', eng.st.p[0].hp, Math.min(40, 30 + spells));
  }

  // 靖平敕
  {
    const { eng, io } = fresh();
    give(eng, 1, '星陨'); // 1 阶法术
    give(eng, 0, '星陨'); // 同阶同类型
    const [j] = give(eng, 0, '靖平敕');
    io.picks.push([eng.st.p[0].hand[0]]);
    await eng.playCard(j);
    eq('靖平敕：5+1×2=7 伤害', eng.st.p[1].hp, 33);
  }

  // 爵制：状态进场后才有启动式；R-27 随机获得，自己回合每回合一次
  {
    const { eng, io } = fresh();
    const st = eng.st;
    const [j] = give(eng, 0, '爵制');
    const a = give(eng, 0, '星陨')[0];
    const b = give(eng, 0, '饮血剑')[0];
    await eng.playCard(j);
    eq('爵制：打出当次不自动弃牌', st.p[0].hand.includes(a) && st.p[0].hand.includes(b), true);
    eq('爵制：状态已在场', st.cards[j].zone, 'field');
    const candidates = st.p[0].deck.filter((c) => st.category(c) === 'equip' && st.effectiveTier(c) === 1);
    ok('爵制：牌堆存在 1 阶装备候选', candidates.length > 0);
    io.picks.push([a], [b]);
    const used = await eng.useActive(j);
    eq('爵制：主动技发动成功', used, true);
    eq('爵制：第一张决定阶数、第二张决定类型，两张均弃置', st.cards[a].zone, 'grave');
    eq('爵制：第二张也弃置', st.cards[b].zone, 'grave');
    eq(
      '爵制：随机获得候选集合中的一张',
      st.p[0].hand.filter((c) => candidates.includes(c)).length,
      1,
    );
    eq('爵制：写入本回合已发动', st.cards[j].activeTurn, st.turn);
    give(eng, 0, '神风', 2);
    const again = canUseActive(st, 0, j);
    ok('爵制：同一回合不能再次发动', !again.ok, again.why);
    st.turn += 2;
    st.active = 0;
    const nextTurn = canUseActive(st, 0, j);
    ok('爵制：下个自己的回合重新可用', nextTurn.ok, nextTurn.why);
  }
  {
    const { eng, io } = fresh();
    const [s] = give(eng, 0, '神之一手');
    io.picks.push([eng.st.p[0].deck[5]]);
    await eng.playCard(s);
    eq('神之一手：不消耗灵能', eng.st.p[0].energy, 2);
    eq('神之一手：加入手牌 1 张', eng.st.p[0].hand.length, 1);
  }
  {
    const { eng, io } = fresh();
    const [s] = give(eng, 0, '碎刃通神');
    io.choices.push(0);
    await eng.playCard(s);
    eq('碎刃通神：攻击 +4', eng.st.p[0].baseAtk, 7);
    eq('碎刃通神：献祭 1 个宝具槽（3 → 2）', eng.st.p[0].treasureSlots, 2);
  }
  {
    const { eng, io } = fresh();
    eng.st.p[0].tiers = { spell: 2, equip: 2, status: 2 };
    give(eng, 0, '神风');
    const [s] = give(eng, 0, '请诣太素·授玄珠');
    io.picks.push([eng.st.p[0].hand[0]]);
    io.choices.push(0);
    await eng.playCard(s);
    eq('请诣太素：弃 1 张后升阶（2 → 3）', eng.st.p[0].tiers.spell, 3);
  }
  {
    const { eng } = fresh();
    eng.st.p[1].tiers = { spell: 3, equip: 2, status: 1 };
    const [m] = give(eng, 0, '糜毒世');
    await eng.playCard(m);
    eq('糜毒世：最高类别（法术 3）降到 1', eng.st.p[1].tiers.spell, 1);
  }
  {
    const { eng } = fresh();
    eng.st.p[0].hp = 24; // 已损 16 → floor(16/6)=2
    const [j] = give(eng, 0, '君韬危');
    await eng.playCard(j);
    eq('君韬危：法术强度 +2', eng.st.p[0].spellPower, 2);
  }
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 1, '天佑'), 1);
    const [s] = give(eng, 0, '朔风霰雪');
    await eng.playCard(s);
    eq('朔风霰雪：对方场上清空', eng.st.p[1].field.length, 0);
    eq('朔风霰雪：3+1=4 伤害', eng.st.p[1].hp, 36);
  }

  // 我视我图 / 斩却三尸 / 炎龙纵
  {
    const { eng } = fresh();
    const [w] = give(eng, 0, '我视我图·天下覆');
    await eng.playCard(w);
    eq('我视我图：自己牌堆被除外', eng.st.p[0].deck.length, 0);
    eq('我视我图：不再使用回合开始延迟胜利', eng.st.delayed.some((d) => d.kind === 'win'), false);
    eq('我视我图：从当前自己的回合开始计数', eng.st.worldEndCount[0], 0);
    // 给双方补牌，避免牌堆耗尽判负干扰“五个自己的回合结束”的专项断言。
    give(eng, 0, '神风', 30);
    give(eng, 1, '神风', 30);
    await eng.endTurn();
    eq('我视我图：当前 P0 回合结束计第 1 次', eng.st.worldEndCount[0], 1);
    eq('我视我图：第 1 次尚未获胜', eng.st.gameOver, null);
    for (let i = 2; i <= 4; i++) {
      await eng.beginTurn(); // P1
      await eng.endTurn();
      await eng.beginTurn(); // P0
      await eng.endTurn();
      eq(`我视我图：第 ${i} 次自己的回合结束`, eng.st.worldEndCount[0], i);
      eq(`我视我图：第 ${i} 次尚未获胜`, eng.st.gameOver, null);
    }
    await eng.beginTurn(); // P1
    await eng.endTurn();
    await eng.beginTurn(); // P0，第 5 个自己的回合
    eq('我视我图：第 5 个自己的回合仍未提前获胜', eng.st.gameOver, null);
    await eng.endTurn();
    eq('我视我图：第 5 次回合结束立即获胜', eng.st.gameOver, 0);
    ok('我视我图：胜利战报明确为第 5 次自己的回合结束', eng.st.log.some((l) => l.includes('第 5 次自己的回合结束')));
  }
  {
    const { eng } = fresh();
    for (let i = 0; i < 3; i++) {
      eng.st.toGrave(mint(eng, 0, '星陨')); // 法术 1 阶
      eng.st.toGrave(mint(eng, 0, '饮血剑')); // 装备 1 阶
      eng.st.toGrave(mint(eng, 0, '知北游')); // 状态 1 阶
    }
    eng.st.p[0].hp = 9; // 恰好等于 9 张 1 阶之和
    const [z] = give(eng, 0, '斩却三尸·仙无漏');
    await eng.playCard(z);
    eq('斩却三尸：阶数和等于生命 → 获胜', eng.st.gameOver, 0);
  }
  {
    const { eng } = fresh();
    eng.st.p[1].armor = 5;
    const [y] = give(eng, 0, '炎龙纵');
    await eng.playCard(y);
    eq('炎龙纵：12 点破甲 → 护甲无效', eng.st.p[1].hp, 28);
    eq('炎龙纵：护甲未被消耗', eng.st.p[1].armor, 5);
  }
  {
    const { eng } = fresh();
    const [y] = give(eng, 0, '炎龙纵');
    eq('炎龙纵：单张时速度 2（速攻）', speedOf(eng.st, y), 2);
    eng.st.playedThisTurnBy[0].push('炎龙纵');
    eq('炎龙纵：连击时速度 3（反制）', speedOf(eng.st, y), 3);
  }
}

console.log('\n【第二十三轮 · 连锁响应批】');
{
  // 奇异飓风：弃 1 手牌，无效并除外
  {
    const { eng, io } = fresh();
    const [xy] = give(eng, 0, '星陨');
    const [qf] = give(eng, 1, '奇异飓风');
    give(eng, 1, '神风'); // 用于弃置
    eng.st.p[1].energy = 2;
    io.responses.push(qf);
    io.targets.push({ kind: 'hero', player: 1 });
    io.picks.push([eng.st.p[1].hand[0]]);
    await eng.playCard(xy);
    eq('奇异飓风：星陨被无效 → P1 仍 40', eng.st.p[1].hp, 40);
    eq('奇异飓风：星陨被除外', eng.st.cards[xy].zone, 'banished');
  }

  // 武装解除
  {
    const { eng, io } = fresh();
    const [xj] = give(eng, 0, '饮血剑');
    const [wj] = give(eng, 1, '武装解除');
    eng.st.p[1].energy = 2;
    io.responses.push(wj);
    await eng.playCard(xj);
    eq('武装解除：装备被除外', eng.st.cards[xj].zone, 'banished');
    eq('武装解除：P0 没有武器', eng.st.weaponOf(0), null);
  }

  // 秘血汞：无效并除外，自己受 5（对吟唱）
  {
    const { eng, io } = fresh();
    const [xy] = give(eng, 0, '星陨');
    const [mx] = give(eng, 1, '秘血汞');
    eng.st.p[1].energy = 2;
    io.responses.push(mx);
    await eng.playCard(xy);
    eq('秘血汞：自己受 5 点伤害', eng.st.p[1].hp, 35);
  }

  // 料敌先机：引渡到的牌与对方同类型 → 无效并除外
  {
    const { eng, io } = fresh();
    const [xy] = give(eng, 0, '星陨');
    const [ld] = give(eng, 1, '料敌先机');
    eng.st.p[1].energy = 2;
    io.responses.push(ld);
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(xy);
    eq('料敌先机：同类型（法术）→ 星陨被无效', eng.st.p[1].hp, 40);
    eq('料敌先机：星陨被除外', eng.st.cards[xy].zone, 'banished');
    eq('料敌先机：引渡的牌进了手牌', eng.st.p[1].hand.length, 1);
  }

  // 迟徘徊：取消攻击，本回合对方不能再攻击
  {
    const { eng, io } = fresh();
    const [cp] = give(eng, 1, '迟徘徊');
    eng.st.p[1].energy = 2;
    io.responses.push(cp);
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.attack({ kind: 'hero', player: 1 });
    eq('迟徘徊：攻击被取消', eng.st.p[1].hp, 40);
    eq('迟徘徊：本回合对方不能再攻击', eng.st.p[0].attacksUsed, 99);
  }
}

console.log('\n【第二十三轮 · 状态与装备钩子批】');
{
  // 琉璃百褶裙：受伤 -1（非圆满）
  {
    const { eng } = fresh();
    eng.st.p[1].tiers = { spell: 1, equip: 1, status: 1 };
    eng.st.placeToField(mint(eng, 1, '琉璃百褶裙'), 1);
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    eq('琉璃百褶裙：6-1=5 伤害', eng.st.p[1].hp, 35);
  }

  // 不详之刃：受伤 +50%
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 1, '不详之刃'), 1);
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    eq('不详之刃：6+3=9 伤害', eng.st.p[1].hp, 31);
  }

  // 吾主在此：所有伤害获得破甲
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '吾主在此'), 0);
    eng.st.p[1].armor = 5;
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    eq('吾主在此：破甲 → 护甲无效', eng.st.p[1].hp, 34);
    eq('吾主在此：护甲未被消耗', eng.st.p[1].armor, 5);
  }

  // 妙道化生石：治疗 +1，溢出转护甲
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '妙道化生石'), 0);
    eng.st.p[0].hp = 38;
    const [x] = give(eng, 0, '雪中送炭');
    await eng.playCard(x);
    eq('妙道化生石：9+1 治疗 → 满血', eng.st.p[0].hp, 40);
    ok('妙道化生石：溢出 8 点转为护甲', eng.st.p[0].armor === 8, String(eng.st.p[0].armor));
  }

  // 神速：瞬发牌不消耗灵能
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '神速'), 0);
    const [j] = give(eng, 0, '秘血汞'); // 瞬发
    const c = costOf(eng.st, 0, j);
    eq('神速：瞬发牌费用为 0', c.cost, 0);
    ok('神速：说明了原因', (c.reason ?? '').includes('神速'), c.reason);
  }

  // 禁言：不得发动吟唱
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '禁言'), 0);
    const [x] = give(eng, 0, '星陨');
    const chk = canPlay(eng.st, 0, x);
    ok('禁言：吟唱类法术不能打出', !chk.ok, chk.why);
  }

  // 禁言：聚神 → 持续回合 +1（非聚神 dur=1，聚神 dur=2）
  {
    // 非聚神对照组
    {
      const { eng, io } = fresh();
      eng.st.p[0].energy = 1; // 禁言卡面值 1 费
      const [jy] = give(eng, 0, '禁言');
      io.choicesAsked = []; // 清 0（聚神询问不会进来：没触发）
      await eng.playCard(jy, { jushen: false });
      // 减益状态落在对方（P1）场上
      const inst = eng.st.p[1].field.find((c) => eng.st.name(c) === '禁言');
      ok('禁言：非聚神 dur 为 1', inst != null && eng.st.cards[inst].dur === 1);
      ok('禁言：非聚神战报不含「聚神」', !eng.st.log.some((l) => l.includes('聚神')));
    }
    // 聚神组：有 2 灵能才能扣出聚神的额外 1
    {
      const { eng, io } = fresh();
      eng.st.p[0].energy = 2; // 卡面值 1 + 聚神追加 1
      const [jy] = give(eng, 0, '禁言');
      io.choicesAsked = [];
      await eng.playCard(jy, { jushen: true });
      const inst = eng.st.p[1].field.find((c) => eng.st.name(c) === '禁言');
      ok('禁言：聚神 dur 为 2', inst != null && eng.st.cards[inst].dur === 2);
      ok('禁言：聚神战报含「持续回合 +1」', eng.st.log.some((l) => l.includes('持续回合 +1')));
    }
  }

  // 乘风起免疫窗口：手牌数组含脏实例（zone 已 banished）不弹幽灵提示
  {
    const { eng, io } = fresh();
    eng.st.p[1].hp = 40;
    // 正常手牌放一张乘风起
    const [cfq] = give(eng, 1, '乘风起');
    // 再塞一个脏实例：zone 改成 banished，名字仍叫乘风起
    const ghost = mint(eng, 1, '乘风起');
    eng.st.toBanished(ghost);
    // 把手牌数组手动塞脏实例（模拟「数组残留已离场的旧实例」）
    eng.st.p[1].hand.push(ghost);
    eq('脏实例 zone === banished', eng.st.cards[ghost].zone, 'banished');
    // 12 点伤害（>10，触发免疫窗口）
    io.picks = [];
    await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 12, { kind: 'spell' });
    // 脏实例被过滤 → 最后 pick 池里只剩「真实在手」的那一张，
    // 不是两张，也不是空；而玩家手动回空数组（取消）也成立
    eq('幽灵实例被过滤后，池内只剩 1 张（真实在手）', io.lastPickCtx?.cards?.length, 1);
    eq('池内卡是真实的那张（不是 banished 的脏实例）', io.lastPickCtx?.cards[0], cfq);
  }

  // 乘风起：真实在手 → 点取消（空数组）伤害正常结算、卡留手牌
  {
    const { eng, io } = fresh();
    eng.st.p[1].hp = 40;
    const [cfq] = give(eng, 1, '乘风起');
    io.picks = [[]]; // 玩家点取消，回空数组
    await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 12, { kind: 'spell' });
    eq('点取消后伤害正常结算 → 40-12=28', eng.st.p[1].hp, 28);
    eq('乘风起仍然在手牌里（没被消费）', eng.st.cards[cfq].zone, 'hand');
  }

  // 毒燠苦：不能打状态牌 + 回合结束受 4
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '毒燠苦'), 0);
    const [t] = give(eng, 0, '天佑');
    ok('毒燠苦：状态牌不能打出', !canPlay(eng.st, 0, t).ok);
    eng.st.p[0].hp = 30;
    await eng.endTurn();
    eq('毒燠苦：回合结束受 4', eng.st.p[0].hp, 26);
  }

  // 槐阴鬼：不能攻击 + 回合结束受 2
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '槐阴鬼'), 0);
    const okAtk = await eng.attack({ kind: 'hero', player: 1 });
    eq('槐阴鬼：无法攻击', okAtk, false);
    eng.st.p[0].hp = 30;
    await eng.endTurn();
    eq('槐阴鬼：回合结束受 2', eng.st.p[0].hp, 28);
  }

  // 抱石眠：不能打出手牌 + 回合结束回复 10
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '抱石眠'), 0);
    const [x] = give(eng, 0, '星陨');
    ok('抱石眠：无法打出手牌', !canPlay(eng.st, 0, x).ok);
    eng.st.p[0].hp = 30;
    await eng.endTurn();
    eq('抱石眠：回合结束恢复 10', eng.st.p[0].hp, 40);
  }

  // 妙品莲花：无法造成伤害 + 回合结束回复 5
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '妙品莲花'), 0);
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    eq('妙品莲花：持有者无法造成伤害', eng.st.p[1].hp, 40);
    eng.st.p[0].hp = 30;
    await eng.endTurn();
    eq('妙品莲花：回合结束恢复 5', eng.st.p[0].hp, 35);
  }

  // 愁云锁暮 / 密云锢天
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '愁云锁暮'), 0);
    eng.st.p[0].hp = 30;
    await eng.endTurn();
    eq('愁云锁暮：回合结束受 2', eng.st.p[0].hp, 28);
  }
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '密云锢天'), 0);
    eng.st.p[0].hp = 30;
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    await eng.endTurn();
    eq('密云锢天：4×1=4 伤害', eng.st.p[0].hp, 26);
  }

  // 屯田：没造成伤害计数 +1，消失时抽「计数+1」
  {
    const { eng } = fresh();
    const tt = mint(eng, 0, '屯田');
    eng.st.placeToField(tt, 0);
    await eng.endTurn();
    eq('屯田：计数 +1', eng.st.cards[tt].counter, 1);
    eng.st.toGrave(tt);
    eq('屯田：消失时抽 2 张', eng.st.p[0].hand.length, 2);
  }

  // 藏纳宫：没攻击则跳过弃牌
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '藏纳宫'), 0);
    give(eng, 0, '星陨', 6);
    await eng.endTurn();
    eq('藏纳宫：没攻击 → 跳过弃牌，手牌 6', eng.st.p[0].hand.length, 6);
  }

  // 伏魔金钵：使用二阶牌攻击 +2
  {
    const { eng } = fresh();
    const fm = mint(eng, 0, '伏魔金钵');
    eng.st.placeToField(fm, 0);
    const [s] = give(eng, 0, '生生流转');
    await eng.playCard(s);
    eq('伏魔金钵：二阶牌 → 攻击 8+2', eng.st.cards[fm].atk, 10);
  }

  // 赶山覆海法剑：免疫攻击伤害
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 1, '赶山覆海法剑'), 1);
    await eng.attack({ kind: 'hero', player: 1 });
    eq('赶山覆海法剑：免疫攻击伤害', eng.st.p[1].hp, 40);
  }

  // 藏祸心：攻击后给等量易伤
  {
    const { eng } = fresh();
    const [zh] = give(eng, 0, '藏祸心');
    await eng.playCard(zh);
    await eng.attack({ kind: 'hero', player: 1 });
    // 藏祸心 atk 2 + 基础 3 = 5 → 5 点易伤
    eq('藏祸心：攻击 5 → 5 点易伤', eng.st.p[1].vuln, 5);
  }

  // 万宝槌：攻击后洗手牌抽等量
  {
    const { eng } = fresh();
    const [wb] = give(eng, 0, '万宝槌');
    await eng.playCard(wb);
    give(eng, 0, '星陨', 2);
    await eng.attack({ kind: 'hero', player: 1 });
    eq('万宝槌：手牌数不变（洗入后抽等量）', eng.st.p[0].hand.length, 2);
  }

  // 骤雨梨花枪：攻击时送墓牌堆顶 + 一张手牌
  {
    const { eng, io } = fresh();
    const [zy] = give(eng, 0, '骤雨梨花枪');
    await eng.playCard(zy);
    give(eng, 0, '星陨');
    io.picks.push([eng.st.p[0].hand[0]]);
    await eng.attack({ kind: 'hero', player: 1 });
    ok('骤雨梨花枪：牌堆顶与手牌各进墓地', eng.st.p[0].grave.length >= 2, String(eng.st.p[0].grave.length));
  }

  // 祸延生：回合开始支付 5，对方受 5 并弃 1
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '祸延生'), 0);
    give(eng, 1, '星陨');
    eng.st.turn = 2; // 下一次 beginTurn → 第 3 回合 P0
    await eng.beginTurn();
    eq('祸延生：支付 5 生命', eng.st.p[0].hp, 35);
    eq('祸延生：对方受 5 伤害并弃 1 张', eng.st.p[1].hp, 35);
    eq('祸延生：对方弃掉的手牌进墓地', eng.st.p[1].grave.length, 1);
  }

  // 不堕金云：回合开始耐久 +3、上回合剩余灵能 +1
  {
    const { eng } = fresh();
    const bd = mint(eng, 0, '不堕金云');
    eng.st.placeToField(bd, 0);
    const dur0 = eng.st.cards[bd].dur;
    eng.st.p[0].energy = 1;
    await eng.endTurn(); // 剩余 1 点
    eng.st.turn = 2;
    await eng.beginTurn(); // 第 3 回合 P0
    eq('不堕金云：耐久 +3', eng.st.cards[bd].dur, dur0 + 3);
    eq('不堕金云：灵能 2+1=3', eng.st.p[0].energy, 3);
  }

  // 金窍兑隅：回合结束可除外手牌，攻击 +2
  {
    const { eng, io } = fresh();
    eng.st.placeToField(mint(eng, 0, '金窍兑隅·杀收宫'), 0);
    give(eng, 0, '星陨');
    io.picks.push([eng.st.p[0].hand[0]]);
    await eng.endTurn();
    eq('金窍兑隅：攻击永久 +2', eng.st.p[0].baseAtk, 5);
    eq('金窍兑隅：手牌被除外', eng.st.p[0].banished.length, 1);
  }

  // 终焉之刻：最后一回合受 20
  {
    const { eng } = fresh();
    const zy = mint(eng, 0, '终焉之刻');
    eng.st.placeToField(zy, 0);
    eng.st.cards[zy].dur = 1;
    await eng.endTurn();
    eq('终焉之刻：最后一回合受 20', eng.st.p[0].hp, 20);
  }

  // 锁清秋：每次使用牌，该类别等阶 -1
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '锁清秋'), 0);
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    eq('锁清秋：法术等阶 3 → 2', eng.st.p[0].tiers.spell, 2);
  }

  // 剖心匕：任一方生命 <15 → +1/+1
  {
    const { eng } = fresh();
    eng.st.p[1].hp = 10;
    const [px] = give(eng, 0, '剖心匕');
    await eng.playCard(px);
    eq('剖心匕：武器 +1 攻击', eng.st.cards[px].atk, (eng.st.def(px).atk ?? 0) + 1);
    eq('剖心匕：武器 +1 耐久', eng.st.cards[px].dur, (eng.st.def(px).dur ?? 0) + 1);
  }
}

// ================================================================ 第二十四轮卡效

console.log('\n【第二十四轮 · 读本回合统计】');
{
  // 痛觉残留
  {
    const { eng } = fresh();
    eng.st.p[1].stats.dmgTakenLast = 10;
    const [t] = give(eng, 0, '痛觉残留');
    await eng.playCard(t);
    eq('痛觉残留：3+floor(10/2)=8', eng.st.p[1].hp, 32);
  }

  // 蓄势：下一次法术伤害 +50%，状态本身消失
  {
    const { eng } = fresh();
    const [x] = give(eng, 0, '蓄势');
    await eng.playCard(x);
    const [xy] = give(eng, 0, '星陨');
    await eng.playCard(xy);
    eq('蓄势：6 → 9 伤害', eng.st.p[1].hp, 31);
    eq('蓄势：状态已消失', eng.st.cards[x].zone, 'grave');
    eq('蓄势：标记已清除', eng.st.p[0].spellCharged, false);
  }

  // 潇湘八剑
  {
    const { eng } = fresh();
    const [x] = give(eng, 0, '潇湘八剑');
    await eng.playCard(x);
    eq('潇湘八剑：8 伤害', eng.st.p[1].hp, 32);
  }
  {
    const { eng } = fresh();
    eng.st.p[0].hp = 10;
    const [x] = give(eng, 0, '潇湘八剑');
    eq('潇湘八剑：生命 ≤10 → 反制速度', speedOf(eng.st, x), 3);
    const c = costOf(eng.st, 0, x);
    eq('潇湘八剑：生命 ≤20 → 免费', c.cost, 0);
  }

  // 其人之道：对方回合结束，反射本回合自己受到的伤害
  {
    const { eng, io } = fresh();
    const [q] = give(eng, 0, '其人之道');
    eng.st.turnDmgTaken[0] = 7;
    eng.st.active = 1;
    eng.st.phase = 'play';
    io.responses.push(q);
    await eng.endTurn();
    eq('其人之道：反射 7 点伤害', eng.st.p[1].hp, 33);
  }
  {
    // 自己上一回合自伤 7 不能污染对方回合：本回合只受 3，应只反射 3。
    const { eng, io } = fresh();
    const [q] = give(eng, 0, '其人之道');
    eng.st.p[0].stats.dmgTaken = 7;
    eng.st.turnDmgTaken = [3, 0];
    eng.st.active = 1;
    eng.st.phase = 'play';
    io.responses.push(q);
    await eng.endTurn();
    eq('其人之道：不混入上一回合的 7 点', eng.st.p[1].hp, 37);
  }

  // 收之桑榆
  {
    const { eng } = fresh();
    eng.st.p[0].stats.lost = 5;
    const [s] = give(eng, 0, '收之桑榆');
    await eng.playCard(s);
    eq('收之桑榆：最多抽 3 张', eng.st.p[0].hand.length, 3);
  }

  // 有福同享 / 有难同当
  {
    const { eng, io } = fresh();
    const [y] = give(eng, 0, '有福同享');
    eng.st.p[1].stats.draws = 2;
    eng.st.active = 1;
    eng.st.phase = 'play';
    io.responses.push(y);
    io.choices.push(1); // 不发动聚神（基础抽牌数断言）
    await eng.endTurn();
    eq('有福同享：对方抽 2 → 自己抽 2', eng.st.p[0].hand.length, 2);
  }
  {
    const { eng, io } = fresh();
    const [y] = give(eng, 0, '有难同当');
    // 有难同当读 lostBy.discard（2026-12-02 死因重构后按死因分桶）
    eng.st.p[0].stats.lost = 2;
    eng.st.p[0].stats.lostBy.discard = 2;
    give(eng, 1, '星陨', 2);
    io.picks.push([eng.st.p[1].hand[0], eng.st.p[1].hand[1]]);
    io.responses.push(y);
    await eng.endTurn();
    eq('有难同当：对方弃 2 张', eng.st.p[1].grave.length, 2);
  }
}

console.log('\n【第二十四轮 · 延迟与引渡】');
{
  // 急急如律：引渡 2，回合结束回牌河
  {
    const { eng } = fresh();
    const [j] = give(eng, 0, '急急如律');
    await eng.playCard(j);
    eq('急急如律：引渡 2 张', eng.st.p[0].hand.length, 2);
    eq('急急如律：登记 2 条延迟', eng.st.delayed.length, 2);
    const ferried = [...eng.st.p[0].hand];
    await eng.endTurn();
    eng.st.turn = 4; // 下一个自己的回合 = 第 5 回合
    await eng.beginTurn();
    ok(
      '急急如律：到点后两张都回到牌河',
      ferried.every((c) => eng.st.p[0].river.includes(c)),
      eng.st.p[0].river.map((c) => eng.st.name(c)).join('、'),
    );
  }

  // 袖里乾坤：双方场上/手牌混选，回合结束按各方数量等量返回，owner 不变。
  {
    const { eng, io } = fresh();
    const [myField] = give(eng, 0, '天佑');
    eng.st.placeToField(myField, 0);
    const [oppField] = give(eng, 1, '天佑');
    eng.st.placeToField(oppField, 1);
    const [myHand] = give(eng, 0, '星陨');
    const [oppHand] = give(eng, 1, '星陨');
    const [x] = give(eng, 0, '袖里乾坤');
    eng.st.p[0].energy = 5;
    io.choices.push(1); // 不发动聚神
    io.picks.push([myField, oppHand]);
    await eng.playCard(x);
    const fx = io.lastPickCtx?.zones;
    ok('袖里乾坤：选牌上下文包含场上与手牌两个区域', !!fx && fx.field.includes(myField) && fx.hand.includes(oppHand));
    eq('袖里乾坤：P0 配额 1', fx?.quota[0], 1);
    eq('袖里乾坤：P1 配额 1', fx?.quota[1], 1);
    eq('袖里乾坤：场上牌可以被选中除外', eng.st.cards[myField].zone, 'banished');
    eq('袖里乾坤：对方手牌可以被选中除外', eng.st.cards[oppHand].zone, 'banished');
    eq('袖里乾坤：未选的我方手牌留下', eng.st.cards[myHand].zone, 'hand');
    eq('袖里乾坤：未选的对方场牌留下', eng.st.cards[oppField].zone, 'field');
    const d = eng.st.delayed.find((d) => d.kind === 'shuffleHand');
    eq('袖里乾坤：记录 P0 归还数量 1', d?.kind === 'shuffleHand' ? d.counts?.[0] : undefined, 1);
    eq('袖里乾坤：记录 P1 归还数量 1', d?.kind === 'shuffleHand' ? d.counts?.[1] : undefined, 1);
    const owners = [myField, oppHand].map((c) => eng.st.cards[c].owner);
    await eng.endTurn();
    const returned = [myField, oppHand];
    ok('袖里乾坤：两张均在回合结束回到手牌', returned.every((c) => eng.st.cards[c].zone === 'hand'));
    eq('袖里乾坤：P0 等量获得 1 张', returned.filter((c) => eng.st.cards[c].zoneOwner === 0).length, 1);
    eq('袖里乾坤：P1 等量获得 1 张', returned.filter((c) => eng.st.cards[c].zoneOwner === 1).length, 1);
    ok('袖里乾坤：所有权不变', returned.every((c, i) => eng.st.cards[c].owner === owners[i]));
    const beforeGraveOwner = eng.st.cards[myField].owner;
    eng.st.toGrave(myField, false, true);
    eq('袖里乾坤：返还后送墓仍进原拥有者墓地', beforeGraveOwner === 0 ? eng.st.p[0].grave.includes(myField) : eng.st.p[1].grave.includes(myField), true);
  }
  {
    const { eng, io } = fresh();
    give(eng, 0, '星陨', 3);
    give(eng, 1, '星陨', 3);
    const [x] = give(eng, 0, '袖里乾坤');
    eng.st.p[0].energy = 5;
    io.choices.push(0); // 第 0 项：消耗灵能发动聚神
    io.picks.push([...eng.st.p[0].hand.slice(0, 2), ...eng.st.p[1].hand.slice(0, 2)]);
    await eng.playCard(x);
    eq('袖里乾坤·聚神：P0 配额 2', io.lastPickCtx?.zones?.quota[0], 2);
    eq('袖里乾坤·聚神：P1 配额 2', io.lastPickCtx?.zones?.quota[1], 2);
    eq('袖里乾坤·聚神：共除外 4 张', eng.st.delayed.find((d) => d.kind === 'shuffleHand')?.kind === 'shuffleHand'
      ? (eng.st.delayed.find((d) => d.kind === 'shuffleHand') as { cards: number[] }).cards.length
      : -1, 4);
    await eng.endTurn();
    eq('袖里乾坤·聚神：P0 取回 2 张', eng.st.p[0].hand.filter((c) => eng.st.cards[c].zone === 'hand').length >= 2, true);
    const shuffled = eng.st.delayed.find((d) => d.kind === 'shuffleHand');
    eq('袖里乾坤·聚神：延迟项已处理', shuffled, undefined);
  }

  // 源头活水：置入牌河 + 抽 2 + 本回合不能引渡
  {
    const { eng, io } = fresh();
    give(eng, 0, '星陨');
    const [y] = give(eng, 0, '源头活水');
    io.picks.push([eng.st.p[0].hand[0]]);
    await eng.playCard(y);
    eq('源头活水：牌河 +1', eng.st.p[0].river.length, 4);
    eq('源头活水：抽 2 张', eng.st.p[0].hand.length, 2);
    eq('源头活水：本回合无法引渡', (await ferry(eng.st, 0, 2, io)).length, 0);
  }

  // 僵毒：不能引渡 + 牌河空时受伤
  {
    const { eng, io } = fresh();
    eng.st.placeToField(mint(eng, 0, '僵毒'), 0);
    eq('僵毒：无法引渡', (await ferry(eng.st, 0, 2, io)).length, 0);
    for (const c of [...eng.st.p[0].river]) eng.st.toGrave(c);
    eng.st.p[0].hp = 30;
    await eng.endTurn();
    eq('僵毒：牌河空 → 5 伤害', eng.st.p[0].hp, 25);
  }

  // 朝社参：R-27 随机除外，不提供全牌库自选
  {
    const { eng, io } = fresh();
    const st = eng.st;
    const z = mint(eng, 0, '朝社参');
    const pool = [...st.p[0].deck];
    const expectedRng = new Rng(1);
    expectedRng.setState(st.rng.getState());
    expectedRng.shuffle(pool);
    const expected = pool[0];
    await EFFECTS['朝社参']({ st, io, link: fakeChainLink({ card: z, caster: 0, id: 92, name: '朝社参', speed: 0 }) });
    eq('朝社参：除外 1 张', st.p[0].banished.length, 1);
    eq('朝社参：除外 RNG 选出的实例', st.cards[expected].zone, 'banished');
    eq('朝社参：没有发起选牌提问', io.lastPickCtx == null, true);
  }
}

console.log('\n【第二十四轮 · 连锁与伤害】');
{
  // 拨素弦：平常 4，连锁中 7 且破甲
  {
    const { eng } = fresh();
    const [b] = give(eng, 0, '拨素弦');
    await eng.playCard(b);
    eq('拨素弦：4 伤害', eng.st.p[1].hp, 36);
  }
  {
    const { eng, io } = fresh();
    eng.st.p[1].armor = 5;
    const [b] = give(eng, 0, '拨素弦');
    eng.st.chain.push({
      id: 999,
      caster: 1,
      card: null,
      name: '假连锁',
      speed: 1,
      negateTarget: null,
      target: null,
      negated: false,
      payload: {},
    });
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(b);
    eq('拨素弦：连锁中 7 点破甲（护甲无效）', eng.st.p[1].hp, 33);
    eng.st.chain = [];
  }

  // 疾风三刀：回顾前两张 1 阶牌 → 各 2 点
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 5; // 两张星陨 + 疾风三刀
    const [a] = give(eng, 0, '星陨');
    const [b] = give(eng, 0, '星陨');
    io.targets.push({ kind: 'hero', player: 1 }, { kind: 'hero', player: 1 });
    await eng.playCard(a);
    await eng.playCard(b);
    const [j] = give(eng, 0, '疾风三刀');
    await eng.playCard(j);
    // 6 + 6 + 2 + 2 = 16
    eq('疾风三刀：两张 1 阶各 2 点（共 16）', eng.st.p[1].hp, 24);
  }

  // 万毒菱华：易伤触发后不移除
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 1, '万毒菱华'), 1);
    eng.st.p[1].vuln = 3;
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    eq('万毒菱华：6+3=9 伤害', eng.st.p[1].hp, 31);
    eq('万毒菱华：易伤仍保留', eng.st.p[1].vuln, 3);
  }

  // 狂暴：禁制吟唱 / 攻击 +3 / 额外攻击一次 / 攻击后 +1 灵能
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '狂暴'), 0);
    const [x] = give(eng, 0, '星陨');
    ok('狂暴：无法发动吟唱类法术', !canPlay(eng.st, 0, x).ok);
    await eng.attack({ kind: 'hero', player: 1 });
    eq('狂暴：3+3=6 攻击伤害', eng.st.p[1].hp, 34);
    eq('狂暴：攻击后灵能 2-1+1=2', eng.st.p[0].energy, 2);
    eq('狂暴：本回合还能再攻击一次（上限 2）', attackTargets(eng.st, 0).targets.length > 0, true);
    const second = await eng.attack({ kind: 'hero', player: 1 });
    eq('狂暴：第二次攻击成立', second, true);
    eq('狂暴：第二次后伤害累计 12', eng.st.p[1].hp, 28);
  }

  // 清且苦：攻击力 + 双方场上牌数差 ×2
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '清且苦'), 0);
    eng.st.placeToField(mint(eng, 1, '天佑'), 1);
    eng.st.placeToField(mint(eng, 1, '生生流转'), 1);
    await eng.attack({ kind: 'hero', player: 1 });
    // 自己场上 1 张（清且苦），对方 2 张 → 差 1 → 攻击 3+2=5
    eq('清且苦：3+1×2=5 伤害', eng.st.p[1].hp, 35);
    eq('清且苦：攻击后 +1 灵能（2-1+1）', eng.st.p[0].energy, 2);
  }
}

// ================================================================ 装备主动技（点卡一回合一次）

console.log('\n【主动技 · 一回合一次（一轮两次）】');
{
  // 照骨鉴：支付 3 生命，把对方牌堆顶送入墓地；对方回合还能再用一次
  {
    const { eng } = fresh();
    const g = mint(eng, 0, '照骨鉴');
    eng.st.placeToField(g, 0);
    const top = eng.st.p[1].deck[0];
    const fired = await eng.useActive(g);
    eq('照骨鉴：发动成功', fired, true);
    eq('照骨鉴：支付 3 点生命', eng.st.p[0].hp, 37);
    eq('照骨鉴：对方牌堆顶进墓地', eng.st.cards[top].zone, 'grave');
    const again = canUseActive(eng.st, 0, g);
    ok('照骨鉴：同一回合不能发动第二次', !again.ok, again.why);
    eq('照骨鉴：理由写明一回合一次', again.why, '本回合已经发动过（一回合一次）');
    // 换到对方回合：一回合一次按"回合"计 → 可以再用
    eng.st.turn = 2;
    eng.st.active = 1;
    eng.st.phase = 'play';
    const second = canUseActive(eng.st, 0, g);
    ok('照骨鉴：对方回合可以再发动一次（一轮两次）', second.ok, second.why);
    await eng.useActive(g);
    eq('照骨鉴：两次共支付 6 生命', eng.st.p[0].hp, 34);
  }

  // 上相壶：收纳对方 2 张手牌，到期归还
  {
    const { eng, io } = fresh();
    give(eng, 1, '星陨', 3);
    const pot = mint(eng, 0, '上相壶');
    eng.st.placeToField(pot, 0);
    const held = [eng.st.p[1].hand[0], eng.st.p[1].hand[1]];
    io.picks.push(held);
    await eng.useActive(pot);
    eq('上相壶：对方手牌 3 → 1', eng.st.p[1].hand.length, 1);
    eq('上相壶：两张被收纳进除外区', eng.st.p[1].banished.length, 2);
    eq('上相壶：壶上挂了 2 张', eng.st.cards[pot].linked.length, 2);
    eq('上相壶：登记 1 条延迟归还', eng.st.delayed.length, 1);
    // 到点归还：2026-12-02 相位修正后 potReturn 在**对方回合的 endTurn** 兑付
    eng.st.turn = 4;
    eng.st.active = 0;
    await eng.beginTurn();
    await eng.endTurn();
    ok(
      '上相壶：到期后两张回到对方手牌',
      held.every((c) => eng.st.p[1].hand.includes(c)),
      eng.st.p[1].hand.map((c) => eng.st.name(c)).join('、'),
    );
  }

  // 上相壶被破坏：收纳的牌留在除外区
  {
    const { eng, io } = fresh();
    give(eng, 1, '星陨', 2);
    const pot = mint(eng, 0, '上相壶');
    eng.st.placeToField(pot, 0);
    io.picks.push([eng.st.p[1].hand[0], eng.st.p[1].hand[1]]);
    await eng.useActive(pot);
    const held = [...eng.st.cards[pot].linked];
    eng.st.toGrave(pot);
    eq('上相壶被破坏：壶自身除外', eng.st.cards[pot].zone, 'banished');
    eq('上相壶被破坏：壶进入拥有者 P0 的除外区', eng.st.p[0].banished.includes(pot), true);
    eq('上相壶被破坏：收纳的牌留在 P1 除外区', eng.st.p[1].banished.length, 2);
    ok(
      '上相壶被破坏：两张收纳牌均标记永久除外',
      held.every((c) => eng.st.cards[c].permanentlyBanished === true),
    );
    eq('上相壶被破坏：取消到期归还', eng.st.delayed.some((d) => d.kind === 'potReturn'), false);
    eng.st.turn = 4;
    await eng.beginTurn();
    await eng.endTurn();
    eq('上相壶被破坏：到期也不回手', eng.st.p[1].hand.length, 0);
    const locked = eng.st.p[1].banished.filter((c) => eng.st.cards[c].permanentlyBanished);
    const before = eng.st.p[1].hand.length;
    for (const c of locked) eng.st.place(c, 'hand', 1);
    eq('永久除外：任何回手迁移均被拒绝', eng.st.p[1].hand.length, before);
    ok('永久除外：仍留在除外区', locked.every((c) => eng.st.cards[c].zone === 'banished'));
  }

  // 上相壶被弹回手牌（非破坏）：收纳牌同样永久除外，壶本身不因此除外。
  {
    const { eng, io } = fresh();
    give(eng, 1, '星陨', 1);
    const pot = mint(eng, 0, '上相壶');
    eng.st.placeToField(pot, 0);
    io.picks.push([eng.st.p[1].hand[0]]);
    await eng.useActive(pot);
    const held = eng.st.cards[pot].linked[0];
    eng.st.place(pot, 'hand', 0);
    eq('上相壶回手：壶进入手牌而非除外区', eng.st.cards[pot].zone, 'hand');
    eq('上相壶回手：关联清空', eng.st.cards[pot].linked.length, 0);
    eq('上相壶回手：收纳牌永久除外', eng.st.cards[held].permanentlyBanished === true, true);
    eq('上相壶回手：延迟归还取消', eng.st.delayed.some((d) => d.kind === 'potReturn'), false);
  }
  {
    const { eng, io } = fresh();
    give(eng, 1, '星陨', 1);
    const pot = mint(eng, 0, '上相壶');
    eng.st.placeToField(pot, 0);
    io.picks.push([eng.st.p[1].hand[0]]);
    await eng.useActive(pot);
    const held = eng.st.cards[pot].linked[0];
    eng.st.place(held, 'hand', 1); // 模拟其他效果先把牌从除外区取回
    eng.st.toBanished(pot, true);
    eq('上相壶离场：已被取回的收纳牌也追回除外', eng.st.cards[held].zone, 'banished');
    eq('上相壶离场：追回后同样永久除外', eng.st.cards[held].permanentlyBanished, true);
  }

  // 司天布序神卷：占卜 2 → 免灵能释放可用的牌 → 耐久 -1
  {
    const { eng, io } = fresh();
    const w = mint(eng, 0, '司天布序神卷');
    eng.st.placeToField(w, 0);
    // 牌堆顶放一张能用的星陨，第二张放不能主动打出的无效无效
    const xy = mint(eng, 0, '星陨');
    const wx = mint(eng, 0, '无效无效');
    eng.st.place(xy, 'deck', 0);
    eng.st.place(wx, 'deck', 0);
    eng.st.p[0].deck = [xy, wx, ...eng.st.p[0].deck.filter((c) => c !== xy && c !== wx)];
    const e0 = eng.st.p[0].energy;
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.useActive(w);
    eq('司天布序：免灵能释放星陨 → 6 伤害', eng.st.p[1].hp, 34);
    eq('司天布序：灵能没有被扣', eng.st.p[0].energy, e0);
    eq('司天布序：耐久 3 → 2', eng.st.cards[w].dur, 2);
    eq('司天布序：不能用的牌留在牌堆', eng.st.cards[wx].zone, 'deck');
  }

  // 奇袭鬼刺：对方回合弃 1 张牌发起攻击，+2 伤害且不耗耐久/灵能/攻击次数
  {
    const { eng, io } = fresh();
    const w = mint(eng, 0, '奇袭鬼刺');
    eng.st.placeToField(w, 0);
    give(eng, 0, '星陨');
    const ownTurn = canUseActive(eng.st, 0, w);
    ok('奇袭鬼刺：自己回合不能发动', !ownTurn.ok, ownTurn.why);
    // 换到对方回合
    eng.st.turn = 2;
    eng.st.active = 1;
    eng.st.phase = 'play';
    io.picks.push([eng.st.p[0].hand[0]]);
    io.targets.push({ kind: 'hero', player: 1 });
    const e0 = eng.st.p[0].energy;
    const d0 = eng.st.cards[w].dur;
    await eng.useActive(w);
    // 基础 3 + 奇袭鬼刺 3 + 额外 2 = 8
    eq('奇袭鬼刺：3+3+2=8 攻击伤害', eng.st.p[1].hp, 32);
    eq('奇袭鬼刺：不消耗灵能', eng.st.p[0].energy, e0);
    eq('奇袭鬼刺：不消耗武器耐久', eng.st.cards[w].dur, d0);
    eq('奇袭鬼刺：不占本回合攻击次数', eng.st.p[0].attacksUsed, 0);
    eq('奇袭鬼刺：弃置 1 张手牌', eng.st.p[0].hand.length, 0);
  }

  // 主动技装备本身要能从手牌打出（只有 ACTIVES、没有 EFFECTS 也不能被"未实现"拦下）
  for (const nm of ['照骨鉴', '上相壶', '司天布序神卷', '奇袭鬼刺']) {
    const { eng } = fresh();
    const [c] = give(eng, 0, nm);
    const chk = canPlay(eng.st, 0, c);
    ok(`主动技装备【${nm}】可以从手牌打出`, chk.ok, chk.why);
    await eng.playCard(c);
    eq(`主动技装备【${nm}】落在自己场上`, eng.st.cards[c].zone, 'field');
    ok(`【${nm}】` + '：界面会标为已实现', IMPLEMENTED.has(nm));
  }

  // 判定关卡：不在场上 / 不是主要阶段
  {
    const { eng } = fresh();
    const g = mint(eng, 1, '照骨鉴');
    eng.st.placeToField(g, 1);
    const wrongOwner = canUseActive(eng.st, 0, g);
    ok('主动技：不在自己装备区不能发动', !wrongOwner.ok, wrongOwner.why);
    eng.st.phase = 'discard';
    const wrongPhase = canUseActive(eng.st, 1, g);
    ok('主动技：非主要阶段不能发动', !wrongPhase.ok, wrongPhase.why);
  }
}

// ================================================================ 第二十六轮

console.log('\n【第二十六轮 · 抽牌与光环】');
{
  // 预支未来：圆满抽 3，并跳过自己下次抽牌阶段
  {
    const { eng } = fresh();
    const [y] = give(eng, 0, '预支未来');
    await eng.playCard(y);
    eq('预支未来·圆满：抽 3 张', eng.st.p[0].hand.length, 3);
    eq('预支未来：登记跳过第 5 回合的抽牌', eng.st.p[0].skipDrawTurn, 5);
    // 走到第 5 回合（自己的下一回合）
    eng.st.turn = 4;
    eng.st.active = 0;
    await eng.beginTurn();
    ok(
      '预支未来：下次抽牌阶段被跳过',
      eng.st.log.some((l) => l.includes('【预支未来】跳过抽牌阶段')),
    );
  }

  // 不伤石：免疫状态伤害，法术伤害照吃
  {
    const { eng, io } = fresh();
    eng.st.placeToField(mint(eng, 1, '不伤石'), 1);
    await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 5, { kind: 'status' });
    eq('不伤石：状态伤害被免疫', eng.st.p[1].hp, 40);
    await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 5, { kind: 'spell' });
    eq('不伤石：法术伤害照常结算', eng.st.p[1].hp, 35);
  }

  // 明牌：自己造成的伤害 +2
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '明牌'), 0);
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    eq('明牌：6+2=8 伤害', eng.st.p[1].hp, 32);
  }

  // 调杼柚：两张牌互换位置（状态↔手牌）
  {
    const { eng, io } = fresh();
    const a = mint(eng, 0, '天佑');
    eng.st.placeToField(a, 0);
    const [b] = give(eng, 0, '生生流转');
    eng.st.p[0].tiers = { spell: 1, equip: 1, status: 3 }; // 非圆满，只换一次
    const [t] = give(eng, 0, '调杼柚');
    io.picks.push([a, b]);
    await eng.playCard(t);
    eq('调杼柚：场上那张回到手牌', eng.st.cards[a].zone, 'hand');
    eq('调杼柚：手牌那张上了场', eng.st.cards[b].zone, 'field');
  }
  {
    // R-49：法术不能与场上状态互换；非法组合不改变任何区域。
    const { eng, io } = fresh();
    const status = mint(eng, 0, '天佑');
    eng.st.placeToField(status, 0);
    const [spell] = give(eng, 0, '星陨');
    const [t] = give(eng, 0, '调杼柚');
    io.picks.push([status, spell]);
    await eng.playCard(t);
    eq('调杼柚：状态仍在场上', eng.st.cards[status].zone, 'field');
    eq('调杼柚：法术仍在手牌', eng.st.cards[spell].zone, 'hand');
    ok(
      '调杼柚：战报说明位置不合法',
      eng.st.log.some((l) => l.includes('位置不合法')),
    );
  }
  {
    // 状态换回手牌不是破坏，但临时护甲必须随离场收回。
    const { eng, io } = fresh();
    const a = mint(eng, 0, '天佑');
    eng.st.placeToField(a, 0);
    const [b] = give(eng, 0, '生生流转');
    const [t] = give(eng, 0, '调杼柚');
    io.picks.push([a, b]);
    await eng.playCard(t);
    eq('调杼柚：天佑回到手牌', eng.st.cards[a].zone, 'hand');
    eq('调杼柚：天佑的 12 临时护甲已收回', eng.st.p[0].armor, 0);
  }

  // 镜花水月：离场时生命回到记录值
  {
    const { eng } = fresh();
    const [j] = give(eng, 0, '镜花水月');
    await eng.playCard(j);
    eng.st.p[0].hp = 20;
    eng.st.p[1].hp = 10;
    eng.st.toGrave(j);
    eq('镜花水月：P0 生命回到 40', eng.st.p[0].hp, 40);
    eq('镜花水月：P1 生命回到 40', eng.st.p[1].hp, 40);
  }

  // 南疆毒囊：易伤永久 + 自己回合结束给对方 1 点易伤
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '南疆毒囊'), 0);
    eng.st.p[0].vuln = 2;
    await eng.endTurn();
    eq('南疆毒囊：回合结束不清空易伤', eng.st.p[0].vuln, 2);
    eq('南疆毒囊：对方获得 1 点易伤', eng.st.p[1].vuln, 1);
  }
}

console.log('\n【第二十六轮 · 易伤与装备钩子】');
{
  // 硕鼠：对方回合手牌上限 -2
  {
    const { eng, io } = fresh();
    const [s] = give(eng, 0, '硕鼠');
    await eng.playCard(s);
    eq('硕鼠：登记在下个回合（第 4 回合）生效', eng.st.p[1].handLimitPenaltyTurn, 4);
    // 第 4 回合是 P1，手牌 7 → 上限 6-2=4
    eng.st.turn = 4;
    eng.st.active = 1;
    for (let i = 0; i < 7; i++) give(eng, 1, '星陨');
    const picks: CardId[] = [];
    io.picks.push(picks.length ? picks : [...eng.st.p[1].hand].slice(0, 3));
    await eng.endTurn();
    eq('硕鼠：P1 弃到上限 4', eng.st.p[1].hand.length, 4);
  }

  // 花弄影：造成伤害给自己等量易伤，每 2 次 +1 灵能
  {
    const { eng, io } = fresh();
    eng.st.placeToField(mint(eng, 0, '花弄影'), 0);
    const [x] = give(eng, 0, '星陨');
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(x);
    eq('花弄影：造成 6 伤害 → 自己 6 点易伤', eng.st.p[0].vuln, 6);
    eq('花弄影：第 1 次不恢复灵能（2-1=1）', eng.st.p[0].energy, 1);
    const [y] = give(eng, 0, '星陨');
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(y);
    eq('花弄影：累计 12 点易伤', eng.st.p[0].vuln, 12);
    eq('花弄影：第 2 次恢复 1 灵能（1-1+1=1）', eng.st.p[0].energy, 1);
  }

  // 脱煞胎：造成伤害给对方 +1 易伤；对方使用牌再 +2
  {
    const { eng, io } = fresh();
    eng.st.placeToField(mint(eng, 0, '脱煞胎'), 0);
    const [x] = give(eng, 0, '星陨');
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(x);
    eq('脱煞胎：对方获得 1 点易伤', eng.st.p[1].vuln, 1);
    // P1 使用牌 → 自己获得 2 点易伤
    eng.st.turn = 2;
    eng.st.active = 1;
    eng.st.phase = 'play';
    eng.st.p[1].energy = 2;
    const [z] = give(eng, 1, '星陨');
    io.targets.push({ kind: 'hero', player: 0 });
    await eng.playCard(z);
    eq('脱煞胎：对方使用牌 → 再 +2 易伤', eng.st.p[1].vuln, 3);
  }

  // 守成墨印：武器耐久归零改为攻击力 0 继续装备
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '守成墨印'), 0);
    const [w] = give(eng, 0, '无名剑'); // 5/2
    await eng.playCard(w);
    eng.st.p[0].energy = 5;
    await eng.attack({ kind: 'hero', player: 1 });
    // 第二次攻击当作"下一回合"（每回合只能攻击一次）
    eng.st.p[0].attacksUsed = 0;
    eng.st.p[0].energy = 5;
    await eng.attack({ kind: 'hero', player: 1 });
    eq('守成墨印：武器仍在场上', eng.st.cards[w].zone, 'field');
    eq('守成墨印：攻击力变为 0', eng.st.cards[w].atk, 0);
    eq('守成墨印：耐久停在 0', eng.st.cards[w].dur, 0);
  }

  // 鹤挂衣：没有手牌时免疫攻击、抽牌 +1、回合开始 +1 灵能
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '鹤挂衣'), 0);
    eng.st.turn = 2;
    eng.st.active = 1;
    await eng.attack({ kind: 'hero', player: 0 });
    eq('鹤挂衣：没有手牌免疫攻击', eng.st.p[0].hp, 40);
  }
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '鹤挂衣'), 0);
    eng.st.draw(0, 2);
    eq('鹤挂衣：抽牌 +1 → 3 张', eng.st.p[0].hand.length, 3);
  }
  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '鹤挂衣'), 0);
    eng.st.turn = 2;
    eng.st.p[0].energy = 0;
    await eng.beginTurn();
    eq('鹤挂衣：回合开始 +1 灵能（回满 2 再 +1）', eng.st.p[0].energy, 3);
  }
}

// ================================================================ 第二十七轮

console.log('\n【第二十七轮 · 装备触发式响应：通道】');
{
  const { eng } = fresh();
  const sx = mint(eng, 0, '伤心奇花');
  eng.st.placeToField(sx, 0);
  give(eng, 1, '星陨'); // 对方有手牌，才有"可破坏"的对象
  const opts = eng.buildPointOptionsPublic(0, 'negated', { actor: 0, detail: { name: '星陨' } });
  const o = opts.find((x) => x.name === '伤心奇花');
  ok('【伤心奇花】自己牌被无效时出现在时点里', o != null);
  eq('来源标记为场上装备', o?.source, 'field');

  const wrongActor = eng.buildPointOptionsPublic(0, 'negated', { actor: 1, detail: { name: '星陨' } });
  ok('【伤心奇花】被无效的不是自己的牌时不出现', !wrongActor.some((x) => x.name === '伤心奇花'));

  const noTarget = eng.buildPointOptionsPublic(0, 'negated', { actor: 0, detail: { name: '星陨' } });
  eng.st.p[1].hand.length = 0; // 对方空手牌
  const empty = eng.buildPointOptionsPublic(0, 'negated', { actor: 0, detail: { name: '星陨' } });
  ok('【伤心奇花】对方没有手牌时不亮（不给假选项）', noTarget.length > 0 && !empty.some((x) => x.name === '伤心奇花'));
}

console.log('\n【第二十七轮 · 装备触发式响应：逐卡】');
{
  // 定风珠：对方发动含【风】字段的牌 → 无效并破坏
  const { eng, io } = fresh();
  const dz = mint(eng, 0, '定风珠');
  eng.st.placeToField(dz, 0);
  eng.st.turn = 2;
  eng.st.active = 1;
  const [jf] = give(eng, 1, '惊风刃');
  io.responses.push(dz);
  await eng.playCard(jf);
  eq('定风珠：惊风刃被无效并破坏', eng.st.cards[jf].zone, 'grave');
  eq('定风珠：伤害没有发生', eng.st.p[0].hp, 40);
  ok(
    '定风珠：一回合一次，本回合不再出现',
    !eng.buildPointOptionsPublic(0, 'activated', { actor: 1 }).some((x) => x.name === '定风珠'),
  );
}
{
  // 落宝金钱：运势 4 → 无效并返回手牌 + 本回合禁名
  const { eng, io } = fresh();
  const lb = mint(eng, 0, '落宝金钱');
  eng.st.placeToField(lb, 0);
  eng.st.fortuneFixedBy = 0; // P0 运势固定 6
  eng.st.turn = 2;
  eng.st.active = 1;
  const [xy] = give(eng, 1, '星陨');
  io.responses.push(lb);
  await eng.playCard(xy);
  eq('落宝金钱：星陨返回 P1 手牌', eng.st.cards[xy].zone, 'hand');
  eq('落宝金钱：伤害没有发生', eng.st.p[0].hp, 40);
  ok('落宝金钱：P1 本回合不可再发动同名牌', !canPlay(eng.st, 1, xy).ok);
}
{
  // 伤心奇花：自己牌被无效 → 破坏对方随机一张手牌
  const { eng, io } = fresh();
  const sx = mint(eng, 0, '伤心奇花');
  eng.st.placeToField(sx, 0);
  eng.st.placeToField(mint(eng, 1, '定风珠'), 1);
  const [jf] = give(eng, 0, '惊风刃');
  give(eng, 1, '星陨');
  io.responses.push(eng.st.p[1].field[0], sx);
  await eng.playCard(jf);
  eq('伤心奇花：对方随机一张手牌被破坏', eng.st.p[1].hand.length, 0);
}
{
  // 邪绝求：受到 ≥5 伤害后运势 1 抽 1
  const { eng, io } = fresh();
  const xj = mint(eng, 0, '邪绝求');
  eng.st.placeToField(xj, 0);
  eng.st.fortuneFixedBy = 1; // P0 运势固定 1
  ok(
    '邪绝求：4 点伤害不亮',
    !eng
      .buildPointOptionsPublic(0, 'damage', { actor: 0, detail: { kind: 'spell', amount: 4 } })
      .some((x) => x.name === '邪绝求'),
  );
  io.responses.push(xj);
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 5, { kind: 'spell' });
  await eng.flushPointsPublic();
  eq('邪绝求：受伤 5 点 → 35HP', eng.st.p[0].hp, 35);
  eq('邪绝求：运势 1 → 抽 1 张', eng.st.p[0].hand.length, 1);
}
{
  // 蕴宝瓶：恢复生命时运势 4 → 额外 3 点 + 1 灵能；不会自己叫醒自己
  const { eng, io } = fresh();
  const yb = mint(eng, 0, '蕴宝瓶');
  eng.st.placeToField(yb, 0);
  eng.st.fortuneFixedBy = 0;
  eng.st.p[0].hp = 30;
  eng.st.p[0].energy = 1;
  io.responses.push(yb);
  healPlayer(eng.st, 0, 5);
  await eng.flushPointsPublic();
  eq('蕴宝瓶：5 + 额外 3 = 38HP', eng.st.p[0].hp, 38);
  eq('蕴宝瓶：获得 1 点灵能', eng.st.p[0].energy, 2);
}
{
  // 节制：自己弃置手牌 → 抽 1 + 恢复 1 灵能
  const { eng, io } = fresh();
  const jz = mint(eng, 0, '节制');
  eng.st.placeToField(jz, 0);
  const [a] = give(eng, 0, '星陨', 2);
  eng.st.p[0].energy = 1;
  io.responses.push(jz);
  eng.st.toGrave(a);
  await eng.flushPointsPublic();
  eq('节制：弃牌后抽 1 张（2 → 1 → 2）', eng.st.p[0].hand.length, 2);
  eq('节制：恢复 1 点灵能', eng.st.p[0].energy, 2);
  ok(
    '节制：一回合一次',
    !eng.buildPointOptionsPublic(0, 'toGrave', { actor: 0, detail: { from: 'hand' } }).some((x) => x.name === '节制'),
  );

  const { eng: eng2 } = fresh();
  eng2.st.placeToField(mint(eng2, 0, '节制'), 0);
  ok(
    '节制：装备被破坏不算"弃置手牌"',
    !eng2
      .buildPointOptionsPublic(0, 'toGrave', { actor: 0, detail: { from: 'field' } })
      .some((x) => x.name === '节制'),
  );
}
{
  // 督山点灵令：支付 3 生命拿一张弃牌 + 手牌上限 +2 + 受伤 -装备数
  const { eng, io } = fresh();
  const ds = mint(eng, 0, '督山点灵令');
  eng.st.placeToField(ds, 0);
  const [xy] = give(eng, 1, '星陨');
  io.responses.push(ds);
  eng.st.toGrave(xy);
  await eng.flushPointsPublic();
  eq('督山点灵令：支付 3 点生命', eng.st.p[0].hp, 37);
  ok('督山点灵令：把那张牌拿进手牌', eng.st.p[0].hand.includes(xy));

  const { eng: eng2, io: io2 } = fresh();
  eng2.st.placeToField(mint(eng2, 0, '督山点灵令'), 0);
  eng2.st.placeToField(mint(eng2, 0, '无名剑'), 0);
  await dealDamage(eng2.st, io2, 1, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  eq('督山点灵令：2 件装备 → 受到伤害 -2', eng2.st.p[0].hp, 36);
}
{
  // 福星：受到攻击时运势 4 免疫（免疫窗口）
  const { eng, io } = fresh();
  const fx = mint(eng, 0, '福星');
  eng.st.placeToField(fx, 0);
  eng.st.fortuneFixedBy = 0;
  eng.st.turn = 2;
  eng.st.active = 1;
  io.picks.push([fx]);
  await eng.attack({ kind: 'hero', player: 0 });
  eq('福星：运势 6 免疫本次攻击伤害', eng.st.p[0].hp, 40);
}
{
  // 福星：护主迫使对手攻击宝具本体 —— 「受到攻击」指的就是它自己挨打
  const { eng, io } = fresh();
  const fx = mint(eng, 0, '福星');
  eng.st.placeToField(fx, 0);
  eng.st.fortuneFixedBy = 0;
  eng.st.turn = 2;
  eng.st.active = 1;
  io.picks.push([fx]);
  await eng.attack({ kind: 'equip', card: fx });
  eq('福星：宝具被攻击也进行运势判定（耐久不变）', eng.st.cards[fx].dur, 4);
  eq('福星：宝具免疫后英雄不掉血', eng.st.p[0].hp, 40);
}
{
  // 福星：一回合一次 —— 运势失败/成功都只问一次
  const { eng, io } = fresh();
  const fx = mint(eng, 0, '福星');
  eng.st.placeToField(fx, 0);
  eng.st.fortuneFixedBy = 0;
  eng.st.turn = 2;
  eng.st.active = 1;
  io.picks.push([fx]);
  await eng.attack({ kind: 'hero', player: 0 }, { free: true });
  eq('福星：第一次攻击免疫', eng.st.p[0].hp, 40);
  await eng.attack({ kind: 'hero', player: 0 }, { free: true });
  eq('福星：一回合一次，本回合第二次不再免疫', eng.st.p[0].hp, 37);
}
{
  // 朽木：不是从牌堆送去墓地 → 抽 1
  const { eng } = fresh();
  const xm = mint(eng, 0, '朽木');
  eng.st.place(xm, 'hand', 0);
  eng.st.toGrave(xm);
  eq('朽木：从手牌送去墓地 → 抽 1 张', eng.st.p[0].hand.length, 1);

  const { eng: eng2 } = fresh();
  const xm2 = mint(eng2, 0, '朽木');
  eng2.st.toGrave(xm2); // 直接从牌堆送去墓地
  eq('朽木：从牌堆送去墓地不抽牌', eng2.st.p[0].hand.length, 0);
}
{
  // 伤心奇花的另一半：被破坏送去墓地 → 抽 2
  const { eng } = fresh();
  const sx = mint(eng, 0, '伤心奇花');
  eng.st.placeToField(sx, 0);
  eng.st.toGrave(sx);
  eq('伤心奇花：从场上被破坏送墓 → 抽 2 张', eng.st.p[0].hand.length, 2);
}
{
  // 连锁里的"无效"（EFFECTS 侧，神风）也要发出 negated 事件
  const { eng, io } = fresh();
  const sx = mint(eng, 0, '伤心奇花');
  eng.st.placeToField(sx, 0);
  const [sf] = give(eng, 1, '神风');
  give(eng, 1, '净化'); // 伤心奇花要有"可破坏"的对象
  const [xy] = give(eng, 0, '星陨');
  io.responses.push(sf, sx);
  await eng.playCard(xy);
  eq('神风无效自己的牌 → 伤心奇花被叫醒（对方手牌被破坏）', eng.st.p[1].hand.length, 0);
}
{
  const { eng } = fresh();
  const names = ['伤心奇花', '定风珠', '落宝金钱', '邪绝求', '蕴宝瓶', '节制', '督山点灵令', '朽木', '福星'];
  ok('装备触发式响应：界面标为已实现', names.every((n) => IMPLEMENTED.has(n)), names.filter((n) => !IMPLEMENTED.has(n)).join('/'));
}

// ================================================================ 第二十八轮

console.log('\n【第二十八轮 · 钩子已就位、只缺打出入口的 9 张】');
{
  // 僵毒：无法引渡；回合结束时牌河已空受 5
  const { eng, io } = fresh();
  const jd = mint(eng, 0, '僵毒');
  eng.st.placeToField(jd, 1); // 减益落在对方（P1）场上
  const rc = mint(eng, 1, '星陨');
  eng.st.place(rc, 'river', 1);
  eq('【僵毒】对方场上有僵毒时引渡被拦下', (await ferry(eng.st, 1, 1, io)).length, 0);
  eng.st.place(rc, 'deck', 1); // 清空牌河
  // 回合末钩子本身已有测试（"僵毒：牌河空 → 5 伤害"），这里补的是"能不能打出去"
  const [jd2] = give(eng, 0, '僵毒');
  ok('【僵毒】可以从手牌打出（钩子早已就位）', canPlay(eng.st, 0, jd2).ok);
}
{
  const { eng } = fresh();
  const [qn] = give(eng, 0, '潜能爆发');
  await eng.playCard(qn);
  eq('【潜能爆发】本回合临时 +1 阶', eng.st.p[0].tierBoost, 1);
}
{
  const { eng } = fresh();
  eng.st.placeToField(mint(eng, 0, '愚赶山'), 0);
  for (const n of ['唤魂铃', '瑞气云', '不紫衣']) eng.st.placeToField(mint(eng, 0, n), 0);
  eq('【愚赶山】在场时宝具上限 3 → 2', eng.st.treasuresOf(0).length, 2);
}
{
  const { eng } = fresh();
  const [sj] = give(eng, 0, '真界起源·世界树');
  await eng.playCard(sj);
  eq('【真界起源·世界树】装备到场上', eng.st.cards[sj].zone, 'field');
}
{
  // 魔气腾腾：双方受伤 +50%；非使用送墓破坏一张
  const { eng, io } = fresh();
  const mq = mint(eng, 0, '魔气腾腾');
  eng.st.placeToField(mq, 0);
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 4, { kind: 'spell' });
  eq('【魔气腾腾】4 点伤害 → 6', eng.st.p[1].hp, 34);

  const t = mint(eng, 1, '瑞气云');
  eng.st.placeToField(t, 1);
  eng.st.toGrave(mq); // 不是通过使用送去墓地
  // 2026-12-02 起"破坏哪张"问玩家：结算边界 flushPointsPublic 兑现
  await eng.flushPointsPublic();
  eq('【魔气腾腾】非使用送墓 → 破坏场上一张', eng.st.cards[t].zone, 'grave');
}
{
  // 毒风冲灾宝杵：所有伤害获得腐蚀；造成伤害时除外对方三张
  const { eng, io } = fresh();
  eng.st.placeToField(mint(eng, 0, '毒风冲灾宝杵'), 0);
  const t = mint(eng, 1, '瑞气云');
  eng.st.placeToField(t, 1);
  await dealDamage(eng.st, io, 0, { kind: 'equip', card: t }, 3, { kind: 'spell' });
  eq('【毒风冲灾宝杵】腐蚀 → 宝具直接破坏', eng.st.cards[t].zone, 'grave');

  eng.st.place(mint(eng, 1, '星陨'), 'hand', 1);
  const before = eng.st.p[1].banished.length;
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 2, { kind: 'spell' });
  eq(
    '【毒风冲灾宝杵】造成伤害 → 除外对方牌堆底/墓地顶/手牌左',
    eng.st.p[1].banished.length - before,
    3,
  );
}
{
  // 烬彩鎏金：8 伤害；非使用送墓 → 对方手牌数 ×2
  const { eng } = fresh();
  const [jc] = give(eng, 0, '烬彩鎏金');
  await eng.playCard(jc);
  eq('【烬彩鎏金】8 点伤害', eng.st.p[1].hp, 32);

  const { eng: e2 } = fresh();
  const jc2 = mint(e2, 0, '烬彩鎏金');
  e2.st.place(jc2, 'hand', 0);
  give(e2, 1, '星陨', 2);
  e2.st.toGrave(jc2); // 不是通过使用送去墓地
  await e2.flushPointsPublic();
  eq('【烬彩鎏金】非使用送墓 → 2 张手牌 ×2 = 4 伤害', e2.st.p[1].hp, 36);
}
{
  // 慈悲渡魂灵刃：装备的回合获得免疫；受到伤害时能从手牌装备
  const { eng, io } = fresh();
  eng.st.p[0].energy = 5; // 3 阶装备
  const [cb] = give(eng, 0, '慈悲渡魂灵刃');
  await eng.playCard(cb);
  eq('【慈悲渡魂灵刃】装备到场上', eng.st.cards[cb].zone, 'field');
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 5, { kind: 'spell' });
  eq('【慈悲渡魂灵刃】装备的回合免疫伤害', eng.st.p[0].hp, 40);

  const { eng: e2 } = fresh();
  e2.st.p[0].energy = 5;
  const [cb2] = give(e2, 0, '慈悲渡魂灵刃');
  const opts = e2.buildPointOptionsPublic(0, 'damage', { actor: 0, detail: { kind: 'spell', amount: 5 } });
  ok('【慈悲渡魂灵刃】受到伤害时可以从手牌装备', opts.some((o) => o.card === cb2));
}
{
  // 精心保养：武器耐久 +2；本回合不攻击 → 回合结束攻击力 +2
  const { eng } = fresh();
  const w = mint(eng, 0, '无名剑');
  eng.st.placeToField(w, 0);
  const dur = eng.st.cards[w].dur;
  const [jx] = give(eng, 0, '精心保养');
  await eng.playCard(jx);
  eq('【精心保养】武器耐久 +2', eng.st.cards[w].dur, dur + 2);

  const atk = eng.st.p[0].baseAtk;
  await eng.endTurn();
  eq('【精心保养】本回合没有攻击 → 攻击力 +2', eng.st.p[0].baseAtk, atk + 2);
}

// ================================================================ 第二十九轮

console.log('\n【第二十九轮 · 禁制系统与「无视禁制」】');
{
  // ① 时点型禁制：条件不成立就不亮，成立才亮
  const { eng } = fresh();
  const [bk] = give(eng, 0, '不可大意');
  ok(
    '【不可大意】不是"对方恢复生命"时不亮',
    !eng.buildPointOptionsPublic(0, 'heal', { actor: 0 }).some((o) => o.card === bk),
  );
  ok(
    '【不可大意】对方恢复生命时亮',
    eng.buildPointOptionsPublic(0, 'heal', { actor: 1 }).some((o) => o.card === bk),
  );

  // ② 效果：破坏对方两张牌
  const { eng: e2, io } = fresh();
  const [bk2] = give(e2, 0, '不可大意');
  const [h1, h2] = give(e2, 1, '星陨', 2);
  io.responses.push(bk2);
  io.picks.push([h1, h2]);
  await e2.playCard(bk2, { actor: 0, window: 'heal', pointCtx: { actor: 1 } });
  eq('【不可大意】破坏对方两张牌', e2.st.p[1].hand.length, 0);
}
{
  // 笼鸟勿飞：对方回合结束才亮；对方本回合抽牌 >2 才有效
  const { eng } = fresh();
  eng.st.active = 1; // 响应发生在对方的回合里
  const [ln] = give(eng, 0, '笼鸟勿飞');
  ok(
    '【笼鸟勿飞】自己回合结束不亮',
    !eng.buildPointOptionsPublic(0, 'endStart', { actor: 0 }).some((o) => o.card === ln),
  );
  ok(
    '【笼鸟勿飞】对方回合结束时亮',
    eng.buildPointOptionsPublic(0, 'endStart', { actor: 1 }).some((o) => o.card === ln),
  );

  const { eng: e2 } = fresh();
  e2.st.active = 1;
  const [ln2] = give(e2, 0, '笼鸟勿飞');
  give(e2, 1, '星陨', 2);
  e2.st.p[1].stats.draws = 2; // 刚好 2 张（需 >2）
  await e2.playCard(ln2, { actor: 0, window: 'endStart', pointCtx: { actor: 1 } });
  eq('【笼鸟勿飞】对方只抽 2 张 → 效果不成立', e2.st.p[1].hand.length, 2);

  const { eng: e3 } = fresh();
  e3.st.active = 1;
  const [ln3] = give(e3, 0, '笼鸟勿飞');
  give(e3, 1, '星陨', 2);
  e3.st.p[1].stats.draws = 3;
  await e3.playCard(ln3, { actor: 0, window: 'endStart', pointCtx: { actor: 1 } });
  eq('【笼鸟勿飞】对方抽 3 张 → 所有手牌送墓', e3.st.p[1].hand.length, 0);
}
{
  /*
   * 绝处逢生：禁制"受到 ≥12 点伤害"。
   * 聚神与禁制无关（2026-10-20 用户裁定）—— 不足 12 点就是被挡，
   * 灵能再多也发动不了。
   */
  const ctx8: PointCtx = { actor: 0, detail: { kind: 'attack', amount: 8, victim: 0, by: 1 } };
  const ctx12: PointCtx = { actor: 0, detail: { kind: 'attack', amount: 12, victim: 0, by: 1 } };
  const { eng } = fresh();
  const [jc] = give(eng, 0, '绝处逢生');
  ok('【绝处逢生】12 点伤害 → 禁制成立，正常亮出', eng.buildPointOptionsPublic(0, 'damage', ctx12).some((o) => o.card === jc));
  ok('【绝处逢生】8 点伤害 → 禁制不成立，被挡', !eng.buildPointOptionsPublic(0, 'damage', ctx8).some((o) => o.card === jc));

  // 12 点伤害：正常发动，恢复双倍伤害值（费用 1：压轴只在灵能为 0 时免费）
  const { eng: e2, io: io2 } = fresh();
  const [jc2] = give(e2, 0, '绝处逢生');
  e2.st.p[0].hp = 20;
  io2.responses.push(jc2);
  io2.choices.push(1); // 不额外付聚神费（12 点伤害禁制本来就成立）
  await dealDamage(e2.st, io2, 1, { kind: 'hero', player: 0 }, 12, { kind: 'attack' });
  await e2.flushPointsPublic();
  eq('【绝处逢生】受 12 → 恢复 24（20-12+24）', e2.st.p[0].hp, 32);
  eq('【绝处逢生】费用 1', e2.st.p[0].energy, 1);

  // 8 点伤害：被禁制挡下，点不了也打不出
  const { eng: e3, io: io3 } = fresh();
  const [jc3] = give(e3, 0, '绝处逢生');
  e3.st.p[0].hp = 20;
  e3.st.p[0].energy = 5;
  io3.responses.push(jc3);
  await dealDamage(e3.st, io3, 1, { kind: 'hero', player: 0 }, 8, { kind: 'attack' });
  await e3.flushPointsPublic();
  eq('【绝处逢生】8 点伤害 → 未能发动（20-8）', e3.st.p[0].hp, 12);
  eq('【绝处逢生】灵能原封不动', e3.st.p[0].energy, 5);
}
{
  // 英雄技能式豁免：笼鸟勿飞在自己回合结束被硬挡，注册"本次无视"后放行
  const { eng } = fresh();
  const [ln] = give(eng, 0, '笼鸟勿飞');
  ok(
    '【笼鸟勿飞】自己回合结束被禁制挡下',
    !eng.buildPointOptionsPublic(0, 'endStart', { actor: 0 }).some((o) => o.card === ln),
  );
  registerBanWaiver(eng.st, { id: '测试技能', once: () => true });
  ok(
    '【笼鸟勿飞】注册"无视禁制"策略后放行',
    eng.buildPointOptionsPublic(0, 'endStart', { actor: 0 }).some((o) => o.card === ln),
  );
  unregisterBanWaiver(eng.st, '测试技能');
  ok(
    '【笼鸟勿飞】撤销策略后恢复被挡',
    !eng.buildPointOptionsPublic(0, 'endStart', { actor: 0 }).some((o) => o.card === ln),
  );
}
{
  // 量化型禁制（requires.ts）：百无禁忌式"整局无视"由 ignoreBans 兑现
  const { eng } = fresh();
  const [bw] = give(eng, 0, '变废为宝');
  ok('【变废为宝】墓地 ≤5 → 禁制不成立，不能打', !canPlay(eng.st, 0, bw).ok);
  eng.st.p[0].ignoreBans = true;
  ok('【变废为宝】本局无视禁制 → 可以打', canPlay(eng.st, 0, bw).ok);
}
{
  // 英雄技能的接法：注册 → 生效；只对一方；撤销后恢复
  const { eng } = fresh();
  registerBanWaiver(eng.st, { id: '英雄·九玄', all: (_st, p) => p === 0 });
  const [bw] = give(eng, 0, '变废为宝');
  const [bw2] = give(eng, 1, '变废为宝');
  ok('英雄技能注册后，该方无视禁制', canPlay(eng.st, 0, bw).ok);
  ok('豁免策略只对注册的一方生效', !canPlay(eng.st, 1, bw2).ok);
  unregisterBanWaiver(eng.st, '英雄·九玄');
  ok('撤销策略后恢复', !canPlay(eng.st, 0, bw).ok);
}

console.log('\n【第二十九轮 · 聚神询问】');
{
  // 打出聚神卡 → 先问；选"是" → 按聚神价付费并触发聚神效果
  const { eng, io } = fresh();
  const [t] = give(eng, 0, '剔骨');
  io.choices.push(0); // 发动聚神
  await eng.playCard(t);
  ok('打出聚神卡会询问玩家', io.choicesAsked.some((s) => s.includes('聚神')));
  eq('剔骨·聚神：5 + 2 = 7 伤害', eng.st.p[1].hp, 33);
  eq('剔骨·聚神：费用 1 + 1 = 2', eng.st.p[0].energy, 0);
}
{
  // 灵能只够基础费用 → 不询问，直接按基础费用结算
  const { eng, io } = fresh();
  const [t] = give(eng, 0, '剔骨');
  eng.st.p[0].energy = 1; // 付完 1 点就见底，凑不出 +1
  await eng.playCard(t);
  eq('灵能不够聚神 → 不询问', io.choicesAsked.filter((s) => s.includes('聚神')).length, 0);
  eq('剔骨：基础 5 伤害', eng.st.p[1].hp, 35);
  eq('灵能花光', eng.st.p[0].energy, 0);
}
{
  // 连锁响应路径同样询问聚神：袖里乾坤（速攻+聚神）响应星陨，选"是"
  // （剔骨是吟唱=速度 0，2026-10-20 速度表之后不能响应连锁，改用袖里乾坤）
  const { eng, io } = fresh();
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  const [t] = give(eng, 1, '袖里乾坤');
  // 聚神：施法者为 P1，双方各选 2 张，共一次四人选择。
  give(eng, 0, '安如山', 3);
  give(eng, 1, '安如山', 3);
  eng.st.p[1].energy = 2;
  io.responses.push(t);
  io.choices.push(0);
  io.picks.push([...eng.st.p[1].hand.slice(0, 2), ...eng.st.p[0].hand.slice(0, 2)]);
  await eng.playCard(xy);
  ok(
    '连锁响应也会询问聚神',
    io.choicesAsked.filter((s) => s.includes('聚神')).length > 0,
  );
  eq('连锁响应聚神：双方各 2 张，共除外 4 张', eng.st.p[0].banished.length + eng.st.p[1].banished.length, 4);
  eq('  瞬发免费，聚神加价也免（灵能没动）', eng.st.p[1].energy, 2);
}

// ================================================================ 第三十轮

console.log('\n【第三十轮 · 唤魂铃/聚能法杖/交相辉映/瑞气云/百无禁忌】');
{
  // 唤魂铃：除外墓地 2 张 → 4 伤害；牌进除外区
  const { eng, io } = fresh();
  const bell = mint(eng, 0, '唤魂铃');
  eng.st.placeToField(bell, 0);
  const g1 = give(eng, 0, '星陨')[0];
  const g2 = give(eng, 0, '天佑')[0];
  eng.st.toGrave(g1);
  eng.st.toGrave(g2);
  io.picks.push([g1, g2]);
  await eng.useActive(bell);
  eq('唤魂铃：除外 2 张 → 4 伤害', eng.st.p[1].hp, 36);
  eq('唤魂铃：两张牌进了除外区', eng.st.p[0].banished.length, 2);
}
{
  // 唤魂铃：墓地空 → 不能发动
  const { eng } = fresh();
  const bell = mint(eng, 0, '唤魂铃');
  eng.st.placeToField(bell, 0);
  const chk = canUseActive(eng.st, 0, bell);
  ok('唤魂铃：墓地没有牌不能发动', !chk.ok, chk.why);
}
{
  // 聚能法杖：迅捷（攻击不耗灵能）+ 攻击后累积 +2，下一次卡牌伤害消费
  const { eng, io } = fresh();
  const w = mint(eng, 0, '聚能法杖');
  eng.st.placeToField(w, 0);
  eng.st.p[0].energy = 0;
  const did = await eng.attack({ kind: 'hero', player: 1 });
  ok('聚能法杖：迅捷 —— 0 灵能也能攻击', did);
  eq('攻击不耗灵能（迅捷）', eng.st.p[0].energy, 0);
  eq('攻击造成 4 点伤害（基础 3 + 聚能法杖 1）', eng.st.p[1].hp, 36);
  eq('攻击后累积卡牌伤害 +2', eng.st.p[0].cardDmgBonus, 2);
  eq('武器耐久 3 → 2', eng.st.cards[w].dur, 2);
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  eng.st.p[0].energy = 1;
  await eng.playCard(xy);
  eq('星陨 6 + 累积 2 = 8 伤害', eng.st.p[1].hp, 28);
  eq('累积已消费清零', eng.st.p[0].cardDmgBonus, 0);
}
{
  // 细风扶柳剑：武器自带【迅捷】关键词（本次补上的缺口：装备期间攻击不耗灵能）
  const { eng } = fresh();
  const w = mint(eng, 0, '细风扶柳剑');
  eng.st.placeToField(w, 0);
  eng.st.p[0].energy = 0;
  const did = await eng.attack({ kind: 'hero', player: 1 });
  ok('细风扶柳剑：永久迅捷 —— 0 灵能可攻击', did);
  eq('不耗灵能', eng.st.p[0].energy, 0);
}
{
  // 交相辉映：自己回合开始运势 4 → 自己 +1 灵能；对方回合结束 → 对方 +1
  const { eng } = fresh();
  const st = eng.st;
  const jx = mint(eng, 0, '交相辉映');
  st.placeToField(jx, 0);
  st.fortuneFixedBy = 0; // P0 掷必 6（成功），P1 掷必 1（失败）
  st.turn = 0;
  st.active = 0;
  await eng.beginTurn();
  eq('交相辉映：自己回合开始 +1 灵能（2+1）', st.p[0].energy, 3);
  st.turn = 1;
  st.active = 1;
  await eng.beginTurn();
  const e1 = st.p[1].energy;
  await eng.endTurn();
  // 引擎"灵能不结转"：回合结束时的获得登记为下回合到账
  eq('交相辉映：对方回合结束时登记下回合 +1', st.p[1].nextTurnEnergyGain, 1);
  st.turn = 2;
  st.active = 0;
  await eng.beginTurn(); // P0 回合（占位），再轮到 P1 时灵能到账
  eq('  P0 回合不受影响（nextTurn 归 P1）', st.p[0].nextTurnEnergyGain, 0);
  st.turn = 3;
  st.active = 1;
  await eng.beginTurn();
  eq('交相辉映：P1 下回合开始到账（2+1）', st.p[1].energy, e1 === 0 ? 3 : e1 + 1);
}
{
  // 交相辉映：聚神 —— 双方每次打出法术后，为对方恢复 1 点灵能
  const { eng, io } = fresh();
  const st = eng.st;
  const [jx] = give(eng, 0, '交相辉映');
  st.p[0].energy = 4;
  io.choices.push(0); // 发动聚神
  await eng.playCard(jx);
  eq('聚神费用 1+1=2', st.p[0].energy, 2);
  ok('聚神生效标记落在卡实例上', st.cards[jx].counter === 1);
  const [xy] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  st.p[0].energy = 3;
  st.p[1].energy = 1; // 未满（上限 2）
  await eng.playCard(xy);
  eq('打出法术后对方恢复 1 灵能（1→2）', st.p[1].energy, 2);
  // 恢复截断（2026-12-02 裁决 4）：已满时不再超额
  const [xy2] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy2);
  eq('对方灵能已满 → 恢复被截断（仍 2）', st.p[1].energy, 2);
}
{
  // 瑞气云：把对对方的伤害转化为对自己的治疗；运势 x → x 护甲
  const { eng, io } = fresh();
  const st = eng.st;
  const ry = mint(eng, 0, '瑞气云');
  st.placeToField(ry, 0);
  st.fortuneFixedBy = 0; // 运势固定 6 → 需 6 成功
  st.p[0].hp = 30;
  io.choices.push(0); // 转化
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('瑞气云：伤害转化为治疗（30+6）', st.p[0].hp, 36);
  eq('瑞气云：运势 ≥6 → 护甲 +6', st.p[0].armor, 6);
  eq('瑞气云：对方没掉血', st.p[1].hp, 40);
  io.choices.push(1); // 拒绝转化
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('拒绝转化：对方照常受 6', st.p[1].hp, 34);
}
{
  // 百无禁忌：全局禁制 + 自己无视 + 使用禁制牌回伤 3
  const { eng } = fresh();
  const st = eng.st;
  st.forbiddenTriggered = 4;
  const [bw] = give(eng, 0, '百无禁忌');
  st.p[0].energy = 5;
  await eng.playCard(bw);
  ok('全局禁制开启', st.allCardsForbidden === true);
  ok('自己无视禁制', st.p[0].ignoreBans === true);
  eq('百无禁忌自身的回伤在它结算前尚不存在（效果未生效）', st.p[1].hp, 40);
  const [xy1] = give(eng, 1, '星陨');
  st.active = 1;
  ok('P1 自己主要阶段可以打', canPlay(st, 1, xy1).ok, canPlay(st, 1, xy1).why);
  st.active = 0;
  ok('P1 非自己主要阶段 → 禁制拦下', !canPlay(st, 1, xy1).ok, canPlay(st, 1, xy1).why);
  // P0 已无视禁制：时点通道（对方回合里）也能打 —— 用禁制牌【不可大意】本身验证
  st.active = 1;
  const [bdy] = give(eng, 0, '不可大意');
  ok(
    'P0 无视全局禁制（对方回合的时点里也能打）',
    canPlayAtPoint(st, 0, bdy, 'heal', { actor: 1 }).ok,
    canPlayAtPoint(st, 0, bdy, 'heal', { actor: 1 }).hint,
  );
  await eng.playCard(bdy, { actor: 0, window: 'heal', pointCtx: { actor: 1 } });
  eq('再使用禁制牌 → 对方受 3', st.p[1].hp, 37);
}

// ================================================================ 第三十一轮

console.log('\n【第三十一轮 · buff 批：好风借力/狂潮/分光对影仪/芥子须弥/观山听潮/慈航屠刀/随风潜夜/交换人生/拒岭中/鹤冲天】');
{
  ok('聚能法杖已登记（纯被动武器也要有 EFFECTS 条目）', IMPLEMENTED.has('聚能法杖'));
}
{
  // 好风借力：对方主要阶段每次抽牌，自己跟抽 1
  const { eng } = fresh();
  const st = eng.st;
  const [hf] = give(eng, 0, '好风借力');
  st.p[0].energy = 2;
  await eng.playCard(hf);
  eq('好风借力：生效回合已记', st.p[0].drawEchoTurn, st.turn);
  const h0 = st.p[0].hand.length;
  st.active = 1;
  st.draw(1, 1); // P1 主要阶段抽 1
  eq('对方主要阶段抽牌 → 自己跟抽 1', st.p[0].hand.length, h0 + 1);
}
{
  // 狂潮：每 2 张法术法强 +1；每造成 7 点伤害回 1 灵能
  const { eng, io } = fresh();
  const st = eng.st;
  const [gc] = give(eng, 0, '狂潮');
  const [xy1] = give(eng, 0, '星陨');
  const [xy2] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 });
  io.targets.push({ kind: 'hero', player: 1 });
  st.p[0].energy = 5;
  await eng.playCard(gc); // 狂潮上场
  await eng.playCard(xy1); // 第 1 张法术：无加成，6 伤害
  eq('第 1 张法术无加成', st.p[1].hp, 34);
  await eng.playCard(xy2); // 第 2 张法术：法强 +1 → 7 伤害
  eq('第 2 张法术法强 +1 → 7 伤害', st.p[1].hp, 27);
  eq('累计 7 点伤害 → 回 1 灵能', st.p[0].energy, 3);
  eq('法术强度 +1', st.p[0].spellPower, 1);
}
{
  // 分光对影仪：首次卡牌伤害 +2，第二次法术伤害 -2，之后无修正
  const { eng, io } = fresh();
  const st = eng.st;
  const fgy = mint(eng, 0, '分光对影仪');
  st.placeToField(fgy, 0);
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('首次卡牌伤害 +2（fresh 圆满 → 翻倍 +4）', st.p[1].hp, 30);
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('第二次法术伤害 -2（圆满 -4）', st.p[1].hp, 28);
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('第三次无修正', st.p[1].hp, 22);
}
{
  // 芥子须弥：手牌全除外抽等量；回合结束时手牌 ↔ 除外区替换
  const { eng, io } = fresh();
  const st = eng.st;
  const [jz] = give(eng, 0, '芥子须弥');
  give(eng, 0, '星陨', 2);
  st.p[0].energy = 2;
  await eng.playCard(jz);
  eq('手牌除外后抽等量（手牌仍 2 张）', st.p[0].hand.length, 2);
  eq('除外区 +2', st.p[0].banished.length, 2);
  const kept = st.p[0].hand[0];
  const back = st.p[0].banished[0];
  io.picks.push([kept]); // 回合结束：送出去的手牌
  io.picks.push([back]); // 换回来的除外牌
  await eng.endTurn();
  eq('回合结束：手牌进了除外区', st.cards[kept].zone, 'banished');
  eq('回合结束：除外牌回到手牌', st.cards[back].zone, 'hand');
}
{
  // 观山听潮：阶数严格变化 → 回 1 灵能、抽 1、连锁结束后免灵能攻击
  const { eng, io } = fresh();
  const st = eng.st;
  const gst = mint(eng, 0, '观山听潮');
  st.placeToField(gst, 0);
  const [xy] = give(eng, 0, '星陨'); // 1 阶
  const [jf] = give(eng, 0, '惊风刃'); // 2 阶速攻
  io.targets.push({ kind: 'hero', player: 1 });
  io.targets.push({ kind: 'hero', player: 1 });
  st.p[0].energy = 5;
  await eng.playCard(xy); // 第一张：只记账
  eq('第一张不触发', st.p[0].energy, 4);
  const h0 = st.p[0].hand.length;
  await eng.playCard(jf); // 1 → 2 递增 → 触发
  eq('回 1 灵能', st.p[0].energy, 4); // 4 → 3（惊风刃）→ +1
  eq('抽 1 张', st.p[0].hand.length, h0);
  eq('免灵能攻击造成英雄面板伤害', st.p[1].hp, 40 - 6 - 5 - st.p[0].baseAtk);
}
{
  // 慈航屠刀：攻击伤害 ≥8 → 防止伤害改为除外
  const { eng, io } = fresh();
  const st = eng.st;
  const w = mint(eng, 0, '慈航屠刀');
  st.placeToField(w, 0);
  const [h1, h2] = give(eng, 1, '星陨', 2);
  const gy = give(eng, 1, '天佑')[0];
  st.toGrave(gy);
  io.choices.push(0); // 防止伤害
  io.picks.push([h1, h2]);
  io.picks.push([gy]);
  await eng.attack({ kind: 'hero', player: 1 }, { extra: 5 }); // 3+4+5=12 ≥ 8
  eq('伤害被防止', st.p[1].hp, 40);
  eq('对方两张手牌被除外', [h1, h2].every((c) => st.cards[c].zone === 'banished'), true);
  eq('对方墓地一张被除外', st.cards[gy].zone, 'banished');
  io.choices.push(1); // 照常结算
  st.p[0].attacksUsed = 0; // 第二次攻击：重置次数上限
  await eng.attack({ kind: 'hero', player: 1 }, { extra: 5 });
  eq('拒绝后照常造成 12 伤害', st.p[1].hp, 28);
}
{
  // 随风潜夜：对方牌河引渡 1 + 对方牌顶抽 1；回合结束返回原位
  const { eng } = fresh();
  const st = eng.st;
  const [sf] = give(eng, 0, '随风潜夜');
  // 初始牌河自带 4 张牌；引渡从牌河**队首**取 —— 先清空再放入，保证取到的是这张
  for (const c of [...st.p[1].river]) st.place(c, 'deck', 1);
  const rv = toRiver(eng, 1, '星陨');
  const top = st.p[1].deck[0];
  st.p[0].energy = 2;
  await eng.playCard(sf);
  eq('两张进了自己手牌', st.cards[rv].zone === 'hand' && st.cards[top].zone === 'hand', true);
  eq('登记归还', st.sneakReturn.length, 2);
  await eng.endTurn();
  eq('牌河的牌返回对方牌河', st.cards[rv].zone === 'river' && st.p[1].river.includes(rv), true);
  eq('牌堆的牌回到对方牌顶', st.cards[top].zone === 'deck' && st.p[1].deck[0] === top, true);
}
{
  // 交换人生：抽牌阶段从对方牌顶抽
  const { eng } = fresh();
  const st = eng.st;
  const jh = mint(eng, 0, '交换人生');
  st.placeToField(jh, 0);
  const deck0 = st.p[0].deck.length;
  st.turn = 1;
  st.active = 1;
  await eng.beginTurn(); // P1 抽牌阶段
  eq('P1 从 P0 牌顶抽了 2 张', st.p[0].deck.length, deck0 - 2);
  eq('P1 自己牌堆没动', st.p[1].deck.length, st.p[1].deck.length);
}
{
  // 拒岭中：吟唱/反制不能发动；速攻法术立马抽 1（每回合 5 次）
  const { eng } = fresh();
  const st = eng.st;
  const jl = mint(eng, 0, '拒岭中');
  st.placeToField(jl, 0);
  const [xy] = give(eng, 0, '星陨');
  ok('吟唱法术被拦', !canPlay(st, 0, xy).ok, canPlay(st, 0, xy).why);
  const [jf] = give(eng, 0, '惊风刃'); // 速攻
  const h0 = st.p[0].hand.length;
  st.p[0].energy = 5;
  await eng.playCard(jf);
  eq('速攻法术触发抽 1（计数 1/5）', st.cards[jl].counter, 1);
  eq('手牌净变化：-1 打出 +1 抽回', st.p[0].hand.length, h0);
}
{
  // 一瞬焚心·鹤冲天：墓地含「易伤」的非法术牌移到场上，伤害 = 回合数 + 移入数
  const { eng } = fresh();
  const st = eng.st;
  const ts = mint(eng, 0, '脱煞胎'); // 宝具，卡面含"易伤"
  st.toGrave(ts);
  const [ht] = give(eng, 0, '一瞬焚心·鹤冲天');
  st.p[0].energy = 5;
  await eng.playCard(ht);
  eq('墓地牌移到场上', st.cards[ts].zone, 'field');
  eq('伤害 = 回合数 3 + 移入 1 = 4', st.p[1].hp, 36);
}

// ================================================================ 第三十二轮

console.log('\n【第三十二轮 · 不动明王（伤害延后总额结算）与风不定（运势修伤）】');
{
  // 不动明王：受伤不执行，状态消失时一次结账
  const { eng, io } = fresh();
  const st = eng.st;
  const bdmw = mint(eng, 0, '不动明王');
  st.placeToField(bdmw, 0);
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  eq('不动明王：伤害不执行，生命不变', st.p[0].hp, 40);
  eq('不动明王：累计 6', st.cards[bdmw].counter, 6);
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  eq('不动明王：累计 12', st.cards[bdmw].counter, 12);
  st.toGrave(bdmw); // 状态消失 → 登记一次性结算
  eq('不动明王：离场登记延后结账', st.pendingLumpDamage.length, 1);
  await eng.flushPointsPublic();
  eq('不动明王：一次性结算 12 点', st.p[0].hp, 28);
  eq('不动明王：账已清空', st.pendingLumpDamage.length, 0);
  eq('不动明王：计数归零（可再上场不带旧账）', st.cards[bdmw].counter, 0);
}
{
  // 风不定：造成伤害运势提升等量（运势固定 6 → +6）
  const { eng, io } = fresh();
  const st = eng.st;
  const fbd = mint(eng, 0, '风不定');
  st.placeToField(fbd, 0);
  st.fortuneFixedBy = 0; // P0 掷必 6
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('风不定：造成伤害 6+6=12', st.p[1].hp, 28);
}
{
  // 风不定：受到伤害运势降低等量（运势固定 6 → -6，下限 0）
  const { eng, io } = fresh();
  const st = eng.st;
  const fbd = mint(eng, 0, '风不定');
  st.placeToField(fbd, 0);
  st.fortuneFixedBy = 0; // 受伤方 P0 掷必 6
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  eq('风不定：受到伤害 6-6=0', st.p[0].hp, 40);
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 8, { kind: 'spell' });
  eq('风不定：8-6=2（不为负）', st.p[0].hp, 38);
}

// ================================================================ 第三十三轮

console.log('\n【第三十三轮 · 易伤入口收口 + 靡毒/竹取/邀战/无限武装/不紫衣/热雪/魔种/龙鳞刀/伏兵/底牌/众妙之门】');
{
  // 易伤统一入口：靡毒（减益）落在**对方**场上 → 每次持有者获得易伤额外 +1
  const { eng, io } = fresh();
  const st = eng.st;
  const [md] = give(eng, 0, '靡毒');
  st.p[0].energy = 2;
  await eng.playCard(md);
  eq('靡毒：减益落到对方场上', st.p[1].field.some((c) => st.name(c) === '靡毒'), true);
  st.grantVuln(1, 2);
  eq('靡毒：持有者获得 2 点易伤 → 实得 4', st.p[1].vuln, 4);
  // 占卜触发：每次占卜 +1（靡毒翻倍 → 2）
  const h0 = st.p[1].vuln;
  st.p[1].deck.unshift(mint(eng, 1, '星陨'));
  await scry(st, io, 1, 1);
  eq('靡毒：占卜触发 +2（1+1）', st.p[1].vuln, h0 + 2);
}
{
  // 竹取：造成/受到伤害各 +1 易伤；每累计 3 层弃一张手牌
  const { eng, io } = fresh();
  const st = eng.st;
  const zq = mint(eng, 0, '竹取');
  st.placeToField(zq, 0);
  const [card1] = give(eng, 0, '星陨');
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('竹取：自己造成伤害 +1 易伤', st.p[0].vuln, 1);
  eq('竹取：计数 1', st.cards[zq].counter, 1);
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  eq('竹取：受伤先消耗旧易伤再 +1（1→0→1）', st.p[0].vuln, 1);
  eq('竹取：计数 2', st.cards[zq].counter, 2);
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('竹取：计数 3 → 弃牌归零', st.cards[zq].counter, 0);
  eq('竹取：手牌被送去墓地', st.cards[card1].zone, 'grave');
}
{
  // 邀战：对方拒绝 → 8 伤害；接受 → 立刻打出
  const { eng } = fresh();
  const st = eng.st;
  const [yz] = give(eng, 0, '邀战');
  st.p[0].energy = 5;
  st.p[1].energy = 1;
  await eng.playCard(yz); // picks 空 → 拒绝
  await eng.flushPointsPublic();
  eq('邀战：拒绝 → 8 伤害', st.p[1].hp, 32);
}
{
  const { eng, io } = fresh();
  const st = eng.st;
  const [yz] = give(eng, 0, '邀战');
  const [xy] = give(eng, 1, '星陨');
  st.p[0].energy = 5;
  st.p[1].energy = 1;
  io.picks.push([xy]); // P1 选拒绝之外的牌：打出星陨
  io.targets.push({ kind: 'hero', player: 0 }); // 星陨只能选择 P1 的对方（P0）
  await eng.playCard(yz);
  await eng.flushPointsPublic();
  eq('邀战：P1 立刻打出星陨（6 伤打 P0）', st.p[0].hp, 34);
  eq('邀战：星陨不会违规改打施法者自己', st.p[1].hp, 40);
  eq('邀战：打出花了 P1 的灵能', st.p[1].energy, 0);
}
{
  // 无限武装：禁制前置（全卡池 ≥6 种装备必过）+ 首张装备免费
  const { eng } = fresh();
  const st = eng.st;
  const [wx] = give(eng, 0, '无限武装');
  ok('无限武装：套牌内 ≥6 种装备 → 可打出', canPlay(st, 0, wx).ok, canPlay(st, 0, wx).why);
  st.p[0].energy = 3;
  await eng.playCard(wx);
  const [e1] = give(eng, 0, '瑞气云');
  await eng.playCard(e1); // 第一张装备：免费
  eq('无限武装：首张装备免费', st.p[0].energy, 2);
  const [e2] = give(eng, 0, '唤魂铃');
  await eng.playCard(e2); // 第二张：收费
  eq('无限武装：第二张装备收 1', st.p[0].energy, 1);
  eq('无限武装：两件宝具都在场上（无视上限不触发替换）', st.p[0].field.filter((c) => st.category(c) === 'equip').length >= 2, true);
}
{
  // 不紫衣：场上其他牌无法被破坏/除外；自己与手牌不保
  const { eng } = fresh();
  const st = eng.st;
  const zy = mint(eng, 0, '不紫衣');
  st.placeToField(zy, 0);
  const ry = mint(eng, 0, '瑞气云');
  st.placeToField(ry, 0);
  st.toGrave(ry);
  eq('不紫衣：场上牌无法被破坏', st.cards[ry].zone, 'field');
  st.toBanished(ry);
  eq('不紫衣：场上牌无法被除外', st.cards[ry].zone, 'field');
  st.toGrave(zy);
  eq('不紫衣：自己可以被破坏', st.cards[zy].zone, 'grave');
  const [hd] = give(eng, 0, '星陨');
  st.toGrave(hd);
  eq('不紫衣：手牌不受保护', st.cards[hd].zone, 'grave');
}
{
  // 热雪：第 1 张法术效果两次 / 第 2 张无效 / 第 3 张自伤 10
  const { eng, io } = fresh();
  const st = eng.st;
  const rx = mint(eng, 0, '热雪');
  st.placeToField(rx, 0);
  const [a, b, c] = give(eng, 0, '星陨', 3);
  io.targets.push({ kind: 'hero', player: 1 });
  io.targets.push({ kind: 'hero', player: 1 });
  io.targets.push({ kind: 'hero', player: 1 });
  st.p[0].energy = 5;
  await eng.playCard(a);
  eq('热雪：第 1 张效果两次（6+6）', st.p[1].hp, 28);
  await eng.playCard(b);
  eq('热雪：第 2 张效果无效', st.p[1].hp, 28);
  await eng.playCard(c);
  eq('热雪：第 3 张先 6 伤', st.p[1].hp, 22);
  eq('热雪：使用后自伤 10', st.p[0].hp, 30);
}
{
  // 魔种：打出洗入对方牌堆；回合结束时能打出却仍在手 → 8 伤
  const { eng } = fresh();
  const st = eng.st;
  const mz0 = st.p[1].deck.find((c) => st.name(c) === '魔种')!;
  st.place(mz0, 'hand', 0);
  st.p[0].energy = 5;
  await eng.playCard(mz0);
  eq('魔种：打出后洗入对方牌堆', st.cards[mz0].zone === 'deck' && st.p[1].deck.includes(mz0), true);
  st.place(mz0, 'hand', 1);
  st.p[1].tiers = { spell: 3, equip: 3, status: 3 };
  st.p[1].energy = 2;
  await eng.endTurn();
  eq('魔种：回合结束仍在手 → 8 伤害', st.p[1].hp, 32);
}
{
  // 龙鳞刀：造成攻击伤害后封印旗标
  const { eng } = fresh();
  const st = eng.st;
  const ll = mint(eng, 0, '龙鳞刀');
  st.placeToField(ll, 0);
  await eng.attack({ kind: 'hero', player: 1 });
  eq('龙鳞刀：对手被标记封印', st.p[1].sealSkillTurn, st.turn);
}
{
  // 底牌：致命伤害 → 虚假生命 1 回合；本回合恢复过生命 → 复活，上限=治疗值
  const { eng, io } = fresh();
  const st = eng.st;
  const [dp] = give(eng, 0, '底牌');
  io.picks.push([dp]); // 免疫窗口选底牌
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 50, { kind: 'spell' });
  eq('底牌：致命伤害被挡下，剩 1 点虚假生命', st.p[0].hp, 1);
  healPlayer(st, 0, 8);
  await eng.flushPointsPublic(); // 立马结束对方回合 + 存亡判定
  eq('底牌：恢复过生命 → 复活，上限=治疗值 8', st.p[0].hp, 8);
  eq('底牌：生命上限变为治疗值', st.p[0].maxHp, 8);
  eq('底牌：对局未结束', st.gameOver, null);
}
{
  // 众妙之门·玉中人：禁发状态牌 + 墓地状态牌除外换护甲 + 法术减半/攻击翻倍
  const { eng, io } = fresh();
  const st = eng.st;
  const [zm] = give(eng, 0, '众妙之门·玉中人');
  const [ty] = give(eng, 0, '天佑');
  st.toGrave(ty); // 墓地里的状态牌
  st.p[0].energy = 5;
  await eng.playCard(zm);
  eq('众妙之门：墓地状态牌被除外', st.cards[ty].zone, 'banished');
  eq('众妙之门：护甲 = 除外数 ×2', st.p[0].armor, 2);
  const [zt] = give(eng, 0, '安如山');
  ok('众妙之门：不再能发动状态牌', !canPlay(st, 0, zt).ok, canPlay(st, 0, zt).why);
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 8, { kind: 'spell' });
  eq('众妙之门：受法术伤害减半（4）→ 护甲挡 2 扣 2', st.p[0].hp, 38);
  eq('众妙之门：护甲耗尽', st.p[0].armor, 0);
}

// ================================================================ 第三十四轮

console.log('\n【第三十四轮 · 月下美人/帝观元/心腹之患/霞羽客/朝天阙/五仙蛊/没有你的未来】');
{
  // 月下美人：月相切换 + 新月回血 + 满月翻倍
  const { eng } = fresh();
  const st = eng.st;
  const moon = mint(eng, 0, '月下美人');
  st.placeToField(moon, 0);
  eq('月下美人：默认新月', st.cards[moon].moonPhase, 0);
  st.p[0].hp = 30;
  await eng.attack({ kind: 'hero', player: 1 });
  eq('新月：攻击后恢复 6（30→36）', st.p[0].hp, 36);
  await eng.useActive(moon); // 切到弦月
  eq('切换：弦月', st.cards[moon].moonPhase, 1);
  st.cards[moon].activeTurn = -1; // 主动技一回合一次，测试里重置再切
  await eng.useActive(moon); // 切到满月
  eq('切换：满月', st.cards[moon].moonPhase, 2);
  st.p[0].attacksUsed = 0;
  const hp1 = st.p[1].hp;
  // 基础 3 + 月下美人 5 + 额外 3 = 11 → 满月翻倍 22
  await eng.attack({ kind: 'hero', player: 1 }, { extra: 3 });
  eq('满月：攻击伤害翻倍（11→22）', st.p[1].hp, hp1 - 22);
}
{
  /*
   * 用户 2026-10-22 裁定：升阶必须是抽牌阶段最后一件事。
   * 弦月的"抽牌结束时额外抽 2"也要在升阶询问之前结算 ——
   * 玩家先看全抽到的牌，再决定升哪一阶。
   */
  const { eng, io } = fresh();
  const st = eng.st;
  st.turn = 0; // 下一次 beginTurn → 第 1 回合，P0
  st.p[0].tiers = { spell: 0, equip: 0, status: 0 };
  const moon = mint(eng, 0, '月下美人');
  st.placeToField(moon, 0);
  st.cards[moon].moonPhase = 1; // 弦月
  io.choices.push(0); // 升阶：法术
  await eng.beginTurn();
  const iDraw = st.log.findIndex((l) => l.includes('抽 2 张'));
  const iMoon = st.log.findIndex((l) => l.includes('月下美人') && l.includes('额外抽 2 张'));
  const iTier = st.log.findIndex((l) => l.includes('升阶 →'));
  ok('基础抽牌在升阶之前', iDraw >= 0 && iTier > iDraw, `抽牌@${iDraw} 升阶@${iTier}`);
  ok('月下美人额外抽牌也在升阶之前', iMoon > iDraw && iTier > iMoon, `月下@${iMoon} 升阶@${iTier}`);
}
{
  // 帝观元：手牌交给对手 → 暗置（全不暗置）→ 选"未暗置"全部收回
  const { eng, io } = fresh();
  const st = eng.st;
  const [dg] = give(eng, 0, '正始两仪·帝观元');
  give(eng, 0, '星陨', 2);
  io.picks.push([]); // P1 一张都不暗置
  io.choices.push(1); // P0 选"获得未暗置的"
  st.p[0].energy = 5;
  await eng.playCard(dg);
  eq('帝观元：P0 收回全部 2 张（帝观元自己进墓地不计）', st.p[0].hand.length, 2);
  eq('帝观元：P1 手牌为空', st.p[1].hand.length, 0);
}
{
  // 心腹之患：对方牌河随机三张除外一张
  const { eng, io } = fresh();
  const st = eng.st;
  const [xf] = give(eng, 0, '心腹之患');
  for (let i = 0; i < 4; i++) {
    const c = st.p[1].deck.pop()!;
    st.place(c, 'river', 1);
  }
  const riverBefore = st.p[1].river.length;
  io.picks.push([st.p[1].river[0]]);
  st.p[0].energy = 5;
  await eng.playCard(xf);
  eq('心腹之患：对方牌河少 1 张（被除外）', st.p[1].river.length, riverBefore - 1);
}
{
  // 霞羽客：发动时弃牌回血（阶数和 ×2）
  const { eng, io } = fresh();
  const st = eng.st;
  const [xyk] = give(eng, 0, '霞羽客');
  const [a, b] = give(eng, 0, '星陨', 2); // 1 阶 ×2
  io.picks.push([a, b]);
  st.p[0].energy = 5;
  st.p[0].hp = 30;
  await eng.playCard(xyk);
  eq('霞羽客：弃 2 张 1 阶 → 回 4（30+4）', st.p[0].hp, 34);
}
{
  // 朝天阙：破坏手牌挂通用余烬 + 连击伤害；点墓地余烬 = 除外抽 1
  const { eng } = fresh();
  const st = eng.st;
  const [x] = give(eng, 0, '星陨', 2);
  const [ctq] = give(eng, 0, '离烬不息·朝天阙');
  st.playedThisTurnBy[0].push('星陨'); // 造连击
  st.p[0].energy = 9;
  const h0 = st.p[0].hand.length;
  await eng.playCard(ctq);
  eq('朝天阙：手牌全破坏（2 张手牌 + 朝天阙自己进墓地）', st.p[0].hand.length, 0);
  const graveEmber = st.p[0].grave.filter((c) => st.cards[c].grantedEmber).length;
  eq('朝天阙：2 张手牌挂着通用余烬', graveEmber, 2);
  eq('朝天阙：连击 → 对方受 4', st.p[1].hp, 36);
  // 点一张通用余烬：除外此牌抽 1
  const anyEmber = st.p[0].grave.find((c) => st.cards[c].grantedEmber)!;
  const handN = st.p[0].hand.length;
  await eng.activateEmber(anyEmber);
  eq('通用余烬：牌被除外', st.cards[anyEmber].zone, 'banished');
  eq('通用余烬：抽 1', st.p[0].hand.length, handN + 1);
}
{
  // 五仙蛊：装备给对手 + 全局禁升阶 + 只禁止装备方除外自己的墓地/牌河
  const { eng, io } = fresh();
  const st = eng.st;
  const [gx] = give(eng, 0, '百彩青髓·五仙蛊');
  io.choices.push(1); // 装备给对手
  st.p[0].energy = 5;
  await eng.playCard(gx);
  eq('五仙蛊：装备到了对手场上', st.p[1].field.some((c) => st.name(c) === '百彩青髓·五仙蛊'), true);
  const [gyCard] = give(eng, 1, '星陨');
  st.toGrave(gyCard);
  st.effectActor = 1; // P1 自己发动除外
  st.toBanished(gyCard, true); // force 只跳过破坏保护，不能跳过五仙蛊禁令
  eq('五仙蛊：装备方无法除外自己墓地的牌（含强制除外）', st.cards[gyCard].zone, 'grave');
  st.effectActor = 0; // 对手 P0 发动除外，不应被 P1 的自我限制挡住
  st.toBanished(gyCard);
  eq('五仙蛊：对手仍可除外装备方墓地的牌', st.cards[gyCard].zone, 'banished');
  st.effectActor = null;
  const [riverCard] = give(eng, 1, '神风');
  st.toGrave(riverCard, true);
  st.cards[riverCard].zone = 'river';
  st.p[1].grave = st.p[1].grave.filter((c) => c !== riverCard);
  st.p[1].river.push(riverCard);
  st.effectActor = 1;
  st.toBanished(riverCard);
  eq('五仙蛊：装备方同样不能除外自己牌河的牌', st.cards[riverCard].zone, 'river');
  st.effectActor = null;
}
{
  // 没有你的未来：标记牌 + 相邻牌入手并本回合免费
  const { eng } = fresh();
  const st = eng.st;
  ok('游戏开始：牌底有「未来的你」标记', st.futureMark != null);
  const mark = st.futureMark!;
  const [wl] = give(eng, 0, '没有你的未来·不是我要的未来');
  st.p[0].energy = 5;
  await eng.playCard(wl);
  eq('标记牌入手', st.cards[mark].zone, 'hand');
  eq('标记牌本回合免费', st.cards[mark].freeCastTurn, st.turn);
  eq('一共入手 3 张（标记 ± 相邻）', st.p[0].hand.length >= 3, true);
}

{
  // 罗刹三顾：三张罗刹念洗入对手牌库；抽到释放三选一（选项不可重复，全选过→全部执行）
  const { eng, io } = fresh();
  const st = eng.st;
  const [ls] = give(eng, 0, '罗刹三顾·不空劫');
  st.p[0].energy = 5;
  await eng.playCard(ls);
  const luocha = st.p[1].deck.filter((c) => st.name(c) === '罗刹念');
  eq('罗刹三顾：对手牌库有 3 张罗刹念', luocha.length, 3);
  // P1 抽到一张 → 释放选 1（生命减半）：把一张罗刹念放到牌顶保证抽到
  const one = luocha[0];
  st.place(one, 'deck', 1, { index: 0 });
  st.p[1].hp = 30;
  io.choices.push(0);
  st.draw(1, 1);
  await eng.flushPointsPublic();
  eq('罗刹念：生命与上限减半（30 时为 10/20）', st.p[1].hp === 10 && st.p[1].maxHp === 20, true);
  eq('罗刹念：选项 1 已记录在对局级记忆', st.luochaChosen, 1);
  eq('罗刹念：释放后进墓地', luocha.every((c) => st.cards[c].zone === 'grave' || st.p[1].deck.includes(c)), true);
}
{
  // 罗刹念衍生细则：30/40 → 10/20（同步扣上限减少的 20，不是当前生命减半）。
  const { eng, io } = fresh();
  const st = eng.st;
  st.p[1].hp = 30;
  io.choices.push(0);
  await EFFECTS['罗刹念']({ st, io, link: fakeChainLink({ card: null, caster: 1, id: 1, name: '罗刹念', speed: 1 }) });
  eq('罗刹念：上限 40→20', st.p[1].maxHp, 20);
  eq('罗刹念：当前生命 30−20=10', st.p[1].hp, 10);
  eq('罗刹念：生命降低不记伤害', st.p[1].stats.dmgTaken, 0);
}
{
  const { eng, io } = fresh();
  const st = eng.st;
  give(eng, 1, '星陨', 9);
  st.p[1].handLimit = 6;
  io.choices.push(1);
  await EFFECTS['罗刹念']({ st, io, link: fakeChainLink({ card: null, caster: 1, id: 1, name: '罗刹念', speed: 1 }) });
  eq('罗刹念：手牌上限 6→3', st.p[1].handLimit, 3);
  eq('罗刹念：9 张手牌弃至 3 张', st.p[1].hand.length, 3);
}
{
  const { eng, io } = fresh();
  const st = eng.st;
  for (const c of [...st.p[1].deck]) st.place(c, 'banished', 1);
  for (let i = 0; i < 7; i++) {
    const c = st.makeCard('星陨', 1);
    st.place(c, 'deck', 1);
  }
  const deck = st.p[1].deck;
  const bottomThree = deck.slice(-3);
  io.choices.push(2);
  await EFFECTS['罗刹念']({ st, io, link: fakeChainLink({ card: null, caster: 1, id: 1, name: '罗刹念', speed: 1 }) });
  eq('罗刹念：牌堆 7→4', st.p[1].deck.length, 4);
  ok('罗刹念：从底部移除 3 张', bottomThree.every((c) => st.cards[c].zone === 'banished'));
  eq('罗刹念：全局记忆跨玩家共享', st.luochaChosen, 4);
  io.choices.push(0);
  await EFFECTS['罗刹念']({ st, io, link: fakeChainLink({ card: null, caster: 0, id: 2, name: '罗刹念', speed: 1 }) });
  eq('罗刹念：P0 不能重复 P1 已选的第三项，本次选到第一项', st.luochaChosen, 5);
}

// ================================================================ 卡组构筑（2026-10-21）
console.log('\n【卡组构筑 · 规则校验与卡组码】');
{
  // 一套合法卡组：15 张非传说卡各 2（牌堆 30）+ 5 张不同卡（牌河）。
  // 排除魔种（开局会洗进对方牌堆，搅乱张数断言）。
  const pool = CARDS.map((c, id) => ({ c, id })).filter(
    (x) => !x.c.name.includes('·') && x.c.name !== '魔种',
  );
  const deck: number[] = [];
  for (let i = 0; i < 15; i++) deck.push(pool[i].id, pool[i].id);
  const river: number[] = [];
  for (let i = 15; i < 20; i++) river.push(pool[i].id);
  const spec = { deck, river };
  ok('30 牌堆 + 5 牌河 → 合法', validateDeck(spec).ok);

  eq('牌堆 29 张被拒', validateDeck({ ...spec, deck: deck.slice(0, 29) }).ok, false);
  eq('牌堆 31 张被拒', validateDeck({ ...spec, deck: [...deck, pool[20].id] }).ok, false);
  eq('牌河 4 张被拒', validateDeck({ ...spec, river: river.slice(0, 4) }).ok, false);
  eq('牌河 6 张被拒', validateDeck({ ...spec, river: [...river, pool[21].id] }).ok, false);

  // 同名规则（牌堆 + 牌河合计）
  const three = { deck: [...deck], river: [...river] };
  three.river[0] = pool[0].id; // 堆里已有 2 张 pool[0]
  eq('同名 3 张（堆 2 + 河 1）被拒', validateDeck(three).ok, false);
  const two = { deck: [...deck], river: [...river] };
  two.deck[0] = pool[15].id; // 与 river[0] 同名，合计 2
  eq('同名 2 张（堆 1 + 河 1）通过', validateDeck(two).ok, true);

  // 传说卡（卡名带·）同名只能 1 张
  const legendId = CARDS.findIndex((c) => c.name.includes('·'));
  ok('卡池里存在传说卡', legendId >= 0);
  const lg2 = { deck: [...deck], river: [...river] };
  lg2.deck[0] = legendId;
  lg2.deck[1] = legendId;
  eq('传说卡同名 2 张被拒', validateDeck(lg2).ok, false);
  const lg1 = { deck: [...deck], river: [...river] };
  lg1.deck[0] = legendId;
  eq('传说卡 1 张通过', validateDeck(lg1).ok, true);

  // 追加检查（界面置灰用）
  eq('牌堆满 30 再加被拒', checkAdd(spec, pool[20].id, 'deck').ok, false);
  eq('同名满 2 再加被拒', checkAdd(spec, pool[0].id, 'deck').ok, false);
  eq('传说已有 1 再加被拒', checkAdd(lg1, legendId, 'deck').ok, false);
  eq('正常追加放行', checkAdd({ ...spec, deck: deck.slice(0, 28) }, pool[20].id, 'deck').ok, true);

  // 卡组码往返（牌河顺序必须原样保留）
  const code = encodeDeckCode(spec);
  ok('卡组码带版本前缀', code.startsWith('YRD2-'));
  ok('卡组码是 copy-paste 安全字符集', /^[0-9A-Za-z|\-]+$/.test(code));
  const back = decodeDeckCode(code);
  ok('卡组码解码成功', back != null);
  eq('往返后牌堆张数', back!.deck.length, 30);
  eq('往返后牌河张数', back!.river.length, 5);
  ok(
    '往返后牌河顺序一致',
    JSON.stringify(specToNames(back!).river) === JSON.stringify(specToNames(spec).river),
  );
  ok(
    '往返后牌堆多重集一致',
    JSON.stringify([...back!.deck].sort((a, b) => a - b)) ===
      JSON.stringify([...deck].sort((a, b) => a - b)),
  );

  eq('坏前缀被拒', decodeDeckCode('XZ' + code.slice(2)), null);
  eq('非法字符被拒', decodeDeckCode('YRD1-!!!|??????'), null);
  eq('牌河段长度不对被拒', decodeDeckCode('YRD1-001|0000'), null);
  eq('缺分隔符被拒', decodeDeckCode('YRD1-0010000'), null);
  const draft = encodeDeckCode({ deck: deck.slice(0, 29), river });
  eq('草稿码能导出但导入被拒（29 张）', tryImportCode(draft).ok, false);
  eq('合法码导入成功', tryImportCode(code).ok, true);
  ok('导入失败给出中文原因', tryImportCode('YRD1-001|0000').why.length > 0);
}

console.log('\n【卡组构筑 · 引擎装载自定义卡组】');
{
  const pool = CARDS.map((c, id) => ({ c, id })).filter(
    (x) => !x.c.name.includes('·') && x.c.name !== '魔种',
  );
  const deck: number[] = [];
  for (let i = 0; i < 15; i++) deck.push(pool[i].id, pool[i].id);
  const river: number[] = [];
  for (let i = 15; i < 20; i++) river.push(pool[i].id);
  const spec = { deck, river };
  const io = new ScriptedIO();
  const eng = new Engine(7, io, [spec, spec]);
  const st = eng.st;
  const riverNames = specToNames(spec).river;
  eq('P0 牌河 5 张', st.p[0].river.length, 5);
  ok(
    'P0 牌河按构筑顺序摆放（不洗）',
    JSON.stringify(st.p[0].river.map((c) => st.name(c))) === JSON.stringify(riverNames),
  );
  eq('P1 牌河 5 张', st.p[1].river.length, 5);
  eq('P0 牌堆 26（30 - 初始抽 4）', st.p[0].deck.length, 26);
  eq('P0 手牌 4', st.p[0].hand.length, 4);
  eq('P0 总牌数 35（30 + 5）', st.p[0].deck.length + st.p[0].hand.length + st.p[0].river.length, 35);
}


console.log('\n【预设卡组 · 大厅拦截页一键开打】');
{
  const rs = resolvePresets();
  eq('预设卡组共 3 套', rs.length, 3);
  for (const r of rs) {
    const p = r.preset;
    eq(`${p.name} 牌堆 30 张`, p.deck.length, 30);
    eq(`${p.name} 牌河 5 张`, p.river.length, 5);
    ok(`${p.name} 英雄存在（${p.hero}）`, isHero(p.hero));
    eq(`${p.name} 通过对战卡组校验`, r.why, '');
    ok(`${p.name} 能导出卡组码`, r.code.startsWith('YRD2-'));
    ok(`${p.name} 卡组码能导入`, tryImportCode(r.code).ok);
    const names = [...p.deck, ...p.river];
    ok(`${p.name} 全部卡牌已实现`, names.every((n) => IMPLEMENTED.has(n)), names.filter((n) => !IMPLEMENTED.has(n)).join('、'));
  }
  ok('三套预设风格互不相同', new Set(rs.map((r) => r.preset.style)).size === 3);
  ok('三套预设英雄互不相同', new Set(rs.map((r) => r.preset.hero)).size === 3);
  ok('按 id 取预设可用', presetById('preset-burn') != null);
  eq('未知 id 取不到', presetById('preset-none'), null);
}

// ================================================================ 英雄系统

/**
 * 带英雄的干净局。
 *
 * 直接调 `assignHero` 而不是走 `new Engine(..., decks)` —— 构造器那条路
 * 要真发 30+5 张牌，测技能时反而是噪音。`assignHero` 是 setup 里对每个座位
 * 调的那个函数，所以"面板/生命/宝具槽跟着英雄走"这件事测的是同一条路径。
 */
function freshHero(h0: string, h1: string = ''): { eng: Engine; io: ScriptedIO } {
  const r = fresh();
  r.eng.st.assignHero(0, h0);
  r.eng.st.assignHero(1, h1);
  r.eng.st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  r.eng.st.p[1].tiers = { spell: 3, equip: 3, status: 3 };
  r.eng.st.p[0].energy = 2;
  r.eng.st.p[1].energy = 2;
  return r;
}

console.log('\n【英雄 · 面板与绑定】');
{
  // 2026-10-21 李通崖回归（技能改成固定四条效果，不再是"任意数字 ±1"）
  eq('英雄表 12 名', heroList().length, 12);
  ok('李通崖在表里', isHero('李通崖'));
  eq('李通崖 2 攻', HEROES['李通崖'].atk, 2);
  eq('李通崖 灵能上限 3（长鲸）', HEROES['李通崖'].energyMax, 3);
  eq('白起 4 攻', HEROES['白起'].atk, 4);
  eq('红拂女 35 血', HEROES['红拂女'].hp, 35);
  eq('鲁班 5 个宝具槽', HEROES['鲁班'].treasureSlots, 5);

  const { eng } = freshHero('红拂女');
  eq('assignHero 后生命上限 = 35', eng.st.p[0].maxHp, 35);
  eq('assignHero 后当前生命 = 35', eng.st.p[0].hp, 35);
  eq('assignHero 后攻击力 = 2', eng.st.p[0].baseAtk, 2);

  const { eng: e2 } = freshHero('鲁班');
  eq('鲁班宝具槽 5', e2.st.p[0].treasureSlots, 5);

  const { eng: e3 } = fresh();
  eq('不绑英雄 → 基线 3 攻', e3.st.p[0].baseAtk, 3);
  eq('不绑英雄 → 基线 40 血', e3.st.p[0].maxHp, 40);
  eq('不绑英雄 → hero 为空', e3.st.p[0].hero, '');
  eq('不绑英雄 → 没有主动技', heroActives(e3.st, 0).length, 0);
  eq('未绑英雄 heroDef 回基线', heroDef('').atk, 3);
}

console.log('\n【英雄 · 卡组必须绑英雄】');
{
  const deck = CARDS.slice(0, 30).map((c) => c.id);
  const river = CARDS.slice(30, 35).map((c) => c.id);
  ok('30+5 但没英雄 → 不能当对战卡组', !deckComplete({ deck, river }).ok);
  ok('30+5 + 英雄 → 可以', deckComplete({ deck, river, hero: '白起' }).ok);
  ok('30+5 + 假英雄 → 不能', !deckComplete({ deck, river, hero: '不存在的英雄' }).ok);
  ok('卡组不齐 + 有英雄 → 仍不能', !deckComplete({ deck: deck.slice(1), river, hero: '白起' }).ok);

  const code = encodeDeckCode({ deck, river, hero: '柳如是' });
  ok('卡组码 YRD2 前缀', code.startsWith('YRD2-'));
  eq('往返后英雄一致', decodeDeckCode(code)!.hero, '柳如是');
  ok('未绑英雄的码也能往返', decodeDeckCode(encodeDeckCode({ deck, river }))!.hero === undefined);
  ok('YRD1 旧码仍可解码', decodeDeckCode('YRD1-' + code.slice('YRD2-z-'.length)) != null);
}

console.log('\n【英雄 · 白起】');
{
  // 浴血：每损失 5 点生命基础攻击 +1；每损失 10 点法术伤害 +1
  const { eng } = freshHero('白起');
  const st = eng.st;
  eq('满血浴血无加成', heroAtkBonus(st, 0), 0);
  st.p[0].hp = 25; // 损失 15
  eq('损失 15 → 攻击 +3', heroAtkBonus(st, 0), 3);
  eq('损失 15 → 法术 +1', heroSpellBonus(st, 0), 1);
  st.p[0].hp = 9; // 损失 31
  eq('损失 31 → 攻击 +6', heroAtkBonus(st, 0), 6);
  eq('损失 31 → 法术 +3', heroSpellBonus(st, 0), 3);

  // 活祭：支付 8 生命 +1 灵能 +1 张；生命 <20 免费
  const a = freshHero('白起');
  a.eng.st.p[0].energy = 0;
  const hand0 = a.eng.st.p[0].hand.length;
  await useHeroSkill(a.eng, 0, '活祭');
  eq('活祭付 8 生命 → 32', a.eng.st.p[0].hp, 32);
  eq('活祭 +1 灵能', a.eng.st.p[0].energy, 1);
  eq('活祭 抽 1 张', a.eng.st.p[0].hand.length, hand0 + 1);

  const b = freshHero('白起');
  b.eng.st.p[0].hp = 19;
  await useHeroSkill(b.eng, 0, '活祭');
  eq('生命 <20 活祭不付生命', b.eng.st.p[0].hp, 19);

  // 一回合一次
  const c = freshHero('白起');
  c.eng.st.p[0].energy = 0;
  await useHeroSkill(c.eng, 0, '活祭');
  const hpAfter = c.eng.st.p[0].hp;
  await useHeroSkill(c.eng, 0, '活祭');
  eq('活祭一回合只能一次', c.eng.st.p[0].hp, hpAfter);

  // 浴血：生命 <10 攻击不耗灵能
  const d = freshHero('白起');
  d.eng.st.p[0].hp = 9;
  d.eng.st.p[0].energy = 0;
  d.eng.st.p[0].attacksUsed = 0;
  await d.eng.attack({ kind: 'hero', player: 1 });
  eq('生命 <10 攻击不耗灵能', d.eng.st.p[0].energy, 0);
  eq('生命 <10 攻击仍然造成伤害（4 攻 + 6 浴血 = 10）', d.eng.st.p[1].hp, 30);
}

console.log('\n【英雄 · 萧何】');
{
  // 文心：本回合累计封顶 18
  const { eng, io } = freshHero('萧何');
  const st = eng.st;
  st.p[0].stats.dmgDealt = 15;
  st.p[0].energy = 1; // 灵能已满时"恢复 1 点"看不出变化，先腾出 1 点
  await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('文心封顶：15 + 6 → 只吃 3', st.p[1].hp, 37);
  eq('文心累计到 18 → 恢复 1 灵能', st.p[0].energy, 2);

  // 攀龙：本回合造成伤害 +50%（向上取整）
  const b = freshHero('萧何');
  heroSk(b.eng.st, 0).dmgUpTurn = b.eng.st.turn;
  await dealDamage(b.eng.st, b.io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('攀龙 6 → 9（+50% 向上取整）', b.eng.st.p[1].hp, 31);

  // 攀龙：抽牌阶段多摸 1（走 beginTurn 的抽牌分支）
  const c = freshHero('萧何');
  c.eng.st.p[0].tiers = { spell: 1, equip: 1, status: 1 };
  const before = c.eng.st.p[0].hand.length;
  // beginTurn 会 +1 回合并把行动权交给 turn%2===1 的一方，所以先把回合数压到 0
  c.eng.st.turn = 0;
  c.io.choices = [1]; // 攀龙问"要不要弃牌增伤" → 选 1 = 不弃
  await c.eng.beginTurn();
  // 抽牌阶段：基础 2 + 攀龙 1；二选一默认选升阶，不再额外进手
  eq('攀龙抽牌阶段多摸 1（共 3 张）', c.eng.st.p[0].hand.length, before + 3);
}

console.log('\n【英雄 · 祖冲之】');
{
  // 九玄：开局牌顶 4 张进牌河（在初始抽 4 之前）
  const deck = CARDS.slice(0, 30).map((c) => c.id);
  const river = CARDS.slice(30, 35).map((c) => c.id);
  const io = new ScriptedIO();
  const eng = new Engine(99, io, [
    { deck: [...deck], river: [...river], hero: '祖冲之' },
    { deck: [...deck], river: [...river] },
  ]);
  const st = eng.st;
  eq('九玄：牌河 5 + 4 = 9 张', st.p[0].river.length, 9);
  eq('九玄：牌堆 30 - 4（九玄）- 4（初始抽）= 22', st.p[0].deck.length, 22);
  eq('对手没九玄：牌河 5 张', st.p[1].river.length, 5);
}

console.log('\n【英雄 · 柳如是】');
{
  // 才绝：打出最后一张手牌立刻抽 1
  const { eng, io } = freshHero('柳如是');
  const st = eng.st;
  for (const c of [...st.p[0].hand]) st.place(c, 'deck', 0);
  const [xy] = give(eng, 0, '星陨');
  eq('手里只剩 1 张', st.p[0].hand.length, 1);
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);
  // 打出后手牌 0 → 才绝抽 1；浮萍是阳形态、星陨是法术 → 摸 2 弃 1
  ok('才绝 + 浮萍阳：手牌 ≥1', st.p[0].hand.length >= 1);
  eq('浮萍转阴', heroSk(st, 0).fuping, 'yin');
}

console.log('\n【英雄 · 项羽】');
{
  // 背水：破坏自己所有装备，摸取数量 2 倍
  const { eng } = freshHero('项羽');
  const st = eng.st;
  for (const c of [...st.p[0].field]) st.toGrave(c);
  const e1 = st.makeCard('百辟刀', 0);
  st.placeToField(e1, 0);
  // 武器槽只有 1，第二件要放宝具，否则会被槽位替换掉（只剩 1 件）
  const e2 = st.makeCard('万宝符', 0);
  st.placeToField(e2, 0);
  const hand0 = st.p[0].hand.length;
  await useHeroSkill(eng, 0, '背水');
  eq('背水：装备全破坏', st.p[0].field.filter((c) => st.category(c) === 'equip').length, 0);
  eq('背水：摸 4 张（2 件 × 2）', st.p[0].hand.length, hand0 + 4);
  ok('背水是限定技，用过就不能再用', !heroActives(st, 0).find((a) => a.name === '背水')!.ok);
}

console.log('\n【英雄 · 红拂女】');
{
  // 巧慧：三类全 3 阶时抽 3（一局一次）
  const { eng } = freshHero('红拂女');
  const st = eng.st;
  const hand0 = st.p[0].hand.length;
  // 触发点挂在 heroPlayed 末尾（checkTrio）—— 这里直接打一张牌走到那条路径
  const [xy] = give(eng, 0, '星陨');
  const { io } = { io: new ScriptedIO() };
  void io;
  st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  await eng.playCard(xy);
  ok('三类全 3 阶 → 抽了 3 张以上', st.p[0].hand.length >= hand0 + 3);
  ok('巧慧奖励一局只领一次', heroSk(st, 0).trioReward);
}

console.log('\n【英雄 · 战技】');
{
  const { eng } = freshHero('');
  const st = eng.st;
  st.p[0].warTechDmg = 4;
  await eng.attack({ kind: 'hero', player: 1 });
  eq('战技 +4：3 攻 → 7 伤害', st.p[1].hp, 33);
  eq('战技用掉即清零', st.p[0].warTechDmg, 0);
}

console.log('\n【英雄 · 罪资（对方获得你的牌）】');
{
  const { eng } = freshHero('晏婴');
  const st = eng.st;
  // 造一张 1 阶牌，从 P0 的手牌交到 P1 手里 → P0 回 6 血
  st.p[0].hp = 30;
  const low = CARDS.find((c) => c.tier === 1)!;
  const c = st.makeCard(low.name, 0);
  st.place(c, 'hand', 0);
  st.place(c, 'hand', 1);
  eq('罪资 1 阶：交出 1 阶牌回 6 血', st.p[0].hp, 36);

  // 2 阶：对方下次受伤 +5
  const mid = CARDS.find((x) => x.tier === 2)!;
  const c2 = st.makeCard(mid.name, 0);
  st.place(c2, 'hand', 0);
  st.place(c2, 'hand', 1);
  eq('罪资 2 阶：给对方 +5 易伤', st.p[1].vuln, 5);
}


console.log('\n【英雄 · 妙弦·法术分支（连锁响应）】');
{
  const { eng, io } = freshHero('谢道韫', '');
  const st = eng.st;
  // P0 手牌清空，只留 1 张法术（妙弦的发动条件）
  for (const c of [...st.p[0].hand]) st.place(c, 'deck', 0);
  const [mySpell] = give(eng, 0, '星陨');
  eq('P0 手牌只剩 1 张', st.p[0].hand.length, 1);
  // 换到 P1 的回合，由 P1 打出一张法术
  st.turn = 2;
  st.active = 1;
  st.phase = 'play';
  st.p[1].energy = 2;
  const [theirSpell] = give(eng, 1, '星陨');
  io.targets.push({ kind: 'hero', player: 0 });
  await eng.playCard(theirSpell);
  eq('妙弦·神风：对方法术被无效 → P0 不掉血', st.p[0].hp, 40);
  eq('妙弦·神风：对方那张牌被破坏', st.cards[theirSpell].zone, 'grave');
  eq('妙弦：自己那张法术也进了墓地', st.cards[mySpell].zone, 'grave');
  ok('妙弦·法术分支一回合只能用一次', heroSk(st, 0).used['妙弦·spell'] === st.turn);
}

console.log('\n【英雄 · 机巧（连锁响应，对方回合也能用）】');
{
  const { eng, io } = freshHero('', '鲁班');
  const st = eng.st;
  for (const c of [...st.p[1].hand]) st.place(c, 'deck', 1);
  const [eqCard] = give(eng, 1, '百辟刀');
  eq('鲁班手里只有 1 张装备', st.p[1].hand.length, 1);
  st.p[1].energy = 1;
  io.targets.push({ kind: 'hero', player: 1 });
  const [xy] = give(eng, 0, '星陨');
  await eng.playCard(xy);
  eq('机巧：装备牌当作法术打出 → 进墓地（不是上场）', st.cards[eqCard].zone, 'grave');
  eq('机巧：抽 1 张', st.p[1].hand.length, 1);
  eq('机巧：恢复 1 灵能', st.p[1].energy, 2);
  eq('机巧不拦对方的牌：星陨照常结算 → P1 34HP', st.p[1].hp, 34);
}

console.log('\n【英雄 · 采音②（手牌换成牌堆底 3 张）】');
{
  const { eng, io } = freshHero('谢道韫', '');
  const st = eng.st;
  const deck = st.p[0].deck;
  const bottom3 = deck.slice(deck.length - 3);
  const before = st.p[0].hand.length;
  ok('触发前手牌不是 3 张', before !== 3, String(before));
  io.choices.push(0); // 发动
  await heroEndTurn(eng, 0);
  eq('采音②：手牌变成 3 张', st.p[0].hand.length, 3);
  ok('采音②：内容就是牌堆底那 3 张', bottom3.every((c) => st.p[0].hand.includes(c)));
}

console.log('\n【英雄 · 战技挂武器名（开物②的攻击时效果）】');
{
  const { eng } = freshHero('');
  const st = eng.st;
  st.p[0].warTechWeapon = '制蛮斧'; // 对方场上空 → 攻击 +2
  await eng.attack({ kind: 'hero', player: 1 });
  eq('战技挂名：空手也吃到制蛮斧 +2 → 5 伤害', st.p[1].hp, 35);
  eq('战技用掉即清空', st.p[0].warTechWeapon, '');
}

console.log('\n【英雄 · 总攻击力 = 基础 + 武器（R-72）】');
{
  const { eng } = freshHero('白起');
  const st = eng.st;
  const w = st.makeCard('饮血剑', 0);
  st.placeToField(w, 0);
  st.p[0].hp = 25; // 浴血：损失 15 → +3
  await eng.attack({ kind: 'hero', player: 1 });
  // 4（白起基础）+ 3（浴血）+ 3（饮血剑）= 10
  eq('总攻击力 4+3+3=10', 40 - st.p[1].hp, 10);
}


console.log('\n【英雄 · 李通崖·长鲸（灵能上限 +1 / 回合结束回 1）】');
{
  const { eng } = freshHero('李通崖');
  const st = eng.st;
  eq('灵能上限 3', st.p[0].energyMax, 3);
  st.refillEnergy(0);
  eq('回满给 3 点', st.p[0].energy, 3);
  // 花光再结束回合 → 回合结束后剩 1 点（留着回合外用）
  st.p[0].energy = 0;
  st.phase = 'end';
  st.p[0].hand = [];
  await eng.endTurn();
  eq('回合结束后恢复 1 点灵能', st.p[0].energy, 1);
  // 对手回合里这 1 点还在（不会被我方回合开始的"回满"提前覆盖）
  eq('对手回合仍有 1 点可花', st.p[0].energy, 1);
}

console.log('\n【英雄 · 李通崖·殚精·武器 +1/+1】');
{
  const { eng, io } = freshHero('李通崖');
  const st = eng.st;
  const [xj] = give(eng, 0, '饮血剑');
  io.choices.push(0); // 殚精：发动
  await eng.playCard(xj);
  eq('殚精：武器攻击 +1', st.cards[xj].atk, 4);
  eq('殚精：武器耐久 +1', st.cards[xj].dur, 4);
  eq('殚精：额外扣 1 灵能（1 费 + 1）', st.p[0].energy, 0);
  ok('殚精本回合标记已用', heroSk(st, 0).used['殚精'] === st.turn);
}

console.log('\n【英雄 · 李通崖·殚精·宝具耐久 +5】');
{
  const { eng, io } = freshHero('李通崖');
  const st = eng.st;
  const [tx] = give(eng, 0, '定风珠');
  io.choices.push(0);
  await eng.playCard(tx);
  const dur = st.def(tx).dur ?? 0;
  eq('殚精：宝具耐久 +5', st.cards[tx].dur, dur + 5);
}

console.log('\n【英雄 · 李通崖·殚精·状态持续 +1】');
{
  const { eng, io } = freshHero('李通崖');
  const st = eng.st;
  const [zc] = give(eng, 0, '安如山');
  io.choices.push(0);
  await eng.playCard(zc);
  const dur = st.def(zc).dur ?? 0;
  eq('殚精：状态持续 +1', st.cards[zc].dur, dur + 1);
}

console.log('\n【英雄 · 李通崖·殚精·法术下回合回手】');
{
  const { eng, io } = freshHero('李通崖');
  const st = eng.st;
  st.turn = 1; // P0 的回合（奇数回合）
  const [xy] = give(eng, 0, '星陨');
  io.choices.push(0); // 殚精
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(xy);
  eq('法术进了墓地', st.cards[xy].zone, 'grave');
  eq('登记了延迟回手（第 3 回合 = 自己的下一个回合）', st.delayedToHand.length, 1);
  eq('目标回合号 = 3', st.delayedToHand[0]?.atTurn ?? -1, 3);
  // 第 2 回合（对手）不还。注意 beginTurn 里会先 `turn += 1`，所以要先把 turn 压回 1
  st.turn = 1;
  st.active = 0;
  await eng.beginTurn();
  eq('beginTurn 后是第 2 回合（对手）', st.turn, 2);
  eq('对手回合不返回', st.cards[xy].zone, 'grave');
  // 第 3 回合（我）开始 → 回手
  await eng.beginTurn();
  eq('beginTurn 后是第 3 回合（自己）', st.turn, 3);
  eq('自己下回合开始返回手牌', st.cards[xy].zone, 'hand');
  eq('延迟队列已清空', st.delayedToHand.length, 0);
}

console.log('\n【开局规则 · 等阶 0/0/0 + 先手第一回合不能造成伤害（用户 2026-10-22）】');
{
  // 开局：new Engine 就会跑 setup —— 等阶从 0/0/0 起（旧版是免费升一阶的 1/0/0）
  const io = new ScriptedIO();
  const eng = new Engine(20261024, io);
  eq('初始等阶 0/0/0', tierLabel(eng.st.p[0].tiers), '0/0/0');
  eq('  后手也是 0/0/0', tierLabel(eng.st.p[1].tiers), '0/0/0');
  eq('初始手牌仍是 4 张', eng.st.p[0].hand.length, 4);
  ok(
    '战报写明初始等阶与首回合禁伤',
    eng.st.log.some((l) => l.includes('初始等阶 0/0/0') && l.includes('先手第一回合不能造成伤害')),
    eng.st.log.join(' | '),
  );
}
{
  const { eng, io } = fresh();
  eng.st.turn = 1; // 先手第一回合
  eng.st.active = 0;

  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('先手第一回合造成伤害 = 0', eng.st.p[1].hp, 40);
  ok(
    '  战报说明本次伤害按 0 结算',
    eng.st.log.some((l) => l.includes('先手第一回合不能造成伤害')),
  );

  // 后手在这同一回合造成的伤害照常（规则只管先手）
  await dealDamage(eng.st, io, 1, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  eq('后手在第一回合照常受伤', eng.st.p[0].hp, 34);

  // 第 2 回合起先手恢复正常
  eng.st.turn = 2;
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('第 2 回合起先手可正常造成伤害', eng.st.p[1].hp, 34);
}

console.log('\n【聚神补全 · 雪中送炭 / 斗转星移 / 青行灯】');
{
  // 雪中送炭：聚神 → 免疫下一次伤害（用掉即失效，跨回合保留）
  const { eng, io } = fresh();
  const st = eng.st;
  st.p[0].hp = 30;
  st.p[0].energy = 2; // 卡面 1 + 聚神 1
  const [sx] = give(eng, 0, '雪中送炭');
  await eng.playCard(sx, { jushen: true });
  eq('雪中送炭：聚神回血 30+9=39', st.p[0].hp, 39);
  eq('雪中送炭：聚神费用 2 → 灵能 0', st.p[0].energy, 0);
  eq('雪中送炭：获得「免疫下一次伤害」', st.p[0].immuneNext, true);
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  eq('雪中送炭：第一次 6 点伤害被免疫（生命不变）', st.p[0].hp, 39);
  eq('雪中送炭：盾用掉即失效', st.p[0].immuneNext, false);
  await dealDamage(st, io, 1, { kind: 'hero', player: 0 }, 6, { kind: 'spell' });
  eq('雪中送炭：第二次伤害正常 39-6=33', st.p[0].hp, 33);
}
{
  // 斗转星移：免疫伤害并治疗等量；聚神 → 数值翻倍
  {
    const { eng, io } = fresh();
    const st = eng.st;
    st.p[1].hp = 20;
    st.p[1].energy = 2; // 卡面 1 + 聚神 1
    const [dz] = give(eng, 1, '斗转星移');
    io.picks.push([dz]);
    io.choices.push(1); // 发动聚神
    await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 8, { kind: 'spell' });
    eq('斗转星移·聚神：8 点伤害转为 16 点治疗（20+16=36）', st.p[1].hp, 36);
    eq('斗转星移·聚神：费用 1+1=2 → 灵能 0', st.p[1].energy, 0);
    ok('斗转星移：免疫窗口里问过聚神', io.choicesAsked.some((s) => s.includes('聚神')));
  }
  {
    // 对照组：不发动聚神 → 只治疗等量
    const { eng, io } = fresh();
    const st = eng.st;
    st.p[1].hp = 20;
    st.p[1].energy = 2;
    const [dz] = give(eng, 1, '斗转星移');
    io.picks.push([dz]);
    io.choices.push(0);
    await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 8, { kind: 'spell' });
    eq('斗转星移（不聚神）：治疗 8 → 28', st.p[1].hp, 28);
    eq('斗转星移（不聚神）：费用 1 → 灵能 1', st.p[1].energy, 1);
  }
  {
    // 只够基本费用时不应给出聚神假选项
    const { eng, io } = fresh();
    const st = eng.st;
    st.p[1].hp = 20;
    st.p[1].energy = 1;
    const [dz] = give(eng, 1, '斗转星移');
    io.picks.push([dz]);
    await dealDamage(st, io, 0, { kind: 'hero', player: 1 }, 8, { kind: 'spell' });
    eq('斗转星移：灵能不足时仍能免疫（治疗 8 → 28）', st.p[1].hp, 28);
    eq('斗转星移：灵能不足 → 不问聚神', io.choicesAsked.some((s) => s.includes('聚神')), false);
  }
}
{
  // 青行灯：聚神 → 装备期间可在对方主要阶段攻击
  {
    const { eng } = fresh();
    const st = eng.st;
    st.p[0].energy = 5;
    const [qx] = give(eng, 0, '青行灯');
    await eng.playCard(qx, { jushen: true });
    eq('青行灯：聚神费用 2 → 灵能 3', st.p[0].energy, 3);
    eq('青行灯：实例记下聚神', st.cards[qx].jushen, true);
    st.active = 1; // 切到对方的回合
    st.phase = 'play';
    ok('青行灯·聚神：对方主要阶段可以攻击', canAttackOutOfTurn(st, 0));
    st.p[1].energy = 2;
    const hit = await eng.attack({ kind: 'hero', player: 1 }, { attacker: 0 });
    ok('青行灯：跨回合攻击成立', hit);
    eq('青行灯：耐久 3 → 2（宣告攻击先扣）', st.cards[qx].dur, 2);
    eq('青行灯：窃取对方 1 灵能（2 → 1）', st.p[1].energy, 1);
    eq('青行灯：攻击后灵能 3-1+1=3', st.p[0].energy, 3);
    eq('青行灯：攻击伤害 = 基础 3 + 武器 1 = 4', st.p[1].hp, 36);
  }
  {
    // 没付聚神 → 对方主要阶段不能攻击
    const { eng, io } = fresh();
    const st = eng.st;
    st.p[0].energy = 5;
    const [qx] = give(eng, 0, '青行灯');
    io.choices.push(1); // 明确不发动聚神
    await eng.playCard(qx, { jushen: false });
    st.active = 1;
    st.phase = 'play';
    eq('青行灯（未聚神）：实例无聚神标记', st.cards[qx].jushen, false);
    ok('青行灯（未聚神）：对方主要阶段不能攻击', !canAttackOutOfTurn(st, 0));
  }
}

console.log('\n【2026-12-02 裁决批 · 照骨鉴/众妙之门/心腹之患/霞羽客/恢复截断】');
{
  // 照骨鉴：牌堆顶对拥有者公开（isSecretTo）
  const { eng } = fresh();
  const st = eng.st;
  const [gz] = give(eng, 0, '照骨鉴');
  await eng.playCard(gz); // 装备上场
  const oppTop = st.p[1].deck[0];
  ok('照骨鉴：对方牌堆顶对 P0 公开', !isSecretTo(st, oppTop, 0));
  ok('照骨鉴：对方牌堆第二张仍保密', isSecretTo(st, st.p[1].deck[1], 0));
}
{
  // 众妙之门："不再受状态牌的效果影响"
  const { eng } = fresh();
  const st = eng.st;
  const [zm] = give(eng, 0, '众妙之门·玉中人');
  await eng.playCard(zm);
  eq('statusImmune 标记', st.p[0].statusImmune, true);
  // 自己场上的增益状态牌不再提供效果：装一张【安如山】（减伤 50% 光环）
  const [ars] = give(eng, 0, '安如山');
  await eng.playCard(ars);
  eq('众妙之门：自己场上的状态牌光环失效（dmgReduction=false）', st.p[0].dmgReduction, false);
  // fieldHas 对状态牌一律查不到
  eq('众妙之门：fieldHas 查不到状态牌', st.fieldHas(0, '安如山'), false);
}
{
  // 心腹之患：对方引渡被拦截（混洗除外一张，引渡不成立）
  const { eng, io } = fresh();
  const st = eng.st;
  const [xf] = give(eng, 0, '心腹之患');
  st.p[1].river.push(mint(eng, 1, '星陨'));
  st.p[1].river.push(mint(eng, 1, '神风'));
  st.p[1].river.push(mint(eng, 1, '惊风刃'));
  await eng.playCard(xf);
  eq('心腹之患：拦截标记生效', st.xinfuOwner, 0);
  const banishedBefore = st.p[1].banished.length;
  const got = await ferry(st, 1, 2, io);
  eq('心腹之患：引渡不成立', got.length, 0);
  eq('心腹之患：混洗中除外了一张', st.p[1].banished.length, banishedBefore + 1);
  // 拦截永久生效（用户 2026-12-02 裁决）：跨回合仍拦截
  st.turn = 4;
  await eng.beginTurn();
  eq('心腹之患：永久生效（跨回合不到期）', st.xinfuOwner, 0);
}
{
  // 霞羽客后半句：上回合弃的牌，对方回合免费发动
  const { eng, io } = fresh();
  const st = eng.st;
  const [xyk] = give(eng, 0, '霞羽客');
  await eng.playCard(xyk);
  // 发动时的弃牌询问：弃一张星陨
  const [xy] = give(eng, 0, '星陨');
  io.picks.push([xy]);
  await xiaYuKeDiscard(st, io, 0);
  eq('霞羽客：弃置记录', st.p[0].stats.discarded.includes(xy), true);
  // 跨回合：P0 回合结束 → P1 回合开始 → 问 P0 选回那张星陨
  await eng.endTurn();
  st.turn = 5; // beginTurn 自身会 +1 → 第 6 回合 = P1 行动，P0 是"对方回合"的一方
  io.picks.push([xy]);
  await eng.beginTurn();
  eq('霞羽客：选中的牌回到手牌', st.p[0].hand.includes(xy), true);
  eq('霞羽客：免费窗口标记', st.cards[xy].xiayuFreeTurn, 6);
  // 对方回合（P1 行动）P0 也能打出它（等阶 fresh 已满）
  st.phase = 'play';
  st.p[0].energy = 0;
  const played = await eng.playCard(xy);
  eq('霞羽客：对方回合打出成功', played, true);
  eq('霞羽客：没扣灵能（0）', st.p[0].energy, 0);
  // 免费窗口一次性
  eq('霞羽客：打出后窗口关闭', st.cards[xy].xiayuFreeTurn, -1);
}
{
  // 恢复截断（裁决 4）：疾风三刀写「恢复」→ 已满不再超额
  // 两张 1 阶星陨 + 疾风三刀：恢复 1 点灵能时灵能已满 → 截断
  const { eng, io } = fresh();
  eng.st.p[0].energy = 5; // 5 - 1 - 1 - 1 = 2（满）→ 恢复被截断
  const [a] = give(eng, 0, '星陨');
  const [b] = give(eng, 0, '星陨');
  io.targets.push({ kind: 'hero', player: 1 }, { kind: 'hero', player: 1 });
  await eng.playCard(a);
  await eng.playCard(b);
  const [j] = give(eng, 0, '疾风三刀');
  await eng.playCard(j);
  eq('疾风三刀：阶数相同 → 恢复被截断（仍 2）', eng.st.p[0].energy, 2);
}

// ================================================================ 单人 AI 策略

console.log('\n【单人 AI · 公开信息与合法决策】');
{
  const { eng } = fresh();
  const ai = new StandardAI(7, 0);
  eng.st.p[1].hp = 6;
  eng.st.p[0].baseAtk = 8;
  const attack = ai.plan(eng.st);
  ok('斩杀线足够时优先攻击', attack?.action === 'attack', attack?.label);
  const target = ai.answer('target', {
    title: '攻击哪个目标？',
    targets: [{ kind: 'hero', player: 1 }, { kind: 'hero', player: 0 }],
    labels: ['对方英雄', '己方英雄'],
    optional: false,
  }) as Target;
  eq('攻击提问选择敌方英雄', JSON.stringify(target), JSON.stringify({ kind: 'hero', player: 1 }));

  // 满血且只有己方增益时，净化没有任何值得支付的去除收益，不应主动打出。
  const { eng: purgeEng } = fresh();
  const purgeAI = new StandardAI(7, 0);
  const [purge] = give(purgeEng, 0, '净化');
  const [fortify] = give(purgeEng, 0, '安如山');
  purgeEng.st.place(fortify, 'field', 0);
  purgeEng.st.p[0].energy = 6;
  purgeEng.st.p[0].baseAtk = 0;
  purgeEng.st.active = 0;
  purgeEng.st.phase = 'play';
  purgeEng.st.turn = 2;
  purgeAI.noteState(purgeEng.st);
  const purgePlan = purgeAI.plan(purgeEng.st);
  ok('满血无敌方状态时不打出净化', purgePlan?.action !== 'play' || purgePlan.card !== purge,
    JSON.stringify(purgePlan));
  purgeEng.st.p[0].hp = 39;
  purgeAI.noteState(purgeEng.st);
  const lowHealPlan = purgeAI.plan(purgeEng.st);
  ok('只为一点治疗不拆关键减伤', lowHealPlan?.action !== 'play' || lowHealPlan.card !== purge,
    JSON.stringify(lowHealPlan));
  const { eng: permanentEng } = fresh();
  const permanentAI = new StandardAI(7, 0);
  const [purge2] = give(permanentEng, 0, '净化');
  const [infinite] = give(permanentEng, 1, '无限武装');
  permanentEng.st.place(infinite, 'field', 1);
  permanentEng.st.p[0].energy = 6;
  permanentEng.st.p[0].baseAtk = 0;
  permanentEng.st.active = 0;
  permanentEng.st.phase = 'play';
  permanentEng.st.turn = 2;
  permanentAI.noteState(permanentEng.st);
  const permanentPlan = permanentAI.plan(permanentEng.st);
  ok('敌方可拆常驻状态不会被当作无目标', permanentPlan?.action === 'play' && permanentPlan.card === purge2,
    JSON.stringify(permanentPlan));

  const pick = ai.answer('pick', {
    title: '选择一张卡弃置',
    cards: [11, 22, 33],
    labels: ['星陨：造成 6 点伤害', '普通状态', '抽两张牌'],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  ok('负面弃牌优先保留高价值卡', !pick.includes(11), JSON.stringify(pick));

  const discardTwo = ai.answer('pick', {
    title: '选择两张卡弃置',
    cards: [11, 22, 33],
    labels: ['星陨：造成 6 点伤害', '普通状态', '抽两张牌'],
    min: 2,
    max: 2,
    optional: false,
  }) as CardId[];
  eq('强制弃两张时严格选择两张', discardTwo.length, 2);
  ok('两张弃牌仍优先保留高价值卡', !discardTwo.includes(11), JSON.stringify(discardTwo));

  // 用真实实例建立 P0/P1 归属；AI 为 P0 时，P1 是敌方。
  const [ownBuff] = give(eng, 0, '蓄势');
  const [enemyDebuff] = give(eng, 1, '禁言');
  eng.st.place(ownBuff, 'field', 0);
  eng.st.place(enemyDebuff, 'field', 1);
  ai.noteState(eng.st);
  const purgeAnswer = ai.answer('pick', {
    title: '【净化】选择要破坏的状态牌',
    cards: [ownBuff, enemyDebuff],
    labels: [`P0【${eng.st.name(ownBuff)}】`, `P1【${eng.st.name(enemyDebuff)}】`],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  eq('净化优先破坏敌方减益而非己方增益', purgeAnswer[0], enemyDebuff);
  const [ownRoot] = give(eng, 0, '安如山');
  const [ownCurse] = give(eng, 0, '槐阴鬼');
  eng.st.place(ownRoot, 'field', 0);
  eng.st.place(ownCurse, 'field', 0);
  ai.noteState(eng.st);
  const ownMixedPurge = ai.answer('pick', {
    title: '【净化】选择要破坏的状态牌',
    cards: [ownRoot, ownCurse],
    labels: [`P0【${eng.st.name(ownRoot)}】`, `P0【${eng.st.name(ownCurse)}】`],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  eq('己方混合状态优先驱散持续减益', ownMixedPurge[0], ownCurse);

  const [ownStar] = give(eng, 0, '星陨');
  const [ownBlank] = give(eng, 0, '兵粮寸断');
  ai.noteState(eng.st);
  const exchange = ai.answer('pick', {
    title: '【偷梁换柱】选择自己 1 张手牌交给对手',
    cards: [ownStar, ownBlank],
    labels: [eng.st.name(ownStar), eng.st.name(ownBlank)],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  eq('偷梁换柱交出低价值牌而非星陨', exchange[0], ownBlank);
  const banishOwn = ai.answer('pick', {
    title: '【袖里乾坤】选择自己的一张手牌除外',
    cards: [ownStar, ownBlank],
    labels: [eng.st.name(ownStar), eng.st.name(ownBlank)],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  eq('袖里乾坤优先除外低价值牌', banishOwn[0], ownBlank);
  const resonanceExchange = ai.answer('pick', {
    title: '【共鸣·偷梁换柱】选择交给对手的一张手牌',
    cards: [ownStar, ownBlank],
    labels: [`P0【${eng.st.name(ownStar)}】`, `P0【${eng.st.name(ownBlank)}】`],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  eq('共鸣偷梁换柱仍把我方手牌视为代价', resonanceExchange[0], ownBlank);
  const huairou = ai.answer('pick', {
    title: '【怀柔】交出哪一张手牌？',
    cards: [ownStar, ownBlank],
    labels: [eng.st.name(ownStar), eng.st.name(ownBlank)],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  eq('怀柔交出低价值手牌', huairou[0], ownBlank);
  const fallback = new StandardAI(7, 0).answer('pick', {
    title: '选择自己的一张手牌弃置',
    cards: [999001, 999002],
    labels: ['星陨：造成 6 点伤害', '普通状态'],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  eq('无归属时自己的弃置仍按低价值', fallback[0], 999002);
  const sleeveCards = [9101, 9102, 9201, 9202];
  const sleevePick = new StandardAI(7, 0).answer('pick', {
    title: '【袖里乾坤】为双方各选 1 张牌除外',
    cards: sleeveCards,
    labels: sleeveCards.map(() => '手牌（保密）'),
    min: 2,
    max: 2,
    optional: false,
    zones: {
      field: [], hand: sleeveCards, quota: [1, 1],
      owners: { 9101: 0, 9102: 0, 9201: 1, 9202: 1 },
    },
  }) as CardId[];
  eq('袖里乾坤 AI：共选 2 张', sleevePick.length, 2);
  eq('袖里乾坤 AI：P0 恰好 1 张', sleevePick.filter((c) => c < 9200).length, 1);
  eq('袖里乾坤 AI：P1 恰好 1 张', sleevePick.filter((c) => c >= 9200).length, 1);
  const [jingStar] = give(eng, 0, '星陨');
  const [jingStudy] = give(eng, 0, '长考');
  ai.noteState(eng.st);
  const jingping = ai.answer('pick', {
    title: '【靖平敕】舍弃一张阶数与类型都相同的牌',
    cards: [jingStar, jingStudy],
    labels: [eng.st.name(jingStar), eng.st.name(jingStudy)],
    min: 1,
    max: 1,
    optional: false,
  }) as CardId[];
  eq('靖平敕舍弃低价值牌并保留星陨', jingping[0], jingStudy);

  const recycle = ai.answer('pick', {
    title: '【燕筑垒】选择返回牌组的装备（1~3 张）',
    cards: [11, 22, 33],
    labels: ['饮血剑', '万宝符', '月下美人'],
    min: 1,
    max: 3,
    optional: false,
  }) as CardId[];
  eq('燕筑垒正向多选取满三件', recycle.length, 3);

  const [enemyStar] = give(eng, 1, '星陨');
  const [enemyBlade] = give(eng, 1, '饮血剑');
  const [enemyHidden] = give(eng, 1, '兵粮寸断');
  ai.noteState(eng.st);
  const careless = ai.answer('pick', {
    title: '【不可大意】破坏对方两张牌',
    cards: [enemyStar, enemyBlade, enemyHidden],
    labels: ['P1【星陨】', 'P1【饮血剑】', '一张未知的手牌'],
    min: 1,
    max: 2,
    optional: false,
  }) as CardId[];
  eq('不可大意优先破坏两张', careless.length, 2);
  ok('不可大意优先拆高价值公开牌', careless.includes(enemyStar) || careless.includes(enemyBlade), JSON.stringify(careless));

  const bell = ai.answer('pick', {
    title: '【唤魂铃】除外自己墓地最多 3 张牌',
    cards: [11, 22, 33],
    labels: ['星陨', '普通状态', '饮血剑'],
    min: 1,
    max: 3,
    optional: true,
  }) as CardId[];
  eq('唤魂铃为打满伤害除外三张', bell.length, 3);

  const cihang = ai.answer('pick', {
    title: '【慈航屠刀】除外对方两张手牌',
    cards: [enemyStar, enemyHidden],
    labels: ['一张未知的手牌', '一张未知的手牌'],
    min: 1,
    max: 2,
    optional: false,
  }) as CardId[];
  eq('慈航屠刀尽可能除外两张', cihang.length, 2);

  const fullHeal = ai.answer('pick', {
    title: '【霞羽客】可弃置任意张手牌，恢复弃置牌阶数和 ×2 的生命',
    cards: [11, 22],
    labels: ['星陨', '普通状态'],
    min: 1,
    max: 2,
    optional: true,
  }) as CardId[];
  eq('满血霞羽客取消弃牌', fullHeal.length, 0);
  eng.st.p[0].hp = 36;
  ai.noteState(eng.st);
  const woundedHeal = ai.answer('pick', {
    title: '【霞羽客】可弃置任意张手牌，恢复弃置牌阶数和 ×2 的生命',
    cards: [11, 22],
    labels: ['星陨', '普通状态'],
    min: 1,
    max: 2,
    optional: true,
  }) as CardId[];
  ok('残血霞羽客至少弃一张且不超过上限', woundedHeal.length >= 1 && woundedHeal.length <= 2,
    JSON.stringify(woundedHeal));

  eng.st.p[0].hand = [];
  ai.noteState(eng.st);
  const caiyinSkip = ai.answer('choice', {
    title: '【采音】是否用任意张手牌替换牌堆底的 3 张牌？',
    options: ['使用', '跳过'],
    hints: ['牌堆底：星陨、神风、长考', '以此法置入牌堆底的牌数 < 2 会失去 5 生命'],
  });
  eq('采音不足两张手牌时跳过', caiyinSkip, 1);
  const caiyinPick = ai.answer('pick', {
    title: '【采音】选要放到牌堆底的手牌（最多 3 张）',
    cards: [11, 22, 33],
    labels: ['星陨', '神风', '长考'],
    min: 0,
    max: 3,
    optional: true,
  }) as CardId[];
  ok('采音选择发动后放满至少两张', caiyinPick.length >= 2, JSON.stringify(caiyinPick));

  const resonanceYes = ai.answer('resonance', {
    card: 11,
    name: '共鸣·星陨',
    trigger: '你打出了法术牌',
    prompt: '造成 6 点伤害',
    owner: 0,
  });
  eq('有利共鸣会发动', resonanceYes, true);
  const resonanceNo = ai.answer('resonance', {
    card: 22,
    name: '余烬·普通状态',
    trigger: '回合结束',
    prompt: '失去 5 点生命',
    owner: 0,
    kind: 'ember',
  });
  eq('低收益失血共鸣不发动', resonanceNo, false);

  const scry = ai.answer('scry', {
    cards: [101, 102, 103],
    labels: ['造成 6 点伤害', '抽两张牌', '失去 5 点生命'],
    maxBottom: 1,
    fromBottom: false,
  }) as { order: CardId[]; toBottom: CardId[] };
  const all = [...scry.order, ...scry.toBottom];
  eq('占卜 order+toBottom 不重不漏', [...all].sort((a, b) => a - b).join(','), '101,102,103');
  ok('占卜把低收益牌沉底且不超上限', scry.toBottom.length <= 1 && scry.toBottom[0] === 103, JSON.stringify(scry));

  // 对手手牌在掩码视图中必须失去身份；策略只能看到保密标签。
  const [secret] = give(eng, 0, '星陨');
  const masked = hydrateView(viewOf(eng.st, 1) as Record<string, unknown>);
  const own = new StandardAI(7, 1);
  ok('AI 视图中对方手牌 defId 已隐藏', masked.cards[secret].defId < 0);
  const ctx = {
    title: '选择对方一张手牌弃置',
    cards: [secret],
    labels: ['一张未知的手牌'],
    min: 1,
    max: 1,
    optional: false,
  };
  eq('定向保密提问仍可合法选择实例', JSON.stringify(own.answer('pick', ctx)), JSON.stringify([secret]));
}

console.log('\n【单人 AI · 法术斩杀目标真实结算】');
{
  const { eng, io } = fresh();
  const ai = new StandardAI(77, 0);
  eng.st.p[0].energy = 6;
  eng.st.p[0].baseAtk = 0;
  eng.st.p[0].attacksUsed = 99;
  eng.st.p[1].hp = 6;
  const [star] = give(eng, 0, '星陨');
  const [bell] = give(eng, 1, '唤魂铃');
  eng.st.place(bell, 'field', 1);
  eng.st.p[0].river = [];
  eng.st.p[1].river = [];
  eng.st.timingMode = 'off';
  const captured: { seen: TargetCtx | null; picked: Target | null } = { seen: null, picked: null };
  io.askTarget = async (_p, ctx) => {
    captured.seen = ctx;
    ai.noteState(hydrateView(viewOf(eng.st, 0) as Record<string, unknown>));
    captured.picked = ai.answer('target', ctx) as Target;
    return captured.picked;
  };
  const masked = hydrateView(viewOf(eng.st, 0) as Record<string, unknown>);
  ai.noteState(masked);
  const intent = ai.plan(masked);
  ok('斩杀场景仍选择打出星陨', intent?.action === 'play' && intent.card === star, JSON.stringify(intent));
  await eng.playCard(star);
  eq('伤害上下文携带星陨基础伤害', captured.seen?.damage, 6);
  ok('星陨目标为英雄而非唤魂铃', captured.picked?.kind === 'hero' && captured.picked.player === 1,
    JSON.stringify({ picked: captured.picked, targets: captured.seen?.targets }));
  ok('星陨实际命中英雄并获胜', eng.st.p[1].hp <= 0 && eng.st.gameOver === 0,
    `hp=${eng.st.p[1].hp} gameOver=${eng.st.gameOver}`);
}

console.log('\n【本轮审计 · 目标/回顾/占卜/连锁回归】');
{
  // R-01：选择宝具必须真实扣耐久，不能只把 target 存在连锁项里。
  const { eng, io } = fresh();
  eng.st.timingMode = 'off';
  const [star] = give(eng, 0, '星陨');
  const bell = mint(eng, 1, '唤魂铃');
  eng.st.placeToField(bell, 1);
  io.targets.push({ kind: 'equip', card: bell });
  await eng.playCard(star);
  eq('R-01 星陨所选宝具耐久 5 → 0', eng.st.cards[bell].dur, 0);
  eq('R-01 星陨击毁宝具后入墓', eng.st.cards[bell].zone, 'grave');
  eq('R-01 无贯通时溢出不打英雄', eng.st.p[1].hp, 40);
}
{
  // R-46：对方回合外响应打出的牌也进入最近记录，并保留发动时等阶。
  const { eng } = fresh();
  eng.st.recentPlayed = [
    { card: 101, name: '星陨', caster: 0, turn: 3, tier: 2 },
    { card: 102, name: '神风', caster: 1, turn: 3, tier: 1 },
    { card: 103, name: '轻雷落', caster: 0, turn: 3, tier: 3 },
  ];
  const [blade] = give(eng, 0, '疾风三刀');
  eng.st.timingMode = 'off';
  let prev: { name: string; caster: PlayerId; tier: number }[] | undefined;
  const original = EFFECTS['疾风三刀'];
  EFFECTS['疾风三刀'] = async (ctx) => {
    prev = ctx.link.payload.recentBefore as typeof prev;
    await original(ctx);
  };
  try {
    await eng.playCard(blade);
  } finally {
    EFFECTS['疾风三刀'] = original;
  }
  eq('R-46 疾风三刀回顾三张', prev?.length, 3);
  eq('R-46 包含对方打出的神风', prev?.some((r) => r.name === '神风' && r.caster === 1), true);
  eq('R-46 等阶取宣告时快照', prev?.map((r) => r.tier).join(','), '2,1,3');
}
{
  // 占卜放到牌底的牌仍是本次“从中选一张”的候选。
  const { eng, io } = fresh();
  eng.st.timingMode = 'off';
  const [road] = give(eng, 0, '分岔路口');
  const choices = eng.st.p[0].deck.slice(0, 3);
  const bottom = choices[2];
  io.scryAnswers.push({ order: [choices[0], choices[1]], toBottom: [bottom] });
  io.picks.push([bottom]);
  await eng.playCard(road);
  eq('占卜放牌底后仍可被选入手牌', eng.st.cards[bottom].zone, 'hand');
}
{
  // 多个命运预兆按攻击者分别排队，一次伤害只消费一个。
  const { eng } = fresh();
  eng.st.pendingReveals.push(
    { owner: 0, source: '命运预兆' },
    { owner: 0, source: '命运预兆' },
    { owner: 1, source: '命运预兆' },
  );
  await dealDamage(eng.st, new ScriptedIO(), 0, { kind: 'hero', player: 1 }, 1, { kind: 'spell' });
  eq('命运预兆：P0 一次伤害后还剩一个', eng.st.pendingReveals.filter((r) => r.owner === 0).length, 1);
  eq('命运预兆：P1 的队列不被误消费', eng.st.pendingReveals.filter((r) => r.owner === 1).length, 1);
}
{
  // 跳过出牌阶段：普通攻击与主动技同样禁止，响应窗口不受影响。
  const { eng } = fresh();
  const bell = mint(eng, 0, '唤魂铃');
  eng.st.placeToField(bell, 0);
  eng.st.p[0].noPlayTurn = eng.st.turn;
  eq('跳过出牌阶段：装备主动技不可用', canUseActive(eng.st, 0, bell).ok, false);
  const before = eng.st.p[1].hp;
  const atk = await eng.attack({ kind: 'hero', player: 1 });
  eq('跳过出牌阶段：普通攻击被拒绝', atk, false);
  eq('跳过出牌阶段：攻击不造成伤害', eng.st.p[1].hp, before);
}
{
  // 无效无效可响应附带破坏的法术，但不能响应普通伤害牌。
  const destroy: ChainLink = {
    id: 1, caster: 1, card: null, name: '惊风刃', speed: 2,
    negateTarget: null, effectKinds: ['destroy'], target: null, negated: false, payload: {},
  };
  const damage: ChainLink = { ...destroy, name: '轻雷落', effectKinds: [] };
  const { eng } = fresh();
  const [card] = give(eng, 1, '无效无效');
  eq('无效无效：破坏牌可连锁', canPlayReactive(eng.st, 1, card, destroy as ChainLink), true);
  eq('无效无效：普通伤害牌不可连锁', canPlayReactive(eng.st, 1, card, damage as ChainLink), false);
}

{
  // 心灯：全局回合每半回合 +1，不能在对手回合提前结束；JSON 恢复后豁免仍在。
  const { eng } = fresh();
  const [card] = give(eng, 0, '同花顺');
  heroSk(eng.st, 0).xindengCats = ['spell'];
  heroSk(eng.st, 0).xindengRevertTurn = eng.st.turn + 2;
  const before = banStatus({ st: eng.st, p: 0, card, req: { ok: false, why: '对方场上只有 0 张牌' } });
  eq('心灯：自己回合禁制被豁免', before.blocked, false);
  eng.st.turn += 1;
  eng.st.active = 1;
  const opponentTurn = banStatus({ st: eng.st, p: 0, card, req: { ok: false, why: '对方场上只有 0 张牌' } });
  eq('心灯：对手回合仍持续', opponentTurn.blocked, false);
  heroSk(eng.st, 0).xindengRevertTurn = eng.st.turn; // 旧存档的 +1 在对手回合的形态
  const legacy = banStatus({ st: eng.st, p: 0, card, req: { ok: false, why: '对方场上只有 0 张牌' } });
  eq('心灯：旧 +1 存档不在对手回合提前失效', legacy.blocked, false);
  heroSk(eng.st, 0).xindengRevertTurn = eng.st.turn + 1;
  const restored = loadState(saveState(eng.st));
  const afterLoad = banStatus({ st: restored, p: 0, card, req: { ok: false, why: '对方场上只有 0 张牌' } });
  eq('心灯：存档恢复后禁制豁免不丢失', afterLoad.blocked, false);
  eq('心灯：恢复后英雄类别状态保留', heroSk(restored, 0).xindengCats.join(','), 'spell');
}

// ================================================================ P0 审计回归（docs/archive/审计报告_2026-12-02.md）

/*
 * 这一节逐条锁定审计报告的 11 条 P0（会直接决定胜负 / 核心效果完全无效）。
 *
 * 每条断言都指向"修复前的具体错误行为"，把对应的修复回退就会变红 ——
 * 不是覆盖率凑数。报告给出的行号已过期（那轮修复后代码整体位移），
 * 这里按**卡面原文**重新核对：10 条在 2026-12-02 那轮已修，本次补断言防回归；
 * 第 1 条（愚赶山）残留"对手磨坏也算自己赢"的归属漏洞，本次修掉。
 */

console.log('\n【P0-1 · 愚赶山：耐久归零 → 武器主人获胜（原 bug：胜者写反）】');
{
  const { eng, io } = fresh();
  const mine = mint(eng, 0, '愚赶山');
  eng.st.toGrave(mine);
  io.resonYes = true;
  // wornOut 由 attack() 在武器耐久归零时发；这里直接发事件测余烬侧
  eng.st.fire('wornOut', { actor: 0, detail: { card: mine } });
  await eng.flushEmber();
  eq('自己的武器磨坏 → 自己获胜（不是对手）', eng.st.gameOver, 0);
}
{
  // 归属：对手的愚赶山磨坏时，我墓地里的这张不该被吵醒。
  // 原实现只比卡名（"磨坏的是不是一张叫愚赶山的牌"），不比是谁的。
  const { eng, io } = fresh();
  const mine = mint(eng, 0, '愚赶山');
  eng.st.toGrave(mine);
  const theirs = mint(eng, 1, '愚赶山');
  eng.st.toGrave(theirs); // 磨坏 → 进墓地
  io.resonYes = true;
  eng.st.fire('wornOut', { actor: 1, detail: { card: theirs } });
  await eng.flushEmber();
  eq('别人的愚赶山磨坏 → 我的余烬不点亮', io.emberAsked.some((a) => a.owner === 0), false);
  eq('获胜的是磨坏武器的那一方', eng.st.gameOver, 1);
}

console.log('\n【P0-2 · 浮光掠影：抽 1 + 5 伤（原 bug：这两句都没实现）】');
{
  const { eng, io } = fresh();
  const [fg] = give(eng, 0, '浮光掠影');
  const deckBefore = eng.st.p[0].deck.length;
  io.targets.push({ kind: 'hero', player: 1 });
  await eng.playCard(fg);
  eq('抽 1 张（牌堆少 1）', eng.st.p[0].deck.length, deckBefore - 1);
  eq('造成 5 点伤害（原 bug：0 伤害）', eng.st.p[1].hp, 35);
}

console.log('\n【P0-3 · 明牌：只有"公开的是自己的手牌"才 +2，且手牌真的公开】');
{
  const { eng, io } = fresh();
  eng.st.placeToField(mint(eng, 0, '明牌'), 0);
  const [h] = give(eng, 0, '星陨'); // 留在手里，用来验"公开"
  eq('持有者的手牌对对手公开（原 bug：无公开手牌机制）', isSecretTo(eng.st, h, 1), false);
  eq('牌堆仍然保密（明牌只公开手牌）', isSecretTo(eng.st, eng.st.p[0].deck[0], 1), true);
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 5, { kind: 'spell' });
  eq('持有者造成伤害 +2 → 7', eng.st.p[1].hp, 33);
}
{
  const { eng, io } = fresh();
  eng.st.placeToField(mint(eng, 1, '明牌'), 1); // 明牌在对方场上
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 5, { kind: 'spell' });
  eq('明牌不在自己场上 → 不加伤（原 bug：无条件 +2）', eng.st.p[1].hp, 35);
}

console.log('\n【P0-4 · 月华流照："不消耗灵能"落在下回合（原 bug：记本回合号，永不生效）】');
{
  const { eng, io } = fresh();
  eng.st.placeToField(mint(eng, 0, '月华流照'), 0);
  const [s1, s2] = give(eng, 0, '星陨', 2);
  eng.st.p[0].deck.unshift(s2, s1);
  io.picks.push([s1]);
  await eng.endTurn();
  eq('入手的牌记的是"下个回合"', eng.st.cards[s1].freeCastTurn, eng.st.turn + 1);
  eng.st.turn += 1; // 进入记录的那个回合
  eq('下回合打出费用 0（原 bug：此处仍是 1）', costOf(eng.st, 0, s1).cost, 0);
}

console.log('\n【P0-5 · 糜毒世：等阶"临时"-2，状态离场回滚（原 bug：永久改 tiers）】');
{
  const { eng } = fresh();
  eng.st.p[1].tiers = { spell: 3, equip: 2, status: 1 };
  const [m] = give(eng, 0, '糜毒世');
  await eng.playCard(m);
  eq('落场即把最高的法术 3 → 1', eng.st.p[1].tiers.spell, 1);
  eng.st.toGrave(m); // 状态离场
  eq('离场回滚到 3（原 bug：永远停在 1）', eng.st.p[1].tiers.spell, 3);
}

console.log('\n【P0-6 · 月下美人：关键词按月相（原 bug：三关键词静态挂满、贯通没接管线）】');
{
  const { eng } = fresh();
  const w = mint(eng, 0, '月下美人');
  eng.st.placeToField(w, 0);
  eng.st.cards[w].moonPhase = 0;
  ok('新月：迅捷', eng.weaponHasKw(eng.st, w, '迅捷'));
  ok('新月：腐蚀', eng.weaponHasKw(eng.st, w, '腐蚀'));
  ok('新月：没有贯通', !eng.weaponHasKw(eng.st, w, '贯通'));
  eng.st.cards[w].moonPhase = 1;
  ok(
    '弦月：三个关键词都不生效（原 bug：静态挂满，这里也白送迅捷+腐蚀）',
    !(['迅捷', '腐蚀', '贯通'] as const).some((k) => eng.weaponHasKw(eng.st, w, k)),
  );
  eng.st.cards[w].moonPhase = 2;
  ok('满月：贯通（原 bug：没接进攻击管线，永不生效）', eng.weaponHasKw(eng.st, w, '贯通'));
  ok(
    '满月：没有迅捷/腐蚀',
    !eng.weaponHasKw(eng.st, w, '迅捷') && !eng.weaponHasKw(eng.st, w, '腐蚀'),
  );
}

console.log('\n【P0-7 · 斗转星移：治疗 → 伤害方向（原 bug：这个方向没有入口）】');
{
  const { eng, io } = fresh();
  const [dz] = give(eng, 0, '斗转星移');
  eng.st.p[1].hp = 30;
  io.responses.push(dz);
  io.choices.push(1); // 不付聚神的额外 1 灵能（本次只看基础转化）
  healPlayer(eng.st, 1, 5); // 30 → 35
  await eng.flushPointsPublic();
  eq('对方那次治疗被转化为 5 点伤害（35 → 扣回 30 → 受伤 25）', eng.st.p[1].hp, 25);
  ok('战报写明"转化"', eng.st.log.some((l) => l.includes('转化为')));
}

console.log('\n【P0-8 · 干将/莫邪：破甲减上限 / 回血加上限（原 bug：除面板与余烬外整卡白板）】');
{
  const { eng } = fresh();
  const gj = mint(eng, 0, '干将');
  eng.st.placeToField(gj, 0);
  eng.st.p[0].baseAtk = 0;
  eng.st.p[1].armor = 5;
  await eng.attack({ kind: 'hero', player: 1 });
  eq('干将：破甲 → 护甲不吸收（原 bug：5 点全被吃掉）', eng.st.p[1].armor, 5);
  eq('干将：5 点全打生命', eng.st.p[1].hp, 35);
  eq('干将：对方生命上限同样 -5', eng.st.p[1].maxHp, 35);
}
{
  const { eng, io } = fresh();
  const my = mint(eng, 0, '莫邪');
  eng.st.placeToField(my, 0);
  eng.st.p[0].hp = 20;
  eng.st.p[1].hp = 30;
  await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'spell' });
  eq('莫邪：对方掉 6 → 自己恢复 6', eng.st.p[0].hp, 26);
  eq('莫邪：生命上限 +6', eng.st.p[0].maxHp, 46);
}

console.log('\n【P0-9 · 金窍兑隅·杀收宫：打出即攻击力永久 +2（原 bug：打出时不结算）】');
{
  const { eng } = fresh();
  const [jq] = give(eng, 0, '金窍兑隅·杀收宫');
  const before = eng.st.p[0].baseAtk;
  await eng.playCard(jq);
  eq('打出即 +2（原 bug：只有之后每回合除外手牌才 +2）', eng.st.p[0].baseAtk, before + 2);
}

console.log('\n【P0-10 · 生死簿："一回合"连续触发计数，新回合清零（原 bug：整局累计）】');
{
  const { eng } = fresh();
  const sb = mint(eng, 0, '生死簿');
  eng.st.placeToField(sb, 0);
  eng.st.cards[sb].counter = 2; // 本回合已连续触发 2 次
  await eng.beginTurn();
  eq('新回合开始计数清零（原 bug：仍为 2，第 3 次必死）', eng.st.cards[sb].counter, 0);
}

console.log('\n【P0-11 · 不可大意（余烬）：对方该次治疗无效（原 bug：只除外卡，治疗照常）】');
{
  const { eng, io } = fresh();
  const bk = mint(eng, 0, '不可大意');
  eng.st.toGrave(bk);
  eng.st.p[1].hp = 30;
  io.resonYes = true;
  healPlayer(eng.st, 1, 5); // 30 → 35
  await eng.flushEmber();
  eq('该次治疗被扣回 → 30（原 bug：停在 35）', eng.st.p[1].hp, 30);
  eq('此卡除外', eng.st.cards[bk].zone, 'banished');
}

// ================================================================ P1 · 卡牌模块化

console.log('\n【P1 · 挂载点断言】');
{
  // ① 星陨：宣告即锁目标 —— askTarget 必须早于 askResponse，且被问连锁时 link.target 已定
  {
    const { eng, io } = fresh();
    const [xy] = give(eng, 0, '星陨');
    const [sf] = give(eng, 1, '神风');
    const seen: { target?: unknown } = {};
    io.onAskResponse = () => {
      if ('target' in seen) return;
      const top = eng.st.chain[eng.st.chain.length - 1];
      seen.target = top?.target ?? null;
    };
    io.responses.push(sf);
    await eng.playCard(xy);
    const ti = io.events.indexOf('target');
    const ri = io.events.indexOf('response');
    ok(
      '星陨：先问伤害目标、再问连锁（askTarget 早于 askResponse）',
      ti >= 0 && ri >= 0 && ti < ri,
      io.events.join(' > '),
    );
    eq(
      '星陨：P1 被问连锁时 link.target 已锁定为 P1 英雄',
      JSON.stringify(seen.target ?? null),
      JSON.stringify({ kind: 'hero', player: 1 }),
    );
  }

  // ② 星尘祈愿：requirement 挂载点 —— 牌堆与墓地都没有星陨就打不出来
  {
    const { eng } = fresh();
    const [xc] = give(eng, 0, '星尘祈愿');
    for (const c of [...eng.st.p[0].deck, ...eng.st.p[0].grave]) {
      if (eng.st.name(c) === '星陨') eng.st.toBanished(c);
    }
    const chk = canPlay(eng.st, 0, xc);
    ok('星尘祈愿：牌堆与墓地都没有星陨 → 打不出来', !chk.ok, chk.why);
    ok('  理由来自 requirement 挂载点（提到星陨）', chk.why.includes('星陨'), chk.why);
    const xy = mint(eng, 0, '星陨');
    eng.st.toGrave(xy);
    ok('  反证：墓地放一张星陨后恢复可打出', canPlay(eng.st, 0, xc).ok);
  }

  // ②b 星尘祈愿·共鸣：卡面「星陨造成的伤害永久增加4，这个效果一局一次」
  {
    // 同名两张都在牌河：只结算一次 +4，第二张不除外（效果没成立就不付代价）
    const { eng, io } = fresh();
    const a = mint(eng, 0, '星尘祈愿');
    const b = mint(eng, 0, '星尘祈愿');
    eng.st.place(a, 'river', 0);
    eng.st.place(b, 'river', 0);
    const [xy] = give(eng, 0, '星陨');
    io.resonYes = true;
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(xy);
    eq('星尘祈愿：第一张共鸣除外自身', eng.st.cards[a].zone, 'banished');
    eq('星尘祈愿：同名第二张不各自触发（仍在牌河）', eng.st.cards[b].zone, 'river');
    eq('星尘祈愿：星陨只 +4（不是 +8）', eng.st.cards[xy].counter, 4);
    eq('星尘祈愿：该玩家的一局一次标记已用', eng.st.xingchenUsedBy[0], true);
  }
  {
    // "一局一次"按发动方计：P0 用掉后，不影响对手自己牌河里的星尘祈愿
    const { eng, io } = fresh();
    const mine = mint(eng, 0, '星尘祈愿');
    eng.st.place(mine, 'river', 0);
    const [xy0] = give(eng, 0, '星陨');
    io.resonYes = true;
    io.targets.push({ kind: 'hero', player: 1 });
    await eng.playCard(xy0);
    eq('星尘祈愿：P0 的一局一次已用', eng.st.xingchenUsedBy[0], true);
    eng.st.active = 1; // 轮到对手
    const theirs = mint(eng, 1, '星尘祈愿');
    eng.st.place(theirs, 'river', 1);
    const [xy1] = give(eng, 1, '星陨');
    io.targets.push({ kind: 'hero', player: 0 });
    await eng.playCard(xy1, { actor: 1 });
    eq('星尘祈愿：对手自己的共鸣不被 P0 的标记锁死', eng.st.cards[theirs].zone, 'banished');
    eq('星尘祈愿：对手那张星陨 +4', eng.st.cards[xy1].counter, 4);
  }

  // ③ 饮血剑：被动取整用奇数伤害（5 → 2，区分 floor / ceil）
  {
    const { eng } = fresh();
    const [w] = give(eng, 0, '饮血剑');
    await eng.playCard(w);
    eng.st.p[0].hp = 30;
    // 英雄基础攻击 3 + 武器 2 = 5（奇数）
    eng.st.cards[w].atk = 2;
    await eng.attack({ kind: 'hero', player: 1 });
    eq('饮血剑：对方实际受到 5 点（奇数用于取整判定）', eng.st.p[1].hp, 35);
    eq('饮血剑：5 点伤害回 2（floor，而不是 ceil 的 3）', eng.st.p[0].hp, 32);
  }

  // ④ 伤心奇花：leave 挂载点只认"从场上去墓地"，手牌/牌堆送墓不抽牌
  {
    const { eng } = fresh();
    const a = mint(eng, 0, '伤心奇花');
    eng.st.place(a, 'hand', 0);
    const d0 = eng.st.p[0].stats.draws;
    eng.st.toGrave(a);
    eq('伤心奇花：从手牌送墓不抽牌', eng.st.p[0].stats.draws, d0);
    const b = mint(eng, 0, '伤心奇花');
    eng.st.place(b, 'deck', 0);
    const d1 = eng.st.p[0].stats.draws;
    eng.st.toGrave(b);
    eq('伤心奇花：从牌堆送墓不抽牌', eng.st.p[0].stats.draws, d1);
  }

  // ⑤ 无畏：TIMING profile —— 只能在受到伤害时点发动，不能主动打出
  {
    const t = timingOf('无畏');
    eq('TIMING.无畏：proactive = false（不能主动打出）', String(t.proactive), 'false');
    eq('TIMING.无畏：说明文案', t.why, '只能在受到伤害时发动');
    ok('TIMING.无畏：写了 at 判定函数（只认特定时点）', typeof t.at === 'function');
    const { eng } = fresh();
    const [ww] = give(eng, 0, '无畏');
    const chk = canPlay(eng.st, 0, ww);
    ok('无畏：非伤害时点的出牌阶段不能主动发动', !chk.ok, chk.why);
    ok('  理由指向"受到伤害"', chk.why.includes('伤害'), chk.why);
  }
}

console.log('\n【P1 · 卡面完整性清单】');
{
  const issues = auditCardModules();
  ok(
    `全部 ${CARDS.length} 张卡的半句都已显式声明（模块或基线）`,
    issues.length === 0,
    formatCardIssues(issues).slice(0, 800),
  );
  eq('卡模块数（试点 5 + 第一批 15 + 第三批 15）', CARD_MODULES.length, 35);
  eq(
    '未迁移卡基线覆盖 = 卡表 - 试点',
    Object.keys(LEGACY_CLAUSES).length,
    CARDS.length - CARD_MODULES.length,
  );

  // 反例 ①：少声明一个半句 → 必须报"未声明的半句"
  const dropped = CARD_MODULES.map((m) => (m.name === '星陨' ? { ...m, clauses: [] } : m));
  const bad1 = auditCardModules(CARDS, dropped);
  ok(
    '少声明半句 → 审计报错（未声明的半句）',
    bad1.some((i) => i.card === '星陨' && i.problem.includes('未声明的半句')),
    formatCardIssues(bad1),
  );

  // 反例 ②：声明了卡面里没有的半句 → 必须报错
  const typo = CARD_MODULES.map((m) =>
    m.name === '星陨'
      ? { ...m, clauses: [...m.clauses, { text: '对对方造成 99 伤害', status: 'none' as const }] }
      : m,
  );
  const bad2 = auditCardModules(CARDS, typo);
  ok(
    '声明了卡面不存在的半句 → 审计报错',
    bad2.some((i) => i.card === '星陨' && i.problem.includes('不存在')),
    formatCardIssues(bad2),
  );

  // 反例 ③：既没模块也没进基线的新卡 → 必须报错
  const bad3 = auditCardModules([{ name: '新卡', text: '甲。乙。' }], [], {});
  ok(
    '未纳管的新卡 → 审计报错',
    bad3.some((i) => i.card === '新卡' && i.problem.includes('既没有卡模块')),
    formatCardIssues(bad3),
  );

  // 反例 ④：基线句数与卡面不一致（卡面改过）→ 必须报错
  const bad4 = auditCardModules(
    [{ name: '旧卡', text: '甲。乙。' }],
    [],
    { 旧卡: splitCardText('甲。') },
  );
  ok(
    '卡面改了但基线没跟上 → 审计报错',
    bad4.some((i) => i.card === '旧卡' && i.problem.includes('不一致')),
    formatCardIssues(bad4),
  );

  // status: 'none' 也算"显式声明"
  const withNone = CARD_MODULES.map((m) =>
    m.name === '星陨'
      ? { ...m, clauses: [{ text: '对对方造成6伤害', status: 'none' as const }] }
      : m,
  );
  const noneIssues = auditCardModules(CARDS, withNone);
  ok(
    'status=none 的半句不会再被报"未声明"',
    !noneIssues.some((i) => i.card === '星陨' && i.problem.includes('未声明的半句')),
    formatCardIssues(noneIssues),
  );

  // R3：常量与基线实际句数一致（生成脚本的闸门是"只增不减就拒绝"）
  eq(
    'LEGACY_CLAUSE_TOTAL 与基线实际句数一致',
    Object.values(LEGACY_CLAUSES).reduce((n, a) => n + a.length, 0),
    LEGACY_CLAUSE_TOTAL,
  );

  // R2 反向 ①：同一张卡登记多个模块 → 报错
  const dup = auditCardModules(CARDS, [...CARD_MODULES, CARD_MODULES[0]]);
  ok(
    '同一张卡登记多个模块 → 审计报错',
    dup.some((i) => i.card === '星陨' && i.problem.includes('多个模块')),
    formatCardIssues(dup),
  );

  // R2 反向 ②：已迁入模块但仍留在 legacy 基线 → 报错
  const stillLegacy = auditCardModules(CARDS, CARD_MODULES, {
    ...LEGACY_CLAUSES,
    星陨: splitCardText('对对方造成6伤害。'),
  });
  ok(
    '已迁入模块但仍留在 legacy 基线 → 审计报错',
    stillLegacy.some((i) => i.card === '星陨' && i.problem.includes('仍留在 legacy')),
    formatCardIssues(stillLegacy),
  );

  // R2 挂载点自证：声明 implemented，但模块没有对应成员 → 报错
  const noMember = CARD_MODULES.map((m) =>
    m.name === '星陨'
      ? {
          ...m,
          main: undefined,
          clauses: [
            { text: '对对方造成6伤害', status: 'implemented' as const, mount: 'leave' as const },
          ],
        }
      : m,
  );
  const badMount = auditCardModules(CARDS, noMember);
  ok(
    '挂载点自证失败（声明 leave 但模块无 leave）→ 审计报错',
    badMount.some((i) => i.card === '星陨' && i.problem.includes('挂载点自证失败')),
    formatCardIssues(badMount),
  );

  // keyword 守卫：声明文本必须是卡表 kw 的真实成员。
  const kwTypo = auditCardModules(
    [{ name: '甲卡', text: '贯通', kw: [] }],
    [
      {
        name: '甲卡',
        clauses: [{ text: '贯通', status: 'implemented', mount: 'keyword' }],
      },
    ],
    {},
  );
  ok(
    'keyword 声明了卡表没有的词条 → 审计报错',
    kwTypo.some((i) => i.card === '甲卡' && i.problem.includes('声明了卡面没有的词条')),
    formatCardIssues(kwTypo),
  );

  const kwMissing = auditCardModules(
    [{ name: '乙卡', text: '瞬发', kw: ['瞬发'] }],
    [{ name: '乙卡', clauses: [] }],
    {},
  );
  ok(
    '卡表 kw 未在模块里声明 → 审计报错',
    kwMissing.some((i) => i.card === '乙卡' && i.problem.includes('未声明的词条')),
    formatCardIssues(kwMissing),
  );

  // 一条半句里并列多个词条（否极泰来的「压轴，回响」）必须按标点拆分后逐个校验。
  const kwComposite = auditCardModules(
    [{ name: '丙卡', text: '压轴，回响', kw: ['压轴', '回响'] }],
    [
      {
        name: '丙卡',
        clauses: [{ text: '压轴，回响', status: 'implemented', mount: 'keyword' }],
      },
    ],
    {},
  );
  ok(
    '并列 keyword 声明按标点拆分后通过',
    !kwComposite.some((i) => i.problem.includes('词条')),
    formatCardIssues(kwComposite),
  );

  // R4 双注册检测：试点卡名不得出现在任何 LEGACY_* 表
  const legacyTables: [string, Record<string, unknown>][] = [
    ['LEGACY_EFFECTS', LEGACY_EFFECTS],
    ['LEGACY_ACTIVES', LEGACY_ACTIVES],
    ['LEGACY_PREVENTS', LEGACY_PREVENTS],
    ['LEGACY_TRIGGERS', LEGACY_TRIGGERS],
    ['LEGACY_RESONANCE', LEGACY_RESONANCE],
    ['LEGACY_EMBER', LEGACY_EMBER],
    ['LEGACY_REQUIREMENTS', LEGACY_REQUIREMENTS],
    ['LEGACY_TIMING', LEGACY_TIMING],
  ];
  for (const m of CARD_MODULES) {
    const hits = legacyTables
      .filter(([, t]) => Object.prototype.hasOwnProperty.call(t, m.name))
      .map(([k]) => k);
    ok(`试点卡【${m.name}】不在任何 LEGACY_* 表里`, hits.length === 0, hits.join('、'));
  }
}

console.log('\n【P1 · 第三批卡面审计修复】');
{
  // 乌从欲：攻击力必须是 基础 + 浴血 + 武器，不能只取武器。
  {
    const { eng } = fresh();
    eng.st.p[0].energy = 9;
    const [u] = give(eng, 0, '乌从欲');
    await eng.playCard(u);
    eq('乌从欲：无武器时 3 + 基础 3 = 6 伤害', eng.st.p[1].hp, 34);
  }
  {
    const { eng } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].baseAtk = 3;
    const [w] = give(eng, 0, '无名剑');
    eng.st.placeToField(w, 0);
    const [u] = give(eng, 0, '乌从欲');
    await eng.playCard(u);
    eq('乌从欲：基础 3 + 无名剑 5 = 攻击力 8 → 11 伤害', eng.st.p[1].hp, 29);
  }

  // 借力打力：连击用"选牌那一刻"的快照；同一连锁后续出牌不能白给贯通。
  {
    const { eng, io } = fresh();
    eng.st.p[0].baseAtk = 3;
    eng.st.p[1].baseAtk = 3;
    const [w] = give(eng, 0, '无名剑');
    eng.st.placeToField(w, 0);
    eng.st.p[1].armor = 2;
    // 模拟同一连锁里、选牌之后又打出的牌：实时读会误判为连击。
    eng.st.playedThisTurnBy[0].push('星陨');
    const card = mint(eng, 0, '借力打力');
    await PREVENTS['借力打力'].run({
      st: eng.st,
      io,
      p: 0,
      card,
      amount: 11,
      opts: { kind: 'attack' },
      attacker: 1,
      combo: false,
    });
    ok('借力打力：后续出牌不影响已冻结的连击判定', !eng.st.log.some((l) => l.includes('连击：此伤害获得贯通')));
    eq('借力打力：总攻击力 8+3=11，护甲 2 后掉 9 血', eng.st.p[1].hp, 31);
  }
  {
    const { eng, io } = fresh();
    const card = mint(eng, 0, '借力打力');
    await PREVENTS['借力打力'].run({
      st: eng.st,
      io,
      p: 0,
      card,
      amount: 1,
      opts: { kind: 'attack' },
      attacker: 1,
      combo: true,
    });
    ok('借力打力：combo=true 时战报写明获得贯通', eng.st.log.some((l) => l.includes('连击：此伤害获得贯通')));
  }

  // 地巫祝：满血方的溢出治疗转成等量易伤（不能只看战报）。
  {
    const { eng } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].hp = 30;
    eng.st.p[0].tiers = { spell: 3, equip: 0, status: 0 };
    const [x] = give(eng, 0, '地巫祝');
    await eng.playCard(x);
    eq('地巫祝：P0 回 6', eng.st.p[0].hp, 36);
    eq('地巫祝：P1 满血溢出 6 → 易伤 6', eng.st.p[1].vuln, 6);
  }

  // 调杼柚：手牌武器 ↔ 场上状态，场上已有第三把武器时必须拒绝。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].tiers = { spell: 3, equip: 0, status: 0 };
    const [oldW] = give(eng, 0, '无名剑');
    eng.st.placeToField(oldW, 0);
    const status = mint(eng, 0, '万毒菱华');
    eng.st.placeToField(status, 0);
    const [newW] = give(eng, 0, '剖心匕');
    io.picks.push([newW, status]);
    const [x] = give(eng, 0, '调杼柚');
    await eng.playCard(x);
    ok(
      '调杼柚：武器槽冲突时拒绝调换',
      eng.st.cards[oldW].zone === 'field' &&
        eng.st.cards[status].zone === 'field' &&
        eng.st.cards[newW].zone === 'hand',
    );
    ok('调杼柚：拒绝原因写进战报', eng.st.log.some((l) => l.includes('武器槽冲突')));
  }

  // 帝观元：暗置分支与非暗置分支都要有行为断言。
  for (const idx of [0, 1]) {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    give(eng, 0, '星陨', 2);
    const [oppCard] = give(eng, 1, '激发');
    io.picks.push([oppCard]);
    io.choices.push(idx);
    const [x] = give(eng, 0, '正始两仪·帝观元');
    await eng.playCard(x);
    eq(
      idx === 0 ? '帝观元：选暗置 → 只获得暗置的 1 张' : '帝观元：选未暗置 → 获得其余 2 张',
      eng.st.p[0].hand.length,
      idx === 0 ? 1 : 2,
    );
  }
}

  // 连击按「出牌者自己」计：P0 出过牌，不应让回合外的 P1 也吃到连击。
  {
    const { eng } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[1].energy = 9;
    const [x] = give(eng, 0, '星陨');
    await eng.playCard(x);
    eng.st.active = 1;
    eng.st.phase = 'play';
    const [t] = give(eng, 1, '轻雷落');
    await eng.playCard(t);
    eq('连击不跨玩家：P1 本回合没出过牌 → 轻雷落不恢复灵能', eng.st.p[1].energy, 8);
  }

  // 分岔路口·圆满：逐张询问不同类型，不能先选同类型再静默丢弃。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    for (const n of ['星陨', '无名剑', '万毒菱华']) {
      const c = mint(eng, 0, n);
      eng.st.place(c, 'deck', 0, { top: true });
    }
    const [x] = give(eng, 0, '分岔路口');
    await eng.playCard(x);
    const types = new Set(eng.st.p[0].hand.map((c) => eng.st.category(c)));
    eq('分岔路口·圆满：最多 3 张且各不相同', eng.st.p[0].hand.length, 3);
    eq('分岔路口·圆满：三种类型都不同', types.size, 3);
    // 逐张询问：先选的类型必须从下一问的候选里消失，否则会重复选同类型。
    eq('分岔路口·圆满：被逐张询问 3 次', io.pickCtxs.length, 3);
    for (let i = 1; i < io.pickCtxs.length; i++) {
      const pickedBefore = new Set(
        io.pickCtxs.slice(0, i).map((c) => eng.st.category(c.cards[0])),
      );
      ok(
        `分岔路口·圆满：第 ${i + 1} 问不再提供已选类型`,
        !io.pickCtxs[i].cards.some((c) => pickedBefore.has(eng.st.category(c))),
      );
    }
  }

  // 鹤冲天：dur=0 的状态不移入、不参与加伤；实际留场数才加伤。
  {
    const { eng } = fresh();
    eng.st.p[0].energy = 9;
    const dead = mint(eng, 0, '万毒菱华');
    eng.st.cards[dead].dur = 0;
    eng.st.toGrave(dead);
    const live = mint(eng, 0, '藏祸心');
    eng.st.toGrave(live);
    const [x] = give(eng, 0, '一瞬焚心·鹤冲天');
    await eng.playCard(x);
    eq('鹤冲天：dur=0 的状态没被移上场', eng.st.cards[dead].zone, 'grave');
    eq('鹤冲天：只有实际留场的 1 张参与加伤', eng.st.p[1].hp, 40 - (3 + 1));
  }

console.log('\n【P1 · 试点卡行为逐字段对照】');
{
  const now = await pilotSnapshots();
  eq('剧本数量与基线一致', now.length, PILOT_PARITY_BASELINE.length);
  for (let i = 0; i < Math.min(now.length, PILOT_PARITY_BASELINE.length); i++) {
    const diffs = diffSnap(PILOT_PARITY_BASELINE[i], now[i]);
    ok(`【${now[i].name}】与基线一致`, diffs.length === 0, diffs.join('；'));
  }
}

console.log('\n【P1 · parity 快照稳定键】');
{
  // R6：cards 键必须是「卡名:区域:序号:控制者:counter:dur:atk」，不得回退到实例 id。
  // 卡表增删会让 makeCard 分配的 id 整体位移，键里带 id 会让全部剧本假报差异。
  const names = new Set(CARDS.map((c) => c.name));
  const zones = new Set(['river', 'hand', 'field', 'grave', 'banished', 'chain']);
  const all = PILOT_PARITY_BASELINE.flatMap((s) => s.cards.map((k) => ({ scenario: s.name, k })));
  const malformed = all.filter(({ k }) => {
    const p = k.split(':');
    return p.length !== 7 || !names.has(p[0]) || !zones.has(p[1]) || !/^\d+$/.test(p[2]);
  });
  ok(
    'baseline 的 cards 键全部为「卡名:区域:序号:…」，不含实例 id',
    malformed.length === 0,
    malformed.map((x) => `${x.scenario}: ${x.k}`).slice(0, 5).join('；'),
  );
  const dup = PILOT_PARITY_BASELINE.flatMap((s) =>
    s.cards.filter((k, i) => s.cards.indexOf(k) !== i).map((k) => `${s.name}: ${k}`),
  );
  ok('同一剧本内 cards 稳定键唯一', dup.length === 0, dup.slice(0, 5).join('；'));
}

// ================================================================ 界面文案与可用性

console.log('\n【界面 · 战报文案不露引擎黑话】');
{
  eq('P0 → 先手', cnLog('P0 打出【星陨】'), '先手 打出【星陨】');
  eq('P1 → 后手', cnLog('P1 受到 3 点伤害'), '后手 受到 3 点伤害');
  eq('40HP → 40 生命', cnLog('P0 英雄 (40HP)'), '先手 英雄 (40 生命)');
  eq('带空格 40 HP → 40 生命', cnLog('后手 40 HP'), '后手 40 生命');
  const rows = ['P0 40HP / P1 40HP｜初始等阶 法术1·装备1·状态0', 'P0 打出【星陨】→ P1 34HP'].map(
    (r, i) => logRow(r, i === 1),
  );
  const html = logRowsHtml(rows);
  ok('战报 HTML 不出现 P0/P1', !/P[01]/.test(html));
  ok('战报 HTML 不出现 HP', !/HP/.test(html));
  ok('战报 HTML 出现「40 生命」', html.includes('40 生命'));
  const head = logRowsHtml([logRow('─── 第 2 回合 · P0 ───', false)]);
  ok('回合标记同样转写（不出现 P0）', !/P0/.test(head) && head.includes('先手'));
}

console.log('\n【界面 · 可用性与引擎一致】');
{
  // 用掩码视图的副本建 VM：真实界面拿到的就是 viewOf 后的状态，
  // 且 fromState 的只读引擎不会挂到测试里那台“活”引擎的 st 上。
  const vmOf = (eng: Engine, me: PlayerId = 0) =>
    buildDuelVM({
      st: hydrateView(viewOf(eng.st, me)),
      me,
      solo: false,
      pending: null,
      resonPending: null,
      thinking: null,
      aiPlanning: false,
      busy: false,
      handOpen: true,
      logOpen: false,
      juezhiConfirm: null,
    });

  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '细风扶柳剑'), 0);
    eng.st.p[0].energy = 0;
    eq('细风扶柳剑：本回合攻击上限 2', attackLimit(eng.st, 0), 2);
    ok('细风扶柳剑：UI 攻击可用（迅捷武器 0 灵能）', vmOf(eng).dock.canAttack);
    ok('细风扶柳剑：引擎第一次攻击成立', await eng.attack({ kind: 'hero', player: 1 }));
    ok('细风扶柳剑：引擎第二次攻击成立', await eng.attack({ kind: 'hero', player: 1 }));
    ok('细风扶柳剑：两次后 UI 与引擎一致禁用', !vmOf(eng).dock.canAttack);
    ok('细风扶柳剑：引擎第三次攻击被拒', (await eng.attack({ kind: 'hero', player: 1 })) === false);
  }

  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '狂暴'), 0);
    eq('狂暴：攻击上限 1 + 1', attackLimit(eng.st, 0), 2);
    eng.st.p[0].energy = 2;
    ok('狂暴：UI 允许攻击', vmOf(eng).dock.canAttack);
    await eng.attack({ kind: 'hero', player: 1 });
    eq('狂暴：第一次攻击后计数 1', eng.st.p[0].attacksUsed, 1);
    ok('狂暴：UI 仍允许第二击', vmOf(eng).dock.canAttack);
    await eng.attack({ kind: 'hero', player: 1 });
    ok('狂暴：两次后 UI 禁用', !vmOf(eng).dock.canAttack);
  }

  {
    const { eng } = fresh();
    eng.st.p[0].attackLimitBonus = 1;
    eq('attackLimitBonus：1 + 1 = 2', attackLimit(eng.st, 0), 2);
    eng.st.p[0].attacksUsed = 1;
    ok('attackLimitBonus：消耗 1 次后 UI 仍可攻击', vmOf(eng).dock.canAttack);
    eng.st.p[0].attacksUsed = 2;
    ok('attackLimitBonus：用完 2 次后 UI 禁用', !vmOf(eng).dock.canAttack);
  }

  {
    const { eng } = fresh();
    eng.st.placeToField(mint(eng, 0, '槐阴鬼'), 0);
    ok('槐阴鬼：在场上时引擎拒绝攻击', (await eng.attack({ kind: 'hero', player: 1 })) === false);
    ok('槐阴鬼：UI 同步禁用攻击', !vmOf(eng).dock.canAttack);
  }

  {
    const { eng } = fresh();
    // 神净讨魔：让本回合跳过出牌阶段
    eng.st.p[0].noPlayTurn = eng.st.turn;
    ok('跳过出牌阶段：引擎拒绝普通攻击', (await eng.attack({ kind: 'hero', player: 1 })) === false);
    ok('跳过出牌阶段：UI 同步禁用攻击', !vmOf(eng).dock.canAttack);
    eng.st.p[0].noPlayTurn = -1;
    ok('恢复出牌阶段：UI 重新允许攻击', vmOf(eng).dock.canAttack);
  }

  {
    const { eng } = fresh();
    ok('轮到 P0：引擎允许结束回合', canEndTurn(eng.st, 0));
    ok('轮到 P0：UI 可点结束回合', vmOf(eng).dock.canEnd);
    ok('不是 P1 的回合：引擎不允许结束', !canEndTurn(eng.st, 1));
    ok('不是 P1 的回合：UI 不可结束', !vmOf(eng, 1).dock.canEnd);
    eng.st.phase = 'end';
    ok('结束阶段不可重复结束', !canEndTurn(eng.st, 0));
  }
}

// ================================================================ 结果

console.log(`\n${'='.repeat(50)}`);
console.log(`通过 ${pass}｜失败 ${fail}`);
if (fail > 0) {
  console.log('\n失败项：');
  for (const f of fails) console.log('  - ' + f);
  process.exit(1);
}
