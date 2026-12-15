/**
 * 玩家视图（联机的认知隔离核心）。
 *
 * 原则：**服务器下发给每个玩家的，永远不是真实状态，而是"这个人能知道什么"。**
 *
 * 隐藏区（对手视角必须抹掉）：
 *  - 对手手牌：只留张数与占位实例（defId = -1）
 *  - 对手牌堆：同上 —— 顺序数字只是实例编号，不含身份，可以保留
 *  - 对手牌河：同样保密，对手只能看到张数（界面不渲染卡面）
 *  - 挂在隐藏实例上的私有数据（耐久/计数/融合来源…）一并抹掉：
 *    【罗刹念】的位掩码这类字段虽然是数字，也能推断卡的身份
 *
 * 公开区（原样下发）：场上、墓地、除外、连锁、双方面板数值、战报。
 *
 * 战报审计见 tests/net.test.ts：跑真实对局并断言对手隐藏卡名不出现在
 * 对方视图里 —— 这条测试就是"日志不泄密"的看门人。
 */

import { GameState, CardInst } from './state';
import { PlayerId } from './types';

/** 被掩码的卡实例 defId 标记。界面见到它就渲染卡背。 */
export const HIDDEN_DEF = -1;

/** 引擎回调键：它们是函数，永远不会进 JSON，也绝不能进视图 */
const CB_KEYS = ['rng', 'onEvent', 'interceptDamage', 'interceptEquipDamage', 'damageRedirect', 'fortuneDamageMod'];

/** 隐藏实例只保留"有这张牌、在哪个区域"这一层事实 */
function maskedInst(c: CardInst): CardInst {
  return {
    id: c.id,
    defId: HIDDEN_DEF,
    owner: c.owner,
    controller: c.controller,
    zone: c.zone,
    zoneOwner: c.zoneOwner,
    order: c.order,
    dur: 0,
    atk: 0,
    tierMod: 0,
    echoUsed: false,
    jushen: false,
    linked: [],
    linkedFrom: {},
    permanentlyBanished: false,
    fullDur: 0,
    grantArmor: 0,
    mutedTurns: 0,
    pendingJieDoubled: false,
    turnToGrave: -1,
    freeCastTurn: -1,
    instantUntilTurn: -1,
    durBonusOnUse: 0,
    xiayuFreeTurn: -1,
    tempTierMod: 0,
    tempTierTurn: -1,
    counter: 0,
    grantedEmber: false,
    moonPhase: 0,
    equipTurn: -1,
    snapshot: null,
    activeTurn: -1,
    triggerTurn: -1,
    fused: [],
    fusedTrigTurn: {},
    fusedActTurn: {},
    byUse: false,
  };
}

/** 这张卡对 viewer 来说是不是隐藏身份（手牌/牌堆/牌河，且区域归属不是 viewer） */
export function isSecretTo(st: GameState, id: number, viewer: PlayerId): boolean {
  const c = st.cards[id];
  if (c == null) return false;
  if (c.zoneOwner === viewer) return false;
  // 【明牌】（原窥天机）：状态持续期间持有者的手牌公开（按场上扫描，离场即失效）。
  // 只公开手牌 —— 牌堆/牌河仍保密。
  if (c.zone === 'hand' && st.fieldHas(c.zoneOwner, '明牌')) return false;
  // 【照骨鉴】"只要此牌在装备区，对方的牌堆顶端第一张牌必须始终保持公开"：
  // 牌堆顶（deck[0]）对照骨鉴拥有者公开（2026-12-02 补齐 —— 之前只有主动技在用）。
  if (
    c.zone === 'deck' &&
    c.zoneOwner !== viewer &&
    st.p[c.zoneOwner].deck.length > 0 &&
    st.p[c.zoneOwner].deck[0] === id &&
    st.fieldHas(viewer, '照骨鉴')
  ) {
    return false;
  }
  return c.zone === 'hand' || c.zone === 'deck' || c.zone === 'river';
}

/**
 * 构造 p 视角的状态视图。返回值是可 JSON 的普通对象；
 * 客户端用 `hydrateView` 还原成带方法的 GameState 形状。
 *
 * log 只发尾部（战报会无限增长，全量下发在长局里是灾难）。
 */
export function viewOf(st: GameState, p: PlayerId): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(st)) {
    if (CB_KEYS.includes(k)) continue;
    out[k] = v;
  }
  // 卡实例：隐藏区的抹身份，其余原样
  out.cards = st.cards.map((c) => (isSecretTo(st, c.id, p) ? maskedInst(c) : { ...c }));
  // 战报只发尾部 400 条 + 总数（界面据此提示"战报已截断"）
  const LOG_TAIL = 400;
  out.log = st.log.length > LOG_TAIL ? st.log.slice(-LOG_TAIL) : st.log;
  out.logTotal = st.log.length;
  // 未来标记 / 挂起队列里的卡 id 只是索引，身份已随 cards[] 掩码，无需处理
  return out;
}
