/**
 * GameDO：一局游戏 = 一个 Durable Object 实例。
 *
 * 房间码 → idFromName(房间码)，两台设备连同一个 DO。
 * 职责：
 *  - 座位分配与重连凭据（playerKey）
 *  - 把 WebSocket 消息转成会话调用（会话逻辑全在 net/session.ts，传输无关）
 *  - 存档：每次操作结束后把状态写进 DO 存储（DO 被重启可恢复）
 *  - 重开一局（rematch）
 *
 * 不用 WebSocket 休眠 API：开着连接的 DO 常驻内存（回合制流量极低，
 * 时长计费可接受），换来的是引擎异步调用栈不丢 —— 中途提问不需要
 * 可恢复的检查点机制。
 */

import { GameSession, type Send } from '../net/session';
import { ClientMsg, ServerMsg } from '../net/protocol';
import type { SaveJSON } from '../core/serialize';
import type { PlayerId } from '../core/types';

export interface Env {
  GAME: DurableObjectNamespace;
  /**
   * Cloudflare 静态资源绑定（wrangler.jsonc 的 `assets`）。
   * 英雄立绘/头像/大厅背景走这里下发 —— 不内嵌进脚本（内嵌会撞体积上限）。
   */
  ASSETS: Fetcher;
}

interface Conn {
  ws: WebSocket;
  seat: PlayerId | null;
  key: string;
  name: string;
  room: string;
  /** 固定引用：会话解绑时用它确认当前座位仍属于这条连接。 */
  send: Send;
}

function randomKey(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

function randomSeed(): number {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % 0x7fffffff;
}

function roomCode(): string {
  // 4 位大写字母数字（去掉易混的 0/O/1/I）
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return [...buf].map((n) => alphabet[n % alphabet.length]).join('');
}

/**
 * 从 WebSocket 路径解析房间码：/api/room/<CODE>/ws → CODE。
 *
 * ⚠ 曾经这里取错下标拿到字面量 'room'，welcome 把它发给客户端 →
 * 地址栏被重写成 ?room=room → 刷新进了名叫 ROOM 的另一个房间。
 * 抽成纯函数就是为了这一条能被单测锁住。
 */
export function roomFromPath(pathname: string): string {
  const parts = pathname.split('/').filter(Boolean);
  // ['api', 'room', '<CODE>', 'ws'] —— 大小写与 worker 侧 idFromName(toUpperCase) 保持一致
  const code = (parts.length >= 4 && parts[1] === 'room' ? parts[2] : '').toUpperCase();
  return /^[A-Z0-9]{3,8}$/.test(code) ? code : '';
}

/**
 * 无操作自动掉线（用户 2026-10-22 定稿：20 分钟）。
 *
 * 此前的设计只有"关页面/断网"才掉线（ws close → unbindSeat）——开着页面
 * 不操作会一直占着房间，对手只能干等。现在：一个座位 20 分钟没有任何消息
 * （出牌/回答/切换时点…都算"操作"）就视为掉线 —— 给对方走既有的
 * "已掉线，等待重连"，并把空闲方连接礼貌关闭；对方凭 playerKey
 * 重新进房间就能回座（与刷新页面同一条路）。
 */
export const IDLE_TIMEOUT_MS = 20 * 60 * 1000;

/** 这个座位现在是否因超时该被踢。`lastSeen` = 最后一次收到消息的时间（0 = 没有过消息，不踢） */
export function idleKickDue(lastSeen: number, now: number, timeoutMs: number = IDLE_TIMEOUT_MS): boolean {
  return lastSeen > 0 && now - lastSeen >= timeoutMs;
}

export class GameDO {
  private ctx: DurableObjectState;
  private sess: GameSession | null = null;
  private conns = new Set<Conn>();
  /** 新房等待区：第一个进来的玩家先坐这里，第二个人到了才开局 */
  private pending: { conn: Conn; key: string; name: string; deck: string } | null = null;
  /** 存档写盘串行化（引擎操作是异步的，写盘不能乱序） */
  private saveChain: Promise<unknown> = Promise.resolve();
  /** 每个座位最后一次收到消息的时间戳（0 = 还没消息过）；无操作掉线巡视用 */
  private lastSeen: [number, number] = [0, 0];
  /** 空闲巡视定时器（开着连接的 DO 常驻内存，内存定时器就够；没有活连接时停掉） */
  private idleWatch: ReturnType<typeof setInterval> | null = null;

  constructor(ctx: DurableObjectState, _env: Env) {
    this.ctx = ctx;
  }

  // ---------------------------------------------------------------- 存档

  private async loadSave(): Promise<{ save: SaveJSON | null; keys: [string, string]; names: [string, string] }> {
    const save = ((await this.ctx.storage.get<SaveJSON>('save')) ?? null) as SaveJSON | null;
    const meta = (await this.ctx.storage.get<{ keys: [string, string]; names: [string, string] }>('meta')) ?? {
      keys: ['', ''],
      names: ['玩家A', '玩家B'],
    };
    return { save, keys: meta.keys, names: meta.names };
  }

  private lastSave: SaveJSON | null = null;

  private attachPersistence(sess: GameSession): void {
    sess.persistHook = (save) => {
      this.lastSave = save;
      this.saveChain = this.saveChain.then(() => this.ctx.storage.put('save', save));
    };
  }

  // ---------------------------------------------------------------- 无操作掉线巡视

  private touchSeat(seat: PlayerId): void {
    this.lastSeen[seat] = Date.now();
  }

  private ensureIdleWatch(): void {
    if (this.idleWatch != null) return;
    // 30 秒扫一次：既做无操作踢人，也顺手给每条连接发心跳 ——
    // 客户端定时器在后台标签页会被浏览器节流，服务器这半边不能省。
    this.idleWatch = setInterval(() => this.checkIdle(), 30_000);
  }

  private stopIdleWatch(): void {
    if (this.idleWatch == null) return;
    clearInterval(this.idleWatch);
    this.idleWatch = null;
  }

  /**
   * 踢掉超时不操作的座位：先礼貌通知，再关连接。
   * 关连接会触发既有的 close 监听 → unbindSeat → 对方收到"已掉线，等待重连"，
   * 和被踢者自己刷新页面走的是同一条清理路径。
   */
  private checkIdle(): void {
    const now = Date.now();
    let live = false;
    for (const conn of this.conns) {
      if (conn.seat == null) continue;
      live = true;
      this.send(conn, { type: 'pong' }); // 保活帧（客户端忽略）
      if (!idleKickDue(this.lastSeen[conn.seat], now)) continue;
      this.send(conn, {
        type: 'error',
        msg: '长时间未操作，已与对局断开连接（重新打开房间链接即可回座）',
      });
      try {
        conn.ws.close(1000, 'idle timeout');
      } catch {
        /* 连接已坏，close 事件会清理 */
      }
    }
    // 没有活连接就没必要继续巡视（计费与唤醒都省）
    if (!live) this.stopIdleWatch();
  }

  // ---------------------------------------------------------------- 生命周期

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/ws') && request.headers.get('Upgrade') === 'websocket') {
      // 房间码取自路径（/api/room/<CODE>/ws），回给 welcome 用
      return this.handleWs(request, roomFromPath(url.pathname));
    }
    return new Response('expected websocket', { status: 400 });
  }

  private handleWs(_request: Request, room: string): Response {
    const pair = new WebSocketPair();
    const conn: Conn = { ws: pair[1], seat: null, key: '', name: '', room, send: () => {} };
    conn.send = (msg) => this.send(conn, msg);
    this.conns.add(conn);
    (pair[1] as WebSocketLike).accept();
    pair[1].addEventListener('message', (ev: MessageEvent) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(String(ev.data)) as ClientMsg;
      } catch {
        return;
      }
      void this.onClientMsg(conn, msg);
    });
    const cleanup = (): void => {
      this.conns.delete(conn);
      if (this.pending && this.pending.conn === conn) this.pending = null;
      // 与 bindSeat 时相同的发送器引用；旧 socket 关闭时不会匹配新连接。
      if (conn.seat != null && this.sess) {
        this.sess.unbindSeatIfCurrent(conn.seat, conn.send);
      }
    };
    pair[1].addEventListener('close', cleanup);
    pair[1].addEventListener('error', cleanup);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private send(conn: Conn, msg: ServerMsg): void {
    try {
      if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
    } catch {
      /* 连接已坏，close 事件会清理 */
    }
  }

  private async onClientMsg(conn: Conn, msg: ClientMsg): Promise<void> {
    // 心跳只保活，不算「操作」—— 否则 20 分钟无操作踢人永远不会触发
    if (msg.type === 'ping') {
      this.send(conn, { type: 'pong' });
      return;
    }
    // 任何消息都算"操作"：刷新无操作掉线的计时
    if (conn.seat != null) this.touchSeat(conn.seat);
    this.ensureIdleWatch();
    if (msg.type === 'hello') {
      await this.onHello(conn, msg.playerKey ?? '', msg.name ?? '', msg.deck ?? '');
      return;
    }
    if (!this.sess || conn.seat == null) return;
    if (msg.type === 'rematch') {
      await this.onRematch();
      return;
    }
    this.sess.onMessage(conn.seat, msg);
  }

  private async onHello(conn: Conn, key: string, name: string, deck: string): Promise<void> {
    if (!this.sess) {
      const { save, keys, names } = await this.loadSave();
      if (save) {
        // 旧局恢复
        this.sess = GameSession.restore(save, keys, names);
        if (!this.sess) {
          this.send(conn, { type: 'dead', msg: '服务器在结算中途重启过，这局无法续跑了。请回大厅重开一局。' });
          return;
        }
        this.attachPersistence(this.sess);
        this.lastSave = save;
      } else if (this.pending == null) {
        // 新房第一位：先坐等待区，不开局
        if (!key) key = randomKey();
        this.pending = { conn, key, name: name || '玩家A', deck };
        conn.seat = 0;
        conn.key = key;
        conn.name = this.pending.name;
        this.send(conn, {
          type: 'welcome',
          seat: 0,
          playerKey: key,
          room: conn.room,
          resumed: false,
          name: conn.name,
        });
        this.send(conn, { type: 'opp', online: false, name: '等待中…' });
        return;
      } else if (this.pending.conn === conn) {
        /*
         * 同一个连接重复 hello：重发 welcome。
         * 只认连接不认 key —— 第一位玩家清了 localStorage 后重发 hello（key=''）
         * 不能被当成第二位玩家开局，否则一个连接占满两个座位、房间废掉。
         */
        this.send(conn, {
          type: 'welcome',
          seat: 0,
          playerKey: key,
          room: conn.room,
          resumed: false,
          name: this.pending.name,
        });
        return;
      } else {
        // 第二位到了：两人都在，开局。
        // 若等待区的连接已死（页面刷新留下的僵尸占位），让新连接顶替它
        if (this.pending.conn.ws.readyState !== WebSocket.OPEN) {
          key = this.pending.key; // 沿用原 key：刷新页面的同一个人回到原座位
          this.pending = { conn, key, name: name || this.pending.name, deck };
          conn.seat = 0;
          conn.key = key;
          conn.name = this.pending.name;
          this.send(conn, {
            type: 'welcome',
            seat: 0,
            playerKey: key,
            room: conn.room,
            resumed: true,
            name: conn.name,
          });
          return;
        }
        const first = this.pending;
        this.pending = null;
        const keys: [string, string] = [first.key, key || randomKey()];
        const names: [string, string] = [first.name, name || '玩家B'];
        // 双方各用自己的「对战卡组」（用户构筑）；校验在 GameSession.create 里做，
        // 不合法的一侧回默认牌池，并把原因回给该玩家（不静默降级）
        this.sess = GameSession.create(randomSeed(), keys, names, [first.deck, deck]);
        if (this.sess.deckRejected[0]) {
          this.send(first.conn, {
            type: 'error',
            msg: `对战卡组未通过校验（${this.sess.deckRejected[0]}），本局使用默认牌池`,
          });
        }
        if (this.sess.deckRejected[1]) {
          this.send(conn, {
            type: 'error',
            msg: `对战卡组未通过校验（${this.sess.deckRejected[1]}），本局使用默认牌池`,
          });
        }
        this.attachPersistence(this.sess);
        void this.ctx.storage.put('meta', { keys: this.sess.keys, names: this.sess.names });
        // 座位绑定 + welcome（先给第一位补发座位确认，再走 bindSeat 的正式路径）
        first.conn.seat = 0;
        first.conn.key = keys[0];
        first.conn.name = names[0];
        conn.seat = 1;
        conn.key = keys[1];
        conn.name = names[1];
        this.send(first.conn, { type: 'opp', online: true, name: names[1] });
        this.send(conn, {
          type: 'welcome',
          seat: 1,
          playerKey: keys[1],
          room: conn.room,
          resumed: false,
          name: names[1],
        });
        this.sess.bindSeat(0, keys[0], names[0], first.conn.send);
        this.sess.bindSeat(1, keys[1], names[1], conn.send);
        return;
      }
    }

    const sess = this.sess;

    // 座位：key 匹配 → 重连；否则占空位
    let seat = sess.seatOf(key);
    let resumed = true;
    if (seat == null) {
      seat = sess.freeSeat();
      if (seat == null) {
        this.send(conn, { type: 'roomfull' });
        return;
      }
      resumed = false;
      key = key || randomKey();
    }
    conn.seat = seat;
    conn.key = key;
    conn.name = name || sess.names[seat];

    sess.bindSeat(seat, key, conn.name, conn.send);
    void this.ctx.storage.put('meta', { keys: sess.keys, names: sess.names });
    this.send(conn, {
      type: 'welcome',
      seat,
      playerKey: key,
      room: conn.room,
      resumed,
      name: sess.names[seat],
    });
  }

  private async onRematch(): Promise<void> {
    if (!this.sess || !this.sess.ended) return;
    const old = this.sess;
    const names: [string, string] = [old.names[0], old.names[1]];
    const keys: [string, string] = [old.keys[0], old.keys[1]];
    // 清存档换新局
    await this.ctx.storage.deleteAll();
    this.lastSave = null;
    // rematch 沿用本局双方的对战卡组（存档里带的 deckCodes）
    const sess = GameSession.create(randomSeed(), keys, names, old.deckCodes);
    this.attachPersistence(sess);
    this.sess = sess;
    // 把现有连接重新绑到新会话
    for (const c of this.conns) {
      if (c.seat == null) continue;
      const seat = c.seat;
      sess.bindSeat(seat, keys[seat], names[seat], (m) => this.send(c, m));
      this.send(c, { type: 'welcome', seat, playerKey: keys[seat], room: c.room, resumed: false, name: names[seat] });
    }
    void this.ctx.storage.put('meta', { keys: sess.keys, names: sess.names });
  }
}
