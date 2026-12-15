/**
 * 对局状态的序列化 / 恢复 / 客户端视图水合。
 *
 * GameState 是纯数据（卡牌索引式建模，无对象引用），唯一不能直接
 * JSON 化的是：`rng`（bigint 内部状态）与四个引擎回调。这里统一处理：
 *  - 服务器存档：`saveState()` 剥回调、导出 RNG 状态（**只存服务器**）
 *  - 服务器恢复：`loadState()` 重建状态，回调由 `Engine.fromState` 补装
 *  - 客户端视图：`hydrateView()` 把掩码视图还原成"带方法的 GameState 形状"，
 *    界面层可以继续调 `st.name(c)`、`canPlay(view,…)` 这些只读通道
 */

import { GameState } from './state';
import { Rng } from './types';

/** 引擎装在状态上的回调键 —— 序列化时全部剥掉，恢复时由 boot() 重装 */
const CB_KEYS = ['rng', 'onEvent', 'interceptDamage', 'damageRedirect', 'fortuneDamageMod'] as const;

export interface SaveJSON {
  v: 1;
  /** RNG 内部状态（hex）。绝不下发给客户端。 */
  rng: string;
  /** GameState 的全部数据字段（键值对平铺） */
  state: Record<string, unknown>;
  /**
   * 主循环位置（会话层写入）：'begin' = 下一步 beginTurn；'awaitEnd' = 等主动方结束回合。
   * 恢复对局时据此续跑，不会重抽牌。
   */
  loopPhase?: 'begin' | 'awaitEnd';
  /**
   * 挂起的提问（信息性存档）：服务器重启后若发现存档里还有未回答的
   * 提问，说明中断发生在引擎结算中途 —— 这种中断无法续跑（异步调用栈
   * 已丢失），会话层据此判定房间不可恢复并告知双方。
   */
  pending?: { qid: number; p: number; kind: string } | null;
  /**
   * 双方「对战卡组码」（会话层写入）：重开一局（rematch）时沿用同一套卡组。
   * 仅供服务器内部恢复，不下发客户端。
   */
  deckCodes?: [string, string];
}

export function saveState(st: GameState): SaveJSON {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(st)) {
    if ((CB_KEYS as readonly string[]).includes(k)) continue;
    out[k] = v;
  }
  /*
   * 深拷贝：persistHook 抓的是活引用，DO 侧把 storage.put 排进微任务链 ——
   * 引擎若在序列化发生前又改了状态，浅快照会"半个新半个旧"（RNG 是旧的、
   * 手牌是新的）。JSON round-trip 顺带保证存档可序列化；注意
   * `banWaivers` 里的闭包函数会被剥成 {id} 壳 —— 恢复后豁免失效。
   * 当前卡池没有豁免来源（百无禁忌的豁免还是半句），接英雄技能/百无禁忌时
   * 记得在这里按 id 重建。
   */
  return {
    v: 1,
    rng: st.rng.getState(),
    state: JSON.parse(JSON.stringify(out)) as Record<string, unknown>,
    pending: null,
  };
}

export function loadState(save: SaveJSON): GameState {
  const st = new GameState(1);
  Object.assign(st, save.state);
  st.rng = new Rng(1);
  st.rng.setState(save.rng);
  // 豁免闭包存档里是 {id} 壳（无 all/once），没有任何效力 —— 清掉，
  // 避免壳对象在 waiverFor 里被当成"注册过"的豁免
  st.banWaivers = st.banWaivers.filter((w) => typeof w.all === 'function' || typeof w.once === 'function');
  // 兼容新增统计/全局记录之前的存档。
  st.turnDmgTaken ??= [0, 0];
  st.luochaChosen ??= 0;
  st.worldEndCount ??= [-1, -1];
  st.turnsStarted ??= [0, 0];
  st.recentPlayed ??= [];
  st.pendingReveals ??= st.pendingReveal ? [st.pendingReveal] : [];
  st.effectActor = null;
  for (const c of Object.values(st.cards)) {
    c.instantUntilTurn ??= -1;
    c.durBonusOnUse ??= 0;
    c.linkedFrom ??= {};
    c.permanentlyBanished ??= false;
  }
  return st;
}

/**
 * 把服务器下发的视图 JSON 还原成 GameState 形状（客户端用）。
 *
 * 视图是掩码后的**浅快照**：只保证读安全 —— 界面绝不调用会改状态的方法
 * （draw / place / toGrave…），那会撕碎客户端的显示。RNG 用哑种子重建：
 * 客户端不需要也**不应该**拿到真 RNG 状态。
 */
export function hydrateView(json: Record<string, unknown>): GameState {
  const st = new GameState(1);
  Object.assign(st, json);
  st.rng = new Rng(1);
  st.turnDmgTaken ??= [0, 0];
  st.luochaChosen ??= 0;
  st.worldEndCount ??= [-1, -1];
  st.turnsStarted ??= [0, 0];
  st.recentPlayed ??= [];
  st.pendingReveals ??= st.pendingReveal ? [st.pendingReveal] : [];
  st.effectActor = null;
  for (const c of Object.values(st.cards)) {
    c.instantUntilTurn ??= -1;
    c.durBonusOnUse ??= 0;
    c.linkedFrom ??= {};
    c.permanentlyBanished ??= false;
  }
  return st;
}
