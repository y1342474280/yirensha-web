/**
 * 单人模式的本地传输：在浏览器内跑真实 GameSession。
 *
 * 两个 NetClient 各收各的掩码视图；AI 只订阅 P1 客户端的 state/ask。
 * 这里不向策略暴露 GameSession.st，避免绕过认知隔离。
 */
import { GameSession } from './session';
import { NetClient } from './client';
import type { ClientMsg, ServerMsg } from './protocol';
import type { PlayerId } from '../core/types';

export class LocalNetClient extends NetClient {
  private connected = false;
  private closed = false;

  protected override shouldPersistWelcome(): boolean {
    return false;
  }

  connectLocal(seat: PlayerId): void {
    if (this.closed) return;
    this.connected = true;
    this.me = seat;
    this.room = 'SOLO';
    this.key = `local-${seat}`;
    this.receiveServerMessage({
      type: 'welcome',
      seat,
      playerKey: this.key,
      room: 'SOLO',
      resumed: false,
      name: seat === 0 ? '你' : '玄机 AI',
    });
  }

  override get online(): boolean {
    return !this.closed;
  }

  override send(msg: ClientMsg): void {
    if (!this.closed) this.dispatch(msg);
  }

  /** 由桥接器设置；所有消息仍进入 GameSession 的校验入口。 */
  dispatch: (msg: ClientMsg) => void = () => {};

  receive(msg: ServerMsg): void {
    if (this.connected && !this.closed) this.receiveServerMessage(msg);
  }

  close(): void {
    this.closed = true;
    this.connected = false;
  }
}

export interface LocalDuel {
  session: GameSession;
  human: LocalNetClient;
  ai: LocalNetClient;
  /** UI 与 AI 都注册完 hooks 后调用，避免漏掉同步 welcome。 */
  start(): void;
  stop(): void;
}

export function createLocalDuel(deckCode: string, aiDeckCode: string, seed: number): LocalDuel {
  const session = GameSession.create(
    seed,
    ['local-0', 'local-1'],
    ['你', '玄机 AI'],
    [deckCode, aiDeckCode],
  );
  const clients: [LocalNetClient | null, LocalNetClient | null] = [null, null];
  const send = (seat: PlayerId, msg: ServerMsg): void => clients[seat]?.receive(msg);

  const human = new LocalNetClient();
  const ai = new LocalNetClient();
  clients[0] = human;
  clients[1] = ai;
  human.dispatch = (msg) => session.onMessage(0, msg);
  ai.dispatch = (msg) => session.onMessage(1, msg);

  let started = false;
  return {
    session,
    human,
    ai,
    start() {
      if (started) return;
      started = true;
      // 调用方先注册 UI/AI hooks，再握手和绑定连接。bindSeat 会广播当前状态，
      // 并唤醒建局时因无连接而等待的提问，不会漏掉第一个升阶/占卜窗口。
      human.connectLocal(0);
      ai.connectLocal(1);
      session.bindSeat(0, 'local-0', '你', (msg) => send(0, msg));
      session.bindSeat(1, 'local-1', '玄机 AI', (msg) => send(1, msg));
    },
    stop() {
      human.close();
      ai.close();
    },
  };
}
