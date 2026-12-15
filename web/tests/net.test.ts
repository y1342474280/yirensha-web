/**
 * 联机层集成测试：通信、响应、连锁、认知隔离、重连、端到端。
 *
 * 直接驱动 GameSession（传输无关层），用内存假连接代替 WebSocket ——
 * DO 与 Worker 只是"把消息从 socket 搬进 session"，逻辑全在这里验证。
 *
 * 关键手法：假连接带**自动应答**（收到 ask 后异步回值），模拟真实网络往返；
 * 值的来源优先级：一次性脚本（once）> 常规映射（map）> 默认放弃。
 */

import { GameSession, Send, validatorFor } from '../src/net/session';
import { roomFromPath, idleKickDue, IDLE_TIMEOUT_MS } from '../src/worker/do';
import { ServerMsg, AskKind, AnswerValue } from '../src/net/protocol';
import { hydrateView } from '../src/core/serialize';
import { viewOf } from '../src/core/view';
import { canPlay } from '../src/core/rules';
import { CardId, PlayerId } from '../src/core/types';
import { CARDS } from '../data/cards';
import { encodeDeckCode, specToNames } from '../src/core/deck';
import type { ResponseCtx, ScryCtx, TargetCtx } from '../src/core/io';
import { createLocalDuel } from '../src/net/local';
import { AIController } from '../src/net/ai-controller';
import { presetById } from '../src/core/presets';
import { StandardAI } from '../src/core/ai';

// 只在 Node 里跑
declare const process: { exit(code: number): never };

let pass = 0;
let fail = 0;
const fails: string[] = [];
const ok = (name: string, cond: boolean, detail?: unknown) => {
  if (cond) pass++;
  else {
    fail++;
    fails.push(name);
    console.log('  ✗ ' + name + (detail === undefined ? '' : `｜${String(detail)}`));
  }
};
const eq = (name: string, a: unknown, b: unknown) =>
  ok(`${name}（期望 ${JSON.stringify(b)}，得到 ${JSON.stringify(a)}）`, a === b);

// ---------------------------------------------------------------- 假连接

class FakeConn {
  sent: ServerMsg[] = [];
  /** 一次性脚本：下一次该类型的提问用这个值答（答完出队） */
  once: { kind: AskKind; value: unknown }[] = [];
  /** 常规映射：该类型提问一律这样答（没有则默认放弃） */
  map: Partial<Record<AskKind, unknown>> = {};
  /**
   * 谓词钩子：返回非 undefined 就用这个值作答（优先于 once/map/default）。
   * 用于"选项里出现了某张牌才出它"这类条件策略。
   */
  respond?: (kind: AskKind, ctx: unknown) => unknown | undefined;
  auto = true;

  push: Send = (m) => {
    JSON.stringify(m); // 协议可序列化检查：任何下行消息都必须能过网
    this.sent.push(m);
  };

  states(): Extract<ServerMsg, { type: 'state' }>[] {
    return this.sent.filter((m): m is Extract<ServerMsg, { type: 'state' }> => m.type === 'state');
  }
  asks(): Extract<ServerMsg, { type: 'ask' }>[] {
    return this.sent.filter((m): m is Extract<ServerMsg, { type: 'ask' }> => m.type === 'ask');
  }
  lastAsk(): Extract<ServerMsg, { type: 'ask' }> | undefined {
    const a = this.asks();
    return a[a.length - 1];
  }
  lastState(): Extract<ServerMsg, { type: 'state' }> | undefined {
    const s = this.states();
    return s[s.length - 1];
  }
  clear(): void {
    this.sent = [];
  }
}

function defaultAnswer(kind: AskKind, ctx: unknown): AnswerValue {
  switch (kind) {
    case 'response':
    case 'target':
      return null;
    case 'resonance':
      return false;
    case 'pick':
      return [];
    case 'choice':
      return 0;
    case 'scry':
      return { toBottom: [], order: [...((ctx as ScryCtx).cards ?? [])] };
  }
}

/** 给连接装自动应答：ask 到达 → 异步回值（模拟网络往返） */
function attachAuto(sess: GameSession, seat: PlayerId, conn: FakeConn): void {
  const base = conn.push;
  conn.push = (m) => {
    base(m);
    if (m.type === 'ask' && conn.auto) {
      setTimeout(() => {
        const custom = conn.respond?.(m.kind, m.ctx);
        if (custom !== undefined) {
          sess.onMessage(seat, { type: 'answer', qid: m.qid, value: custom as never });
          return;
        }
        const i = conn.once.findIndex((o) => o.kind === m.kind);
        let v: unknown;
        if (i >= 0) {
          v = conn.once[i].value;
          conn.once.splice(i, 1);
        } else {
          v = conn.map[m.kind] ?? defaultAnswer(m.kind, m.ctx);
        }
        sess.onMessage(seat, { type: 'answer', qid: m.qid, value: v as never });
      }, 1);
    }
  };
}

/** 标准应答策略：确认弹窗一律取消、共鸣一律不发动、目标指对方英雄 */
function politeMap(): Partial<Record<AskKind, unknown>> {
  return {
    response: null,
    resonance: false,
    target: { kind: 'hero', player: 1 }, // 玩家视角修正由调用方覆盖
    choice: 1, // 弹窗第二项通常是"取消"
    pick: [],
  };
}

function makeSession(): { sess: GameSession; a: FakeConn; b: FakeConn } {
  const sess = GameSession.create(20261020, ['keyA', 'keyB'], ['A', 'B']);
  const a = new FakeConn();
  const b = new FakeConn();
  const ma = politeMap();
  const mb = politeMap();
  ma.target = { kind: 'hero', player: 1 };
  mb.target = { kind: 'hero', player: 0 };
  a.map = ma;
  b.map = mb;
  attachAuto(sess, 0, a);
  attachAuto(sess, 1, b);
  sess.bindSeat(0, 'keyA', 'A', a.push);
  sess.bindSeat(1, 'keyB', 'B', b.push);
  return { sess, a, b };
}

async function waitIdle(sess: GameSession, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!sess.idle) {
    if (Date.now() - t0 > ms) {
      console.log(`  ⚠ 超时诊断：turn=${sess.st.turn} phase=${sess.st.phase} active=${sess.st.active} chain=${sess.st.chain.length}`);
      console.log(`  ⚠ 最近日志：${sess.st.log.slice(-6).join(' | ')}`);
      throw new Error('等待会话空闲超时');
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** 从牌堆里把指定名字的牌挪进某方手牌（构造确定性局面） */
function give(sess: GameSession, p: PlayerId, name: string): CardId {
  const st = sess.st;
  const id = st.p[p].deck.find((c) => st.name(c) === name);
  if (id == null) throw new Error(`牌堆里没有 ${name}`);
  st.place(id, 'hand', p);
  return id;
}

/** 对双方视图做完整的隔离断言（对"线上格式"——纯 JSON 视图——做检查） */
function assertIsolation(sess: GameSession, tag: string): void {
  for (const seat of [0, 1] as PlayerId[]) {
    const plain = viewOf(sess.st, seat) as Record<string, unknown>;
    const raw = JSON.stringify(plain);
    const view = hydrateView(plain);
    const opp = (1 - seat) as PlayerId;
    const hidden = view.p[opp].hand.concat(view.p[opp].deck, view.p[opp].river);
    eq(
      `${tag}：seat${seat} 看对手手牌+牌堆+牌河全是卡背`,
      hidden.filter((c) => view.cards[c].defId === -1).length,
      hidden.length,
    );
    ok(
      `${tag}：seat${seat} 自己的牌身份可见`,
      view.p[seat]
        .hand.concat(view.p[seat].deck)
        .every((c) => view.cards[c].defId >= 0),
    );
    ok(
      `${tag}：seat${seat} 自己的牌河身份可见`,
      view.p[seat].river.every((c) => view.cards[c].defId >= 0),
    );
    /*
     * 战报审计：对手隐藏卡名不得因**隐藏信息本身**出现在战报里。
     * 两个豁免（都是规则层面的公开信息，不是泄露）：
     *  - 同名卡在己方手牌/牌堆或任何公开区（全卡池双方各一张同名很常见）
     *  - 规则公开的播报（【魔种】"洗入对方牌堆"是卡面写明的公开效果）
     */
    const visible = new Set<string>();
    const pub = (arr: number[]) => arr.forEach((c) => visible.add(sess.st.name(c)));
    pub(view.p[seat].hand);
    pub(view.p[seat].deck);
    pub(view.p[seat].field);
    pub(view.p[seat].river);
    pub(view.p[seat].grave);
    pub(view.p[seat].banished);
    pub(view.p[opp].field);
    pub(view.p[opp].grave);
    pub(view.p[opp].banished);
    const hiddenNames = hidden
      .filter((c) => view.cards[c].defId === -1)
      .map((c) => sess.st.name(c));
    const PUBLIC_LINE = /洗入了|罗刹三顾/;
    const leaked = hiddenNames.filter(
      (n) => !visible.has(n) && view.log.some((line: string) => line.includes(n) && !PUBLIC_LINE.test(line)),
    );
    eq(`${tag}：seat${seat} 战报无隐藏卡名泄露（${leaked.join(',') || '无'}）`, leaked.length, 0);
    ok(`${tag}：seat${seat} RNG 状态不在视图里`, !raw.includes('"rng"'));
  }
}

// ================================================================ 1. 认知隔离

{
  const { sess } = makeSession();
  await waitIdle(sess);
  give(sess, 0, '星陨');
  give(sess, 1, '神风');
  assertIsolation(sess, '隔离·开局');
}

/** 测试准备：双方等阶拉满（绕开升阶门槛）、灵能管够 */
function prime(sess: GameSession): void {
  const st = sess.st;
  for (const p of [0, 1] as PlayerId[]) {
    st.p[p].tiers = { spell: 3, equip: 3, status: 3 };
    st.p[p].energy = 9;
  }
}

// ================================================================ 2. 通信 + 响应 + 连锁

{
  const { sess, a, b } = makeSession();
  await waitIdle(sess);
  const st = sess.st;
  prime(sess);
  const xing = give(sess, 0, '星陨');
  const shenfeng = give(sess, 1, '神风');
  /*
   * P1 专属应答策略：自动应答无法区分"时点窗口"和"连锁窗口"——
   * 只有当【神风】真的出现在可响应选项里才出它，其余一律放弃。
   * （respond 谓词挂在连接上，bindSeat 捕获的就是它 —— 不能事后替换 push）
   */
  b.respond = (kind, ctx) => {
    if (kind !== 'response') return undefined;
    const opts = (ctx as ResponseCtx).options;
    return opts.some((o) => o.card === shenfeng) ? shenfeng : null;
  };

  a.clear();
  b.clear();
  sess.onMessage(0, { type: 'intent', action: 'play', card: xing });
  await waitIdle(sess);

  // 响应询问必须发给 P1（出牌方的对手），且选项里有神风
  const chainAsk = b.asks().find(
    (m) => m.kind === 'response' && (m.ctx as ResponseCtx).options.some((o) => o.card === shenfeng),
  );
  ok('通信：响应询问发给了 P1', b.asks().some((m) => m.kind === 'response'));
  if (chainAsk) eq('通信：提问对象正确', chainAsk.p, 1);
  if (chainAsk) {
    const opts = (chainAsk.ctx as ResponseCtx).options;
    ok('连锁：P1 的可响应选项里有【神风】', opts.some((o) => o.card === shenfeng && o.name === '神风'));
    eq('连锁：被响应的连锁速度正确（吟唱=0）', (chainAsk.ctx as ResponseCtx).targetSpeed, 0);
  }

  ok('连锁：连锁已清空', st.chain.length === 0);
  ok('连锁：对局未崩溃', st.gameOver == null && !sess.dead);
  ok('连锁：双方都收到新状态', a.lastState() != null && b.lastState() != null);
  ok('连锁：神风已离开 P1 手牌', !st.p[1].hand.includes(shenfeng));
  eq('连锁：仍在 P0 的回合', st.active, 0);
  assertIsolation(sess, '连锁中');
}

// 2b. R-01/R-46：伤害目标由服务器询问；无效无效可连锁破坏类法术。
{
  const { sess, a, b } = makeSession();
  await waitIdle(sess);
  const st = sess.st;
  prime(sess);
  st.turn = 3;
  st.turnsStarted = [2, 1];
  st.timingMode = 'manual';
  const xing = give(sess, 0, '星陨');
  const bellId = give(sess, 1, '唤魂铃');
  st.place(bellId, 'field', 1);
  const shenfeng = give(sess, 1, '神风');
  const wuxiao = give(sess, 0, '无效无效');
  a.once.push({ kind: 'target', value: { kind: 'equip', card: bellId } });
  b.respond = (kind, ctx) => {
    if (kind !== 'response') return undefined;
    const opts = (ctx as ResponseCtx).options;
    if (opts.some((o) => o.card === shenfeng)) return shenfeng;
    return null;
  };
  a.respond = (kind, ctx) => {
    if (kind !== 'response') return undefined;
    const opts = (ctx as ResponseCtx).options;
    return opts.some((o) => o.card === wuxiao) ? wuxiao : null;
  };
  a.clear();
  b.clear();
  sess.onMessage(0, { type: 'intent', action: 'play', card: xing });
  await waitIdle(sess);

  const targetAsk = a.asks().find((m) => m.kind === 'target');
  ok('联机伤害目标：询问发给施法者 P0', targetAsk?.p === 0);
  if (targetAsk) {
    const ctx = targetAsk.ctx as TargetCtx;
    ok('联机伤害目标：包含对方英雄与所选宝具',
      ctx.targets.some((t) => t.kind === 'hero' && t.player === 1)
      && ctx.targets.some((t) => t.kind === 'equip' && t.card === bellId));
    eq('联机伤害目标：预计伤害为星陨 6', ctx.damage, 6);
  }
  const shenfengAsk = b.asks().find((m) => m.kind === 'response'
    && (m.ctx as ResponseCtx).options.some((o) => o.card === shenfeng));
  ok('联机连锁：P1 可对星陨打出神风', shenfengAsk != null);
  const wuxiaoAsk = a.asks().find((m) => m.kind === 'response'
    && (m.ctx as ResponseCtx).options.some((o) => o.card === wuxiao));
  ok('联机连锁：P0 可对神风的无效效果打出无效无效', wuxiaoAsk != null);
  eq('联机连锁：无效无效抽 1 张且会话未崩溃', sess.dead, false);
  ok('联机连锁：神风被无效后星陨仍结算并击毁宝具', st.cards[bellId].zone === 'grave',
    JSON.stringify({ zone: st.cards[bellId].zone, dur: st.cards[bellId].dur, hp1: st.p[1].hp, log: st.log.slice(-24) }));
}

// ================================================================ 3. 回答安全：不是问你的问题不许答

{
  const { sess, a, b } = makeSession();
  await waitIdle(sess);
  const st = sess.st;
  prime(sess);
  const xing = give(sess, 0, '星陨');
  b.auto = false; // 关掉自动应答，制造"问题挂着"的窗口
  sess.onMessage(0, { type: 'intent', action: 'play', card: xing });
  const t0 = Date.now();
  while (b.lastAsk() == null && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 5));
  const ask = b.lastAsk();
  ok('回答安全：P1 收到提问', ask?.type === 'ask');
  // 对方思考中（用户 2026-10-22）：问题挂着时，旁观方的视图要带 thinking 标记，
  // 界面据此常驻「对方思考中」，直到对方作答才消失
  ok('对方思考中：问题挂起时 state 带 thinking=P1', a.lastState()?.thinking === 1);
  if (ask?.type === 'ask') {
    a.clear();
    sess.onMessage(0, { type: 'answer', qid: ask.qid, value: null });
    ok('回答安全：替答被拒（错误回执）', a.sent.some((m) => m.type === 'error'));
    eq('回答安全：问题仍挂着', sess.idle, false);
    // 真正的被问者作答 → 继续结算
    b.auto = true;
    sess.onMessage(1, { type: 'answer', qid: ask.qid, value: defaultAnswer(ask.kind, ask.ctx) });
    await waitIdle(sess);
    ok('回答安全：本人作答后继续', sess.idle && !sess.dead);
    ok('对方思考中：作答后 thinking 清空', a.lastState()?.thinking == null);
  }
}

// ================================================================ 3b. 答案值域校验（防作弊）

{
  const { sess, a, b } = makeSession();
  await waitIdle(sess);
  prime(sess);
  const xing = give(sess, 0, '星陨');
  b.auto = false;
  sess.onMessage(0, { type: 'intent', action: 'play', card: xing });
  const t0 = Date.now();
  while (b.lastAsk() == null && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 5));
  const ask = b.lastAsk();
  ok('值域校验：P1 收到提问', ask?.type === 'ask');
  if (ask?.type === 'ask' && ask.kind === 'response') {
    // 作弊客户端：回答不在选项里的卡 id（比如 P0 手里的牌）
    const opts = (ask.ctx as ResponseCtx).options.map((o) => o.card);
    const bogus = opts.length > 0 ? opts[0] + 10000 : 99999;
    a.clear();
    sess.onMessage(1, { type: 'answer', qid: ask.qid, value: bogus });
    ok('值域校验：不在选项里的卡 id 被拒', b.sent.some((m) => m.type === 'error'));
    eq('值域校验：问题仍挂着（不吞）', sess.idle, false);
    // 再伪造一个形状完全错的值
    sess.onMessage(1, { type: 'answer', qid: ask.qid, value: { evil: true } as unknown as null });
    ok('值域校验：形状错误的回答也被拒', b.sent.filter((m) => m.type === 'error').length >= 2);
    // 合法作答（放弃）→ 继续
    b.auto = true;
    sess.onMessage(1, { type: 'answer', qid: ask.qid, value: null });
    await waitIdle(sess);
    ok('值域校验：合法回答（放弃）后继续', sess.idle && !sess.dead);
  }
}

// 目标对象的 JSON 键序不应影响协议校验；伪造区域/阵营也不能通过。
{
  const ctx = {
    targets: [
      { kind: 'hero', player: 1 },
      { kind: 'equip', card: 88 },
    ],
    optional: false,
  };
  const valid = validatorFor('target', ctx);
  ok('目标协议校验：英雄对象键序不同仍合法', valid({ player: 1, kind: 'hero' }));
  ok('目标协议校验：宝具对象键序不同仍合法', valid({ card: 88, kind: 'equip' }));
  ok('目标协议校验：对方英雄合法', valid({ kind: 'hero', player: 1 }));
  ok('目标协议校验：伪造己方英雄被拒', !valid({ kind: 'hero', player: 0 }));
  ok('目标协议校验：不在列表的宝具被拒', !valid({ kind: 'equip', card: 89 }));
  ok('目标协议校验：额外元数据不影响合法标识', valid({ kind: 'equip', card: 88, clientTag: 'ui' }));
}

// 袖里乾坤：总数合法还不够，P0/P1 双方配额必须分别满足。
{
  const ctx = {
    cards: [11, 12, 21, 22],
    min: 2,
    max: 2,
    optional: false,
    zones: { quota: [1, 1], owners: { 11: 0, 12: 0, 21: 1, 22: 1 } },
  };
  const valid = validatorFor('pick', ctx);
  ok('袖里乾坤协议校验：双方各 1 张通过', valid([11, 21]));
  ok('袖里乾坤协议校验：两张全选 P0 被拒', !valid([11, 12]));
  ok('袖里乾坤协议校验：重复牌被拒', !valid([11, 11]));
  ok('袖里乾坤协议校验：夹带领域外 ID 被拒', !valid([11, 999]));
}

// ================================================================ 3c. 可选 pick 的取消（核心回归）

{
  const { sess, a, b } = makeSession();
  await waitIdle(sess);
  prime(sess);
  sess.st.turn = 3; // 绕开"先手第一回合不能造成伤害"
  const xing = give(sess, 0, '星陨');
  const cfq = give(sess, 1, '乘风起');
  const hp1 = sess.st.p[1].hp;

  a.clear();
  b.clear();
  sess.onMessage(0, { type: 'intent', action: 'play', card: xing });
  await waitIdle(sess);

  const pickAsk = b.asks().find((m) => m.kind === 'pick');
  ok('可选取消：P1 收到免疫选牌询问', pickAsk != null);
  if (pickAsk) {
    const ctx = pickAsk.ctx as { cards: CardId[]; min?: number; optional?: boolean };
    ok('可选取消：询问里有乘风起', ctx.cards.includes(cfq));
    eq('可选取消：min=1', ctx.min, 1);
    eq('可选取消：optional=true', ctx.optional, true);
  }
  /*
   * 取消回的是空数组（客户端 askPickUI 的真实行为）。
   * 修复前这一回答会被判非法 → 服务器只发 error 不结束问题 → 双方互等卡死。
   */
  ok('可选取消：空数组不再被判非法', !b.sent.some((m) => m.type === 'error'));
  ok('可选取消：提问结束后会话继续', sess.idle && !sess.dead);
  eq('可选取消：伤害正常结算', sess.st.p[1].hp, hp1 - 6);
  eq('可选取消：乘风起留在手牌', sess.st.cards[cfq].zone, 'hand');
  assertIsolation(sess, '可选取消后');
}

// ================================================================ 3d. 非法回答 → 重发同一问题（不死锁）

{
  const { sess, a, b } = makeSession();
  await waitIdle(sess);
  prime(sess);
  sess.st.turn = 3;
  const xing = give(sess, 0, '星陨');
  give(sess, 1, '乘风起');

  b.auto = false; // 手动作答，观察重发
  sess.onMessage(0, { type: 'intent', action: 'play', card: xing });
  const t0 = Date.now();
  while (b.lastAsk() == null && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 5));
  const ask = b.lastAsk();
  ok('非法回答：P1 收到提问', ask?.type === 'ask');
  if (ask?.type === 'ask') {
    const before = b.asks().length;
    sess.onMessage(1, { type: 'answer', qid: ask.qid, value: { evil: true } as unknown as null });
    ok('非法回答：收到错误回执', b.sent.some((m) => m.type === 'error'));
    eq('非法回答：同一问题被重发一次', b.asks().length, before + 1);
    eq('非法回答：重发的 qid 不变', b.lastAsk()?.qid, ask.qid);
    eq('非法回答：问题仍挂着（不静默吞掉）', sess.idle, false);
    // 合法取消 → 继续
    b.auto = true;
    sess.onMessage(1, { type: 'answer', qid: ask.qid, value: [] });
    await waitIdle(sess);
    ok('非法回答：重新作答后会话继续', sess.idle && !sess.dead);
  }
}

// ================================================================ 4. 重连

{
  const { sess, b } = makeSession();
  await waitIdle(sess);
  const st = sess.st;
  prime(sess);
  const xing = give(sess, 0, '星陨');
  b.auto = false; // 让问题挂起
  sess.onMessage(0, { type: 'intent', action: 'play', card: xing });
  const t0 = Date.now();
  while (b.lastAsk() == null && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 5));
  const ask = b.lastAsk();

  // P1 掉线 → 换新连接重连
  sess.unbindSeat(1);
  const again = new FakeConn();
  attachAuto(sess, 1, again);
  sess.bindSeat(1, 'keyB', 'B', again.push);

  const reopened = again.lastAsk();
  if (ask?.type === 'ask') {
    ok('重连：挂起的问题被重发', reopened != null);
    if (reopened?.type === 'ask') eq('重连：qid 不变', reopened.qid, ask.qid);
  }
  await waitIdle(sess);
  ok('重连：回答生效、会话继续', sess.idle && !sess.dead);
}

// ================================================================ 5. 端到端：连续回合对打（线路压力 + 隔离回归）

{
  const sess = GameSession.create(20261021, ['keyA', 'keyB'], ['A', 'B']);
  const conns: FakeConn[] = [];
  for (const seat of [0, 1] as PlayerId[]) {
    const c = new FakeConn();
    const m = politeMap();
    m.target = { kind: 'hero', player: (1 - seat) as PlayerId };
    c.map = m;
    attachAuto(sess, seat, c);
    conns.push(c);
    sess.bindSeat(seat, seat === 0 ? 'keyA' : 'keyB', seat === 0 ? 'A' : 'B', c.push);
  }
  await waitIdle(sess);

  let actions = 0;
  const MAX = 6000;
  while (sess.st.gameOver == null && !sess.dead && sess.st.turn < 20 && actions < MAX) {
    actions++;
    const st = sess.st;
    const p = st.active;
    if (st.phase !== 'play' || !sess.idle) {
      await new Promise((r) => setTimeout(r, 2));
      continue;
    }
    const playable = st.p[p].hand.find((c) => canPlay(st, p, c).ok);
    if (playable != null && actions % 3 !== 0) {
      sess.onMessage(p, { type: 'intent', action: 'play', card: playable });
    } else {
      sess.onMessage(p, { type: 'intent', action: 'endTurn' });
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  ok('端到端：连续回合零崩溃', !sess.dead);
  ok(`端到端：推进到了多个回合（turn=${sess.st.turn}, actions=${actions}）`, sess.st.turn >= 3);
  for (const seat of [0, 1] as PlayerId[]) {
    ok(`端到端：seat${seat} 收到过状态`, conns[seat].lastState() != null);
  }
  assertIsolation(sess, '端到端·终局');
}

// ================================================================ 对战卡组装载（2026-10-21）
{
  // 双方 hello 带「对战卡组码」，建局时各自装载；非法码回默认牌池并记录原因
  const pool = CARDS.map((c, id) => ({ c, id })).filter(
    (x) => !x.c.name.includes('·') && x.c.name !== '魔种',
  );
  const deck: number[] = [];
  for (let i = 0; i < 15; i++) deck.push(pool[i].id, pool[i].id);
  const river: number[] = [];
  for (let i = 15; i < 20; i++) river.push(pool[i].id);
  const spec = { deck, river };
  const code = encodeDeckCode(spec);

  const s1 = GameSession.create(20261021, ['keyA', 'keyB'], ['A', 'B'], [code, code]);
  eq('卡组码建局：双方均未被拒', s1.deckRejected[0] === '' && s1.deckRejected[1] === '', true);
  eq('卡组码建局：P0 牌河 5 张', s1.st.p[0].river.length, 5);
  ok(
    '卡组码建局：P0 牌河顺序 = 构筑顺序',
    JSON.stringify(s1.st.p[0].river.map((c) => s1.st.name(c))) ===
      JSON.stringify(specToNames(spec).river),
  );
  eq('卡组码建局：P1 牌河 5 张', s1.st.p[1].river.length, 5);

  const s2 = GameSession.create(20261022, ['keyA', 'keyB'], ['A', 'B'], ['not-a-deck-code', code]);
  ok('非法卡组码被拒并记录原因', s2.deckRejected[0].length > 0);
  eq('同局另一侧不受影响', s2.deckRejected[1], '');
  eq('被拒侧回默认牌池（默认牌河 3 张）', s2.st.p[0].river.length, 3);
  eq('合法侧照常装载（牌河 5 张）', s2.st.p[1].river.length, 5);

  const s3 = GameSession.create(20261023, ['keyA', 'keyB'], ['A', 'B']);
  eq('无卡组码 → 双方默认牌池', s3.st.p[0].river.length + s3.st.p[1].river.length, 6);
  eq('无卡组码 → 无拒绝记录', s3.deckRejected[0] + s3.deckRejected[1], '');
}

// ================================================================ 结果

// ================================================================ 0. DO 路径解析（房间码）
// 历史 bug：parts[1] 取错下标拿到字面量 'room'，welcome 污染地址栏与邀请链接
{
  eq('房间码解析：标准路径取第三段', roomFromPath('/api/room/ABCD/ws'), 'ABCD');
  eq('房间码解析：小写统一成大写', roomFromPath('/api/room/ab12/ws'), 'AB12');
  eq('房间码解析：非法字符不放行', roomFromPath('/api/room/AB!D/ws'), '');
  eq('房间码解析：短路径不放行', roomFromPath('/ws'), '');
  eq('房间码解析：中间段不会被当成房间码', roomFromPath('/api/room/ws'), '');
}

console.log('\n【掉线 · 20 分钟无操作自动掉线（用户 2026-10-22）】');
{
  eq('超时时长 = 20 分钟', IDLE_TIMEOUT_MS, 20 * 60 * 1000);
  eq('从没收到过消息 → 不踢', idleKickDue(0, Date.now()), false);
  eq('19 分钟 → 不踢', idleKickDue(Date.now() - 19 * 60 * 1000, Date.now()), false);
  eq('20 分钟整 → 踢', idleKickDue(Date.now() - IDLE_TIMEOUT_MS, Date.now()), true);
  eq('超过 20 分钟 → 踢', idleKickDue(Date.now() - 25 * 60 * 1000, Date.now()), true);
  eq('自定义时长也按参数走', idleKickDue(Date.now() - 5 * 60 * 1000, Date.now(), 5 * 60 * 1000), true);
}

console.log('\n【连接 · 玩家连上之前的提问不会永久卡死（2026-10-22 驱动工具抓出）】');
{
  // 建局即开跑：此刻一条连接都没有，第一个提问（抽牌后 升阶/取牌）会挂在
  // "等这个座位连上"上 —— 修好之前它既不在 pending 里，也没有任何东西唤醒它。
  const sess = GameSession.create(20261023, ['c0', 'c1'], ['甲', '乙']);
  await new Promise((r) => setTimeout(r, 80));
  const a = new FakeConn();
  const b = new FakeConn();
  attachAuto(sess, 0, a);
  attachAuto(sess, 1, b);
  sess.bindSeat(0, 'c0', '甲', a.push);
  sess.bindSeat(1, 'c1', '乙', b.push);

  await waitIdle(sess);
  ok('后连上的玩家收到了建局时的提问', a.asks().length + b.asks().length > 0);
  eq('对局继续推进到出牌阶段', sess.st.phase, 'play');
}

console.log('\n【单人 AI · 非法答案重发不丢提问】');
for (const injectKind of ['choice', 'pick'] as const) {
  const code = presetById('preset-burn')!.code;
  const duel = createLocalDuel(code, code, 20261208);
  const human = new StandardAI(20261209, 0);
  let injected = false;
  let resolved = false;
  let injectQid = -1;
  const ai = new AIController(duel, { delay: 0 });
  const originalAnswer = duel.ai.answer.bind(duel.ai);
  duel.ai.answer = (qid: number, value: AnswerValue) => {
    if (!injected && ai.kindForQid(qid) === injectKind) {
      injected = true;
      injectQid = qid;
      const bad = injectKind === 'choice' ? 9999 : [999999];
      originalAnswer(qid, bad as AnswerValue); // 越界值：会话必须重发同一 qid
      return;
    }
    originalAnswer(qid, value);
  };
  duel.human.setHooks({
    onWelcome: () => {},
    onState: (st) => human.noteState(st),
    onAsk: (qid, kind, _p, ctx) => duel.human.answer(qid, human.answer(kind, ctx) as AnswerValue),
    onDice: () => {}, onGameOver: () => {}, onOpp: () => {}, onError: () => {}, onDead: () => {}, onClosed: () => {},
  });

  await new Promise<void>((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const st = duel.session.st;
      const pendingCount = duel.session.pendingCount;
      if (injected && pendingCount === 0 && duel.session.idle) resolved = true;
      if (resolved && st.turn >= 2) {
        clearInterval(timer);
        ok(`非法 ${injectKind} 被重发纠正`, injected && ai.errors.some((e) => e.includes('回答不合法')),
          JSON.stringify(ai.errors));
        ok(`${injectKind} 重发后没有丢失 pending 提问`, pendingCount === 0);
        ok(`${injectKind} 纠正后对局继续推进`, !duel.session.dead, `turn=${st.turn}`);
        ai.stop();
        duel.stop();
        resolve();
        return;
      }
      if (Date.now() - started > 15000 || duel.session.dead) {
        clearInterval(timer);
        ok(`${injectKind} 非法答案恢复超时`, false,
          `injected=${injected} qid=${injectQid} pending=${pendingCount} dead=${duel.session.deadMsg}`);
        ai.stop();
        duel.stop();
        resolve();
        return;
      }
      const view = duel.human.view;
      if (view && duel.session.idle && pendingCount === 0 &&
          view.active === 0 && view.phase === 'play' && view.chain.length === 0) {
        human.noteState(view);
        const intent = human.plan(view);
        if (intent) {
          if (intent.action !== 'endTurn') human.markTried(intent);
          duel.human.intent(intent.action, intent.card, intent.skill);
        }
      }
    }, 10);
    duel.start();
  });
}

console.log('\n【单人 AI · 多种子真实会话终局】');
for (const seed of [20261210, 20261211, 20261212, 20261213]) {
  const code = presetById('preset-burn')!.code;
  const duel = createLocalDuel(code, code, seed);
  const human = new StandardAI(seed ^ 0x5a5a, 0);
  const humanErrors: string[] = [];
  const ai = new AIController(duel, { delay: 0 });
  duel.human.setHooks({
    onWelcome: () => {},
    onState: (st) => human.noteState(st),
    onAsk: (qid, kind, _p, ctx) => duel.human.answer(qid, human.answer(kind, ctx) as AnswerValue),
    onDice: () => {}, onGameOver: () => {}, onOpp: () => {},
    onError: (msg) => humanErrors.push(msg), onDead: (msg) => humanErrors.push(msg), onClosed: () => {},
  });

  await new Promise<void>((resolve) => {
    const started = Date.now();
    let lastIntentAt = 0;
    const timer = setInterval(() => {
      const view = duel.human.view;
      const pending = duel.session.pendingCount;
      if (view?.gameOver != null) {
        clearInterval(timer);
        ok(`种子 ${seed} 正常到达终局`, true);
        ok(`种子 ${seed} 无死会话`, !duel.session.dead, duel.session.deadMsg);
        ok(`种子 ${seed} 无悬挂提问`, pending === 0, `pending=${pending}`);
        ok(`种子 ${seed} 双方无协议/策略错误`, ai.errors.length === 0 && humanErrors.length === 0,
          JSON.stringify({ ai: ai.errors, human: humanErrors }));
        ai.stop();
        duel.stop();
        resolve();
        return;
      }
      if (Date.now() - started > 30000 || duel.session.dead) {
        clearInterval(timer);
        ok(`种子 ${seed} 完整终局`, false,
          `timeout=${Date.now() - started}ms turn=${view?.turn} active=${view?.active} phase=${view?.phase} ` +
          `pending=${pending} idle=${duel.session.idle} dead=${duel.session.deadMsg} ` +
          `ai=${JSON.stringify(ai.errors)} human=${JSON.stringify(humanErrors)}`);
        ai.stop();
        duel.stop();
        resolve();
        return;
      }
      if (view && duel.session.idle && pending === 0 && Date.now() - lastIntentAt > 20 &&
          view.active === 0 && view.phase === 'play' && view.chain.length === 0) {
        human.noteState(view);
        const intent = human.plan(view);
        if (intent) {
          lastIntentAt = Date.now();
          if (intent.action !== 'endTurn') human.markTried(intent);
          duel.human.intent(intent.action, intent.card, intent.skill);
        }
      }
    }, 10);
    duel.start();
  });
}

console.log(`\n${'='.repeat(50)}`);
console.log(`联机测试：通过 ${pass}｜失败 ${fail}`);
if (fail > 0) {
  console.log('\n失败项：');
  for (const f of fails) console.log('  - ' + f);
}
// 多个已结束/悬挂会话仍可能持有自动应答定时器；测试结论已输出，显式退出避免命令挂住。
process.exit(fail > 0 ? 1 : 0);
