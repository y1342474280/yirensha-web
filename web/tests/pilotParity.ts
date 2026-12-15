/**
 * 试点卡新旧实现的行为对照（P1 第一阶段）。
 *
 * 做法：同一套剧本在**迁移前**跑一次，把可观察结果（生命/灵能/区域/计数/战报/
 * 询问轨迹）固化成基线；迁移后再跑，逐字段比对。基线住在
 * `tests/pilotParity.baseline.ts`，由 `tools/gen_pilot_parity.mjs` 生成。
 *
 * 为什么记录"整段战报"而不只记结论：
 * 卡牌语义的迁移最容易出的错不是数值，而是"少打一行日志""提示文案换了"——
 * 那些对玩家就是行为变化。战报是玩家真正看到的东西。
 */

import { dealDamage } from '../src/core/combat';
import type {
  ChoiceCtx,
  EngineIO,
  PickCtx,
  ResonCtx,
  ResponseCtx,
  ScryAnswer,
  ScryCtx,
  TargetCtx,
} from '../src/core/io';
import { Engine } from '../src/core/rules';
import { CardId, PlayerId, Target } from '../src/core/types';

export interface ScenarioSnap {
  name: string;
  /** 双方生命 / 灵能 / 手牌数 */
  hp: [number, number];
  energy: [number, number];
  hand: [number, number];
  deck: [number, number];
  /**
   * 不在牌堆里的卡（卡名:区域:序号:控制者:counter:dur:atk），按字符串排序。
   *
   * 序号在同一「卡名 + 区域」内编号 —— 刻意**不用实例 id**：
   * 卡表增删会让 `st.makeCard` 分配的 id 整体位移，旧口径会把 10 条
   * 对照全部报成差异（其实是同一行为）。改成稳定键后，加卡不会影响
   * 已有剧本的对照；同名的多张牌靠序号区分。
   */
  cards: string[];
  /** 伤害目标询问轨迹（标题 + 预估伤害） */
  targetAsked: { title: string; damage?: number }[];
  /** 选牌询问标题 */
  pickAsked: string[];
  log: string[];
}

class SnapIO implements EngineIO {
  resonYes = false;
  responses: CardId[] = [];
  picks: CardId[][] = [];
  targets: Target[] = [];
  targetAsked: { title: string; damage?: number }[] = [];
  pickAsked: string[] = [];

  refresh(): void {}

  async askResonance(_p: PlayerId, _c: ResonCtx): Promise<boolean> {
    return this.resonYes;
  }

  async askResponse(_p: PlayerId, _c: ResponseCtx): Promise<CardId | null> {
    return this.responses.shift() ?? null;
  }

  async askTarget(_p: PlayerId, c: TargetCtx): Promise<Target | null> {
    this.targetAsked.push({ title: c.title, damage: c.damage });
    if (this.targets.length) return this.targets.shift() ?? null;
    return c.targets[0] ?? null;
  }

  async askPick(_p: PlayerId, c: PickCtx): Promise<CardId[]> {
    this.pickAsked.push(c.title);
    return this.picks.shift() ?? c.cards.slice(0, c.min);
  }

  async askChoice(_p: PlayerId, _c: ChoiceCtx): Promise<number> {
    return 0;
  }

  async askScry(_p: PlayerId, c: ScryCtx): Promise<ScryAnswer> {
    return { toBottom: [], order: [...c.cards] };
  }
}

/** 与 tests/run.ts 的 fresh() 同构：P0 回合、出牌阶段、等阶拉满。 */
function fresh(): { eng: Engine; io: SnapIO } {
  const io = new SnapIO();
  const eng = new Engine(12345, io);
  const st = eng.st;
  st.turn = 3;
  st.active = 0;
  st.phase = 'play';
  st.p[0].energy = 2;
  st.p[1].energy = 2;
  st.p[0].tiers = { spell: 3, equip: 3, status: 3 };
  st.p[1].tiers = { spell: 3, equip: 3, status: 3 };
  for (const p of [0, 1] as PlayerId[]) {
    for (const c of [...st.p[p].hand]) st.place(c, 'deck', p);
    st.rng.shuffle(st.p[p].deck);
  }
  return { eng, io };
}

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

function mint(eng: Engine, p: PlayerId, name: string): CardId {
  return eng.st.makeCard(name, p);
}

function snap(name: string, eng: Engine, io: SnapIO): ScenarioSnap {
  const st = eng.st;
  /*
   * 稳定键：卡名:区域:序号。
   *
   * 序号在「卡名 + 区域」分组内按 controller/counter/dur/atk 排序后编号，
   * 最后一行里的 id 只是完全同值时的兜底 —— 此时输出字符串本来就相同，
   * 所以快照不依赖实例 id，卡表增删不会让整批对照位移。
   */
  const rows = st.cards
    .filter((c) => c.zone !== 'deck')
    .map((c) => ({
      id: c.id,
      name: st.name(c.id),
      zone: c.zone,
      controller: c.controller,
      counter: c.counter,
      dur: c.dur,
      atk: c.atk,
    }))
    .sort(
      (a, b) =>
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
        (a.zone < b.zone ? -1 : a.zone > b.zone ? 1 : 0) ||
        a.controller - b.controller ||
        a.counter - b.counter ||
        a.dur - b.dur ||
        a.atk - b.atk ||
        a.id - b.id,
    );
  const seq = new Map<string, number>();
  const cards = rows
    .map((r) => {
      const group = `${r.name}:${r.zone}`;
      const n = (seq.get(group) ?? 0) + 1;
      seq.set(group, n);
      return `${group}:${n}:${r.controller}:${r.counter}:${r.dur}:${r.atk}`;
    })
    .sort();
  return {
    name,
    hp: [st.p[0].hp, st.p[1].hp],
    energy: [st.p[0].energy, st.p[1].energy],
    hand: [st.p[0].hand.length, st.p[1].hand.length],
    deck: [st.p[0].deck.length, st.p[1].deck.length],
    cards,
    targetAsked: io.targetAsked,
    pickAsked: io.pickAsked,
    log: [...st.log],
  };
}

/**
 * 逐字段对比两个快照，返回人类可读的差异（空数组 = 完全一致）。
 * 只报前几处，避免一次迁移把几百行战报全打出来。
 */
export function diffSnap(a: ScenarioSnap, b: ScenarioSnap): string[] {
  const out: string[] = [];
  const scalar = (k: string, x: unknown, y: unknown) => {
    if (JSON.stringify(x) !== JSON.stringify(y)) {
      out.push(`${k}: 基线 ${JSON.stringify(x)} / 现在 ${JSON.stringify(y)}`);
    }
  };
  scalar('剧本', a.name, b.name);
  scalar('hp', a.hp, b.hp);
  scalar('energy', a.energy, b.energy);
  scalar('hand', a.hand, b.hand);
  scalar('deck', a.deck, b.deck);
  scalar('targetAsked', a.targetAsked, b.targetAsked);
  scalar('pickAsked', a.pickAsked, b.pickAsked);
  const firstListDiff = (k: string, x: string[], y: string[]) => {
    if (x.length !== y.length) {
      out.push(`${k}: 条数 基线 ${x.length} / 现在 ${y.length}`);
    }
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      if (x[i] !== y[i]) {
        out.push(`${k}[${i}]: 基线 ${x[i]} / 现在 ${y[i]}`);
        break;
      }
    }
  };
  firstListDiff('cards', a.cards, b.cards);
  firstListDiff('log', a.log, b.log);
  return out.slice(0, 3);
}

/**
 * 五张试点卡的剧本。每个剧本都只做"最小可观察动作"，
 * 不依赖随机抽查 —— 同种子必然复现。
 */
export async function pilotSnapshots(): Promise<ScenarioSnap[]> {
  const out: ScenarioSnap[] = [];

  // ---------------------------------------------------------------- 星陨
  // 主效果 + rules.ts 的"预估伤害"特判（counter 加成要进预估）。
  {
    const { eng, io } = fresh();
    const [xy] = give(eng, 0, '星陨');
    eng.st.cards[xy].counter = 4; // 共鸣·星尘祈愿 的永久 +4
    await eng.playCard(xy);
    out.push(snap('星陨·主效果（counter +4 预估 10）', eng, io));
  }

  // ---------------------------------------------------------------- 星尘祈愿
  // 主效果：把星陨从牌堆/墓地拿回手牌。
  {
    const { eng, io } = fresh();
    const [xc] = give(eng, 0, '星尘祈愿');
    await eng.playCard(xc);
    out.push(snap('星尘祈愿·主效果（牌堆取星陨）', eng, io));
  }

  // 共鸣：星陨发动时除外自身，给那张星陨 +4。
  {
    const { eng, io } = fresh();
    const xc = mint(eng, 0, '星尘祈愿');
    eng.st.place(xc, 'river', 0);
    const [xy] = give(eng, 0, '星陨');
    io.resonYes = true;
    await eng.playCard(xy);
    out.push(snap('星尘祈愿·共鸣（+4 且一局一次）', eng, io));
  }

  // 余烬：除外自身，星陨洗回牌组，抽 1。
  {
    const { eng, io } = fresh();
    const xc = mint(eng, 0, '星尘祈愿');
    eng.st.toGrave(xc);
    const xy = mint(eng, 0, '星陨');
    eng.st.toGrave(xy);
    await eng.activateEmber(xc);
    out.push(snap('星尘祈愿·余烬（星陨洗回牌组）', eng, io));
  }

  // ---------------------------------------------------------------- 饮血剑
  // 被动：攻击伤害的 50% 向下取整回血（迁移前住在 rules.resolveAttack）。
  {
    const { eng, io } = fresh();
    const [w] = give(eng, 0, '饮血剑');
    await eng.playCard(w);
    eng.st.p[0].hp = 30;
    await eng.attack({ kind: 'hero', player: 1 });
    out.push(snap('饮血剑·被动（3 伤害回 1）', eng, io));
  }

  // 余烬：支付 8 生命从墓地装备。
  {
    const { eng, io } = fresh();
    const w = mint(eng, 0, '饮血剑');
    eng.st.toGrave(w);
    await eng.activateEmber(w);
    out.push(snap('饮血剑·余烬（支付 8 生命装备）', eng, io));
  }

  // ---------------------------------------------------------------- 伤心奇花
  // 离场：从场上被破坏送墓 → 抽 2（迁移前住在 state.onLeave）。
  {
    const { eng, io } = fresh();
    const sx = mint(eng, 0, '伤心奇花');
    eng.st.placeToField(sx, 0);
    eng.st.toGrave(sx, false, false, 'destroy');
    out.push(snap('伤心奇花·离场（破坏送墓抽 2）', eng, io));
  }

  // 触发：自己牌被无效的场合 → 破坏对方随机一张手牌。
  {
    const { eng, io } = fresh();
    const sx = mint(eng, 0, '伤心奇花');
    eng.st.placeToField(sx, 0);
    give(eng, 1, '星陨');
    await eng.useTrigger(sx, 'negated', { actor: 0, detail: { name: '星陨' } });
    out.push(snap('伤心奇花·触发（破坏对方随机手牌）', eng, io));
  }

  // ---------------------------------------------------------------- 无畏
  // 免疫窗口：支付 4 生命免疫该次伤害。
  {
    const { eng, io } = fresh();
    const [ww] = give(eng, 1, '无畏');
    const [xy] = give(eng, 0, '星陨');
    io.picks.push([ww]);
    await eng.playCard(xy);
    out.push(snap('无畏·免疫窗口（支付 4 免疫 6）', eng, io));
  }

  // 余烬：受到伤害时除外自身、支付 4 生命，免疫该伤害。
  {
    const { eng, io } = fresh();
    const ww = mint(eng, 1, '无畏');
    eng.st.toGrave(ww);
    eng.st.p[1].hp = 30;
    io.resonYes = true;
    await dealDamage(eng.st, io, 0, { kind: 'hero', player: 1 }, 6, { kind: 'attack' });
    await eng.flushEmber();
    out.push(snap('无畏·余烬（事后补回 6 点）', eng, io));
  }

  return out;
}
