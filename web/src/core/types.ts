/**
 * 异人杀 · 基础类型
 * 纯类型与纯函数，不依赖 DOM，可在 Node 里直接跑测试。
 */

export type PlayerId = 0 | 1;
export type CardId = number;

export type Category = 'spell' | 'equip' | 'status';
export type Sub = '吟唱' | '速攻' | '反制' | '武器' | '宝具' | '增益' | '减益' | '中性';
export type Phase = 'turnStart' | 'draw' | 'play' | 'discard' | 'end';

/** chain 是"结算中"的临时区域：牌已离开手牌，但效果还没结算完 */
export type Zone = 'deck' | 'river' | 'hand' | 'field' | 'grave' | 'banished' | 'chain';

export type DmgKind = 'attack' | 'spell' | 'status';

export type Target =
  | { kind: 'hero'; player: PlayerId }
  | { kind: 'equip'; card: CardId };

export const P0: PlayerId = 0;
export const P1: PlayerId = 1;
export const other = (p: PlayerId): PlayerId => (p === 0 ? 1 : 0);

/**
 * 一次法术发动的记录。
 *
 * 只记"是谁、第几回合、哪张卡"三件事实 —— 判断"对手上回合最后一张法术"
 * 需要这三样同时在场：光有卡名回答不了"是不是对手的"，光有玩家回答不了"是哪一回合"。
 */
export interface SpellRecord {
  name: string;
  turn: number;
}

// ------------------------------------------------------------------ 等阶

export interface Tiers {
  spell: number;
  equip: number;
  status: number;
}

export const newTiers = (): Tiers => ({ spell: 0, equip: 0, status: 0 });

export const tierMin = (t: Tiers) => Math.min(t.spell, t.equip, t.status);
export const tierMaxed = (t: Tiers) => t.spell >= 3 && t.equip >= 3 && t.status >= 3;
export const tierLabel = (t: Tiers) => `${t.spell}/${t.equip}/${t.status}`;

/**
 * 5.2.3【最低优先】：升阶只能选当前最低的类别。返回 null 表示非法。
 * 注意：这是"升阶"动作；卡面直接改写数值走 modifyTier，不受此约束（5.2.10）。
 */
export function upgradeTier(t: Tiers, pick: Category): Tiers | null {
  const cur = t[pick];
  if (cur !== tierMin(t) || cur >= 3) return null;
  return { ...t, [pick]: cur + 1 };
}

/** 5.2.10 直接改写（糜毒世 / 锁清秋 / 仙人抚顶），不受最低优先约束，下限 1 */
export function modifyTier(t: Tiers, pick: Category, delta: number): Tiers {
  return { ...t, [pick]: Math.max(1, Math.min(3, t[pick] + delta)) };
}

/** 5.2.6 只能打出「卡牌等阶 ≤ 自身该类别等阶」的卡 */
export const canPlayTier = (cardTier: number, t: Tiers, c: Category) => cardTier <= t[c];

// ------------------------------------------------------------------ 连锁

/**
 * 连锁速度（2026-10-20 用户裁定的速度表）：
 *  - **0** = 主动动作：手牌打出吟唱/装备/状态、装备主动技、攻击宣言、
 *    状态卡场上结算、攻击钩子（自动）—— 只能在自己主要阶段发起，
 *    **不能作为响应插入任何连锁**；但打出后自己成为连锁项，可以被 ≥1 响应
 *  - **1** = 诱发类：装备触发式响应（事件叫醒+询问）、余烬、共鸣
 *  - **2** = 速攻法术
 *  - **3** = 反制法术
 */
export type Speed = 0 | 1 | 2 | 3;

/**
 * 7.2 连锁规则：后手速度 ≥ 先手速度才能插入（后发先至）。
 * 速度 0 永远不能作为响应插入（`incoming > 0`）—— 但速度 0 的连锁项
 * 可以被任何 ≥1 的效果响应（`target = 0` 时 1/2/3 都 ≥ 它）。
 */
export const canChain = (incoming: Speed, target: Speed) => incoming > 0 && incoming >= target;

export interface ChainLink {
  /** 单调递增，反制的目标用 id 而不是下标——避免 LIFO 弹出后下标错位 */
  id: number;
  caster: PlayerId;
  /** null 表示英雄技能/纯触发 */
  card: CardId | null;
  name: string;
  speed: Speed;
  /** 要无效掉的连锁项 id */
  negateTarget: number | null;
  /** 宣告时的效果类别：供【无效无效】判断“无效牌/破坏牌”，不从结算结果反推。 */
  effectKinds?: ('negate' | 'destroy')[];
  /** R-01=B：伤害与攻击都要选目标 */
  target: Target | null;
  negated: boolean;
  /** 效果自定义载荷（例如"当作哪张卡使用"） */
  payload: Record<string, unknown>;
}

// ------------------------------------------------------------------ 随机

/** xorshift64*：确定性，同一个种子必然复现同一局 */
export class Rng {
  private s: bigint;
  constructor(seed: number | bigint) {
    let v = typeof seed === 'bigint' ? seed : BigInt(Math.floor(seed));
    if (v === 0n) v = 1n;
    this.s = BigInt.asUintN(64, v);
  }
  next(): number {
    let x = this.s;
    x ^= x >> 12n;
    x ^= (x << 25n) & 0xffffffffffffffffn;
    x ^= x >> 27n;
    this.s = BigInt.asUintN(64, x);
    const r = (x * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn;
    return Number(BigInt.asUintN(53, r));
  }
  /** [0, n) */
  range(n: number): number {
    return n <= 0 ? 0 : this.next() % n;
  }
  d6(): number {
    return this.range(6) + 1;
  }
  shuffle<T>(arr: T[]): void {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.range(i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  }

  /**
   * 内部状态导出/恢复（联机存档用）：64 位状态以 hex 字符串保存。
   * 客户端**永远拿不到这个值** —— RNG 状态只存在服务器与存档里，
   * 否则知道牌堆内容的一方可以推算后续洗牌结果。
   */
  getState(): string {
    return this.s.toString(16);
  }
  setState(s: string): void {
    const v = BigInt('0x' + (s || '1'));
    this.s = BigInt.asUintN(64, v === 0n ? 1n : v);
  }
}

// ------------------------------------------------------------------ 杂项

/** R-30：涉及小数默认向下取整，除非注明向上取整 */
export const floorInt = (x: number) => Math.floor(x);
/** 明确标注"向上取整"的效果用这个 */
export const ceilInt = (x: number) => Math.ceil(x);

export const PHASE_LABEL: Record<Phase, string> = {
  turnStart: '回合开始',
  draw: '抽牌',
  play: '出牌',
  discard: '弃牌',
  end: '结束',
};

export const ZONE_LABEL: Record<Zone, string> = {
  deck: '牌堆',
  river: '牌河',
  hand: '手牌',
  field: '场上',
  grave: '墓地',
  banished: '除外区',
  chain: '连锁中',
};

export const CATEGORY_LABEL: Record<Category, string> = {
  spell: '法术',
  equip: '装备',
  status: '状态',
};
