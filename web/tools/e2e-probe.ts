/**
 * 端到端卡死探针（临时诊断用）：复刻 net.test.ts block 8 的对打循环，
 * 每个 action 打进度，卡在哪张牌/哪个回合一目了然。定位完就删。
 */
import { GameSession, Send } from '../src/net/session';
import { canPlay } from '../src/core/rules';
import type { PlayerId, CardId } from '../src/core/types';
import type { AskKind, AnswerValue, ClientMsg, ServerMsg } from '../src/net/protocol';
import { ScryCtx } from '../src/core/io';

declare const process: { exit(code?: number): void };

class Conn {
  map: Partial<Record<AskKind, unknown>> = {
    response: null,
    resonance: false,
    choice: 1,
    pick: [],
  };
  target: { kind: string; player: PlayerId } = { kind: 'hero', player: 1 };
  push: Send = () => {};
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
      return 1;
    case 'scry':
      return { toBottom: [], order: [...((ctx as ScryCtx).cards ?? [])] };
  }
}

const sess = GameSession.create(20261021, ['keyA', 'keyB'], ['A', 'B']);
const conns: Conn[] = [new Conn(), new Conn()];
conns[0].target = { kind: 'hero', player: 1 };
conns[1].target = { kind: 'hero', player: 0 };

function attachAuto(sess: GameSession, seat: PlayerId, conn: Conn): void {
  conn.push = (m: ServerMsg) => {
    if (m.type === 'ask') {
      setTimeout(() => {
        const custom = conn.map[m.kind];
        const v =
          m.kind === 'target'
            ? conn.target
            : (custom !== undefined ? custom : defaultAnswer(m.kind, m.ctx)) as AnswerValue;
        sess.onMessage(seat, { type: 'answer', qid: m.qid, value: v as never });
      }, 1);
    }
  };
}

attachAuto(sess, 0, conns[0]);
attachAuto(sess, 1, conns[1]);
sess.bindSeat(0, 'keyA', 'A', conns[0].push);
sess.bindSeat(1, 'keyB', 'B', conns[1].push);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  await sleep(150);
  console.log(`after settle: idle=${sess.idle} dead=${sess.dead} turn=${sess.st.turn} phase=${sess.st.phase}`);
  let actions = 0;
  const MAX = 6000;
  while (sess.st.gameOver == null && !sess.dead && sess.st.turn < 20 && actions < MAX) {
    actions++;
    const st = sess.st;
    const p = st.active;
    if (st.phase !== 'play' || !sess.idle) {
      await sleep(2);
      continue;
    }
    const playable = st.p[p].hand.find((c) => canPlay(st, p, c).ok);
    if (playable != null && actions % 3 !== 0) {
      console.log(`[a${actions}] turn${st.turn} P${p} plays #${playable} ${st.name(playable)}`);
      sess.onMessage(p, { type: 'intent', action: 'play', card: playable } as ClientMsg);
    } else {
      console.log(`[a${actions}] turn${st.turn} P${p} endTurn`);
      sess.onMessage(p, { type: 'intent', action: 'endTurn' } as ClientMsg);
    }
    await sleep(2);
    if (actions % 100 === 0) console.log(`... ${actions} actions, turn=${st.turn}`);
  }
  console.log(
    `DONE: turn=${sess.st.turn} actions=${actions} dead=${sess.dead} over=${JSON.stringify(sess.st.gameOver)}`,
  );
  process.exit(0);
}
void main();
