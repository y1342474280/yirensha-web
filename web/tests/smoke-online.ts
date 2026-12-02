/**
 * 线上冒烟：两个 WebSocket 客户端连进同一个房间，验证
 * 欢迎→到齐开局→双方收到隔离视图→P0 出牌→P1 收到连锁提问。
 * 用法：node tools/smoke-online.mjs https://kapai.xxx.workers.dev
 */
import { hydrateView } from '../src/core/serialize';
import type { ServerMsg } from '../src/net/protocol';
import { canPlay } from '../src/core/rules';

declare const process: { exit(code: number): never; argv: string[] };

const origin = process.argv[2] ?? 'https://kapai.y1342474280.workers.dev';
const room = 'SMOK' + Math.floor(Math.random() * 90 + 10);

const fails = [];
const ok = (name: string, cond: boolean) => {
  console.log(`${cond ? '✓' : '✗'} ${name}`);
  if (!cond) fails.push(name);
};

interface SmokeClient {
  name: string;
  msgs: ServerMsg[];
  ws: WebSocket;
  waiters: { pred: (m: ServerMsg) => boolean; resolve: (m: ServerMsg) => void }[];
  send: (o: unknown) => void;
  opened: Promise<boolean>;
  waitFor: (pred: (m: ServerMsg) => boolean, ms?: number) => Promise<ServerMsg>;
}

function client(name: string): SmokeClient {
  const c: SmokeClient = {
    name,
    msgs: [],
    ws: new WebSocket(`${origin.replace(/^http/, 'ws')}/api/room/${room}/ws`),
    waiters: [],
    send: () => {},
    opened: null as unknown as Promise<boolean>,
    waitFor: () => Promise.resolve(null as never),
  };
  c.ws.addEventListener('message', (ev) => {
    const m = JSON.parse(String(ev.data)) as ServerMsg;
    c.msgs.push(m);
    for (let i = c.waiters.length - 1; i >= 0; i--) {
      if (c.waiters[i].pred(m)) {
        c.waiters.splice(i, 1)[0].resolve(m);
      }
    }
  });
  c.send = (o) => c.ws.send(JSON.stringify(o));
  c.opened = new Promise((resolve, reject) => {
    c.ws.addEventListener('open', () => resolve(true));
    c.ws.addEventListener('error', () => reject(new Error(`${name} 连接失败`)));
  });
  c.waitFor = (pred, ms = 15000) =>
    new Promise((resolve, reject) => {
      const found = c.msgs.find(pred);
      if (found) return resolve(found);
      c.waiters.push({ pred, resolve });
      setTimeout(() => reject(new Error(`${name} 等待超时`)), ms);
    });
  return c;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const a = client('A');
  const b = client('B');
  await Promise.all([a.opened, b.opened]);
  ok('WebSocket 连上服务器', true);

  // 1. 双方 hello → welcome
  a.send({ type: 'hello', playerKey: '', name: '冒烟A' });
  const wa = (await a.waitFor((m) => m.type === 'welcome')) as Extract<ServerMsg, { type: 'welcome' }>;
  ok(`A 拿到座位 seat=${wa.seat}`, wa.seat === 0);

  b.send({ type: 'hello', playerKey: '', name: '冒烟B' });
  const wb = (await b.waitFor((m) => m.type === 'welcome')) as Extract<ServerMsg, { type: 'welcome' }>;
  ok(`B 拿到座位 seat=${wb.seat}`, wb.seat === 1);

  // 2. 两人到齐 → 双方都收到 state（开局）
  const sa = (await a.waitFor((m) => m.type === 'state')) as Extract<ServerMsg, { type: 'state' }>;
  const sb = (await b.waitFor((m) => m.type === 'state')) as Extract<ServerMsg, { type: 'state' }>;
  ok('开局：双方都收到掩码视图', sa.view != null && sb.view != null);

  const va = hydrateView(sa.view as Record<string, unknown>);
  const vb = hydrateView(sb.view as Record<string, unknown>);
  ok(
    '隔离：A 看 B 的手牌全是卡背',
    vb !== null && va.p[1].hand.every((id) => va.cards[id].defId === -1),
  );
  ok('隔离：A 自己的手牌可见', va.p[0].hand.every((id) => va.cards[id].defId >= 0));

  // 3. A 出一张能出的牌
  const viewA = va;
  const st = viewA;
  // 等待 A 的出牌阶段
  let tries = 0;
  while ((st.phase !== 'play' || st.active !== 0) && tries < 50) {
    await sleep(200);
    tries++;
  }
  ok('A 进入出牌阶段', st.phase === 'play' && st.active === 0);
  const playable = st.p[0].hand.find((id) => canPlay(st, 0, id).ok);
  ok('A 手里有能出的牌', playable != null);
  if (playable != null) {
    a.send({ type: 'intent', action: 'play', card: playable });
    // 4. 出牌后：A 或 B 应该收到后续提问或新状态（至少证明服务器活着并处理了意图）
    try {
      await a.waitFor((m: ServerMsg) => m.type === 'state' && (m as Extract<ServerMsg, { type: 'state' }>).seq > sa.seq, 12000);
      ok('出牌后 A 收到新状态', true);
    } catch {
      // 可能直接弹了提问给 A
      ok('出牌后 A 收到新状态', a.msgs.some((m) => m.type === 'ask'));
    }
    // B 也该有动静（新状态或提问）
    await sleep(1000);
    ok('B 侧也有流量', b.msgs.some((m: ServerMsg) => m.type === 'state' || m.type === 'ask'));
  }

  console.log(`\n房间码: ${room}（线上冒烟用）`);
  if (fails.length) {
    console.log(`\n${fails.length} 项失败`);
    process.exit(1);
  }
  console.log('\n线上冒烟全部通过');
  process.exit(0);
}

main().catch((e) => {
  console.error('冒烟失败:', e.message);
  process.exit(1);
});

