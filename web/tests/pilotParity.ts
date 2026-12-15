/**
 * 试点卡新旧实现的行为对照（P1 第一阶段）。
 *
 * 做法：同一套剧本跑两次、把可观察结果（生命/灵能/区域/计数/战报/询问轨迹）
 * 固化成基线，之后逐字段比对。基线住在 `tests/pilotParity.baseline.ts`，
 * 由 `tools/gen_pilot_parity.mjs` 生成。
 *
 * ⚠ 基线的录制时机：**迁移前录一次**（证明迁移没改行为）；此后每轮**语义
 * 修复**在修复后重录，基线漂移必须在提交说明里逐条对应到卡面原文。
 * 未解释的重录等于把回归固化成"正确"。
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

/**
 * 把运势骰子钉死，让「成功支」剧本可复现。
 *
 * 只改当前测试引擎实例的 `d6`，不碰洗牌用的 `range`，
 * 因此不会影响牌堆顺序；卡效里的运势判定会稳定命中同一支。
 */
function rigDice(eng: Engine, value: number): void {
  eng.st.rng.d6 = () => value;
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

  // ---------------------------------------------------------------- 第一批（只挂 main）
  // 以下 15 张在迁移前只有 EFFECTS 一个入口，剧本都只做"最小可观察动作"。
  // ---------------------------------------------------------------- 鲜血革命
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '鲜血革命');
    await eng.playCard(x);
    out.push(snap('鲜血革命·主效果（自伤 5 + 对敌 10）', eng, io));
  }

  // ---------------------------------------------------------------- 穷兵黩武
  // 双方依次弃牌，need 每轮 +1；手牌耗尽后各受 12 伤害。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    give(eng, 0, '星陨', 2);
    give(eng, 0, '激发');
    give(eng, 1, '星陨', 2);
    give(eng, 1, '激发');
    const [x] = give(eng, 0, '穷兵黩武');
    await eng.playCard(x);
    out.push(snap('穷兵黩武·主效果（弃牌递增 + 12 伤害）', eng, io));
  }

  // ---------------------------------------------------------------- 精挑细选
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    give(eng, 0, '星陨');
    give(eng, 0, '激发');
    give(eng, 0, '冰蟾毒息');
    const [x] = give(eng, 0, '精挑细选');
    await eng.playCard(x);
    out.push(snap('精挑细选·主效果（洗回 2 抽 3）', eng, io));
  }

  // ---------------------------------------------------------------- 流云索阴
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '流云索阴');
    await eng.playCard(x);
    out.push(snap('流云索阴·主效果（双方送墓 4）', eng, io));
  }

  // ---------------------------------------------------------------- 福运昌隆
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '福运昌隆');
    await eng.playCard(x);
    out.push(snap('福运昌隆·主效果（抽 2 + 运势阈值）', eng, io));
  }

  // ---------------------------------------------------------------- 福祸相依
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    give(eng, 0, '无名剑');
    const [x] = give(eng, 0, '福祸相依');
    await eng.playCard(x);
    out.push(snap('福祸相依·主效果（弃 1 + 运势 4）', eng, io));
  }

  // ---------------------------------------------------------------- 兼相爱
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '兼相爱');
    await eng.playCard(x);
    out.push(snap('兼相爱·主效果（双方抽 1 回 4 + 运势 5）', eng, io));
  }

  // ---------------------------------------------------------------- 提萃
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '提萃');
    await eng.playCard(x);
    out.push(snap('提萃·主效果（三选一入手上墓）', eng, io));
  }

  // ---------------------------------------------------------------- 盛放
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '盛放');
    await eng.playCard(x);
    out.push(snap('盛放·主效果（抽 3 + 手牌数护甲）', eng, io));
  }

  // ---------------------------------------------------------------- 万里挑一·天灵根
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '万里挑一·天灵根');
    await eng.playCard(x);
    out.push(snap('万里挑一·天灵根·主效果（上限 +1 获得 3）', eng, io));
  }

  // ---------------------------------------------------------------- 冰蟾毒息
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '冰蟾毒息');
    await eng.playCard(x);
    out.push(snap('冰蟾毒息·主效果（对手灵能上限 -1）', eng, io));
  }

  // ---------------------------------------------------------------- 锤炼
  // 先装备白板武器，再锤炼：攻击 +2 并抽 1。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [w] = give(eng, 0, '无名剑');
    await eng.playCard(w);
    const [x] = give(eng, 0, '锤炼');
    await eng.playCard(x);
    out.push(snap('锤炼·主效果（武器 +2 并抽 1）', eng, io));
  }

  // ---------------------------------------------------------------- 开悟禅杖
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '开悟禅杖');
    await eng.playCard(x);
    out.push(snap('开悟禅杖·主效果（装备时抽 2）', eng, io));
  }

  // ---------------------------------------------------------------- 转珠舸
  // 先放两张状态牌到双方场上，再交换位置。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const a = mint(eng, 0, '安如山');
    eng.st.placeToField(a, 0);
    const b = mint(eng, 1, '冰蟾毒息');
    eng.st.placeToField(b, 1);
    const [x] = give(eng, 0, '转珠舸');
    await eng.playCard(x);
    out.push(snap('转珠舸·主效果（交换两张状态牌）', eng, io));
  }

  // ---------------------------------------------------------------- 否极泰来
  // 压轴/回响。运势 6 成功则治疗 15 + 抽 2；失败则自伤 5 + 回 1 灵能。
  // 剧本固定同一随机种子，录基线时是哪一支就固定是哪一支。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [f] = give(eng, 0, '否极泰来');
    await eng.playCard(f);
    out.push(snap('否极泰来·主效果（运势判定 + 回响回手）', eng, io));
  }

  // ---------------------------------------------------------------- 运势成功支
  // 四张运势卡各补一条「骰面固定 6」的剧本：否则基线永远只录到失败支，
  // 成功支的实现被改坏也不会有人发现。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].hp = 30;
    rigDice(eng, 6);
    const [x] = give(eng, 0, '福运昌隆');
    await eng.playCard(x);
    out.push(snap('福运昌隆·成功支（运势 6：回 6 + 引渡）', eng, io));
  }
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    rigDice(eng, 6);
    give(eng, 0, '无名剑');
    const [x] = give(eng, 0, '福祸相依');
    await eng.playCard(x);
    out.push(snap('福祸相依·成功支（运势 6：抽 2）', eng, io));
  }
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].hp = 30;
    eng.st.p[1].hp = 30;
    rigDice(eng, 6);
    const [x] = give(eng, 0, '兼相爱');
    await eng.playCard(x);
    out.push(snap('兼相爱·成功支（运势 6：额外抽 1 + 灵能）', eng, io));
  }
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].hp = 25;
    rigDice(eng, 6);
    const [x] = give(eng, 0, '否极泰来');
    await eng.playCard(x);
    out.push(snap('否极泰来·成功支（运势 6：回 15 + 抽 2）', eng, io));
  }

  // ---------------------------------------------------------------- P1 第三批（只挂 main）
  // ---------------------------------------------------------------- 同心
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].tiers = { spell: 3, equip: 0, status: 0 };
    eng.st.p[1].tiers = { spell: 3, equip: 0, status: 0 };
    const [x] = give(eng, 0, '同心');
    await eng.playCard(x);
    out.push(snap('同心·主效果（双方各升一阶）', eng, io));
  }

  // ---------------------------------------------------------------- 分岔路口
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].tiers = { spell: 3, equip: 0, status: 0 };
    const [x] = give(eng, 0, '分岔路口');
    await eng.playCard(x);
    out.push(snap('分岔路口·主效果（占卜 3 选 1）', eng, io));
  }

  // ---------------------------------------------------------------- 地巫祝
  // 对方满血：溢出的 6 点治疗转成等量易伤。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].hp = 30;
    eng.st.p[0].tiers = { spell: 3, equip: 0, status: 0 };
    const [x] = give(eng, 0, '地巫祝');
    await eng.playCard(x);
    out.push(snap('地巫祝·主效果（回 6，溢出转易伤）', eng, io));
  }

  // ---------------------------------------------------------------- 正始两仪·帝观元
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    give(eng, 0, '星陨', 2);
    const [oppCard] = give(eng, 1, '激发');
    io.picks.push([oppCard]);
    const [x] = give(eng, 0, '正始两仪·帝观元');
    await eng.playCard(x);
    out.push(snap('帝观元·主效果（交手牌后选暗置部分）', eng, io));
  }

  // ---------------------------------------------------------------- 无名剑
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '无名剑');
    await eng.playCard(x);
    out.push(snap('无名剑·主效果（白板武器上场）', eng, io));
  }

  // ---------------------------------------------------------------- 调杼柚
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].tiers = { spell: 3, equip: 0, status: 0 };
    give(eng, 0, '星陨');
    give(eng, 0, '激发');
    const [x] = give(eng, 0, '调杼柚');
    await eng.playCard(x);
    out.push(snap('调杼柚·主效果（两张手牌调换）', eng, io));
  }

  // ---------------------------------------------------------------- 碎刃通神
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '碎刃通神');
    await eng.playCard(x);
    out.push(snap('碎刃通神·主效果（献祭槽换攻击 +4）', eng, io));
  }

  // ---------------------------------------------------------------- 浮光掠影
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '浮光掠影');
    await eng.playCard(x);
    out.push(snap('浮光掠影·主效果（抽 1 + 5 伤）', eng, io));
  }

  // ---------------------------------------------------------------- 轻雷落
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '轻雷落');
    await eng.playCard(x);
    out.push(snap('轻雷落·主效果（8 伤）', eng, io));
  }

  // ---------------------------------------------------------------- 剔骨
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '剔骨');
    await eng.playCard(x);
    out.push(snap('剔骨·主效果（5 伤）', eng, io));
  }

  // ---------------------------------------------------------------- 乌从欲
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '乌从欲');
    await eng.playCard(x);
    out.push(snap('乌从欲·主效果（3+攻击力 伤害）', eng, io));
  }

  // ---------------------------------------------------------------- 以守为攻
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '以守为攻');
    await eng.playCard(x);
    out.push(snap('以守为攻·主效果（6 护甲 + 等量伤害）', eng, io));
  }

  // ---------------------------------------------------------------- 馈赠
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const [x] = give(eng, 0, '馈赠');
    await eng.playCard(x);
    out.push(snap('馈赠·主效果（对方抽 1 + 8 伤）', eng, io));
  }

  // ---------------------------------------------------------------- 一瞬焚心·鹤冲天
  // 墓地放一张带「易伤」的非法术牌，覆盖"移到场上 + 数量加伤"。
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    const v = mint(eng, 0, '南疆毒囊');
    eng.st.toGrave(v);
    const [x] = give(eng, 0, '一瞬焚心·鹤冲天');
    await eng.playCard(x);
    out.push(snap('鹤冲天·主效果（易伤牌回场 + 加伤）', eng, io));
  }

  // ---------------------------------------------------------------- 枯荣乙木神光
  {
    const { eng, io } = fresh();
    eng.st.p[0].energy = 9;
    eng.st.p[0].tiers = { spell: 3, equip: 0, status: 0 };
    const [x] = give(eng, 0, '枯荣乙木神光');
    await eng.playCard(x);
    out.push(snap('枯荣乙木神光·主效果（10 伤 + 延迟回血）', eng, io));
  }

  return out;
}
