/**
 * 引擎与界面的唯一接口。
 *
 * 这是从 ygopro-core 抄来的核心思路：引擎只管"问"，不管"谁来答"。
 *  - 浏览器里，answer 由玩家点按钮产生
 *  - 测试里，answer 由脚本预设
 *  - 将来加 AI 对手，answer 由 AI 计算
 * 引擎完全不关心区别。
 */

import type { TimingPoint } from './timing';
import { CardId, PlayerId, Speed, Target } from './types';

/**
 * 对手手牌的保密标签（用户 2026-10-22）。
 *
 * 破坏/获取/收纳对方手牌时，选择方**看不到具体牌名** —— 只看到"有这么多张、
 * 每张都保密"，盲选。除非卡面明写公开（【靖平敕】"对方展示一张牌"、
 * 【瞳瞳鬼眸】透视那类 sanctioned reveal）。
 *
 * 收口成一个常量而不是各处写字面量：将来要做真卡背只改这一处。
 */
export const HIDDEN_HAND_LABEL = '保密，当前不可见';

/** 生成 n 个保密标签（pick 弹窗里对手手牌逐张显示） */
export function hiddenHandLabels(n: number): string[] {
  return Array.from({ length: n }, () => HIDDEN_HAND_LABEL);
}

export interface ResponseOption {
  card: CardId;
  name: string;
  speed: Speed;
  /** 这张卡在本次响应里会做什么，给玩家看的提示 */
  hint: string;
  /**
   * 这张牌从哪来：
   *  - `hand`（默认）= 从手牌打出，走 `playCard`，入连锁
   *  - `field`        = 场上的装备触发式响应，原地结算，不换区域
   *
   * 引擎靠它决定点下去调哪条通道；界面靠它决定把选项标成"装备"。
   */
  source?: 'hand' | 'field';
}

export interface ResponseCtx {
  /** 正在被响应的连锁速度 */
  targetSpeed: Speed;
  /** 当前连锁的简要描述，从上到下 */
  stack: string[];
  options: ResponseOption[];
  /**
   * 这次询问来自「时点」而不是连锁结算。
   *
   * 连锁响应看的是"能不能接在这个速度后面"，时点看的是"卡面的时间条件是不是正好"。
   * 界面必须能区分：否则抽牌阶段开始时弹出一句"等待结算 —— 可以连锁"，
   * 玩家会以为场上正有一张牌没结算完（实际上连锁是空的）。
   */
  window?: { id: TimingPoint; label: string };
}

export interface TargetCtx {
  title: string;
  /** 可选目标 */
  targets: Target[];
  labels: string[];
  /** 是否允许放弃（可选目标） */
  optional: boolean;
  /** 伤害类提问的本次基础伤害；仅供 AI 估算斩杀，UI 不依赖。 */
  damage?: number;
}

export interface PickCtx {
  title: string;
  cards: CardId[];
  labels: string[];
  min: number;
  max: number;
  /** 是否允许放弃 */
  optional: boolean;
  /**
   * 袖里乾坤：按区域展示，同时按归属方分别限制选择数量。
   * 数量是该方“场上 + 手牌”的合计，不是每个区域各需一次。
   */
  zones?: {
    field: CardId[];
    hand: CardId[];
    quota: [number, number];
    /** 服务器生成的候选牌区域归属，用于协议层校验双方配额。 */
    owners?: Record<number, PlayerId>;
    areaLabels?: [string, string];
  };
}

export interface ChoiceCtx {
  title: string;
  options: string[];
  /** 每个选项的说明（可与 options 等长） */
  hints?: string[];
  /**
   * 弹窗底部的补充说明，用来解释「为什么选项里少了某几项」。
   *
   * 存在的理由：规则限制（比如升阶的最低优先）如果只体现在选项数量上，
   * 玩家看到的就是"少了一项"，而不是"规则不允许"。少了说明，
   * 就会被当成 bug 反馈回来（2026-10-19 真实发生）。
   */
  note?: string;
}

export interface ResonCtx {
  /** 牌河里可以发动共鸣的牌（余烬则是墓地里的那张） */
  card: CardId;
  name: string;
  /** 触发它的事件描述，比如「对方恢复了生命」 */
  trigger: string;
  /** 发动后的效果描述 */
  prompt: string;
  /** 牌的拥有者 */
  owner: PlayerId;
  /**
   * 这是共鸣还是余烬。
   *
   * 两者共用同一个询问通道（`askResonance`），界面提示条需要知道
   * 该说"牌河里的【X】醒了"还是"墓地里的【X】醒了"——说错了玩家会找不到。
   */
  kind?: 'resonance' | 'ember';
}

/** 占卜询问（wiki 7.8 / R-11）：看过的牌里，哪些放牌底、其余什么顺序放回 */
export interface ScryCtx {
  title: string;
  /** 被查看、且没有因"被发现"效果离场的牌 */
  cards: CardId[];
  labels: string[];
  /** 牌底占卜（龟甲奇占）—— 影响放回位置的文案 */
  fromBottom: boolean;
  /** 最多可以放几张到牌底 */
  maxBottom: number;
}

export interface ScryAnswer {
  /** 选择放入牌底的牌（可空） */
  toBottom: CardId[];
  /** 其余牌按此顺序放回（顶占卜时 order[0] 是牌堆顶） */
  order: CardId[];
}

/** 一次运势判定的结果（给界面播骰子用） */
export interface DiceInfo {
  roller: PlayerId;
  /** 骰面（修正前） */
  base: number;
  /** 最终点数（固定值覆盖后，不封顶） */
  final: number;
  need: number;
  success: boolean;
  mods: { source: string; value: number }[];
  /** 是否被固定值覆盖 */
  fixed: boolean;
}

export interface EngineIO {
  /** 刷新界面（每次状态变化后调用） */
  refresh(): void;
  /** 引擎提问：要不要响应？返回 null = 放弃 */
  askResponse(p: PlayerId, ctx: ResponseCtx): Promise<CardId | null>;
  /** 引擎提问：牌河里有共鸣可发动，要不要发动？ */
  askResonance(p: PlayerId, ctx: ResonCtx): Promise<boolean>;
  /** 引擎提问：选目标 */
  askTarget(p: PlayerId, ctx: TargetCtx): Promise<Target | null>;
  /** 引擎提问：从若干张牌里选 min..max 张 */
  askPick(p: PlayerId, ctx: PickCtx): Promise<CardId[]>;
  /** 引擎提问：从文字选项里选一个，返回下标 */
  askChoice(p: PlayerId, ctx: ChoiceCtx): Promise<number>;
  /** 引擎提问：占卜 —— 哪些放牌底、其余的顺序（R-11） */
  askScry(p: PlayerId, ctx: ScryCtx): Promise<ScryAnswer>;
  /**
   * 运势判定掷完骰子（可选）。引擎照常写日志，这里只给界面多一个
   * "骰子飞一下"的表现入口 —— 没有也不影响任何规则。
   */
  onDice?(info: DiceInfo): void;
}

/** 供测试与 AI 使用的无界面 IO */
export class NullIO implements EngineIO {
  refresh(): void {}
  async askResponse(): Promise<CardId | null> {
    return null;
  }
  async askResonance(): Promise<boolean> {
    return false; // 默认不发动，保持旧行为
  }
  async askTarget(): Promise<Target | null> {
    return null;
  }
  async askPick(): Promise<CardId[]> {
    return [];
  }
  async askChoice(): Promise<number> {
    return 0;
  }
  async askScry(_p: PlayerId, ctx: ScryCtx): Promise<ScryAnswer> {
    // 默认：什么都不放牌底，原顺序放回
    return { toBottom: [], order: [...ctx.cards] };
  }
}
