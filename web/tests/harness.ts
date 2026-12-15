/**
 * 测试共享工具：随机 IO、状态不变量、全卡池牌堆。
 *
 * 从 fuzz.ts 抽出来 —— 全卡池压力测试（stress.ts）要复用同一套，
 * 而"复制一份"意味着两边会悄悄漂移（项目里已经为这种事付过学费：
 * 分叉的代码让"同步"靠记忆，而记忆必漏）。
 */

import { Engine } from '../src/core/rules';
import { ChoiceCtx, EngineIO, PickCtx, ResponseCtx, TargetCtx, ScryCtx, ScryAnswer } from '../src/core/io';
import { CardId, PlayerId, Target, Rng } from '../src/core/types';
import { CARDS } from '../data/cards';

export class RandomIO implements EngineIO {
  rng: Rng;
  /** 响应概率：0.35 表示 35% 的概率会尝试连锁 */
  responseRate: number;
  constructor(seed: number, responseRate: number) {
    this.rng = new Rng(seed);
    this.responseRate = responseRate;
  }
  refresh(): void {}
  // 共鸣：随机对局里默认不发动（保持旧行为，不影响肆废率）
  async askResonance(): Promise<boolean> {
    return false;
  }
  async askResponse(_p: PlayerId, c: ResponseCtx): Promise<CardId | null> {
    if (this.rng.range(100) >= this.responseRate * 100) return null;
    if (c.options.length === 0) return null;
    return c.options[this.rng.range(c.options.length)].card;
  }
  async askTarget(_p: PlayerId, c: TargetCtx): Promise<Target | null> {
    if (c.targets.length === 0) return null;
    return c.targets[this.rng.range(c.targets.length)];
  }
  async askPick(_p: PlayerId, c: PickCtx): Promise<CardId[]> {
    const n = c.min + this.rng.range(Math.max(1, c.max - c.min + 1));
    const pool = [...c.cards];
    this.rng.shuffle(pool);
    return pool.slice(0, Math.min(n, pool.length));
  }
  async askChoice(_p: PlayerId, c: ChoiceCtx): Promise<number> {
    return c.options.length ? this.rng.range(c.options.length) : 0;
  }
  async askScry(_p: PlayerId, c: ScryCtx): Promise<ScryAnswer> {
    // 随机占卜：随机挑几张放牌底，其余随机序放回
    const pool = [...c.cards];
    this.rng.shuffle(pool);
    const nBottom = this.rng.range(pool.length + 1);
    return { toBottom: pool.slice(0, nBottom), order: [...pool] };
  }
}

/** 状态不变量：任何时刻都必须成立 */
export function checkInvariants(eng: Engine, tag: string): string[] {
  const st = eng.st;
  const bad: string[] = [];

  // 1. 每张卡必须恰好出现在一个区域里（或处于 chain 中）
  const seen = new Map<CardId, number>();
  for (const p of [0, 1] as PlayerId[]) {
    for (const z of ['deck', 'river', 'hand', 'field', 'grave', 'banished'] as const) {
      for (const c of st.zoneArr(p, z)) {
        seen.set(c, (seen.get(c) ?? 0) + 1);
        if (st.cards[c].zone !== z) {
          bad.push(`${tag}: 卡 ${c} 在 ${z} 数组里，但 zone=${st.cards[c].zone}`);
        }
      }
    }
  }
  for (const [c, n] of seen) {
    if (n > 1) bad.push(`${tag}: 卡 ${c} 同时出现在 ${n} 个区域`);
  }
  for (const inst of st.cards) {
    if (inst.zone !== 'chain' && !seen.has(inst.id)) {
      bad.push(`${tag}: 卡 ${inst.id}（${st.name(inst.id)}）zone=${inst.zone} 但不在任何区域数组里`);
    }
  }

  // 2. 数值边界
  for (const p of [0, 1] as PlayerId[]) {
    const ps = st.p[p];
    if (ps.hp > ps.maxHp) bad.push(`${tag}: P${p} 生命 ${ps.hp} > 上限 ${ps.maxHp}`);
    /*
     * 生命掉到 0 以下就必须已经判负（`gameOver` 记的是**胜者**）。
     * 这条是【余烬·无畏】"付不起 4 生命却照样支付"的原 bug 的守门人：
     * 伤害/支付把 hp 打到 -1 却没有 `gameOver`，对局会带着负数生命继续跑。
     */
    if (ps.hp < 0 && st.gameOver == null) {
      bad.push(`${tag}: P${p} 生命 ${ps.hp} < 0 却未判负`);
    }
    // ⚠ 灵能**允许**超过上限（设计师 2026-10-20：「获得」不截断，4/2 合法），
    // 只查负数与整数性。生命不行——超上限的生命没有意义。
    if (ps.energy < 0) bad.push(`${tag}: P${p} 灵能为负 ${ps.energy}`);
    if (!Number.isInteger(ps.energy)) bad.push(`${tag}: P${p} 灵能不是整数 ${ps.energy}`);
    if (ps.armor < 0) bad.push(`${tag}: P${p} 护甲为负 ${ps.armor}`);
    for (const k of ['spell', 'equip', 'status'] as const) {
      if (ps.tiers[k] < 0 || ps.tiers[k] > 3) bad.push(`${tag}: P${p} ${k} 等阶越界 ${ps.tiers[k]}`);
    }
    // 3. 场上槽位
    const weapons = ps.field.filter((c) => st.sub(c) === '武器');
    if (weapons.length > ps.weaponSlots) bad.push(`${tag}: P${p} 武器 ${weapons.length} 把 > 槽位 ${ps.weaponSlots}`);
    const treasures = ps.field.filter((c) => st.sub(c) === '宝具');
    /*
     * 【督山点灵令】"宝具上限 +1"：只要它在场上，槽位数就比 `treasureSlots` 多 1。
     * 自检必须按**实际生效的**槽位判，否则合法状态会被报成越界。
     * 它离场时 `state.onLeave` 会把多出来的宝具破坏掉，回落仍然成立。
     */
    const slotBonus =
      (st.fieldHas(p, '督山点灵令') ? 1 : 0) - (st.fieldHas(p, '愚赶山') ? 1 : 0);
    if (treasures.length > ps.treasureSlots + slotBonus) {
      bad.push(`${tag}: P${p} 宝具 ${treasures.length} 个 > 槽位 ${ps.treasureSlots + slotBonus}`);
    }
  }

  // 4. 牌河上限
  for (const p of [0, 1] as PlayerId[]) {
    if (st.p[p].river.length > 5) bad.push(`${tag}: P${p} 牌河 ${st.p[p].river.length} > 5`);
  }

  return bad;
}

/**
 * 把**全部 264 张卡**塞进双方牌堆（每方各一张，可加 copies）。
 *
 * 故意突破默认牌池的 30 张规模 —— 压力测试要的就是
 * "任何卡在任何组合下出现都不能崩"。原牌堆的卡先各自归位，
 * 不销毁，避免不变量检查报"卡不在任何区域"。
 *
 * 幂等：牌堆里已经每种卡都有就跳过（默认牌堆切成全卡池后，
 * 无脑再塞一份会变成 528 张/方，那不再是"每张各一张"的压力配置）。
 */
export function loadAllCards(eng: Engine, copies = 1): void {
  const st = eng.st;
  for (const p of [0, 1] as PlayerId[]) {
    const have = new Set(st.p[p].deck.map((c) => st.name(c)));
    const missing = CARDS.filter((d) => !have.has(d.name));
    if (missing.length === 0) continue; // 已经是全卡池
    for (const c of [
      ...st.p[p].hand,
      ...st.p[p].field,
      ...st.p[p].river,
      ...st.p[p].grave,
      ...st.p[p].banished,
    ]) {
      st.place(c, 'deck', p);
    }
    for (const def of missing) {
      for (let i = 0; i < copies; i++) {
        st.place(st.makeCard(def.name, p), 'deck', p);
      }
    }
    st.rng.shuffle(st.p[p].deck);
  }
}

/** 全部卡名（去重，按卡表顺序） */
export const ALL_CARD_NAMES: string[] = CARDS.map((c) => c.name);
