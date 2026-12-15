/**
 * 卡牌模块规范（P1 第一阶段）。
 *
 * 目标：**一张卡 = 一个模块**。卡牌语义（主效果 / 共鸣 / 余烬 / 被动 /
 * 离场 / 时点 / 前置条件）全部写在 `cards/pilot/<卡名>.ts` 里，不再散落在
 * `effects.ts`、`rules.ts`、`state.ts`、`resonance.ts`、`ember.ts`、
 * `timing.ts`、`requires.ts` 各自的卡名分支里。
 *
 * ## 与旧注册表的关系（adapter）
 *
 * 旧的四张表（`EFFECTS`/`ACTIVES`/`TRIGGERS`/`PREVENTS`）以及
 * `RESONANCE`/`EMBER`/`REQUIREMENTS`/`TIMING` **保留原样**，
 * 由各自文件把 `cards/index.ts` 汇总出来的模块表合并进去：
 *
 * ```
 * EFFECTS = { ...旧表, ...模块里 main 的卡 }   // 模块优先
 * ```
 *
 * 于是：
 *  - 迁移一张卡 = 把它的代码搬进模块 + 从旧表删掉同名条目，其余一行不动；
 *  - 回切一张卡 = 把条目搬回旧表并删掉模块；
 *  - 未迁移的卡继续走旧表，行为完全不变。
 *
 * ## 挂载点（mount）
 *
 * | 挂载点 | 旧位置 | 说明 |
 * |---|---|---|
 * | `main` | `EFFECTS` | 打出/上场时结算一次 |
 * | `resonance` | `RESONANCE` | 牌河里的共鸣 |
 * | `ember` | `EMBER` | 墓地里的余烬 |
 * | `passive` | `EFFECTS` 占位 + `rules.ts` 攻击分支 | 持续/被动，不主动发动 |
 * | `leave` | `state.ts` `onLeave` 卡名分支 | 离场（送墓）那一刻同步结算 |
 * | `timing` | `timing.ts` + `TRIGGERS`/`PREVENTS`/`ACTIVES` | 时点条件、触发式响应、免疫窗口、装备主动技 |
 * | `requirement` | `requires.ts` | 发动前置条件（没有合法对象就打不出来） |
 * | `keyword` | `rules.ts` 通用词条 | 帷幕/贯通/迅捷这类引擎统一实现的词条 |
 *
 * `keyword` 不在用户给的七个挂载点里，是补充项：像「帷幕」这种
 * 一张卡写一行、但效果由引擎统一处理的词条，必须有个地方声明"已实现"，
 * 否则完整性清单会把它当成未声明的半句。
 *
 * ## 卡面完整性清单（clauses）
 *
 * 每个模块必须把卡面的**每个半句**列进 `clauses`：
 *  - `status: 'implemented'` → 已实现，用 `mount` 指出住在哪个挂载点；
 *  - `status: 'none'` → 确认这半句不需要实现（规则上无效果 / 与另一句重合）。
 * 未声明的半句、声明了但卡面里不存在的半句，都会让
 * `cards/audit.ts` 的审计失败（`npm test` 会红）。
 *
 * 未迁移的卡由 `cards/legacyClauses.ts`（生成物）整卡登记 —— 它只允许缩小。
 */

import type { CardId, PlayerId, Target, Zone } from '../types';
import type { GameState } from '../state';
import type { EffectFn } from '../effects';
import type { ResonDef } from '../resonance';
import type { EmberDef } from '../ember';
import type { Requirement } from '../requires';
import type { Timing } from '../timing';

/** 挂载点（见文件头表格） */
export type MountPoint =
  | 'main'
  | 'resonance'
  | 'ember'
  | 'passive'
  | 'leave'
  | 'timing'
  | 'requirement'
  | 'keyword';

export type ClauseStatus = 'implemented' | 'none';

/** 卡面半句的显式声明 */
export interface ClauseDecl {
  /** 卡面原文（省略句末「。」；审计按去掉首尾空白与句末标点后比对） */
  text: string;
  status: ClauseStatus;
  /** status = implemented 时必填 */
  mount?: MountPoint;
  /** 给维护者看的备注（不参与比对） */
  note?: string;
}

/**
 * 主效果。
 *
 * `preDeclaredDamage` / `previewDamage` 对应旧 `rules.ts` 里的两张卡名表：
 *  - `PRE_DECLARED_DAMAGE`：宣告时就要先选伤害目标；
 *  - `name === "星陨"` 的预估伤害特判。
 * 迁出后 rules.ts 只问模块，不再认卡名。
 */
export interface MainDef {
  run: EffectFn;
  /** 原 rules.ts `PRE_DECLARED_DAMAGE` 的成员 */
  preDeclaredDamage?: boolean;
  /** 原 rules.ts 的 `name === "星陨" ? 6 + counter : undefined` */
  previewDamage?: (st: GameState, card: CardId) => number | undefined;
}

/** 攻击结算后的被动上下文（原 rules.resolveAttack 的 wNames 分支） */
export interface AttackResolvedCtx {
  st: GameState;
  attacker: PlayerId;
  /** 参与本次攻击的武器实例（赤手/宝具时为 null） */
  weapon: CardId | null;
  /** 本次攻击视为携带的武器名（含融合材料与战技来源） */
  weaponNames: string[];
  /** 实际造成的伤害（宝具溢出按既有口径已折算） */
  dealt: number;
  target: Target;
}

/** 被动：没有"发动"这个动作，事件发生时顺手结算 */
export interface PassiveDef {
  /** 场上说明（原 EFFECTS 里那些 `async 卡名({ st }) { st.say(...) }` 的占位） */
  text?: string;
  /**
   * 在场上时对**持有者有效灵能上限**的修正（【冰蟾毒息】「灵能上限减1」）。
   *
   * 由 `GameState.energyMaxMod` 在派生有效上限时逐张累加，引擎负责
   * "被无效 / 状态免疫"的过滤；牌离场自然不再贡献。
   */
  energyMaxMod?: (st: GameState, card: CardId) => number;
  /** 攻击伤害结算完毕 */
  onAttackResolved?: (a: AttackResolvedCtx) => void;
}

/** 离场上下文（原 state.onLeave 的卡名分支） */
export interface LeaveCtx {
  st: GameState;
  card: CardId;
  owner: PlayerId;
  /** 离开前所在区域（`onLeave` 触发时实例上仍是原值） */
  from: Zone;
  /** 要去的地方（当前只有 `grave` 有离场触发） */
  to: Zone;
  /** 是否"通过使用"送去墓地 */
  byUse: boolean;
}

export interface LeaveDef {
  /** 额外门槛（区域/来源判定）；不写 = `to === 'grave'` 时都触发 */
  when?: (a: LeaveCtx) => boolean;
  run: (a: LeaveCtx) => void;
}

/** 上场上下文（原 `state.placeToField` 里的卡名分支） */
export interface EnterFieldCtx {
  st: GameState;
  card: CardId;
  /** 落到谁的场上 */
  owner: PlayerId;
  /** 上场前所在区域（`hand` = 从手牌打出） */
  from: Zone;
}

/** 时点挂载：一张卡的"什么时候能发动/怎么发动"都收在这里 */
export interface TimingMount {
  /** 原 `timing.ts` 的 `TIMING[卡名]` */
  profile?: Timing;
  /** 原 `TRIGGERS[卡名]`：已经在场上等事件的装备 */
  trigger?: import('../effects').TriggerDef;
  /** 原 `PREVENTS[卡名]`：免疫窗口里的手牌/场上牌 */
  prevent?: import('../effects').PreventDef;
  /** 原 `ACTIVES[卡名]`：装备主动技 */
  active?: import('../effects').ActiveDef;
  /**
   * 上场时（原 `state.placeToField` 的卡名分支）。
   *
   * 与 `trigger` 的分工：`trigger` 要求牌**已经在场上**等事件，而上场这一
   * 瞬间它还没进场地；"装备时抽2张牌"这类卡面必须挂在这里，才能覆盖
   * 手牌打出、【调杼柚】换上场等所有进场路径。
   */
  enterField?: (a: EnterFieldCtx) => void;
}

/** 一张卡的完整模块 */
export interface CardModule {
  /** 必须与 `data/cards.ts` 的 `name` 完全一致 */
  name: string;
  /** 卡面逐半句声明（完整性清单） */
  clauses: ClauseDecl[];
  main?: MainDef;
  resonance?: ResonDef;
  ember?: EmberDef;
  passive?: PassiveDef;
  leave?: LeaveDef;
  timing?: TimingMount;
  requirement?: Requirement;
}

/** 只为获得上下文类型推断；不做任何转换（保持"模块就是数据"）。 */
export function defineCard(m: CardModule): CardModule {
  return m;
}
