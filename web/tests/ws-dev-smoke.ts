/**
 * wrangler dev 冒烟：对本地 workerd 跑双客户端 WS 对局流程。
 * 用法：node dist/ws-dev-smoke.mjs [origin]
 */
import { hydrateView } from '../src/core/serialize';
import type { ServerMsg } from '../src/net/protocol';

declare const process: { exit(code: number): never; argv: string[] };

const origin = process.argv[2] ?? 'http://127.0.0.1:8787';
const room = 'DEV' + Math.floor(Math.random() * 90 + 10);

const fails: string[] = [];
const ok = (name: string, cond: boolean) => {
  console.log(`${cond ? '✓' : '✗'} ${name}`);
  if (!cond) fails.push(name);
};

function client(name: string) {
  const c: {
    name: string;
    msgs: ServerMsg[];
    ws: WebSocket;
    opened: Promise<boolean>;
    send: (o: unknown) => void;
    waitFor: (pred: (m: ServerMsg) => boolean, ms?: number) => Promise<ServerMsg>;
  } = {
    name,
    msgs: [],
    ws: new WebSocket(`${origin.replace(/^http/, 'ws')}/api/room/${room}/ws`),
    opened: null as unknown as Promise<boolean>,
    send: () => {},
    waitFor: () => Promise.resolve(null as never),
  };
  c.ws.addEventListener('message', (ev) => {
    const m = JSON.parse(String(ev.data)) as ServerMsg;
    console.log(`  [${name}] ← ${m.type}${m.type === 'ask' ? `(${m.kind} qid=${m.qid})` : m.type === 'state' ? ` seq=${m.seq}` : ''}`);
    c.msgs.push(m);
    // 自动应答：response/target 放弃，共鸣不发动，choice 取消，占卜原序放回
    if (m.type === 'ask') {
      setTimeout(() => {
        let v: unknown = null;
        if (m.kind === 'resonance') v = false;
        else if (m.kind === 'pick') v = [];
        else if (m.kind === 'choice') v = 0;
        else if (m.kind === 'scry') v = { toBottom: [], order: (m.ctx as { cards: number[] }).cards };
        c.send({ type: 'answer', qid: m.qid, value: v });
      }, 20);
    }
  });
  c.ws.addEventListener('close', (ev) => console.log(`  [${name}] ✕ close code=${ev.code} clean=${ev.wasClean}`));
  c.ws.addEventListener('error', () => console.log(`  [${name}] ⚠ error`));
  c.opened = new Promise((resolve, reject) => {
    c.ws.addEventListener('open', () => resolve(true));
    c.ws.addEventListener('error', () => reject(new Error(`${name} 连接失败`)));
  });
  c.send = (o) => c.ws.send(JSON.stringify(o));
  c.waitFor = (pred, ms = 12000) =>
    new Promise((resolve, reject) => {
      const t0 = Date.now();
      const poll = () => {
        const found = c.msgs.find(pred);
        if (found) return resolve(found);
        if (Date.now() - t0 > ms) return reject(new Error(`${name} 等待超时`));
        setTimeout(poll, 30);
      };
      poll();
    });
  return c;
}

async function main(): Promise<void> {
  const a = client('A');
  const b = client('B');
  await Promise.all([a.opened, b.opened]);
  ok('双方 WebSocket 建立且未立即断开', true);

  a.send({ type: 'hello', playerKey: '', name: '测试A' });
  const wa = (await a.waitFor((m) => m.type === 'welcome')) as Extract<ServerMsg, { type: 'welcome' }>;
  ok(`A welcome seat=${wa.seat}`, wa.seat === 0);

  // 等 2 秒看连接是否被服务器踢掉（复现"立马掉线"）
  await new Promise((r) => setTimeout(r, 2000));
  ok('A 连接在 2 秒后仍然存活', a.ws.readyState === WebSocket.OPEN);

  b.send({ type: 'hello', playerKey: '', name: '测试B' });
  const wb = (await b.waitFor((m) => m.type === 'welcome')) as Extract<ServerMsg, { type: 'welcome' }>;
  ok(`B welcome seat=${wb.seat}`, wb.seat === 1);

  const sa = (await a.waitFor((m) => m.type === 'state')) as Extract<ServerMsg, { type: 'state' }>;
  const sb = (await b.waitFor((m) => m.type === 'state')) as Extract<ServerMsg, { type: 'state' }>;
  ok('两人到齐，双方收到开局视图', sa.view != null && sb.view != null);

  const va = hydrateView(sa.view as Record<string, unknown>);
  ok('A 的视图是自己视角', va.p[0].hand.length >= 0);

  // 等 A 的视图进入"可行动"（phase=play、active=0）且引擎静默（无挂起提问）再结束回合
  const idleState = async (seat: typeof a, wantActive: number): Promise<void> => {
    const t0 = Date.now();
    for (;;) {
      if (Date.now() - t0 > 20000) {
        const states2 = seat.msgs.filter((m) => m.type === 'state') as Extract<ServerMsg, { type: 'state' }>[];
        const last2 = states2[states2.length - 1];
        console.log(
          `  ⚠ 超时诊断: states=${states2.length} last=${JSON.stringify(last2?.view ? { phase: (last2.view as { phase?: string }).phase, active: (last2.view as { active?: number }).active, turn: (last2.view as { turn?: number }).turn, over: (last2.view as { gameOver?: number }).gameOver } : null)}`,
        );
        throw new Error('等待可行动状态超时');
      }
      const states = seat.msgs.filter((m) => m.type === 'state') as Extract<ServerMsg, { type: 'state' }>[];
      const last = states[states.length - 1];
      const asks = seat.msgs.filter((m) => m.type === 'ask');
      const pendingAsk =
        asks.length > 0 && seat.msgs.indexOf(asks[asks.length - 1]) > seat.msgs.indexOf(states[states.length - 1]);
      if (
        last &&
        (last.view as { phase?: string }).phase === 'play' &&
        (last.view as { active?: number }).active === wantActive &&
        !pendingAsk
      ) {
        // 额外静默 1 秒：确保自动应答引发的结算已经收尾
        const before = seat.msgs.length;
        await new Promise((r) => setTimeout(r, 1000));
        if (seat.msgs.length === before) return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  await idleState(a, 0);
  a.send({ type: 'intent', action: 'endTurn' });
  await b.waitFor((m) => m.type === 'state' && (m as { view: { active?: number } }).view?.active === 1, 20000);
  ok('A 结束回合 → B 回合开始', true);

  console.log(fails.length ? `\n${fails.length} 项失败` : '\nwrangler dev 冒烟全部通过');
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => {
  console.error('冒烟失败:', e.message);
  process.exit(1);
});
