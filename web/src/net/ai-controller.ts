/**
 * 本地 AI 调度：只订阅 P1 NetClient 的公开消息。
 * 策略输入是掩码 state 和定向 ask ctx；会话仅用于读取 idle 与 P1 自己的
 * 免费动作列表，不读取完整手牌/牌堆，也不直接调用规则结算。
 */
import type { LocalDuel } from './local';
import { StandardAI, type AIIntent } from '../core/ai';
import type { AskKind, AnswerValue } from './protocol';

export interface AIControllerOptions {
  delay?: number;
  onThinking?: (thinking: boolean) => void;
  onLog?: (line: string) => void;
  /** 测试注入：每次决策的回调，不改变动作。 */
  onIntent?: (intent: AIIntent) => void;
}

interface PendingAsk {
  qid: number;
  kind: AskKind;
  ctx: unknown;
}

export class AIController {
  readonly ai = new StandardAI(20261206, 1);
  private st = null as import('../core/state').GameState | null;
  private ask: PendingAsk | null = null;
  private answered = new Set<number>();
  private lastSubmittedQid: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private answering = false;
  private executing = false;
  private thinking = false;
  private lastActionAt = 0;
  private noProgress = 0;
  private ended = false;
  readonly askedKinds = new Set<AskKind>();
  intents = 0;
  answers = 0;
  errors: string[] = [];

  constructor(private readonly duel: LocalDuel, private readonly opts: AIControllerOptions = {}) {
    const delay = opts.delay ?? 420;
    this.opts.delay = delay;
    duel.ai.setHooks({
      onWelcome: () => this.kick(0),
      onState: (st, _log, gameOver) => {
        this.st = st;
        this.ai.noteState(st);
        if (gameOver != null || st.gameOver != null) this.ended = true;
        this.noProgress = 0;
        // 操作结束的 state 广播发生在 session.busy=false 之后。提问前的广播
        // 则仍有 pending，idle=false，不能在这里误判为动作完成。
        if (this.executing && duel.session.idle) {
          this.executing = false;
          this.setThinking(false);
        }
        if (st.active !== 1 || st.gameOver != null) this.setThinking(false);
        this.kick(0);
      },
      onAsk: (qid, kind, _p, ctx) => {
        this.ask = { qid, kind, ctx };
        this.askedKinds.add(kind);
        this.executing = false;
        this.kick(40);
      },
      onDice: () => {},
      onGameOver: () => {
        this.ended = true;
        this.setThinking(false);
        this.stopTimers();
      },
      onOpp: () => {},
      onError: (msg) => {
        this.errors.push(msg);
        this.noProgress++;
        this.executing = false;
        this.answering = false;
        // 答案被值域校验拒绝时，会话会重发同一 qid；允许再次处理它。
        if (msg.includes('回答不合法') && this.lastSubmittedQid != null) {
          this.answered.delete(this.lastSubmittedQid);
        }
        this.kick(60);
      },
      onDead: (msg) => {
        this.errors.push(msg);
        this.stop();
      },
      onClosed: () => this.stop(),
    });
    this.armWatchdog();
  }

  private setThinking(value: boolean): void {
    if (this.thinking === value) return;
    this.thinking = value;
    this.opts.onThinking?.(value);
  }

  private later(fn: () => void, ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void fn();
    }, Math.max(0, ms));
  }

  private kick(ms = this.opts.delay ?? 0): void {
    if (this.stopped || this.ended) return;
    this.later(() => void this.step(), ms);
  }

  private async step(): Promise<void> {
    if (this.stopped || this.answering) return;

    const pendingAsk = this.ask;
    if (pendingAsk && !this.answered.has(pendingAsk.qid)) {
      this.answering = true;
      this.setThinking(true);
      if ((this.opts.delay ?? 0) > 0) await wait(Math.min(520, this.opts.delay ?? 0));
      if (this.stopped) return;
      let value: AnswerValue;
      try {
        value = this.ai.answer(pendingAsk.kind, pendingAsk.ctx) as AnswerValue;
      } catch (e) {
        this.errors.push(`answer ${pendingAsk.kind}: ${(e as Error).message}`);
        value = fallbackAnswer(pendingAsk.kind, pendingAsk.ctx);
      }
      this.answered.add(pendingAsk.qid);
      this.lastSubmittedQid = pendingAsk.qid;
      this.answers++;
      this.duel.ai.answer(pendingAsk.qid, value);
      // 非法答案会在 answer() 内同步 reissueAsk：onAsk 可能已经写入同一 qid。
      // 只有当前 ask 仍是这次提交的旧对象时才清除，不能抹掉重发的提问。
      if (this.ask === pendingAsk) this.ask = null;
      this.lastActionAt = Date.now();
      this.answering = false;
      this.setThinking(false);
      this.kick(40);
      return;
    }

    if (this.executing) {
      if (this.duel.session.idle) this.executing = false;
      else {
        this.kick(80);
        return;
      }
    }

    const st = this.st;
    if (!st || this.ended || st.gameOver != null) return;
    if (!this.duel.session.idle || this.ask) {
      this.kick(80);
      return;
    }
    if (st.active !== 1 || st.phase !== 'play' || st.chain.length > 0) {
      this.setThinking(false);
      return;
    }

    // plan 内部只对 P1 掩码视图做纯查询；不读取 session.st 或重建 Engine。
    const intent = this.ai.plan(st);
    if (!intent) return;

    this.executing = true;
    this.setThinking(true);
    this.opts.onIntent?.(intent);
    this.lastActionAt = Date.now();
    if (intent.action !== 'endTurn') this.ai.markTried(intent);
    this.intents++;
    this.duel.ai.intent(intent.action, intent.card, intent.skill);
    this.opts.onLog?.(intent.label);
    this.kick(100);
  }

  private armWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      if (this.stopped || this.ended) return;
      const st = this.st;
      const stuckMs = Date.now() - this.lastActionAt;
      if (stuckMs >= 5000 && this.duel.session.idle && !this.ask && !this.answering && !this.executing) {
        this.noProgress++;
        if (this.noProgress >= 2 && st?.active === 1 && st.phase === 'play') {
          this.duel.ai.intent('endTurn');
          this.lastActionAt = Date.now();
          this.noProgress = 0;
        }
        this.kick(20);
      }
      this.armWatchdog();
    }, 2000);
  }

  private stopTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearTimeout(this.watchdog);
    this.timer = null;
    this.watchdog = null;
  }

  /** 测试故障注入用：已收到的 qid 对应哪种提问，不读取会话私有队列。 */
  kindForQid(qid: number): AskKind | undefined {
    return this.ask?.qid === qid ? this.ask.kind : undefined;
  }

  stop(): void {
    this.stopped = true;
    this.stopTimers();
    this.setThinking(false);
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fallbackAnswer(kind: AskKind, ctx: unknown): AnswerValue {
  const c = ctx as { optional?: boolean; targets?: AnswerValue[]; cards?: number[]; min?: number };
  switch (kind) {
    case 'choice': return 0;
    case 'resonance': return false;
    case 'response': return null;
    case 'target': return c.optional ? null : (c.targets?.[0] ?? null);
    case 'pick': return c.cards?.slice(0, c.min ?? 0) ?? [];
    case 'scry': return { order: c.cards ?? [], toBottom: [] };
    default: return null;
  }
}
