/**
 * 对局会话：把引擎 + 两个玩家连接绑在一起，传输无关（Node 测试与
 * Cloudflare Durable Object 共用这一份逻辑）。
 *
 * 驱动模型：
 *   while (!gameOver) { await eng.beginTurn(); 等主动方发 endTurn 意图; await eng.endTurn(); }
 * 出牌/攻击/主动技/共鸣/余烬都是"一次引擎操作"，由意图触发，串行执行。
 *
 * 引擎提问（ask*）通过 RemoteIO 定向发给被问的玩家，等他的 answer。
 * 这正是 io.ts 头注释说的那条路：引擎只管"问"，不管"谁来答" ——
 * 联机时答题的人换成了 WebSocket 对端，引擎一行不用改。
 *
 * 状态下发：每次操作结束、每次提问之前，给双方各发一份**掩码视图**
 * （view.ts：对手手牌/牌堆只留张数，身份抹掉）。
 */

import { Engine, attackTargets, canAttackOutOfTurn } from '../core/rules';
import { saveState, loadState, SaveJSON } from '../core/serialize';
import { DeckSpec, tryImportCode } from '../core/deck';
import { viewOf } from '../core/view';
import { heroActives } from '../core/heroSkills';
import type { GameState } from '../core/state';
import {
  ChoiceCtx,
  DiceInfo,
  EngineIO,
  PickCtx,
  ResponseCtx,
  ResonCtx,
  ScryAnswer,
  ScryCtx,
  TargetCtx,
} from '../core/io';
import { CardId, PlayerId, Target } from '../core/types';
import { AskKind, ClientMsg, ServerMsg } from './protocol';

export type Send = (msg: ServerMsg) => void;

interface PendingQ {
  p: PlayerId;
  kind: AskKind;
  resolve: (v: unknown) => void;
  /** 服务器侧值域校验（防作弊：客户端回的值必须在提问时给出的选项范围内） */
  validate: (v: unknown) => boolean;
}

/**
 * 服务器侧答案校验：客户端是恶意的，任何回答都必须对着提问时的**值域**验一遍。
 * 未通过的拒绝并保持问题挂起 —— 正规 UI 不会触发；拦截的是作弊客户端
 * （比如 pick 对手手牌、response 不在选项里的牌）。
 */
export function validatorFor(kind: AskKind, ctx: unknown): (v: unknown) => boolean {
  const c = (ctx ?? {}) as Record<string, unknown>;
  const arr = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
  switch (kind) {
    case 'resonance':
      return (v) => typeof v === 'boolean';
    case 'choice': {
      const n = arr<unknown>(c.options).length;
      return (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < n;
    }
    case 'response': {
      const ids = new Set(arr<{ card: CardId }>(c.options).map((o) => o.card));
      return (v) => v === null || (typeof v === 'number' && ids.has(v));
    }
    case 'target': {
      const ts = arr<Record<string, unknown>>(c.targets);
      const optional = c.optional === true;
      const sameTarget = (a: unknown, b: Record<string, unknown>): boolean => {
        if (typeof a !== 'object' || a == null) return false;
        const t = a as Record<string, unknown>;
        return t.kind === b.kind && t.player === b.player && t.card === b.card;
      };
      return (v) =>
        (v === null && optional) ||
        (typeof v === 'object' && v != null && ts.some((t) => sameTarget(v, t)));
    }
    case 'pick': {
      const set = new Set(arr<CardId>(c.cards));
      const min = typeof c.min === 'number' ? c.min : 0;
      const max = typeof c.max === 'number' ? c.max : set.size;
      const optional = c.optional === true;
      const zones = c.zones as { quota?: [number, number]; owners?: Record<string, PlayerId> } | undefined;
      return (v) => {
        if (v === null && optional) return true;
        /*
         * 取消的统一表示：客户端「取消」回的是空数组（与本地/热座一致）。
         * optional 的提问必须认它 —— 否则回答被判非法、问题挂在服务端，
         * 而客户端弹窗已关，双方互等就是「操作失败 + 卡死」。
         */
        if (optional && Array.isArray(v) && v.length === 0) return true;
        if (
          !Array.isArray(v) ||
          v.length < min ||
          v.length > max ||
          new Set(v as CardId[]).size !== v.length ||
          !(v as unknown[]).every((x) => typeof x === 'number' && set.has(x as CardId))
        ) return false;
        if (zones?.quota && zones.owners) {
          for (const q of [0, 1] as PlayerId[]) {
            const n = (v as CardId[]).filter((id) => zones.owners![String(id)] === q).length;
            if (n !== zones.quota[q]) return false;
          }
        }
        return true;
      };
    }
    case 'scry': {
      // order + toBottom 必须恰好是 cards 的一个排列（不重不漏）
      const cards = new Set(arr<CardId>(c.cards));
      return (v) => {
        if (v == null || typeof v !== 'object') return false;
        const a = v as { order?: unknown; toBottom?: unknown };
        if (!Array.isArray(a.order) || !Array.isArray(a.toBottom)) return false;
        const all = [...a.order, ...a.toBottom];
        return (
          all.length === cards.size &&
          new Set(all as CardId[]).size === all.length &&
          all.every((x) => typeof x === 'number' && cards.has(x as CardId))
        );
      };
    }
    default:
      return () => true;
  }
}

export class GameSession {
  eng!: Engine;
  st!: GameState;
  seq = 0;
  /** 房间是否已彻底不可用（结算中途断电等） */
  dead = false;
  deadMsg = '';
  /** 双方身份令牌（重连凭据）与昵称 */
  keys: [string, string] = ['', ''];
  names: [string, string] = ['玩家A', '玩家B'];
  /** 双方「对战卡组码」：rematch 沿用；随存档持久化（DO 重启后重开仍用原卡组） */
  deckCodes: [string, string] = ['', ''];
  /** 建局时被拒绝的卡组原因（'' = 通过/未提交）；DO 据此给对应玩家发 error */
  deckRejected: [string, string] = ['', ''];
  /**
   * 主循环位置（存档时一起保存，恢复时决定从哪继续）：
   *  - 'begin'    = 下一步是 beginTurn（上一次 endTurn 已完成）
   *  - 'awaitEnd' = 引擎在出牌阶段，等主动方发 endTurn 意图
   * 恢复对局时靠它续跑主循环 —— 没有它，恢复后重跑 beginTurn 会多抽一次牌。
   */
  loopPhase: 'begin' | 'awaitEnd' = 'begin';

  private conns: [Send | null, Send | null] = [null, null];
  private qid = 0;
  private pending = new Map<number, PendingQ>();
  private busy = false;
  /** 主循环是否已收尾（对局结束 / 重开前的旧会话）。DO 层读它判断能否重开。 */
  ended = false;
  /** 主循环等 endTurn 意图用的 resolver（null = 当前不在等） */
  private waitEnd: (() => void) | null = null;
  /** endTurn 意图早于 waiter 登记到达时先记在这里（竞态兜底） */
  private endTurnSeen: PlayerId | null = null;
  /** 等待掉线玩家重连（RemoteIO 提问目标不在线时挂起） */
  private connWaiters: { p: PlayerId; resolve: () => void }[] = [];
  /** 存档钩子：DO 注入（Node 测试可不注入） */
  persistHook: ((save: SaveJSON) => void) | null = null;

  // ---------------------------------------------------------------- 建局

  /**
   * 开新对局。seed 由调用方生成（服务器随机）。
   *
   * deckCodes = 双方「对战卡组码」（可空，用户构筑，见 core/deck.ts）。
   * 校验就在这层做：非法/缺失 → 该侧回默认牌池，并把原因记进
   * `deckRejected` 供服务器回给该玩家 —— 服务器绝不直接采信客户端卡组。
   */
  static create(
    seed: number,
    keys: [string, string],
    names: [string, string],
    deckCodes?: [string, string],
  ): GameSession {
    const s = new GameSession();
    s.keys = keys;
    s.names = names;
    s.deckCodes = [deckCodes?.[0] ?? '', deckCodes?.[1] ?? ''];
    const decks: [DeckSpec | null, DeckSpec | null] = [null, null];
    for (const p of [0, 1] as PlayerId[]) {
      const code = s.deckCodes[p];
      if (!code) continue;
      const imp = tryImportCode(code);
      if (imp.ok && imp.spec) decks[p] = imp.spec;
      else s.deckRejected[p] = imp.why || '卡组不合法';
    }
    s.eng = new Engine(seed, s.remoteIO(), decks);
    s.st = s.eng.st;
    s.st.timingMode = 'auto';
    s.st.allowUnimplemented = false;
    void s.runLoop();
    return s;
  }

  /** 从存档恢复（DO 被重启后）。返回 null 表示存档不可恢复。 */
  static restore(save: SaveJSON, keys: [string, string], names: [string, string]): GameSession | null {
    if (save.pending != null) return null; // 结算中途断电，无法续跑
    const s = new GameSession();
    s.keys = keys;
    s.names = names;
    s.deckCodes = save.deckCodes ?? ['', ''];
    try {
      s.st = loadState(save);
      s.eng = Engine.fromState(s.st, s.remoteIO());
    } catch {
      return null;
    }
    s.loopPhase = save.loopPhase ?? (s.st.phase === 'play' ? 'awaitEnd' : 'begin');
    if (s.st.gameOver == null) void s.runLoop();
    else s.ended = true;
    return s;
  }

  // ---------------------------------------------------------------- 主循环

  private async runLoop(): Promise<void> {
    while (!this.ended && this.st.gameOver == null) {
      if (this.loopPhase === 'begin') {
        this.busy = true;
        try {
          await this.eng.beginTurn();
        } catch (e) {
          this.fatal(e);
          return;
        } finally {
          this.busy = false;
        }
        if (this.st.gameOver != null || this.ended) break;
        this.loopPhase = 'awaitEnd';
        this.persist();
        // ⚠ 必须广播：回合准备完成是客户端视图从"旧快照"走到"可行动"的唯一信号。
        // 热座模式靠 refresh() 每步重绘；联机的 refresh 是 no-op，漏掉这里
        // 客户端就永远停在提问时刻的 phase=draw 快照，看起来像死机。
        this.broadcastAll();
      }
      // 等主动方（且只在无提问挂起时）发 endTurn
      await new Promise<void>((res) => {
        if (this.endTurnSeen === this.st.active) {
          this.endTurnSeen = null;
          res();
        } else {
          this.waitEnd = res;
        }
      });
      this.waitEnd = null;
      if (this.ended) return;
      // busy 已由 endTurn 意图占住（防"结束回合"与"出牌"在同一个空隙并发）
      try {
        await this.eng.endTurn();
      } catch (e) {
        this.fatal(e);
        return;
      } finally {
        this.busy = false;
      }
      this.loopPhase = 'begin';
      this.persist();
      // 回合切换完成同样要广播（下一位玩家的 beginTurn 快照马上会来，但先让
      // 双方看到"回合已结束"的确定性状态，避免依赖时序猜）
      this.broadcastAll();
    }
    this.ended = true;
    this.broadcastAll();
    if (this.st.gameOver != null) {
      this.pushBoth({ type: 'gameOver', winner: this.st.gameOver });
    }
    this.persist();
  }

  /** 会话是否空闲（无结算中操作、无挂起提问）。测试与 DO 层用。 */
  get idle(): boolean {
    return !this.dead && !this.busy && this.pending.size === 0;
  }

  /** 当前挂起提问数量；只读诊断，供单机调度与故障测试使用。 */
  get pendingCount(): number {
    return this.pending.size;
  }

  private fatal(e: unknown): void {
    this.dead = true;
    this.deadMsg = `服务器结算出错：${(e as Error)?.message ?? String(e)}`;
    this.pushBoth({ type: 'dead', msg: this.deadMsg });
    this.persist();
  }

  // ---------------------------------------------------------------- 连接

  seatOf(key: string): PlayerId | null {
    if (key && key === this.keys[0]) return 0;
    if (key && key === this.keys[1]) return 1;
    return null;
  }

  /** 空座位编号，没有则 null（满员） */
  freeSeat(): PlayerId | null {
    if (!this.keys[0]) return 0;
    if (!this.keys[1]) return 1;
    return null;
  }

  /** 登记/更新一个座位（首连分配 key，重连校验 key） */
  bindSeat(seat: PlayerId, key: string, name: string, send: Send): void {
    this.keys[seat] = key;
    this.names[seat] = name || this.names[seat];
    this.conns[seat] = send;
    const opp = (seat === 0 ? 1 : 0) as PlayerId;
    /*
     * 有提问在「等这个座位连上」→ 现在放行。
     *
     * RemoteIO.ask() 在 conns[p] 为空时会先挂起（那时还没 qid，不在 pending 里）；
     * 这些挂起项此前**没有任何地方唤醒** —— 建局瞬间就发起的提问（第一个回合
     * 「抽牌后 升阶/取牌」）碰上玩家还在握手，就会永久卡住整局。
     * 2026-10-22 由联机驱动工具（tests/net-drive.ts）抓出来的。
     */
    const waiters = this.connWaiters.filter((w) => w.p === seat);
    this.connWaiters = this.connWaiters.filter((w) => w.p !== seat);
    for (const w of waiters) w.resolve();
    // 有挂着等这个玩家的提问 → 重发（断线重连场景）
    for (const [qid, q] of this.pending) {
      if (q.p === seat) this.reissueAsk(qid, q);
    }
    this.broadcastAll();
    this.send(seat, { type: 'opp', online: this.hasConn(opp), name: this.names[opp] });
    this.send(opp, { type: 'opp', online: true, name: this.names[seat] });
  }

  unbindSeat(seat: PlayerId): void {
    this.conns[seat] = null;
    const opp = (seat === 0 ? 1 : 0) as PlayerId;
    this.send(opp, { type: 'opp', online: false, name: this.names[seat] });
  }

  /** 仅当座位仍绑定到 send 时解绑；重连后的旧连接关闭不得清掉新连接。 */
  unbindSeatIfCurrent(seat: PlayerId, send: Send): void {
    if (this.conns[seat] !== send) return;
    this.unbindSeat(seat);
  }

  hasConn(seat: PlayerId): boolean {
    return this.conns[seat] != null;
  }

  // ---------------------------------------------------------------- 消息入口

  onMessage(seat: PlayerId, msg: ClientMsg): void {
    if (this.dead) return;
    switch (msg.type) {
      case 'answer':
        this.onAnswer(seat, msg.qid, msg.value);
        return;
      case 'intent':
        this.onIntent(seat, msg);
        return;
      case 'rematch':
        // 重开由 DO 层处理（要换 seed 重建会话），这里忽略
        return;
      default:
        return;
    }
  }

  private onAnswer(seat: PlayerId, qid: number, value: unknown): void {
    const q = this.pending.get(qid);
    if (!q) {
      this.send(seat, { type: 'error', msg: '该问题已失效（可能已回答或已过期）' });
      return;
    }
    if (q.p !== seat) {
      // 认知隔离的最后一道闸：不是问你的问题，回答无效
      this.send(seat, { type: 'error', msg: '这个问题不是问你的' });
      return;
    }
    if (!q.validate(value)) {
      // 作弊/客户端 bug：拒绝但不结束问题，把提问重发一遍让对方重新作答。
      // 只发 error 不重发的话，客户端已经把弹窗关掉、不会再发答案 —— 那就死锁了。
      this.send(seat, { type: 'error', msg: '回答不合法（不在可选范围内），请重新选择' });
      this.reissueAsk(qid, q);
      return;
    }
    this.pending.delete(qid);
    q.resolve(value);
    // 回答驱动了后续结算；操作结束处统一广播
  }

  private onIntent(seat: PlayerId, msg: Extract<ClientMsg, { type: 'intent' }>): void {
    if (this.ended || this.st.gameOver != null) {
      this.send(seat, { type: 'error', msg: '对局已结束' });
      return;
    }
    const st = this.st;
    switch (msg.action) {
      /*
       * 时点模式（自动 / 手动 / 关闭，一键循环）：这是全桌共享设置，任一玩家都可以切换。
       * 只改引擎状态并广播视图，不进连锁、不占 busy 通道。
       */
      case 'timing': {
        if (this.busy) {
          this.send(seat, { type: 'error', msg: this.busyMsg(seat) });
          return;
        }
        st.timingMode = msg.skill === 'manual' ? 'manual' : msg.skill === 'off' ? 'off' : 'auto';
        this.broadcastAll();
        return;
      }
      case 'endTurn': {
        if (this.busy) {
          this.send(seat, { type: 'error', msg: this.busyMsg(seat) });
          return;
        }
        if (st.active !== seat) {
          this.send(seat, { type: 'error', msg: '现在不是你的回合' });
          return;
        }
        this.busy = true; // 占住结算通道：loop 醒来后跑 endTurn，结束时释放
        if (this.waitEnd) {
          const w = this.waitEnd;
          this.waitEnd = null;
          w();
        } else {
          this.endTurnSeen = seat;
        }
        return;
      }
      case 'play': {
        if (!this.requireIdle(seat)) return;
        const card = msg.card!;
        if (!st.p[seat].hand.includes(card)) {
          this.send(seat, { type: 'error', msg: '这张牌不在你手里' });
          return;
        }
        void this.runOp(seat, '出牌', () => this.eng.playCard(card));
        return;
      }
      case 'attack': {
        if (!this.requireIdle(seat)) return;
        /*
         * 不是回合玩家也能攻击的唯一来源是【青行灯】聚神。
         * 必须在这里把 attacker 钉死成 seat —— 否则非回合玩家发攻击意图，
         * Engine.attack() 会默认用 st.active，等于让对手替你挥刀。
         */
        const outOfTurn = seat !== st.active;
        if (outOfTurn && !canAttackOutOfTurn(st, seat)) {
          this.send(seat, { type: 'error', msg: '现在不是你的回合，不能攻击' });
          return;
        }
        void this.runOp(seat, '攻击', async () => {
          const { targets, labels } = attackTargets(st, seat);
          if (targets.length === 0) {
            st.say('没有可攻击的目标');
            return;
          }
          const t = await this.io.askTarget(seat, {
            title: '攻击哪个目标？',
            targets,
            labels,
            optional: false,
          });
          if (t) await this.eng.attack(t, outOfTurn ? { attacker: seat } : undefined);
        });
        return;
      }
      case 'active': {
        if (!this.requireIdle(seat)) return;
        const card = msg.card!;
        if (!st.p[seat].field.includes(card)) {
          this.send(seat, { type: 'error', msg: '这张牌不在你的场上' });
          return;
        }
        void this.runOp(seat, '主动技', () => this.eng.useActive(card));
        return;
      }
      case 'hero': {
        if (!this.requireIdle(seat)) return;
        const skill = msg.skill ?? '';
        // 只认自己英雄**有**的技能：客户端可以乱发，服务器不能跟着乱跑
        const owns = heroActives(st, seat).some((s) => s.name === skill);
        if (!owns) {
          this.send(seat, { type: 'error', msg: `你的英雄没有主动技「${skill}」` });
          return;
        }
        void this.runOp(seat, '英雄技能', () => this.eng.useHeroSkill(seat, skill));
        return;
      }
      case 'resonance': {
        if (!this.requireIdle(seat)) return;
        const card = msg.card!;
        if (!st.p[seat].river.includes(card)) {
          this.send(seat, { type: 'error', msg: '这张牌不在你的牌河里' });
          return;
        }
        void this.runOp(seat, '共鸣', () => this.eng.activateResonance(card));
        return;
      }
      case 'ember': {
        if (!this.requireIdle(seat)) return;
        const card = msg.card!;
        if (!st.p[seat].grave.includes(card)) {
          this.send(seat, { type: 'error', msg: '这张牌不在你的墓地里' });
          return;
        }
        void this.runOp(seat, '余烬', () => this.eng.activateEmber(card));
        return;
      }
    }
  }

  private requireIdle(seat: PlayerId): boolean {
    if (this.busy) {
      this.send(seat, { type: 'error', msg: this.busyMsg(seat) });
      return false;
    }
    return true;
  }

  private async runOp(seat: PlayerId, label: string, fn: () => Promise<unknown>): Promise<void> {
    this.busy = true;
    try {
      await fn();
    } catch (e) {
      this.st.say(`⚠ ${label}出错：${(e as Error)?.message ?? String(e)}`);
    } finally {
      this.busy = false;
      this.broadcastAll();
      this.persist();
    }
  }

  // ---------------------------------------------------------------- RemoteIO

  private io!: EngineIO;

  /** 引擎提问的远端实现：定向发给被问的玩家，等他的 answer */
  private remoteIO(): EngineIO {
    if (this.io) return this.io;
    const ask = async <T>(p: PlayerId, kind: AskKind, ctx: unknown): Promise<T> => {
      if (!this.conns[p]) {
        await new Promise<void>((res) => this.connWaiters.push({ p, resolve: res }));
        // 重连时 bindSeat 已经重发过挂起问题；这里继续排队等新提问
      }
      const qid = ++this.qid;
      const msg: ServerMsg = { type: 'ask', qid, kind, p, ctx } as ServerMsg;
      const value = await new Promise<unknown>((resolve) => {
        this.pending.set(qid, { p, kind, resolve, validate: validatorFor(kind, ctx) });
        // 提问前广播：被问的人看到提问时刻的状态；对方看到「对方思考中」
        this.broadcastAll();
        this.send(p, msg);
        this.lastAsk = { qid, msg };
        this.persistPending(qid, p, kind);
      });
      if (this.lastAsk?.qid === qid) this.lastAsk = null;
      this.broadcastAll();
      return value as T;
    };
    this.io = {
      refresh: () => {
        /* 引擎每步状态变化都会调；广播收口在操作结束/提问前，避免刷屏 */
      },
      askResponse: (p, ctx) => ask<CardId | null>(p, 'response', ctx),
      askResonance: (p, ctx) => ask<boolean>(p, 'resonance', ctx),
      askTarget: (p, ctx) => ask<Target | null>(p, 'target', ctx),
      askPick: (p, ctx) => ask<CardId[]>(p, 'pick', ctx),
      askChoice: (p, ctx) => ask<number>(p, 'choice', ctx),
      askScry: (p, ctx) => ask<ScryAnswer>(p, 'scry', ctx),
      onDice: (info: DiceInfo) => {
        // 骰面是公开信息：双方都播
        this.pushBoth({ type: 'dice', info });
      },
    };
    return this.io;
  }

  private reissueAsk(qid: number, q: PendingQ): void {
    // 重连重发：重发最后一条已知问题（引擎一次只挂一个提问，qid 匹配即重发；
    // 已回答的问题在 ask() 收尾时清掉 lastAsk，不会误发）
    const la = this.lastAsk;
    if (la && la.qid === qid) this.send(q.p, la.msg);
  }

  private lastAsk: { qid: number; msg: ServerMsg } | null = null;

  private persistPending(qid: number, p: PlayerId, kind: AskKind): void {
    if (!this.persistHook) return;
    const save = saveState(this.st);
    save.pending = { qid, p, kind };
    save.loopPhase = this.loopPhase;
    this.persistHook(save);
  }

  persist(): void {
    if (!this.persistHook || this.dead) return;
    const save = saveState(this.st);
    save.loopPhase = this.loopPhase;
    save.deckCodes = this.deckCodes;
    this.persistHook(save);
  }

  // ---------------------------------------------------------------- 广播

  private send(seat: PlayerId, msg: ServerMsg): void {
    this.conns[seat]?.(msg);
  }

  private pushBoth(msg: ServerMsg): void {
    for (const seat of [0, 1] as PlayerId[]) this.send(seat, msg);
  }

  /** 给双方各发一份掩码视图 */
  broadcastAll(): void {
    if (this.dead && this.st == null) return;
    const seq = ++this.seq;
    // 此刻正被提问的座位：对方界面据此常驻「对方思考中」（用户 2026-10-22）
    let thinking: PlayerId | null = null;
    for (const q of this.pending.values()) {
      thinking = q.p;
      break;
    }
    for (const seat of [0, 1] as PlayerId[]) {
      if (!this.conns[seat]) continue;
      const view = viewOf(this.st, seat);
      this.send(seat, {
        type: 'state',
        seq,
        view,
        logTotal: this.st.log.length,
        gameOver: this.st.gameOver,
        ended: this.ended,
        thinking,
      });
    }
  }

  /**
   * 结算中把动作挡回去时用哪句话：
   * 对方正在答题 →「对方思考中」（不是引擎卡了）；问的是你 → 先处理提问；其余 → 结算中。
   */
  private busyMsg(seat: PlayerId): string {
    for (const q of this.pending.values()) {
      return q.p === seat ? '请先处理当前的提问' : '对方思考中，请稍候';
    }
    return '引擎正在结算，请稍候';
  }
}
