/**
 * 界面层。
 *
 * 这一层只做两件事：
 *  1. 把服务器下发的掩码视图画出来
 *  2. 把玩家的点击变成"意图"发回去，把服务器的提问画成弹窗/提示条
 *
 * 它不含任何规则判断 —— 规则全在 core/ 里（跑在服务器上）。
 * 想验证这一点：把 ui/ 整个删掉，core/ 的测试仍然全绿。
 *
 * 2026-10-22：同屏热座模式已删除 —— 这一层从此只服务联机对局
 * （`bindNet` 之后 `this.net` 一定在；本地不再有引擎）。
 */

import { Engine, attackBlockedReason, attackLimit, canAttackOutOfTurn, canPlay, canUseActive, costOf } from '../core/rules';
import {
  ChoiceCtx,
  ResonCtx,
  PickCtx,
  ResponseCtx,
  TargetCtx,
  ScryCtx,
  ScryAnswer,
  DiceInfo,
} from '../core/io';
import { GameState } from '../core/state';
import { KEYWORDS, isLegendary } from '../core/deck';
import { heroDef, isHero } from '../core/heroes';
import { HERO_ART } from './heroArt.gen';
import { heroActives } from '../core/heroSkills';
import { heroAtkBonus } from '../core/heroMods';
import { ACTIVES, IMPLEMENTED } from '../core/effects';
import { EMBER } from '../core/ember';
import { RESONANCE } from '../core/resonance';
import { timingOf } from '../core/timing';
import { CardId, PlayerId, Target, Tiers, other } from '../core/types';
import { NullIO } from '../core/io';
import { NetClient } from '../net/client';
import { AskKind, AnswerValue } from '../net/protocol';
import { openRulebook } from './rules';
import { CARD_RATIO, cardImgHtml, preloadCardArtQueue, allCardArtNames } from './cardArt';
import { cnLog } from './view/format';
import { KEYWORD_GLOSS, cardNote, relatedCards, timingInfo } from './view/cardinfo';
import { CARDS, CardDef } from '../../data/cards';
import { buildDuelVM } from './view/model';
import { composeDuel } from './view/duel';
import { mountShell, patchRegions } from './view/mount';
import { renderDisconnected, renderWaiting, startReconnectCountdown } from './view/lobby';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * 卡面关键字加粗（用户 2026-10-21 清单）：关键字表在 core/deck.ts，
 * 与卡组管理器的筛选共用一份。先转义再替换 —— 关键字是纯中文，不受转义影响。
 */
const KWD_RE = new RegExp(`(${KEYWORDS.join('|')})`, 'g');
const kwd = (text: string): string => esc(text).replace(KWD_RE, '<b class="kwb">$1</b>');

/**
 * 等阶三连翻写（用户 2026-10-21）：引擎字符串里的 tierLabel「1/1/0」是纯数字，
 * 显示层一律换成「法术1·装备1·状态0」。引擎与测试仍用纯数字格式（字面量被测试锁定）。
 */
const prettyTiers = (s: string): string =>
  s.replace(/(\d+)\/(\d+)\/(\d+)/g, '法术$1·装备$2·状态$3');
/** 同上，战报用的 HTML 版：三类各配色小徽章 */
const prettyTiersHtml = (s: string): string =>
  s.replace(
    /(\d+)\/(\d+)\/(\d+)/g,
    '<span class="ltier"><i>法术</i><b>$1</b><i>装备</i><b>$2</b><i>状态</i><b>$3</b></span>',
  );

/** 卡牌子类 → 边框色 class（吟唱/速攻/反制/武器/宝具/增益/减益/中性） */
const SUB_CLASS: Record<string, string> = {
  吟唱: 'sub-chant',
  速攻: 'sub-quick',
  反制: 'sub-counter',
  武器: 'sub-weapon',
  宝具: 'sub-treasure',
  增益: 'sub-buff',
  减益: 'sub-debuff',
  中性: 'sub-neutral',
};
const subClass = (sub: string): string => SUB_CLASS[sub] ?? 'sub-neutral';

interface PendingResponse {
  p: PlayerId;
  ctx: ResponseCtx;
  resolve: (c: CardId | null) => void;
}

export class UI {
  root: HTMLElement;
  /**
   * 联机驱动（2026-10-22 起唯一模式：同屏热座已删除）。
   * 界面不拥有引擎 —— st 来自服务器的掩码视图，玩家的点击变成"意图"发过去，
   * 引擎的提问经 handleNetAsk 显示并回传。
   */
  net: NetClient | null = null;
  /** 联机时"我"坐哪个位置（0/1） */
  me: PlayerId = 0;
  /** 联机建房后的邀请链接（等待界面显示） */
  waitLink = '';
  private modalOpen = false;
  private busy = false;
  /**
   * 联机时正被引擎提问的座位（对方思考中提示用）。
   * null = 没人；等于自己时显示的是响应条，不显示这条。
   */
  private thinking: PlayerId | null = null;
  /** 单人模式：AI 正在规划主动动作或处理提问（此时通常还没有 pending ask）。 */
  private aiPlanning = false;
  /** 单人模式标记与退出清理；联机不使用。 */
  private solo = false;
  onHome: (() => void) | null = null;
  /** 联机连接中途断开（服务器关房/网络断/无操作被踢）→ 整屏提示 */
  private netClosed = false;
  /** 断线页自动重连倒计时清理函数 */
  private stopReconnectTimer: (() => void) | null = null;
  /**
   * 手机端战报抽屉是否展开（用户 2026-10-22：窄屏默认缩起、挂在右侧）。
   * 桌面端战报常驻右栏，这个状态不参与渲染。
   */
  private logOpen = false;
  /** 连锁响应中：此时手牌区显示"响应者"的手牌，并高亮可用的牌 */
  private pending: PendingResponse | null = null;
  /** 共鸣询问中：牌河里有卡被事件唤醒，等玩家决定是否发动 */
  private resonPending: { card: CardId; ctx: ResonCtx; resolve: (v: boolean) => void } | null = null;
  /**
   * 手牌双模式（用户 2026-12-02，参考阴阳师百闻牌）：
   * true = 展开态（手牌居中放大，正常出牌）；
   * false = 收起态（手牌缩成右下角小牌叠，专心看战场，点牌叠展开）。
   * 连锁响应 / 共鸣询问挂着时强制展开（不管这个字段是什么）。
   */
  private handOpen = true;
  /** 左侧悬浮完整卡图（openCardDock 的常驻容器；挂在 body，render 不抹掉） */
  private peekEl: HTMLElement | null = null;
  /**
   * 拖拽出牌状态（用户 2026-12-03：像炉石一样把牌甩到战场）。
   * dragId 同时服务桌面 HTML5 DnD 与手机 Pointer 拖拽 —— drop 时只认它，
   * 不从 e.target 反查卡牌 DOM（e.target 常常是格子/战场背景）。
   */
  private dragId: number | null = null;
  /** 本次 pointer 拖拽是否已越过阈值（用于抑制松手后的 click 弹预览） */
  private dragMoved = false;
  private ghostEl: HTMLElement | null = null;
  private pressStart: { x: number; y: number; pointerId: number; card: number; height: number } | null = null;
  private suppressClickUntil = 0;
  /** 本次拖拽起点与半张卡高度阈值；桌面 DnD 与触屏 Pointer 共用。 */
  private dragStartY = 0;
  private dragThreshold = 0;
  private dragArmed = false;
  /** 上一帧的牌堆与抽牌计数，只给真正从牌堆抽到手里的牌补间。 */
  private drawAnimMemory: {
    turn: number;
    draws: [number, number];
    decks: [CardId[], CardId[]];
    zones: Map<CardId, string>;
  } | null = null;
  private pendingDrawAnims = new Map<
    string,
    { p: PlayerId; source: PlayerId; card: CardId; token: number; hidden: boolean }
  >();
  private drawAnimSeq = 0;
  /** 成功出牌的公开战报游标：logTotal 可正确处理战报只保留尾部 400 条的情况。 */
  private playLogTotal = -1;
  private serverLogTotal = 0;
  private playRevealQueue: { p: PlayerId; name: string; rapid: boolean }[] = [];
  private playRevealActive: {
    el: HTMLElement;
    startedAt: number;
    fadeTimer: number;
    finishTimer: number;
  } | null = null;
  private lastPlayRevealAt = 0;
  private juezhiConfirm: CardId | null = null;
  private introPlayed = false;
  private highestTurnSeen = 0;
  private artPreloadStarted = false;
  private openingArtReady: Promise<void> = Promise.resolve();
  /** ?ui=legacy 回退到旧渲染（旧主题按需注入）。 */
  private readonly legacy = new URLSearchParams(location.search).get('ui') === 'legacy';
  /** 新渲染的页面壳只挂一次，之后按区域打补丁。 */
  private shellMounted = false;

  constructor() {
    this.root = document.getElementById('app')!;
    // 原生 DnD 的 dragover/drop 必须覆盖整个棋盘：只监听战场会让牌刚向上
    // 拖出半张卡、尚未进入战场时无法松手。是否出牌由纵向位移判定。
    this.root.addEventListener('dragover', (ev) => {
      if (this.dragId == null) return;
      ev.preventDefault();
      this.updateDragArmed(ev.clientY);
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = this.dragArmed ? 'move' : 'none';
    });
    this.root.addEventListener('drop', (ev) => {
      if (this.dragId == null) return;
      ev.preventDefault();
      this.updateDragArmed(ev.clientY);
      const c = this.dragId;
      const play = this.dragArmed && this.canDragCard(c);
      this.finishDragVisuals();
      if (play) {
        this.suppressClickUntil = performance.now() + 350;
        void this.onPlay(c);
      }
    });
    // 手牌双模式（用户 2026-12-02，参考阴阳师百闻牌）：
    // 点手牌区 → 手牌居中放大；点屏幕其他位置 → 手牌收进右下角小牌叠。
    // 必须绑在 document 上且只绑一次 —— render() 是全量重绘，绑在 root 上会反复叠加。
    document.addEventListener('click', (ev) => this.onGlobalHandClick(ev), true);
    // Esc 收起悬浮卡图（弹窗各自有自己的 Esc 处理，互不干扰）
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') this.closeCardDock();
    });
  }

  get st(): GameState {
    // 渲染前有等待/断连两道整屏守卫，能走到这里说明服务器已经发过视图
    return this.net!.view!;
  }

  /**
   * 视图引擎：给只读的 Engine 方法（freeResonance / freeEmber 这类
   * "此刻牌河/墓地里什么亮着"）一个挂载点。它挂在**掩码视图**上，
   * 只做显示判断，绝不结算 —— 结算全在服务器。
   */
  private viewEng(): Engine {
    return Engine.fromState(this.st, new NullIO());
  }

  /** 显示层用的引擎（挂在掩码视图上的只读引擎） */
  private engFor(): Engine {
    return this.viewEng();
  }

  /**
   * 玩家称呼（用户需求：不要 P0/P1，用「我方 / 对手」）。
   * 括号里标注真实座位 —— 先手固定 0 号位、后手固定 1 号位；
   * 联机下"我方"永远是自己。
   */
  private sideName(p: PlayerId): string {
    if (this.solo && p === 1) return '玄机 AI（后手）';
    return `${p === this.me ? '我方' : '对手'}（${p === 0 ? '先手' : '后手'}）`;
  }

  /** 共屏信息（战报 / 连锁 / 骰子）里的短称呼：不做视角区分 */
  private shortName(p: number): string {
    return p === 0 ? '先手' : '后手';
  }

  /** 战报文案：引擎写死的 P0/P1、`40HP` 统一换成玩家能读的说法（见 view/format） */
  private cnLog(line: string): string {
    return cnLog(line);
  }

  /** 进入对局：接线 NetClient 的事件；单人模式复用同一套掩码视图与弹窗。 */
  bindNet(net: NetClient, opts: { solo?: boolean } = {}): void {
    this.net = net;
    this.solo = opts.solo === true;
    // 新对局绑定新的日志流；清掉上一局尚未播完的视觉队列（不影响重连后的同一局）。
    this.playLogTotal = -1;
    this.serverLogTotal = 0;
    this.playRevealQueue.length = 0;
    this.juezhiConfirm = null;
    this.introPlayed = false;
    this.highestTurnSeen = 0;
    this.artPreloadStarted = false;
    this.openingArtReady = Promise.resolve();
    document.querySelectorAll('.duel-intro').forEach((el) => el.remove());
    if (this.playRevealActive) {
      window.clearTimeout(this.playRevealActive.fadeTimer);
      window.clearTimeout(this.playRevealActive.finishTimer);
      this.playRevealActive.el.remove();
      this.playRevealActive = null;
    }
    document.querySelectorAll('.playreveal').forEach((el) => el.remove());
    // 同上：新对局重新建立牌堆/手牌差异基线，旧飞牌的延时回调按 token 失效。
    this.drawAnimMemory = null;
    this.pendingDrawAnims.clear();
    this.drawAnimSeq += 1;
    document.querySelectorAll('.drawfly').forEach((el) => el.remove());
    net.setHooks({
      onWelcome: (seat, _key, _room, resumed) => {
        this.me = seat;
        if (resumed) this.introPlayed = true;
        this.render();
      },
      onState: (_view, logTotal, _gameOver, thinking) => {
        this.busy = false;
        this.thinking = thinking;
        this.serverLogTotal = logTotal;
        this.render();
      },
      onAsk: (qid, kind, p, ctx) => {
        void this.handleNetAsk(qid, kind, p, ctx);
      },
      onDice: (info) => this.onDice(info),
      onGameOver: () => this.render(),
      onOpp: (online, name) => {
        if (this.solo) return;
        this.toast(online ? `对手 ${name} 已上线` : `对手 ${name} 已掉线，等待重连…`);
      },
      onError: (msg) => {
        // 非法/过期意图可能在服务器 busy 检查处直接拒绝且不广播 state。
        // 必须解除本地等待，否则之后所有操作都被 this.busy 吞掉。
        this.busy = false;
        this.toast(`⚠ ${msg}`);
        this.render();
        this.net?.send({ type: 'ping' });
      },
      onDead: (msg) => {
        this.toast(`⛔ ${msg}`);
        this.render();
      },
      onClosed: () => {
        // 中途断连（服务器关房/网络断/20 分钟无操作被踢）：整屏告知，别让界面假死
        this.netClosed = true;
        this.render();
      },
    });
  }

  /** 由本地 AI 调度器更新；只影响提示条，不代替任何引擎提问。 */
  setAIThinking(value: boolean): void {
    if (!this.solo || this.aiPlanning === value) return;
    this.aiPlanning = value;
    if (this.net?.view) this.render();
  }

  /** 返回大厅前先停止本地 AI 定时器与消息桥。 */
  private goHome(): void {
    this.stopReconnectTimer?.();
    this.stopReconnectTimer = null;
    this.onHome?.();
    this.onHome = null;
    location.href = location.pathname;
  }

  /** 多条轻提示共用一个纵向栈，避免固定坐标互相遮挡。 */
  private toastHost(): HTMLDivElement {
    let host = document.querySelector<HTMLDivElement>('.toast-stack');
    if (!host) {
      host = document.createElement('div');
      host.className = 'toast-stack';
      document.body.appendChild(host);
    }
    return host;
  }

  /** 轻提示（1.8s 自动消失）。联机下服务器的 error/opp 事件走这里。 */
  private toast(msg: string): void {
    const el = document.createElement('div');
    el.className = 'dicetoast';
    el.textContent = msg;
    const host = this.toastHost();
    host.appendChild(el);
    while (host.children.length > 3) host.firstElementChild?.remove();
    window.setTimeout(() => el.remove(), 1800);
  }

  /**
   * 等对手加入（联机建房时调用一次）。
   *
   * 用户需求：创建房间后进等待界面而不是直接到决斗 UI —— 记录邀请链接，
   * render() 检测到「联机且服务器还没发状态」就画整屏等待页；对手到齐、
   * 服务器下发第一帧状态后自动切入对局。
   */
  notifyWaiting(link: string): void {
    this.waitLink = link;
    this.render();
  }

  /**
   * 中途断连界面（服务器关房 / 网络断 / 20 分钟无操作被踢）。
   * 重新打开房间链接即可凭原座位回来（playerKey 在 localStorage 里）。
   */
  private netClosedHtml(): string {
    return `<div class="waiting fs-overlay"><div class="wcard fullscreen-panel fs-wait">
      <div class="whero">异 人 杀</div>
      <h1 class="wtitle">连接已断开</h1>
      <div class="wsub2">与对局服务器的连接中断了（服务器关闭、网络中断，或长时间未操作被踢出）。点「重新连接」回到本局；座位凭据保存在本机，回来还是原来的座位。</div>
      <button class="btn" id="ncreconnect">重新连接</button>
      <button class="btn" id="nchome">返回大厅</button>
    </div></div>`;
  }

  /** 等待界面：房间码 + 邀请链接（点击复制）+ 等待动画 */
  private waitingHtml(): string {
    const code = this.net?.room || (new URLSearchParams(location.search).get('room') ?? '').toUpperCase();
    const link = this.waitLink;
    return `<div class="waiting fs-overlay"><div class="wcard fullscreen-panel fs-wait">
      <div class="whero">异 人 杀</div>
      <h1 class="wtitle">${link ? '等待对手加入' : '正在连接…'}</h1>
      <div class="wsub2">${
        link
          ? '把邀请链接发给朋友，两人到齐后自动开始对局'
          : '正在接入对局服务器，请稍候'
      }</div>
      ${code ? `<div class="wcode">${esc(code)}</div><div class="wcodehint">房 间 码</div>` : ''}
      ${
        link
          ? `<div class="wlink"><code>${esc(link)}</code><button class="btn" id="wcopy">复制链接</button></div>`
          : ''
      }
      <div class="wdots"><i></i><i></i><i></i></div>
      <button class="btn" id="whome">返回大厅</button>
    </div></div>`;
  }

  /** 联机：引擎提问的远端半边 —— 显示 UI，把回答发回服务器 */
  private async handleNetAsk(qid: number, kind: AskKind, p: PlayerId, ctx: unknown): Promise<void> {
    let v: AnswerValue;
    try {
      switch (kind) {
        case 'response':
          v = await this.askResponseUI(p, ctx as ResponseCtx);
          break;
        case 'resonance':
          v = await this.askResonanceUI(p, ctx as ResonCtx);
          break;
        case 'target':
          v = await this.askTargetUI(p, ctx as TargetCtx);
          break;
        case 'pick':
          v = await this.askPickUI(p, ctx as PickCtx);
          break;
        case 'choice':
          v = await this.askChoiceUI(p, ctx as ChoiceCtx);
          break;
        case 'scry':
          v = await this.askScryUI(p, ctx as ScryCtx);
          break;
        default:
          return;
      }
    } catch {
      // 弹窗异常也不能让服务器死等：按"放弃"作答
      v =
        kind === 'response' || kind === 'target'
          ? null
          : kind === 'resonance'
            ? false
            : kind === 'pick'
              ? []
              : kind === 'choice'
                ? 0
                : { toBottom: [], order: [...((ctx as ScryCtx).cards ?? [])] };
    }
    this.net?.answer(qid, v);
  }

  async start(): Promise<void> {
    // 引擎循环跑在服务器上，界面只渲染 + 应答
    this.render();
  }

  // -------------------------------------------------------------- 渲染

  /**
   * 渲染入口（P4 新版）。
   *
   * 页面壳只在首帧挂载，之后按 `[data-region]` 增量替换：
   * 手牌 / 场地 / 战报各自有签名缓存，没变化的区域不碰 DOM，
   * 卡图不会因为一次状态刷新被重建（旧版全量 innerHTML 的主要问题）。
   */
  render(): void {
    if (this.legacy) {
      this.renderLegacy();
      return;
    }
    if (this.net && !this.net.view) {
      this.renderWaitingScreen();
      return;
    }
    if (this.netClosed) {
      if (!this.root.querySelector('.disconnect')) {
        this.root.innerHTML = renderDisconnected({
          code: this.net?.room || (new URLSearchParams(location.search).get('room') ?? '').toUpperCase(),
          seconds: 30,
        });
        this.shellMounted = false;
        const again = this.root.querySelector<HTMLButtonElement>('#ncreconnect');
        if (again) again.onclick = () => location.reload();
        const home = this.root.querySelector<HTMLButtonElement>('#nchome');
        if (home) home.onclick = () => this.goHome();
        this.stopReconnectTimer?.();
        this.stopReconnectTimer = startReconnectCountdown(this.root, 30, () => location.reload());
      }
      return;
    }
    const st = this.st;
    if (st.turn <= 1 && this.highestTurnSeen > 2) {
      this.introPlayed = false;
      this.artPreloadStarted = false;
      this.openingArtReady = Promise.resolve();
      document.querySelectorAll('.duel-intro').forEach((el) => el.remove());
      this.shellMounted = false;
    }
    this.highestTurnSeen = Math.max(this.highestTurnSeen, st.turn);
    if (this.juezhiConfirm != null && !this.juezhiIsReady(this.juezhiConfirm)) {
      this.juezhiConfirm = null;
    }
    const drawEvents = this.takeDrawEvents(st);
    this.detectPlayReveals(st);
    if (this.modalOpen && !this.resonPending) return;

    const vm = buildDuelVM({
      st,
      me: this.me,
      solo: this.solo,
      pending: this.pending,
      resonPending: this.resonPending,
      thinking: this.thinking,
      aiPlanning: this.aiPlanning,
      busy: this.busy,
      handOpen: this.handOpen,
      logOpen: this.logOpen,
      juezhiConfirm: this.juezhiConfirm,
    });
    const view = composeDuel(vm);
    if (!this.shellMounted) {
      mountShell(this.root, view.shell);
      this.shellMounted = true;
    }
    const changed = patchRegions(this.root, view.regions);
    // 页面壳只挂一次，抽屉开关这类壳级状态要单独同步
    this.root.querySelector('.lograil')?.classList.toggle('open', vm.logOpen);
    this.syncLogMask(vm.logOpen);
    this.prepareDuelPresentation();
    this.bindDuelDom(drawEvents, changed);
  }

  /** 手机战报抽屉的点击遮罩：点空白处收起（桌面不显示，靠 CSS 隐藏）。 */
  private syncLogMask(open: boolean): void {
    const rail = this.root.querySelector('.lograil');
    if (!rail) return;
    let mask = this.root.querySelector<HTMLElement>('.logmask');
    if (!open) {
      mask?.remove();
      return;
    }
    if (!mask) {
      mask = document.createElement('div');
      mask.className = 'logmask';
      mask.setAttribute('aria-hidden', 'true');
      rail.before(mask);
    }
    mask.onclick = () => {
      this.logOpen = false;
      this.render();
    };
  }

  /** 联机等待页（新版）。 */
  private renderWaitingScreen(): void {
    this.shellMounted = false;
    const code =
      this.net?.room || (new URLSearchParams(location.search).get('room') ?? '').toUpperCase();
    this.root.innerHTML = renderWaiting({ code, link: this.waitLink });
    const copy = this.root.querySelector<HTMLButtonElement>('#wcopy');
    if (copy)
      copy.onclick = () => {
        void navigator.clipboard?.writeText(this.waitLink).then(() => this.toast('邀请链接已复制'));
      };
    const home = this.root.querySelector<HTMLButtonElement>('#whome');
    if (home) home.onclick = () => this.goHome();
  }

  renderLegacy(): void {
    // 联机排队中：服务器还没发状态（对手未到 / 还在握手）→ 整屏等待界面
    if (this.net && !this.net.view) {
      this.root.innerHTML = this.waitingHtml();
      const copy = this.root.querySelector<HTMLButtonElement>('#wcopy');
      if (copy)
        copy.onclick = () => {
          void navigator.clipboard?.writeText(this.waitLink).then(() => this.toast('邀请链接已复制'));
        };
      const home = this.root.querySelector<HTMLButtonElement>('#whome');
      if (home) home.onclick = () => this.goHome();
      return;
    }
    // 中途断连（服务器关房 / 网络断 / 20 分钟无操作被踢）：整屏告知，别留假死的棋盘
    if (this.netClosed) {
      this.root.innerHTML = this.netClosedHtml();
      const again = this.root.querySelector<HTMLButtonElement>('#ncreconnect');
      if (again) again.onclick = () => location.reload();
      const home = this.root.querySelector<HTMLButtonElement>('#nchome');
      if (home) home.onclick = () => this.goHome();
      return;
    }
    const st = this.st;
    if (st.turn <= 1 && this.highestTurnSeen > 2) {
      this.introPlayed = false;
      this.artPreloadStarted = false;
      this.openingArtReady = Promise.resolve();
      document.querySelectorAll('.duel-intro').forEach((el) => el.remove());
    }
    this.highestTurnSeen = Math.max(this.highestTurnSeen, st.turn);
    if (this.juezhiConfirm != null && !this.juezhiIsReady(this.juezhiConfirm)) {
      this.juezhiConfirm = null;
    }
    // 即使弹窗打开、本次不重绘棋盘，也要更新差异基线；否则关闭弹窗后会把
    // 弹窗期间发生的抽牌当成“刚发生”补播。
    const drawEvents = this.takeDrawEvents(st);
    // 选择目标 / 响应弹窗也不能推迟出牌展示；只跳过棋盘重绘与手牌动画。
    this.detectPlayReveals(st);
    if (this.modalOpen && !this.resonPending) return;
    // 联机：永远显示自己
    const me = this.me;
    const opp = other(me);
    // 共鸣挂着时也不能出牌：它可能来自回合结束阶段的连锁，
    // 此刻再出牌会让两个引擎操作并发（见 resonanceBlocking 注释）
    const canAct =
      st.phase === 'play' && st.gameOver == null && !this.busy && !this.pending && !this.resonanceBlocking && st.active === this.me;

    const parts: string[] = [];
    const viewHand = st.p[me].hand;

    /*
     * 战场 v9（用户 2026-10-22 定稿）（左 | 中 | 右 + 底部）
     *
     *   左栏 = 双方档案（对手在上、我下，正对战场上下两片场地）：
     *          头像/生命/灵能/攻击/牌堆/等阶/技能/区域，紧贴手牌左侧；
     *   中央 = 双方**装备区 + 状态区对峙**，整套版面最重要的视线落点；
     *   右栏 = 战报（垂直居中、独立成卷；手机端收成右侧抽屉，默认收起）；
     *   底部 = 手牌 + 右下角（墓地大 / 除外小 / 攻击 / 结束回合）。
     */
    parts.push('<div class="duel battlefield-v2">');

    // 左：双方档案；牌河独立为左缘窄轨，不占档案面板宽度。
    parts.push(`<aside class="rail-left">
      ${this.playerBar(opp, false)}
      ${this.playerBar(me, true)}
    </aside>`);
    parts.push(`<aside class="river-rail" aria-label="双方牌河">
      ${this.riverBtnHtml(opp)}
      ${this.riverBtnHtml(me)}
    </aside>`);
    // 对手手牌：上方中部倒插卡背。仅渲染数量与装饰性卡背，不接触对手实例 ID。
    const oppHandCount = st.p[opp].hand.length;
    const oppBacks = Array.from({ length: Math.min(5, oppHandCount) });
    parts.push(`<div class="opp-hand" aria-label="对手手牌 ${oppHandCount} 张，内容保密" title="对手手牌 ${oppHandCount} 张 · 内容保密">
      <div class="opp-hand-fan" aria-hidden="true">
        ${oppBacks.map(() => '<i></i>').join('')}
      </div>
      <span class="opp-hand-count">手牌 <b>${oppHandCount}</b> · 保密</span>
    </div>`);

    // 中：对峙战场（回合控制移到右上 command-rail）。
    parts.push('<main class="stage">');
    parts.push(`<section class="field opponent">${this.fieldHtml(opp, false)}</section>`);
    parts.push('<div class="vssplit" aria-hidden="true"><i></i><span>对 峙</span><i></i></div>');
    parts.push(`<section class="field own">${this.fieldHtml(me, true)}</section>`);
    parts.push('</main>');

    // 右上：回合信息 / 规则 / 时点；右侧上下为双方牌堆。
    parts.push(`<aside class="command-rail">
      <div class="turn-plaque">
        <span class="turn-kicker">第 ${st.turn} 回合</span>
        <b>${this.shortName(st.priority)} 优先</b>
      </div>
      <div class="command-buttons">
        <button type="button" class="rulebtn" id="rules" title="随时查阅游戏规则与词条">规则</button>
        <button type="button" class="timingmode" id="timing" title="点击切换时点模式：&#10;自动：只在发动时刻（出牌/效果/攻击）问，簿记时刻不打扰。&#10;手动：每个时点都问，适合卡细节。&#10;关闭：时点与连锁响应一律不问（共鸣/余烬触发照常）。">
          <span>时点</span>
          <em class="on">${st.timingMode === 'auto' ? '自动' : st.timingMode === 'manual' ? '手动' : '关闭'}</em>
        </button>
        <button type="button" class="logtab${this.logOpen ? ' active' : ''}" id="logtab" title="查看战报">${this.logOpen ? '收起' : '战报'}</button>
      </div>
      <div class="deck-piles">
        ${this.deckPileHtml(opp, false)}
        ${this.deckPileHtml(me, true)}
      </div>
      <div class="end-token-wrap">
        <button class="btn primary endbtn" id="end" ${
          st.phase === 'play' &&
          st.gameOver == null &&
          !this.pending &&
          !this.resonanceBlocking &&
          !this.busy &&
          st.active === this.me
            ? ''
            : 'disabled'
        }><span>结束</span><small>回合</small></button>
      </div>
    </aside>`);

    /*
     * 右：战报抽屉。#logtab 是拉手，保留原有自动滚动和连锁区域。
     */
    parts.push(`<aside class="lograil${this.logOpen ? ' open' : ''}" aria-label="战报">
      ${this.logOpen ? '<button type="button" class="fs-close logclose" id="logclose" aria-label="关闭战报">✕</button>' : ''}
      <div class="logwrap" id="log">${this.logHtml()}</div>
      ${
        st.chain.length > 0
          ? `<div class="chainbox"><h4>连 锁<i>优先权 ${this.shortName(st.priority)}</i></h4>${this.chainHtml()}</div>`
          : ''
      }
    </aside>`);

    /*
     * 手牌双模式：展开 / 收起。响应或共鸣挂着时强制展开 ——
     * 此刻手牌里可能正有要响应的牌，收起来玩家就找不到了。
     */
    const handOpen = this.handOpen || !!this.pending || !!this.resonPending;
    // 底：手牌坞（响应条 / 共鸣条与手牌共用同一块底板）
    parts.push('<div class="dock">');
    parts.push('<div class="dockmain">');
    if (this.pending) parts.push(this.responseBar());
    if (this.resonPending) parts.push(this.resonanceBar());
    if (this.juezhiConfirm != null && !this.pending && !this.resonPending) {
      parts.push(`<div class="active-confirm" role="group" aria-label="是否发动爵制">
        <span>是否发动【爵制】？</span>
        <button type="button" class="btn primary" id="juezhi-yes">发动</button>
        <button type="button" class="btn" id="juezhi-no">取消</button>
      </div>`);
    }
    const think = this.thinkingBar();
    if (think) parts.push(think);
    if (handOpen) {
      parts.push(`<div class="handwrap">
        <div class="handlabel"><span>手牌</span><b>${viewHand.length}</b>${
          this.pending ? '<i>· 点高亮的牌响应</i>' : '<i>· 向上拖过半张牌即可打出 · 点卡看全文 · 右键 / 长按看大图</i>'
        }</div>
        <div class="hand" style="--n:${viewHand.length}">${viewHand.map((c, i) => this.cardHtml(c, me, canAct, i, viewHand.length)).join('') || '<span class="empty">空</span>'}</div>
      </div>`);
    }
    parts.push('</div>');

    // 右下：手牌收起时的小牌叠 + 双方公开区域 + 攻击。
    parts.push(`<div class="docktools">
      ${handOpen ? '' : this.handMiniHtml(viewHand)}
      ${this.dockZonesHtml()}
      <div class="dtacts">
        <button class="btn atkbtn" id="atk" title="${esc(this.atkTip(me))}" ${this.canAttack() ? '' : 'disabled'}>
          <span class="atk-icon" aria-hidden="true"></span>
          <span>攻击</span>
          <b>${this.totalAtk(me)}</b>
        </button>
      </div>
    </div>`);
    parts.push('</div>');

    parts.push('</div>');

    // 终局横幅
    if (st.gameOver != null) parts.push(this.gameOverHtml());

    this.root.innerHTML = parts.join('');
    this.prepareDuelPresentation();
    this.bindDuelDom(drawEvents);
  }

  /**
   * 对局事件绑定（旧版全量重绘与新版区域补丁共用）。
   * 传 `changed` 时只重绑变化区域，避免增量渲染下事件重复叠加。
   */
  private bindDuelDom(
    drawEvents: { p: PlayerId; source: PlayerId; card: CardId }[],
    changed?: Set<string>,
  ): void {
    const st = this.st;
    const bind = (name: string): boolean => changed === undefined || changed.has(name);

    if (bind('dock')) {
      // 手牌点击：连锁响应中点可响应的牌 = 响应；否则 = 悬浮完整卡图。
      this.root.querySelectorAll<HTMLElement>('.hand .card').forEach((el) => {
        const id = Number(el.dataset.card);
        if (!Number.isInteger(id)) return;
        el.onclick = () => {
          // 拖拽松手后浏览器可能补一个 click：别让它再弹预览
          if (performance.now() < this.suppressClickUntil) return;
          if (this.pending && el.dataset.play) this.resolveResponse(id);
          else this.openCardDock(id, true);
        };
      });
      this.bindCardPeek();
      this.bindHandDrag();

      const juezhiYes = this.root.querySelector<HTMLButtonElement>('#juezhi-yes');
      if (juezhiYes) juezhiYes.onclick = () => void this.confirmJuezhi();
      const juezhiNo = this.root.querySelector<HTMLButtonElement>('#juezhi-no');
      if (juezhiNo)
        juezhiNo.onclick = () => {
          this.juezhiConfirm = null;
          this.render();
        };
      const atkBtn = this.root.querySelector<HTMLButtonElement>('#atk');
      if (atkBtn) atkBtn.onclick = () => void this.onAttack();
      const endBtn = this.root.querySelector<HTMLButtonElement>('#end');
      if (endBtn)
        endBtn.onclick = () => {
          // 结束回合也是意图，等服务器下一帧状态
          this.busy = true;
          this.render();
          this.net!.intent('endTurn');
        };
      const passBtn = this.root.querySelector<HTMLButtonElement>('#pass');
      if (passBtn) passBtn.onclick = () => this.resolveResponse(null);
      this.root.querySelectorAll<HTMLElement>('[data-resp]').forEach((el) => {
        el.onclick = () => this.resolveResponse(Number(el.dataset.resp));
      });
      const resonGo = this.root.querySelector<HTMLButtonElement>('#reson-go');
      if (resonGo) resonGo.onclick = () => this.resolveResonance(true);
      const resonPass = this.root.querySelector<HTMLButtonElement>('#reson-pass');
      if (resonPass) resonPass.onclick = () => this.resolveResonance(false);
      // 墓地 / 除外区按钮（右下角）
      this.root.querySelectorAll<HTMLElement>('.dock [data-z]').forEach((el) => {
        el.onclick = () =>
          this.openZoneViewer(
            Number(el.dataset.zp) as PlayerId,
            el.dataset.z as 'river' | 'grave' | 'banished',
          );
      });
      // 手牌区：鼠标滚轮横扫翻看
      const hand = this.root.querySelector<HTMLElement>('.hand');
      if (hand)
        hand.addEventListener(
          'wheel',
          (ev) => {
            if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
              ev.preventDefault();
              hand.scrollLeft += ev.deltaY;
            }
          },
          { passive: false },
        );
    }

    if (bind('stage')) {
      // 场上资源入口（牌河 / 墓地 / 除外）与英雄技能
      this.root.querySelectorAll<HTMLElement>('.board [data-z]').forEach((el) => {
        el.onclick = () =>
          this.openZoneViewer(
            Number(el.dataset.zp) as PlayerId,
            el.dataset.z as 'river' | 'grave' | 'banished',
          );
      });
      this.root.querySelectorAll<HTMLElement>('.board [data-heroskill]').forEach((el) => {
        el.onclick = () => void this.onHeroSkill(el.dataset.heroskill!);
      });
      // 场上格子点击：悬浮完整卡图（「发动」按钮走 data-active 分支）
      this.root.querySelectorAll<HTMLElement>('[data-fieldcard]').forEach((el) => {
        el.onclick = () => {
          const id = Number(el.dataset.fieldcard);
          if (this.juezhiCanConfirm(id)) {
            this.juezhiConfirm = id;
            this.render();
            return;
          }
          this.openCardDock(id, false);
        };
      });
      this.root.querySelectorAll<HTMLElement>('[data-active]').forEach((el) => {
        el.onclick = (ev) => {
          ev.stopPropagation();
          const id = Number(el.dataset.active);
          if (this.juezhiCanConfirm(id)) {
            this.juezhiConfirm = id;
            this.render();
            return;
          }
          void this.onActive(id);
        };
      });
    }

    if (bind('seats')) {
      this.root.querySelectorAll<HTMLElement>('[data-heroskill]').forEach((el) => {
        el.onclick = () => void this.onHeroSkill(el.dataset.heroskill!);
      });
      // 牌河按钮
      this.root.querySelectorAll<HTMLElement>('.rail-left [data-z]').forEach((el) => {
        el.onclick = () =>
          this.openZoneViewer(
            Number(el.dataset.zp) as PlayerId,
            el.dataset.z as 'river' | 'grave' | 'banished',
          );
      });
    }

    if (bind('top')) {
      const rulesBtn = this.root.querySelector<HTMLElement>('#rules');
      if (rulesBtn) rulesBtn.onclick = () => openRulebook();
      // 时点模式：自动 → 手动 → 关闭 → 自动
      const timing = this.root.querySelector<HTMLElement>('#timing');
      if (timing)
        timing.onclick = () => {
          const mode: 'auto' | 'manual' | 'off' =
            st.timingMode === 'auto' ? 'manual' : st.timingMode === 'manual' ? 'off' : 'auto';
          this.net!.intent('timing', undefined, mode);
        };
      const logtab = this.root.querySelector<HTMLButtonElement>('#logtab');
      if (logtab)
        logtab.onclick = () => {
          this.logOpen = !this.logOpen;
          this.render();
        };
      const logclose = this.root.querySelector<HTMLButtonElement>('#logclose');
      if (logclose)
        logclose.onclick = () => {
          this.logOpen = false;
          this.render();
        };
      // 手机端顶栏的牌河快捷键
      this.root.querySelectorAll<HTMLElement>('.k-top [data-z]').forEach((el) => {
        el.onclick = () =>
          this.openZoneViewer(
            Number(el.dataset.zp) as PlayerId,
            el.dataset.z as 'river' | 'grave' | 'banished',
          );
      });
    }

    if (bind('gameover')) {
      const goHome = this.root.querySelector<HTMLButtonElement>('#gohome');
      if (goHome) goHome.onclick = () => this.goHome();
    }

    if (bind('sidebar')) {
      // 增量渲染时 patchRegions 已处理贴底；旧版全量重绘在这里兜底
      if (changed === undefined) {
        const log = this.root.querySelector('#log');
        if (log) log.scrollTop = log.scrollHeight;
      }
    }

    // 只有已进入末段交接的牌才在重绘后继续隐藏；飞行前段仍保留真实占位。
    for (const anim of this.pendingDrawAnims.values()) {
      if (anim.hidden) this.hideDrawnCard(anim.card, anim.p);
    }
    this.playDrawAnimations(drawEvents);
  }

  /**
   * 从公开战报提取“成功宣告打出”。战报行格式由 announceActivation 固定为
   * `【玩家】打出【卡名】…`；只认这一动词，避免把“无效/反击/获得”误播。
   */
  private detectPlayReveals(st: GameState): void {
    const total = this.serverLogTotal || st.log.length;
    if (this.playLogTotal < 0) {
      this.playLogTotal = total;
      return;
    }
    if (total <= this.playLogTotal) {
      this.playLogTotal = total;
      return;
    }
    // logTotal 是累计条数；total - log.length 是已被裁掉的旧日志条数。
    const discarded = Math.max(0, total - st.log.length);
    const fresh = st.log.slice(Math.max(0, this.playLogTotal - discarded));
    this.playLogTotal = total;
    const now = performance.now();
    // 正式战报为 `P0 打出【卡】`（cnLog 转成“先手”）；兼容 `【先手】打出【卡】`。
    const parsePlayLine = (raw: string): { speaker: string; name: string } | null => {
      const m = this.cnLog(raw).trimStart().match(/^(?:【)?(先手|后手)(?:】)?\s*打出【([^】]+)】/);
      return m ? { speaker: m[1], name: m[2] } : null;
    };
    const playLines = fresh.map(parsePlayLine).filter((x): x is { speaker: string; name: string } => x != null);
    const batchRapid = playLines.length > 1 || now - this.lastPlayRevealAt < 2200 || !!this.playRevealActive;
    for (const parsed of playLines) {
      const speaker = parsed.speaker;
      const p: PlayerId | null = speaker === '先手' || speaker === 'P0' ? 0 : speaker === '后手' || speaker === 'P1' ? 1 : null;
      if (p == null) continue;
      const rapid = batchRapid;
      this.lastPlayRevealAt = now;
      this.playRevealQueue.push({ p, name: parsed.name, rapid });
    }
    if (this.playRevealActive && this.playRevealQueue.length) this.shortenPlayRevealForNext();
    this.pumpPlayReveal();
  }

  private pumpPlayReveal(): void {
    if (this.playRevealActive || !this.playRevealQueue.length) return;
    const item = this.playRevealQueue.shift()!;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const duration = reduce ? 900 : item.rapid ? 1000 : 2000;
    const host = document.createElement('div');
    host.className = `playreveal ${item.p === this.me ? 'is-me' : 'is-opp'} ${item.rapid ? 'is-rapid' : ''}`;
    host.setAttribute('role', 'status');
    host.setAttribute('aria-label', `${item.p === this.me ? '我方' : '对方'}打出 ${item.name}`);
    host.innerHTML = `
      <div class="playreveal-card">${cardImgHtml(item.name, 'playreveal-img', true)}</div>
      <div class="playreveal-copy">
        <span class="playreveal-who">${item.p === this.me ? '我方打出' : '对方打出'}</span>
        <strong>${esc(item.name)}</strong>
      </div>`;
    document.body.appendChild(host);
    // 强制首帧后再加 in，保证 transition 生效。
    void host.offsetWidth;
    host.classList.add('in');
    const fadeAt = Math.max(300, duration - 360);
    const active = {
      el: host,
      startedAt: performance.now(),
      fadeTimer: window.setTimeout(() => host.classList.add('out'), fadeAt),
      finishTimer: 0,
    };
    active.finishTimer = window.setTimeout(() => {
      host.remove();
      this.playRevealActive = null;
      this.pumpPlayReveal();
    }, duration);
    this.playRevealActive = active;
  }

  /** 连续出牌时，当前牌至少展示 1 秒，然后立即切到队列中的下一张。 */
  private shortenPlayRevealForNext(): void {
    const active = this.playRevealActive;
    if (!active) return;
    const wait = Math.max(0, 1000 - (performance.now() - active.startedAt));
    window.clearTimeout(active.fadeTimer);
    window.clearTimeout(active.finishTimer);
    window.setTimeout(() => {
      if (this.playRevealActive?.el !== active.el) return;
      active.el.classList.add('out', 'fast-out');
      this.playRevealActive = null;
      this.pumpPlayReveal();
      window.setTimeout(() => active.el.remove(), 150);
    }, wait);
  }

  private drawAnimKey(p: PlayerId, card: CardId): string {
    return `${p}:${card}`;
  }

  private handCardEl(p: PlayerId, card: CardId): HTMLElement | null {
    if (p !== this.me) return null;
    return this.root.querySelector<HTMLElement>(`.hand .card[data-card="${card}"]`);
  }

  private hideDrawnCard(card: CardId, p: PlayerId): void {
    this.handCardEl(p, card)?.classList.add('draw-incoming');
  }

  /**
   * 抽牌补间：牌背克隆从真实牌堆位置飞到新手牌的最终位置。
   * 不改变状态、不等待服务器；真实手牌只在动画期间临时透明，结束即恢复。
   */
  private playDrawAnimations(events: { p: PlayerId; source: PlayerId; card: CardId }[]): void {
    if (!events.length) return;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const liveEvents = events.filter(({ p, card }) => {
      if (this.pendingDrawAnims.has(this.drawAnimKey(p, card))) return false;
      if (!this.st.p[p].hand.includes(card)) return false;
      // 展开时飞向具体新牌；收起时飞向小牌叠。对方只有占位实例，飞向手牌计数。
      return [
        this.handCardEl(p, card),
        p === this.me ? this.root.querySelector<HTMLElement>('.handmini .hmstack') : null,
        p !== this.me ? this.root.querySelector<HTMLElement>('.opp-hand-fan') : null,
        this.root.querySelector<HTMLElement>(`.seatwrap[data-seat="${p}"] .phandnote`),
        this.root.querySelector<HTMLElement>(`.seatwrap[data-seat="${p}"] .pavatar`),
      ].some((el) => el?.isConnected && el.getClientRects().length > 0);
    });
    if (!liveEvents.length) return;

    for (const { p, source, card } of liveEvents) {
      const key = this.drawAnimKey(p, card);
      const token = ++this.drawAnimSeq;
      const record = { p, source, card, token, hidden: false };
      this.pendingDrawAnims.set(key, record);
      if (reduceMotion) {
        this.finishDrawAnimation(key);
        continue;
      }
      // 前段保留真实手牌占位；末段隐藏真身，让放大的牌背与卡面无缝交接。
      const delay = Math.min(5, this.pendingDrawAnims.size - 1) * 55;
      window.setTimeout(() => {
        const current = this.pendingDrawAnims.get(key);
        if (current?.token !== token) return;
        current.hidden = true;
        this.hideDrawnCard(card, p);
      }, delay + 285);
      window.setTimeout(() => {
        // 超时后若已被新状态移除，也只清理记录，不访问旧节点。
        if (this.pendingDrawAnims.get(key)?.token !== token) return;
        void this.animateOneDraw(record);
      }, delay);
    }
  }

  private async animateOneDraw(anim: { p: PlayerId; source: PlayerId; card: CardId; token: number }): Promise<void> {
    const p: PlayerId = anim.p;
    const card = anim.card;
    const key = this.drawAnimKey(p, card);
    const source = this.root.querySelector<HTMLElement>(`.deckpn[data-seat="${anim.source}"] .deckpile-art i:last-child`);
    const targets = [
      this.handCardEl(p, card),
      p === this.me ? this.root.querySelector<HTMLElement>('.handmini .hmstack') : null,
      p !== this.me ? this.root.querySelector<HTMLElement>('.opp-hand-fan') : null,
      this.root.querySelector<HTMLElement>(`.seatwrap[data-seat="${p}"] .phandnote`),
      this.root.querySelector<HTMLElement>(`.seatwrap[data-seat="${p}"] .pavatar`),
    ];
    const target = targets.find((el) => el?.isConnected && el.getClientRects().length > 0) ?? null;
    if (!source || !target || !source.isConnected) {
      this.finishDrawAnimation(key);
      return;
    }
    const s = source.getBoundingClientRect();
    const t = target.getBoundingClientRect();
    const targetCard = this.handCardEl(p, card);
    const tw = targetCard ? t.width : anim.p === this.me ? Math.min(104, Math.max(54, t.width)) : 34;
    const th = targetCard ? t.height : tw / CARD_RATIO;
    const w = Math.min(54, Math.max(24, s.width || 42));
    const h = w / CARD_RATIO;
    const from = { x: s.left + s.width / 2 - w / 2, y: s.top + s.height / 2 - h / 2 };
    const to = targetCard
      ? { x: t.left, y: t.top }
      : anim.p === this.me
        ? { x: t.left + t.width / 2 - tw / 2, y: t.top + t.height / 2 - th / 2 }
        : { x: t.left + t.width / 2 - tw / 2, y: t.top - th * .25 };
    const ghost = document.createElement('div');
    ghost.className = 'drawfly';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.width = `${w}px`;
    ghost.style.height = `${h}px`;
    ghost.style.left = '0';
    ghost.style.top = '0';
    document.body.appendChild(ghost);
    const dx = from.x - to.x;
    const arc = Math.min(76, Math.max(22, Math.abs(dx) * .13 + 14));
    const endScaleX = tw / w;
    const endScaleY = th / h;
    try {
      if (typeof ghost.animate !== 'function') {
        await new Promise((resolve) => window.setTimeout(resolve, 180));
        return;
      }
      const animation = ghost.animate(
        [
          { transform: `translate3d(${from.x}px, ${from.y}px, 0) rotate(5deg) scale(1)`, opacity: .55, offset: 0 },
          { transform: `translate3d(${(from.x + to.x) / 2}px, ${Math.min(from.y, to.y) - arc}px, 0) rotate(-3deg) scale(1.08, 1.08)`, opacity: 1, offset: .48 },
          { transform: `translate3d(${to.x}px, ${to.y}px, 0) rotate(0deg) scale(${endScaleX}, ${endScaleY})`, opacity: .96, offset: .86 },
          { transform: `translate3d(${to.x}px, ${to.y}px, 0) rotate(0deg) scale(${endScaleX * 1.015}, ${endScaleY * .995})`, opacity: 1, offset: 1 },
        ],
        { duration: window.innerWidth <= 980 ? 320 : 390, easing: 'cubic-bezier(.22,.7,.2,1)', fill: 'forwards' },
      );
      await animation.finished.catch(() => undefined);
    } finally {
      ghost.remove();
      this.finishDrawAnimation(key);
    }
  }

  private finishDrawAnimation(key: string): void {
    const anim = this.pendingDrawAnims.get(key);
    if (!anim) return;
    this.pendingDrawAnims.delete(key);
    this.handCardEl(anim.p, anim.card)?.classList.remove('draw-incoming');
    // 目标节点可能已因重绘更换；按 id 再清一次，避免新旧节点都停留在透明态。
    this.root
      .querySelectorAll<HTMLElement>(`.hand .card[data-card="${anim.card}"].draw-incoming`)
      .forEach((el) => el.classList.remove('draw-incoming'));
    this.handCardEl(anim.p, anim.card)?.classList.add('draw-landed');
    window.setTimeout(() => {
      this.handCardEl(anim.p, anim.card)?.classList.remove('draw-landed');
    }, 260);
  }

  /**
   * 对比上一帧，识别真正的“从牌堆抽到手牌”。
   * 抽牌计数用于排除检索 / 引渡等也会让牌堆减少、手牌增加的效果；
   * 回合切换时 stats.draws 会清零，因此同时要求 turn 相同。
   */
  private takeDrawEvents(st: GameState): { p: PlayerId; source: PlayerId; card: CardId }[] {
    const zones = new Map<CardId, string>();
    for (const c of st.cards) zones.set(c.id, `${c.zoneOwner}:${c.zone}`);
    const decks: [CardId[], CardId[]] = [[...st.p[0].deck], [...st.p[1].deck]];
    const draws: [number, number] = [st.p[0].stats.draws, st.p[1].stats.draws];
    const prev = this.drawAnimMemory;
    this.drawAnimMemory = { turn: st.turn, draws, decks, zones };
    if (!prev) return [];

    const events: { p: PlayerId; source: PlayerId; card: CardId }[] = [];
    for (const p of [0, 1] as PlayerId[]) {
      const count = Math.max(0, draws[p] - (prev.turn === st.turn ? prev.draws[p] : 0));
      const candidates = ([0, 1] as PlayerId[]).flatMap((source) => {
        const deckBefore = new Set(prev.decks[source]);
        return st.p[p].hand
          .filter(
            (c) =>
              deckBefore.has(c) &&
              prev.zones.get(c) === `${source}:deck` &&
              zones.get(c) === `${p}:hand`,
          )
          .map((card) => ({ p, source, card }));
      });
      // 回合切换会清空 stats.draws，此时以“上一帧在牌堆、现在在手牌”的实际
      // 实例为准；同回合再用计数排除检索 / 引渡等非抽牌入手。
      const picked = prev.turn === st.turn && count > 0 ? candidates.slice(-count) : candidates;
      events.push(...picked);
    }
    return events;
  }

  /** 终局横幅：胜利 / 败北（联机按视角） */
  private gameOverHtml(): string {
    const w = this.st.gameOver!;
    const title = this.net ? (w === this.me ? '胜 利' : '败 北') : '游 戏 结 束';
    return `<div class="over fs-overlay"><div class="overbox fs-result">
      <div class="ovtitle">${title}</div>
      <div class="ovsub">${this.sideName(w)} 获得本局胜利</div>
      <div class="actions"><button class="btn primary" id="gohome">返回大厅</button></div>
    </div></div>`;
  }

  /**
   * 状态栏：当前生效的增益 / 减益 / 临时状态，悬停看说明。
   * 没有状态时返回空串 —— 档案上方不会留一条空栏。
   */
  private statusHtml(p: PlayerId): string {
    const st = this.st;
    const ps = st.p[p];
    const items: { label: string; tip: string; bad?: boolean }[] = [];
    if (ps.armor > 0) items.push({ label: `护甲 ${ps.armor}`, tip: '受到伤害先扣护甲（破甲可跳过护甲）' });
    if (ps.spellPower > 0) items.push({ label: `法强 +${ps.spellPower}`, tip: '法术强度：你的法术与装备伤害 +X' });
    if (ps.cardDmgBonus > 0) items.push({ label: `聚能 +${ps.cardDmgBonus}`, tip: '聚能法杖累积：下一次卡牌伤害 +X，用掉即清零' });
    if (ps.vuln > 0) items.push({ label: `易伤 ${ps.vuln} 层`, tip: '易伤：下一次受到的伤害 +X，用掉即归零，回合末清空', bad: true });
    if (ps.dmgReduction) items.push({ label: '伤害 -50%', tip: '安如山：受到的伤害减半（向上取整）' });
    if (ps.immuneSpell) items.push({ label: '免疫法术', tip: '空城计：免疫法术伤害' });
    if (ps.noHeal) items.push({ label: '无法恢复', tip: '巫毒娃娃：无法回复生命', bad: true });
    if (ps.swiftCharge) items.push({ label: '迅捷', tip: '下一次攻击不消耗灵能' });
    if (ps.immuneTurn === st.turn) items.push({ label: '免疫伤害', tip: '慈悲渡魂灵刃：本回合免疫所有伤害' });
    if (ps.freeCastTurn === st.turn) items.push({ label: '用牌免费', tip: '本回合使用卡不消耗灵能' });
    if (ps.dmgBoostTurn === st.turn) items.push({ label: '受伤 +50%', tip: '魔气腾腾：本回合内下一次受到的伤害 +50%，用掉即失效', bad: true });
    if (ps.ignoreBans) items.push({ label: '无视禁制', tip: '百无禁忌 / 英雄技能：本局无视全部禁制' });
    if (ps.forbidPayback) items.push({ label: '禁制回伤', tip: '百无禁忌：本局使用禁制牌后对对方造成 3 点伤害' });
    if (ps.nextTurnEnergyGain > 0) items.push({ label: `下回合 +${ps.nextTurnEnergyGain} 灵能`, tip: '回合开始回满后额外到账（交相辉映 / 不堕金云）' });
    if (items.length === 0) return '';
    return `<div class="buffs">${items
      .map((b) => `<span class="buff ${b.bad ? 'bad' : ''}" title="${esc(b.tip)}">${b.label}</span>`)
      .join('')}</div>`;
  }

  /**
   * 等阶徽章（用户需求：不要「1/1/0」纯数字）：
   * 「法术 1 · 装备 1 · 状态 0」三枚分色小徽章，与卡牌类别色一致。
   */
  private tiersHtml(t: Tiers): string {
    return `<span class="tiers">
      <span class="tchip spell">法术<b>${t.spell}</b></span>
      <span class="tchip equip">装备<b>${t.equip}</b></span>
      <span class="tchip status">状态<b>${t.status}</b></span>
    </span>`;
  }

  /**
   * 玩家档案条（原"玩家条"）。
   *
   * 对战界面不铺立绘，身份只留 1:1 头像；状态栏单独一行压在档案上方，
   * 只有真的有状态时才出现 —— 空的时候不占任何高度。
   * 档案行只留 身份 / 生命灵能 / 数值 / 区域 / 技能 / 行动。
   */
  private playerBar(p: PlayerId, isBottom: boolean): string {
    const st = this.st;
    const ps = st.p[p];
    const active = st.active === p && st.phase === 'play';
    const hero = ps.hero;
    const title = isHero(hero) ? heroDef(hero).title : '未选择英雄';
    const status = this.statusHtml(p);
    return `<div class="seatwrap ${isBottom ? 'me' : 'opp'}" data-seat="${p}">
      ${
        status
          ? `<div class="statusline"><span class="slabel">状态栏</span>${status}</div>`
          : ''
      }
      <div class="pbar seat ${isBottom ? 'bottom' : ''} ${active ? 'active' : ''}">
      <div class="pwho">
        ${this.avatarHtml(p)}
        <div class="pmeta">
          <div class="pname">${this.sideName(p)}${active ? '<span class="tag">行动中</span>' : ''}</div>
          <div class="ptitle" title="${esc(this.heroTip(p))}">${hero ? `${esc(hero)} · ${esc(title)}` : '尚未绑定英雄'}</div>
        </div>
      </div>
      <div class="pvitals" title="生命 ${ps.hp}/${ps.maxHp} · 灵能 ${ps.energy}">
        ${this.hpBarHtml(p)}
        ${this.energyHtml(p)}
      </div>
      <div class="pnums">
        <span class="pn" title="${esc(this.atkTip(p))}"><b class="atk">${this.totalAtk(p)}</b><i>攻击</i></span>
        ${this.tiersHtml(ps.tiers)}
      </div>
      <div class="pskills">
        <span class="plabel">技能</span>
        ${this.heroSkillBtnsHtml(p)}
      </div>
      ${
        isBottom
          ? ''
          : `<div class="phandnote">手牌 ${ps.hand.length} · 保密</div>`
      }
      </div>
    </div>`;
  }

  /** 某个人的墓地此刻有没有"能发动/待裁决"的余烬（右下角按钮高亮用） */
  private graveHot(p: PlayerId): boolean {
    const st = this.st;
    if (st.emberReady.some((c) => st.p[p].grave.includes(c))) return true;
    return this.engFor().freeEmber(p).length > 0;
  }

  /**
   * 英雄头像（1:1 圆形）。
   *
   * 图片来自 `assets/heroes/avatar/<英雄名>.*`，由 tools/gen_hero_art.mjs 在构建时
   * 生成清单。**没放图的英雄不会渲染 `<img>`** —— 直接渲染会得到一个破图图标，
   * 比没有更丑；这里退化成"墨底首字"的印章式占位。
   */
  private avatarHtml(p: PlayerId): string {
    const hero = this.st.p[p].hero;
    const src = HERO_ART[hero]?.avatar;
    if (src) {
      return `<div class="pavatar"><img src="${esc(src)}" alt="${esc(hero)}" draggable="false" /></div>`;
    }
    return `<div class="pavatar ph" title="把 1:1 头像放到 assets/heroes/avatar/${esc(
      hero || '英雄名',
    )}.png 就会自动显示"><span>${esc(hero ? hero.slice(0, 1) : '？')}</span></div>`;
  }

  /** 生命条：数字压在条上，护甲用小字挂在后面 */
  private hpBarHtml(p: PlayerId): string {
    const ps = this.st.p[p];
    const pct = Math.max(0, Math.min(100, (ps.hp / Math.max(1, ps.maxHp)) * 100));
    const low = ps.hp <= ps.maxHp * 0.3 ? ' low' : '';
    return `<div class="hpbar${low}" title="生命 ${ps.hp}/${ps.maxHp}${
      ps.armor > 0 ? ` · 护甲 ${ps.armor}` : ''
    }">
      <span class="hpfill" style="width:${pct}%"></span>
      <span class="hptxt"><b>${ps.hp}</b><em>/${ps.maxHp}</em>${
        ps.armor > 0 ? `<s>甲 ${ps.armor}</s>` : ''
      }</span>
    </div>`;
  }

  /**
   * 灵能槽（用户 2026-12-02：灵能以槽位形式显示，不要数字）。
   * 上限 = 槽位总数；亮槽 = 当前可用；超出上限的灵能（gainEnergy 可攒）
   * 用暖色溢出槽表示（最多画 4 枚，再多以 +n 收尾）。具体数值在悬停提示里。
   */
  private energyHtml(p: PlayerId): string {
    const ps = this.st.p[p];
    // 有效上限 = 基础上限 + 场上派生减益（【冰蟾毒息】）；见 GameState.effectiveEnergyMax
    const energyMax = this.st.effectiveEnergyMax(p);
    const max = Math.max(1, energyMax);
    const lit = Math.min(ps.energy, max);
    const over = Math.max(0, ps.energy - max);
    const slots = Array.from({ length: max }, (_, i) => `<i class="eslot${i < lit ? ' on' : ''}"></i>`).join('');
    const overSlots = Array.from({ length: Math.min(over, 4) }, () => '<i class="eslot over on"></i>').join('');
    return `<div class="enrow" title="灵能 ${ps.energy}/${energyMax}（回合开始回满、回合结束清零；普通攻击也消耗 1 点，迅捷可免）">
      <span class="elabel">灵能</span>
      <span class="eslots">${slots}${overSlots}</span>${over > 4 ? `<span class="eover">+${over - 4}</span>` : ''}
    </div>`;
  }

  /**
   * 总攻击力 = 基础攻击力（含白起·浴血的加成）+ 武器攻击力。
   *
   * 用户 2026-10-21 裁定 R-72：两者**相加**，不再沿用 R-64 的"替换"。
   * 决斗场面板要直接显示这个数字，否则玩家只能自己算。
   */
  private totalAtk(p: PlayerId): number {
    const st = this.st;
    const w = st.weaponOf(p);
    const wAtk = w != null ? st.cards[w].atk : 0;
    return st.p[p].baseAtk + heroAtkBonus(st, p) + wAtk;
  }

  /** 攻击力构成说明（悬停用）：基础 + 浴血 + 武器 = 总数 */
  private atkTip(p: PlayerId): string {
    const st = this.st;
    const ps = st.p[p];
    const w = st.weaponOf(p);
    const h = heroAtkBonus(st, p);
    const parts = [`基础 ${ps.baseAtk}`];
    if (h > 0) parts.push(`浴血 +${h}`);
    if (w != null) parts.push(`${st.name(w)} +${st.cards[w].atk}`);
    return `总攻击力 = ${parts.join(' + ')} = ${this.totalAtk(p)}`;
  }

  /** 英雄面板的悬停提示：称号 + 全部技能（含主动/被动） */
  private heroTip(p: PlayerId): string {
    const st = this.st;
    const name = st.p[p].hero;
    if (!isHero(name)) return '未选择英雄（面板 3 攻 / 40 血）';
    const d = heroDef(name);
    const lines = d.skills.map((s) => `${s.name}${s.active ? '（主动）' : ''}${s.once ? '（限定）' : ''}：${s.desc}`);
    return [`${name} · ${d.title}`, `攻 ${d.atk} / 血 ${d.hp}`, '', ...lines].join('\n');
  }

  /**
   * 英雄技能按钮。
   *
   * 用户 2026-10-22：**不再标"主动/被动"**，所有技能只显示名字；
   * 能发动就整枚按钮点亮（朱砂底），不能发动就是灰的。
   * 被动/触发技没有 data-heroskill，点不动，但名字与说明仍常驻。
   */
  private heroSkillBtnsHtml(p: PlayerId): string {
    const st = this.st;
    const hero = st.p[p].hero;
    if (!isHero(hero)) return '<span class="bempty">未绑定</span>';
    const acts = new Map(heroActives(st, p).map((a) => [a.name, a]));
    const mine = p === this.me;
    const locked = this.pending != null || this.busy || this.resonanceBlocking;
    return heroDef(hero)
      .skills.map((s) => {
        const a = acts.get(s.name);
        if (!a) {
          return `<button type="button" class="heroskill" title="${esc(s.name)}\n${esc(
            s.desc,
          )}"><span class="hskname">${esc(s.name)}</span></button>`;
        }
        const can = a.ok && mine && !locked;
        const why = !mine ? '对手的技能，仅展示' : !a.ok ? a.why : locked ? '正在结算 / 等待响应' : '';
        return `<button type="button" class="heroskill ${can ? 'ready' : ''}" data-heroskill="${esc(
          a.name,
        )}" title="${esc(a.desc)}${can ? '\n\n现在可以发动' : `\n\n（现在不能发动：${esc(why)}）`}" ${
          can ? '' : 'disabled'
        }><span class="hskname">${esc(a.name)}</span></button>`;
      })
      .join('');
  }

  /** 点英雄技能按钮 */
  private async onHeroSkill(skill: string): Promise<void> {
    if (this.busy || this.pending) return;
    if (this.resonanceBlocking) {
      this.flashResonance();
      return;
    }
    this.busy = true;
    this.render();
    this.net!.intent('hero', undefined, skill);
  }

  private canAttack(): boolean {
    const st = this.st;
    if (this.pending) return false;
    /*
     * 默认只有回合玩家能攻击；【青行灯】聚神是唯一例外。
     * 注意这里必须用**自己**的资源算可用性 —— 以前直接用 st.active，
     * 在对方回合会拿对手的灵能/次数来判断自己的按钮。
     */
    const p = this.me;
    // 阶段 / 跳过出牌阶段（神净讨魔）/ 槐阴鬼：与 attack() 共用 core 的判定
    if (attackBlockedReason(st, p) != null) return false;
    if (st.active !== p && !canAttackOutOfTurn(st, p)) return false;
    // 空手也能攻击：英雄本体有攻击力（wiki 9.1「英雄普通攻击」）
    // 次数口径与引擎共用 core/rules.attackLimit（细风扶柳剑 / 狂暴 / 临时加成）
    if (st.p[p].attacksUsed >= attackLimit(st, p)) return false;
    return st.p[p].swiftCharge || st.p[p].energy >= 1;
  }

  /**
   * 场上单排格阵（用户 2026-12-03 二次定稿）：
   * 整个战场两排 —— 上排对手、下排我方；每排 10 格，
   * 正中间一道竖线分开「装备区（左 5 格）」与「状态区（右 5 格）」。
   * 格子大小 = 卡图比例；装备/状态各从自己的区首格开始摆放，
   * 超过 5 张时自动向后挤（不丢牌，只是越过中线）。
   *
   * 点击任意场上卡 → 左侧悬浮完整卡图；
   * 场上装备的主动技仍是「发动」小按钮（data-active）。
   */
  private fieldHtml(p: PlayerId, mine: boolean): string {
    const st = this.st;
    const fs = st.p[p].field;
    const equips = fs.filter((c) => st.category(c) === 'equip');
    const statuses = fs.filter((c) => st.category(c) === 'status');
    const others = fs.filter((c) => st.category(c) !== 'equip' && st.category(c) !== 'status');

    const cell = (c: CardId): string => {
      const sub = st.sub(c);
      const cat = st.category(c);
      const isStatus = cat === 'status';
      const dur = isStatus ? `${st.cards[c].dur}回合` : `${Math.max(0, st.cards[c].dur)}耐`;
      const atk = st.cards[c].atk ? ` ${st.cards[c].atk}攻` : '';
      const active = ACTIVES[st.name(c)];
      const fusedActive = (st.cards[c].fused ?? []).map((n) => ACTIVES[n]).find((d) => d != null);
      const def = active ?? fusedActive;
      let act = '';
      if (mine && def) {
        const chk = canUseActive(st, p, c, null);
        const used =
          !def.repeatable &&
          (st.cards[c].activeTurn === st.turn ||
            Object.values(st.cards[c].fusedActTurn ?? {}).includes(st.turn));
        const ok = chk.ok && !this.busy && !this.pending && !this.resonanceBlocking;
        const limit = def.repeatable ? '可反复发动' : '一回合一次';
        const tip = ok ? `${def.label}（${limit}）\n\n${st.def(c).text}` : esc(chk.why);
        act = `<span class="act ${ok ? 'on' : 'off'}" ${ok ? `data-active="${c}"` : ''} title="${tip}">${used ? '已用' : '发动'}</span>`;
      }
      const juezhiReady =
        mine && st.name(c) === '爵制' && !!act.includes('act on') && !this.busy && !this.pending;
      const seal = cat === 'equip' ? '装' : isStatus ? '态' : '卡';
      return `<div class="fcell type-${cat} ${subClass(sub)}${juezhiReady ? ' juezhi-ready' : ''}" data-fieldcard="${c}" title="${esc(st.def(c).text)}">
        ${cardImgHtml(st.name(c), 'cimg', true)}
        <span class="fseal">${seal}</span>
        <span class="fstats">${esc(sub)}${atk} · ${dur}</span>
        ${act}
      </div>`;
    };

    // 左右两区各 5 格：装备从左往右，状态从中线往右；其他类别跟在状态后面
    const left: string[] = equips.map(cell);
    const right: string[] = [...statuses, ...others].map(cell);
    while (left.length < 5) left.push('<div class="fcell emptycell"></div>');
    while (right.length < 5) right.push('<div class="fcell emptycell"></div>');

    return `<div class="fgrid">
      <div class="fzonegrid fzone-equip">${left.join('')}</div>
      <div class="fdivider" role="separator" aria-label="装备区与状态区分界"><i></i></div>
      <div class="fzonegrid fzone-status">${right.join('')}</div>
    </div>`;
  }

  /**
   * 手牌卡（图像化重构）：整张真卡图 + 费用角标 + 状态角标。
   * 卡图本身就是完整卡面（文字 / 数值 / 勾玉都在图里），
   * 看不清时点卡 → 左侧悬浮完整卡图（openCardDock）。
   */
  private cardHtml(c: CardId, p: PlayerId, canAct: boolean, idx = 0, total = 1): string {
    const st = this.st;
    const d = st.def(c);
    const cost = costOf(st, p, c);
    const costTxt =
      cost.cost === 0
        ? '<span class="cost free">免费</span>'
        : `<span class="cost">${cost.cost} 灵能</span>`;

    let enabled: boolean;
    let tip: string;
    let extra = '';

    if (this.pending) {
      // 连锁响应中：只有真正合法的牌可点
      const opt = this.pending.ctx.options.find((o) => o.card === c);
      enabled = !!opt;
      tip = opt ? `${opt.hint}\n\n${d.text}` : `此刻不能连锁这张牌\n\n${d.text}`;
      if (opt) extra = 'responsive';
    } else {
      const chk = canPlay(st, p, c);
      enabled = chk.ok && canAct;
      tip = chk.ok ? d.text : chk.why;
      // 时机类卡（卸力/无效无效等）主动打出时永远是灰的，标注原因
      const tm = timingOf(d.name);
      if (!tm.proactive) extra = 'timing';
      // 效果尚未实现的卡，右上角标"未实现"
      if (!IMPLEMENTED.has(d.name)) extra = (extra ? extra + ' ' : '') + 'todo';
    }

    // 扇形手牌：按「距手牌中央的位次」给每张卡编号，
    // 旋转 / 下沉 / 重叠都由 CSS 的 --i / --n 计算，hover 时抬起转正。
    const mid = (total - 1) / 2;
    const off = idx - mid;

    return `<div class="card imgcard type-${st.category(c)} ${subClass(d.sub)} ${enabled ? '' : 'disabled'} ${extra}" data-play="${enabled ? c : ''}" data-card="${c}"
                 draggable="${enabled && !this.pending ? 'true' : 'false'}"
                 style="--i:${idx};--off:${off.toFixed(2)}"
                 title="${esc(tip)}">
      ${cardImgHtml(d.name, 'cimg', true)}
      ${costTxt}
    </div>`;
  }

  /** 右键（桌面）/ 长按（手机）也走左侧悬浮卡图 —— 入口统一 */
  private bindCardPeek(): void {
    this.root.querySelectorAll<HTMLElement>('.hand .card').forEach((el) => {
      const id = Number(el.dataset.card);
      if (!Number.isInteger(id)) return;
      el.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        this.openCardDock(id, el.closest('.hand') != null);
      });
      let timer = 0;
      let sx = 0;
      let sy = 0;
      let fired = false;
      el.addEventListener(
        'touchstart',
        (ev) => {
          const t = ev.touches[0];
          sx = t.clientX;
          sy = t.clientY;
          fired = false;
          timer = window.setTimeout(() => {
            fired = true;
            this.openCardDock(id, el.closest('.hand') != null);
          }, 480);
        },
        { passive: true },
      );
      el.addEventListener(
        'touchmove',
        (ev) => {
          const t = ev.touches[0];
          if (Math.abs(t.clientX - sx) > 8 || Math.abs(t.clientY - sy) > 8) {
            clearTimeout(timer);
            fired = false;
          }
        },
        { passive: true },
      );
      el.addEventListener('touchend', (ev) => {
        clearTimeout(timer);
        // 长按已经弹出卡面：拦掉随后的 click，免得松手把牌打出
        if (fired) ev.preventDefault();
      });
      el.addEventListener('touchcancel', () => clearTimeout(timer));
    });
  }

  /**
   * 手牌双模式的模式切换（document 级 capture 监听，构造器里绑一次）。
   *
   *  - 点在手牌区（展开态的手牌 / 收起态的小牌叠）→ 展开；
   *  - 点在其他任何地方 → 收起。例外：按钮、场上「发动」、弹窗、战报抽屉、
   *    骰子提示这些「操作类」点击不收起 —— 收起是"收起来看战场"，
   *    不是打断操作。
   * 连锁响应 / 共鸣询问挂着时不允许收起（手牌里可能正有要响应的牌）。
   */
  private onGlobalHandClick(ev: MouseEvent): void {
    if (!this.net?.view) return;
    if (this.modalOpen) return;
    // 刚结束一次拖拽：忽略随后的 click，避免误把手牌区收起来
    if (performance.now() < this.suppressClickUntil) return;
    if (this.st.gameOver != null) return;
    if (this.pending || this.resonPending) {
      if (!this.handOpen) this.handOpen = true;
      return;
    }
    const t = ev.target as HTMLElement | null;
    if (!t || typeof t.closest !== 'function') return;
    // 点在手牌区（无论哪种形态）→ 展开
    if (t.closest('.handwrap, .handmini')) {
      if (!this.handOpen) {
        this.handOpen = true;
        this.render();
      }
      return;
    }
    // 操作类点击不收起
    if (
      t.closest(
        'button, .act, .modal, .overlay, .dkdetail, .respbar, .lograil, .logtab, .dicetoast, .deckwrap, .modalrestore',
      )
    )
      return;
    if (!this.handOpen) return;
    this.handOpen = false;
    this.render();
  }

  /** 收起态的右下角小牌叠（卡背小叠 + 张数），点击展开 */
  private handMiniHtml(viewHand: CardId[]): string {
    const n = viewHand.length;
    const layers = Math.min(n, 5);
    const stack = Array.from(
      { length: layers },
      (_, i) => `<i style="--i:${layers - 1 - i}"></i>`,
    ).join('');
    return `<div class="handmini" title="点击展开手牌">
      <span class="hmstack">${stack}</span>
      <span class="hminfo"><b>${n}</b><i>手牌</i></span>
    </div>`;
  }

  /**
   * 左侧悬浮完整卡图（用户 2026-12-03）。
   *
   * 点场上 / 手牌任意卡，屏幕左侧浮出整张真卡图 —— 手牌区小、卡图文字看不清
   * 的弊病由此解决。面板挂在 document.body（render() 全量重绘不会抹掉它），
   * 再点别的卡就换内容；「✕」或 Esc 收起。
   * 从手牌打开时带「打出」按钮（可打出才亮，不可打出时写明原因）——
   * 出牌动作从"点卡"迁移到了这里。
   */
  private openCardDock(c: CardId, fromHand = false): void {
    const d = this.st.def(c);
    if (!d) return;
    this.showCardDock(d, fromHand ? c : null);
  }

  /** 从「相关卡」跳转：只有卡面，没有手牌实例（所以不能打出） */
  private openDockByDef(defId: number): void {
    const d = CARDS[defId];
    if (d) this.showCardDock(d, null);
  }

  /**
   * 悬浮大卡本体：左卡图 + 右信息栏。
   *
   * 右栏以前只有「类型 + 关键词 + 效果」，大半个面板是空的；
   * 2026-12-15 起补齐类型/时机/关键词解释/札记/相关卡五段，
   * 让玩家在一屏里就能决定「这张牌该不该留」。
   * `handCard` = 从手牌打开时的实例 id（有它才有费用与「打出」）。
   */
  private showCardDock(d: CardDef, handCard: CardId | null): void {
    if (!this.peekEl) {
      this.peekEl = document.createElement('div');
      this.peekEl.className = 'cardpeek';
      document.body.appendChild(this.peekEl);
    }
    const el = this.peekEl;
    const st = this.st;
    const fromHand = handCard != null;
    const cost = fromHand ? costOf(st, this.me, handCard!) : null;
    const chk = fromHand ? canPlay(st, this.me, handCard!) : null;
    const canPlayNow =
      fromHand &&
      chk != null &&
      chk.ok &&
      st.phase === 'play' &&
      st.gameOver == null &&
      st.active === this.me &&
      !this.pending &&
      !this.resonanceBlocking &&
      !this.busy;
    const tm = timingInfo(d.name);
    const durLabel = d.dur != null ? `${d.dur} ${d.type === '装备' ? '耐久' : '回合'}` : '';
    const facts = [
      ['类型', `${d.type} · ${d.sub}`],
      ['等阶', `${d.tier} 阶`],
      ...(d.atk != null ? [['攻击', `${d.atk}`]] : []),
      ...(durLabel ? [[d.type === '装备' ? '耐久' : '持续', String(d.dur)]] : []),
      ['时机', tm.label],
    ];
    const gloss = d.kw.filter((k) => KEYWORD_GLOSS[k]);
    const related = relatedCards(d.id);
    el.innerHTML = `
      <header class="fs-head cphead">
        <div class="fs-title">
          <span class="fs-eyebrow">卡牌图鉴 · ${esc(d.type)} · ${esc(d.sub)}</span>
          <h2>${esc(d.name)}${isLegendary(d.name) ? '<span class="dklegend">传说</span>' : ''}</h2>
        </div>
        <div class="fs-headtools">
          <button class="fs-close" id="peekclose" title="关闭（Esc）" aria-label="关闭">✕</button>
        </div>
      </header>
      <div class="fs-body cpbody">
        <div class="cpart">
          <div class="cpimg">${cardImgHtml(d.name, '', true)}</div>
          <dl class="cpfacts">
            ${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}
          </dl>
        </div>
        <div class="cpdetails">
          <section class="cpsec">
            <h3>卡牌效果</h3>
            <div class="cptext">${kwd(d.text)}</div>
            ${d.kw.length ? `<div class="cpkeywords">${d.kw.map((k) => `<button type="button" data-cpkeyword="${esc(k)}">${esc(k)}</button>`).join('')}</div>` : ''}
          </section>
          ${
            gloss.length
              ? `<section class="cpsec">
                  <h3>关键词解释</h3>
                  <ul class="cpgloss">${gloss
                    .map((k) => `<li><b>${esc(k)}</b><span>${esc(KEYWORD_GLOSS[k])}</span></li>`)
                    .join('')}</ul>
                </section>`
              : ''
          }
          <section class="cpsec">
            <h3>发动时机</h3>
            <p class="cptiming"><b>${esc(tm.label)}</b>${esc(tm.detail)}</p>
          </section>
          <section class="cpsec">
            <h3>卡面札记</h3>
            <p class="cpnote">${cardNote(d).map((s) => esc(s)).join(' ')}</p>
          </section>
          ${
            related.length
              ? `<section class="cpsec">
                  <h3>相关卡 <span class="cpsechint">共同关键词 / 同子类</span></h3>
                  <div class="cprelated">${related
                    .map((rid) => {
                      const rd = CARDS[rid];
                      return `<button type="button" class="cprel" data-cprel="${rid}" title="${esc(rd.name)}">
                        ${cardImgHtml(rd.name, 'cprelthumb')}<span>${esc(rd.name)}</span>
                      </button>`;
                    })
                    .join('')}</div>
                </section>`
              : ''
          }
          ${fromHand && !canPlayNow && chk ? `<div class="cpwhy">此刻不能打出：${esc(chk.why)}</div>` : ''}
        </div>
      </div>
      <footer class="fs-foot cpops">
        <button class="btn" id="peekrules">关键字词典</button>
        ${
          fromHand
            ? `<button class="btn primary" id="peekplay" ${canPlayNow ? '' : 'disabled'}>${
                cost && cost.cost === 0 ? '免费打出' : `打出 · ${cost?.cost ?? 0} 灵能`
              }</button>`
            : '<button class="btn primary" id="peekdone">返回战场</button>'
        }
      </footer>`;
    el.classList.add('open', 'fullscreen-panel');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    document.body.classList.add('modal-open');
    el.querySelector<HTMLElement>('#peekclose')!.onclick = () => this.closeCardDock();
    el.querySelector<HTMLElement>('#peekdone')?.addEventListener('click', () => this.closeCardDock());
    el.querySelector<HTMLElement>('#peekrules')!.onclick = () => {
      this.closeCardDock();
      openRulebook('terms');
    };
    el.querySelectorAll<HTMLElement>('[data-cpkeyword]').forEach((b) => {
      b.onclick = () => {
        this.closeCardDock();
        openRulebook('terms');
        const key = b.dataset.cpkeyword ?? '';
        window.setTimeout(() => {
          const search = document.querySelector<HTMLInputElement>('#rbsearch');
          if (search) {
            search.value = key;
            search.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }, 0);
      };
    });
    el.querySelectorAll<HTMLElement>('[data-cprel]').forEach((b) => {
      b.onclick = () => this.openDockByDef(Number(b.dataset.cprel));
    });
    const play = el.querySelector<HTMLElement>('#peekplay');
    if (play && handCard != null)
      play.onclick = () => {
        this.closeCardDock();
        void this.onPlay(handCard);
      };
  }

  private closeCardDock(): void {
    this.peekEl?.classList.remove('open');
    if (!document.querySelector('.overlay, .rbover, .dkdetail, .deckwrap, .fs-confirm, .cardpeek.open')) {
      document.body.classList.remove('modal-open');
    }
  }

  /**
   * 战报美化：
   *  - P0/P1 → 先手/后手；等阶三连「1/1/0」→ 分色徽章「法术1 装备1 状态0」
   *  - 卡名【…】做成纸签、关键字加粗
   *  - 按内容分色：伤害 / 恢复 / 出牌 / 抽牌 / 弃置 / 灵能 / 升阶
   *  - 卷首固定「战报」页眉，行首有墨点时间线，最新一条轻微强调
   */
  private logHtml(): string {
    const rows = this.st.log;
    const lines = rows
      .map((raw, i) => {
        // 引擎的回合分隔/终局行以 \n 开头（`\n─── 第 N 回合…`），先剥掉再判类型
        const l = this.cnLog(raw).replace(/^\n+/, '');
        const head = l.startsWith('───') || l.startsWith('===');
        if (head) {
          // ─── 第 1 回合 · 先手 ─── → 去掉装饰线，改成居中徽章
          const inner = esc(l.replace(/^[─=\s]+|[─=\s]+$/g, ''));
          return `<div class="l head"><span class="turnbadge">${inner}</span></div>`;
        }
        let cls = '';
        if (l.includes('伤害')) cls = 'dmg';
        else if (/恢复|治疗|回血/.test(l)) cls = 'heal';
        else if (/对局开始|游戏结束|终局|初始等阶/.test(l)) cls = 'notice';
        else if (/打出|发动|使用/.test(l)) cls = 'play';
        else if (/抽到|抽 \d|摸牌|摸 \d/.test(l)) cls = 'draw';
        else if (/弃置|破坏|除外|放入墓地|进墓地/.test(l)) cls = 'mute';
        else if (/灵能/.test(l)) cls = 'energy';
        else if (/升阶/.test(l)) cls = 'tier';
        if (i === rows.length - 1) cls += ' last';
        let h = esc(l);
        h = prettyTiersHtml(h);
        h = h.replace(/【([^】]+)】/g, '<span class="lcard">【$1】</span>');
        h = h.replace(KWD_RE, '<b class="kwb">$1</b>');
        return `<div class="l ${cls}">${h}</div>`;
      })
      .join('');
    return `<div class="loghead"><span>战 报</span><i>${
      this.st.gameOver != null ? '终局' : `第 ${this.st.turn} 回合`
    }</i></div><div class="loginner">${lines}<div class="logend">— 待 续 —</div></div>`;
  }

  private chainHtml(): string {
    const st = this.st;
    if (st.chain.length === 0) return `<div class="empty">连锁为空</div>`;
    return [...st.chain]
      .reverse()
      .map(
        (l) =>
          `<div class="link ${l.negated ? 'neg' : ''}">${esc(l.name)}<br><span class="meta"><span class="spd">速 ${l.speed}</span>${this.shortName(l.caster)}${l.negated ? ' · 已无效' : ''}</span></div>`,
      )
      .join('');
  }

  /**
   * 对方思考中（联机）—— 用户 2026-10-22：
   * 对方正在答题（要不要响应 / 选目标…）期间**常驻**显示，直到对方放弃或响应、
   * 下一帧状态到来才消失。此前这段时间界面静止、点了还弹「引擎正在结算」，
   * 玩家会以为自己卡死了；说清「是对方在想」就没有这个误会。
   */
  private thinkingBar(): string {
    if (!this.net) return '';
    if (this.solo && this.aiPlanning) {
      return `<div class="respbar wait solo-thinking">
        <div class="ri"><b>玄机 AI 正在思考</b><span>正在分析局面、选择动作与响应，稍候就好</span></div>
      </div>`;
    }
    if (this.thinking == null || this.thinking === this.me) return '';
    const title = this.solo ? '玄机 AI 正在思考' : '对方思考中';
    const sub = this.solo ? '正在决定如何应对，稍候就好' : '对方正在决定是否响应，稍候就好';
    return `<div class="respbar wait">
      <div class="ri"><b>${title}</b><span>${sub}</span></div>
    </div>`;
  }

  /**
   * 响应提示条：告诉你是谁在响应、可以点哪些牌。
   *
   * 两种来源写法必须不同（`ResponseCtx.window` 区分）：
   *  - 连锁：有一张牌正等着结算，说的是"能不能接这个速度"
   *  - 时点：连锁是空的，说的是"现在正是回合开始/弃牌阶段结束前…"
   */
  private responseBar(): string {
    const pr = this.pending!;
    const st = this.st;
    const win = pr.ctx.window;
    const last = st.chain[st.chain.length - 1];
    const who = last ? `${this.shortName(last.caster)} 的【${last.name}】` : '上一张牌';
    const lead = win
      ? `<b>⏱ ${esc(win.label)}</b>
        <span>${this.sideName(pr.p)}可以在此发动速攻/反制法术或场上装备的触发式响应</span>`
      : `<b>⚡ 时机触发</b>
        <span>${esc(who)}等待结算 —— ${this.sideName(pr.p)}可以连锁</span>`;
    const opts = pr.ctx.options;
    return `<div class="respbar">
      <div class="ri">${lead}</div>
      <div class="ropts">
        ${opts
          .map(
            (o) =>
              `<button class="rchip" data-resp="${o.card}">${
                // 场上装备的触发式响应：不花灵能、不换区域，和"从手牌打出"不是一回事，
                // 玩家必须一眼能分辨（否则会以为点了要付费/会消耗手牌）
                o.source === 'field' ? '<span class="tag">场上</span>' : ''
              }${esc(o.name)}<span>${esc(o.hint)}</span></button>`,
          )
          .join('')}
      </div>
      <button class="btn" id="pass">${win ? '放弃发动' : '放弃响应'}</button>
    </div>`;
  }

  // -------------------------------------------------------------- 交互

  /**
   * 牌河按钮（留在各自的玩家面板里 —— 共鸣卡挂在牌河上，属于"这个人的东西"）。
   *
   * 两种"亮"：
   *  - 被事件吵醒的条件型共鸣（`st.resonReady`）→ 按钮高亮，等玩家裁决
   *  - 无条件型共鸣（`eng.freeResonance`）      → 按钮高亮，进查看器可点「发动」
   *
   * 墓地/除外区是**公开信息**（双方都能点开看），用户 2026-10-22 要求
   * 统一收进右下角、双方对称摆放 —— 见 `dockZonesHtml`。
   */
  private riverBtnHtml(p: PlayerId): string {
    const st = this.st;
    // 牌河保密：对手是否有可发动的共鸣也不该亮出来，只对本方高亮
    const mine = p === this.me;
    const readyR = mine && st.resonReady.some((c) => st.p[p].river.includes(c));
    const freeR = mine && this.engFor().freeResonance(p).length > 0;
    const hot = readyR || freeR;
    return `<div class="zones river-zone" data-seat="${p}">
      <button class="zbtn ${hot ? 'hot' : ''}" data-z="river" data-zp="${p}" title="${mine ? '牌河：点击查看，可发动的共鸣卡会高亮' : '对方牌河：内容保密，仅公开数量；点击查看'}">
        <span class="river-mark" aria-hidden="true">河</span>
        <span class="river-copy"><small>${mine ? '我方' : '对方'}</small><b>牌河</b></span>
        <span class="zn">${st.p[p].river.length}</span>
        ${hot ? `<span class="zbadge">${readyR ? '待裁决' : '可发动'}</span>` : ''}
      </button>
    </div>`;
  }

  /** 右侧牌堆：只展示卡背与真实剩余张数，不提供查看/排序等不存在的操作。 */
  private deckPileHtml(p: PlayerId, mine: boolean): string {
    const n = this.st.p[p].deck.length;
    return `<div class="deckpile deckpn ${mine ? 'mine' : 'opp'}" data-seat="${p}" title="${mine ? '我方' : '对方'}牌堆剩余 ${n} 张">
      <span class="deckpile-label">${mine ? '我方' : '对方'}</span>
      <span class="deckpile-art" aria-hidden="true"><i></i><i></i><i></i></span>
      <b>${n}</b><small>牌堆</small>
    </div>`;
  }

  /**
   * 右下角：墓地 / 除外区，**双方各一套**（用户 2026-10-22）。
   *
   * 墓地和除外区都是公开信息 —— 对手的也该点得开（余烬能发动、战报要审计）。
   * 之前只在各自玩家面板里放小按钮，对手那套挤在窄栏里几乎看不见。
   * 现在：我方在上（墓地大、除外小），对方在下（同样对称，字号小一号）。
   */
  private dockZonesHtml(): string {
    const st = this.st;
    const me = this.me;
    const opp = other(me);
    const hot = this.graveHot(me);
    const z = (
      p: PlayerId,
      zone: 'grave' | 'banished',
      cls: string,
      label: string,
      n: number,
      tip: string,
      badge = '',
    ): string =>
      `<button class="dtzone ${cls}" data-z="${zone}" data-zp="${p}" title="${esc(tip)}">${
        badge ? `<span class="zbadge">${badge}</span>` : ''
      }<span class="dzk">${label}</span><b>${n}</b></button>`;
    return `<div class="dtzones">
      <div class="dtzones-main">
        ${z(me, 'grave', `grave${hot ? ' hot' : ''}`, '墓地', st.p[me].grave.length, '我方墓地：余烬卡可从这里发动，点击查看', hot ? '可发动' : '')}
        ${z(me, 'banished', 'banish', '除外', st.p[me].banished.length, '我方除外区：被放逐的牌，点击查看')}
      </div>
      <div class="dtzones-other">
        ${z(opp, 'grave', 'ograve', '对方墓地', st.p[opp].grave.length, '对方墓地（公开信息）：点击查看')}
        ${z(opp, 'banished', 'obanish', '对方除外', st.p[opp].banished.length, '对方除外区（公开信息）：点击查看')}
      </div>
    </div>`;
  }

  /**
   * 区域查看器：弹窗列出该区域全部牌（牌河 / 墓地 / 除外区）。
   *
   * 能发动的牌在这里直接给「发动」按钮（墓地=余烬，牌河=共鸣）——
   * 弹窗内可点、不打断询问流程；点发动先关弹窗再走原 onFreeEmber /
   * onFreeResonance 通道（确认弹窗在 doEmber / activateResonance 里）。
   */
  private openZoneViewer(p: PlayerId, zone: 'river' | 'grave' | 'banished'): void {
    if (this.modalOpen) return;
    const st = this.st;
    const eng = this.engFor();
    const cards =
      zone === 'river' ? st.p[p].river : zone === 'grave' ? st.p[p].grave : st.p[p].banished;
    const title = zone === 'river' ? '牌河' : zone === 'grave' ? '墓地' : '除外区';
    /*
     * 牌河是保密的：对手只能看到张数，看不到是哪些卡。
     * 服务器下发的视图里这些实例已是卡背（defId = -1），这里直接不渲染。
     */
    if (zone === 'river' && p !== this.me) {
      const { overlay, box } = this.openModal();
      box.classList.add('river-dialog');
      box.innerHTML = `
        <h3>${this.sideName(p)} · 牌河</h3>
        <div class="sub">共 ${cards.length} 张。对手牌河仅公开数量，不展示卡名与顺序。</div>
        <div class="river-secret" aria-label="${cards.length} 张保密卡牌">
          <div class="river-secret-row">
            ${cards.length
              ? cards
                  .slice(0, 5)
                  .map(() => '<span class="river-secret-card" aria-hidden="true"><i>异</i></span>')
                  .join('')
              : '<div class="empty">牌河为空</div>'}
          </div>
          <p>信息保密 · 可在对战中通过其他公开效果查看</p>
        </div>`;
      this.normalizeModalChrome(box, `${this.sideName(p)} · 牌河`);
      const closeBtn = box.querySelector<HTMLButtonElement>('.fs-close');
      if (closeBtn) {
        closeBtn.disabled = false;
        closeBtn.classList.remove('is-locked');
        closeBtn.title = '关闭';
        closeBtn.onclick = () => {
          this.closeModal(overlay);
          this.render();
        };
      }
      return;
    }
    const ready = zone === 'river' ? st.resonReady : zone === 'grave' ? st.emberReady : [];
    // 对手牌河在当前视图中是隐藏实例；只扫描当前标签页，避免读取未知卡名。
    const canActivateOwner = p === this.me;
    const free =
      canActivateOwner && (zone === 'river' || zone === 'grave')
        ? zone === 'river'
          ? eng.freeResonance(p)
          : eng.freeEmber(p)
        : [];
    // 启动式发动的时机 = 自己的出牌阶段（与 activateResonance / activateEmber 的判定一致）
    const canFree =
      canActivateOwner &&
      st.phase === 'play' &&
      st.active === p &&
      !this.busy &&
      !this.pending &&
      !this.resonanceBlocking;
    // 悬停里解释"为什么亮不出来"的两批，同样只扫描当前区域。
    const blocked = new Map(
      zone === 'river' && canActivateOwner
        ? eng.unavailableResonance(p).map((b) => [b.card, b.reason])
        : [],
    );
    const notDone = new Set(
      zone === 'grave' && canActivateOwner ? eng.unimplementedEmber(p).map((u) => u.card) : [],
    );
    const hint =
      zone === 'grave'
        ? '墓地是余烬弹药库：亮起的余烬卡可点「发动」（代价多为此牌除外）。'
        : zone === 'river'
          ? '牌河是共鸣弹药库：亮起的共鸣卡可点「发动」（入连锁，速度 1）。'
          : '被放逐的牌除非有取回效果，否则本局不再回到场上。';
    const { overlay, box } = this.openModal();
    box.innerHTML = `
      <h3>${this.sideName(p)} · ${title}</h3>
      <div class="sub">${hint}共 ${cards.length} 张。</div>
      <div class="zgrid">
        ${
          cards.length === 0
            ? `<div class="zempty">
                <span class="zemptyart" aria-hidden="true"><i>${zone === 'grave' ? '烬' : zone === 'river' ? '河' : '封'}</i></span>
                <b>${title}还没有牌</b>
                <span>${zone === 'grave' ? '牌被破坏或结算后才会进这里' : zone === 'river' ? '开局摆放的牌被打出后会空出来' : '被「除外」的牌会封存在这里'}</span>
              </div>`
            : cards
                .map((c) => {
                  const d = st.def(c);
                  const lit = ready.includes(c);
                  const isFree = free.includes(c);
                  const canClick = isFree && canFree;
                  const why = blocked.get(c);
                  const stuck = notDone.has(c);
                  const ember = zone === 'grave' ? EMBER[st.name(c)] : undefined;
                  const reson = zone === 'river' ? RESONANCE[st.name(c)] : undefined;
                  const extraTxt = ember
                    ? `余烬：${ember.prompt}`
                    : reson
                      ? `共鸣：${reson.prompt}`
                      : '';
                  const badReason =
                    why ??
                    (ember?.unavailable?.(st, p) ?? null) ??
                    (stuck ? '此效果尚未实现' : null);
                  const badge = lit
                    ? '<span class="zst">待裁决</span>'
                    : badReason
                      ? `<span class="zst warn">⚠ ${esc(badReason)}</span>`
                      : isFree
                        ? canClick
                          ? '<span class="zst">可发动</span>'
                          : '<span class="zst">出牌阶段可发动</span>'
                        : '';
                  return `<div class="zcard type-${st.category(c)} ${subClass(st.sub(c))} ${lit || isFree ? 'lit' : ''} ${
                    badReason ? 'blocked' : ''
                  }">
                    ${cardImgHtml(st.name(c), 'zthumb')}
                    <div class="zmain">
                      <div class="zn2">${esc(st.name(c))}</div>
                      <div class="zm">${esc(st.sub(c))} · ${d.tier} 阶 · ${esc(st.category(c) === 'status' ? `${st.cards[c].dur} 回合` : st.category(c) === 'equip' ? `${Math.max(0, st.cards[c].dur)} 耐久` : '法术')}</div>
                      <div class="zt">${kwd(d.text)}${extraTxt ? `<br><b class="kwb">${esc(extraTxt)}</b>` : ''}</div>
                    </div>
                    ${badge}
                    ${canClick ? `<button class="btn primary" data-zact="${c}">发动</button>` : ''}
                  </div>`;
                })
                .join('')
        }
      </div>`;
    this.normalizeModalChrome(box, `${this.sideName(p)} · 区域`);
    // 只留头部一个 44px 关闭入口（区阅览器不设第二个「关闭 / 收起面板」按钮）
    const closeBtn = box.querySelector<HTMLButtonElement>('.fs-close');
    if (closeBtn) {
      closeBtn.disabled = false;
      closeBtn.classList.remove('is-locked');
      closeBtn.title = '关闭';
      closeBtn.onclick = () => {
        this.closeModal(overlay);
        this.render();
      };
    }
    box.querySelectorAll<HTMLElement>('[data-zact]').forEach((el) => {
      el.onclick = () => {
        const c = Number(el.dataset.zact);
        this.closeModal(overlay);
        if (zone === 'grave') void this.onFreeEmber(c);
        else void this.onFreeResonance(c);
      };
    });
  }

  /**
   * 共鸣 / 余烬提示条：告诉玩家它醒了、可以干什么。
   *
   * 两者共用 `askResonance` 一个询问通道（`ResonCtx.kind` 区分来源），
   * 但**醒着的位置不同** —— 说错位置玩家会找不到那张牌。
   */
  private resonanceBar(): string {
    const pr = this.resonPending!;
    const isEmber = pr.ctx.kind === 'ember';
    return `<div class="respbar reson ${isEmber ? 'ember' : ''}">
      <div class="ri">
        <b>${isEmber ? '🔥 余烬触发' : '✨ 共鸣触发'}</b>
        <span>${this.sideName(pr.ctx.owner)}${isEmber ? '墓地' : '牌河'}里的【${esc(pr.ctx.name)}】醒了</span>
      </div>
      <div class="ropts">
        <span class="rhint">${esc(pr.ctx.prompt)}</span>
      </div>
      <button class="btn primary" id="reson-go">发动</button>
      <button class="btn" id="reson-pass">放弃</button>
      <span style="font-size:11.5px;color:#8b93a7">将入联锁，速度 1</span>
    </div>`;
  }

  private resolveResponse(c: CardId | null): void {
    const pr = this.pending;
    if (!pr) return;
    this.pending = null;
    pr.resolve(c);
    this.render();
  }

  /** 共鸣问答：点「发动」或「放弃」 */
  private resolveResonance(go: boolean): void {
    const pr = this.resonPending;
    if (!pr) return;
    this.resonPending = null;
    pr.resolve(go);
    this.render();
  }

  /** 玩家点了牌河里"可主动发动"的共鸣卡 → 弹确认 → 入链结算 */
  private async onFreeResonance(c: CardId): Promise<void> {
    if (this.busy || this.pending || this.resonanceBlocking) return;
    // 点击 = 发意图，busy 由服务器的下一帧状态解除
    this.busy = true;
    this.render();
    this.net!.intent('resonance', c);
  }

  /**
   * 玩家点了墓地里"可主动发动"的余烬卡 → 弹确认 → 入链结算。
   *
   * 确认弹窗不能省（`doEmber` 里那道）：余烬的代价几乎都是"此卡除外"，
   * 误点一次永久损失。未实现的卡点下去也会明说 —— 不静默假装成功。
   */
  private async onFreeEmber(c: CardId): Promise<void> {
    if (this.busy || this.pending || this.resonanceBlocking) return;
    // 点击 = 发意图，busy 由服务器的下一帧状态解除
    this.busy = true;
    this.render();
    this.net!.intent('ember', c);
  }

  /**
   * 共鸣挂着的时候不许再出牌 / 再攻击。
   *
   * ⚠ 这不是"打断流程"，是**防止引擎重入**：共鸣问答发生在连锁结束之后，
   *   而那个连锁可能来自 `endTurn()` / `beginTurn()` —— 那时 `busy` 是 false。
   *   要是这里放玩家点了一张牌，就会有两个引擎操作并发跑（一个还在结算
   *   回合结束，一个已经在出牌），阶段状态会被撕碎。
   *   出牌阶段内的共鸣由 `busy` 挡住，回合阶段的由这里挡住，两条路都要堵。
   */
  private get resonanceBlocking(): boolean {
    return this.resonPending != null;
  }

  /** 玩家在共鸣挂着时点了别处：抖一下提示条告诉他先处理 */
  private flashResonance(): void {
    const bar = this.root.querySelector('.respbar.reson');
    if (!bar) return;
    bar.classList.remove('shake');
    void (bar as HTMLElement).offsetWidth; // 强制重排，让动画能重放
    bar.classList.add('shake');
    window.setTimeout(() => bar.classList.remove('shake'), 420);
  }

  /* ================================================================
   * 拖拽出牌（用户 2026-12-03：像炉石一样把牌甩到战场）
   *
   * 桌面：原生 HTML5 Drag & Drop（dragstart 写 dataTransfer + this.dragId，
   *       drop 只认 dragId，不从 e.target 反查卡牌 —— 落点常常是格子空隙）。
   * 手机：Pointer Events，按住拖过 10px 起拖，卡图幻影跟手；
   *       松手时用 document.elementFromPoint 判断是否在我方战场。
   * 点一下仍然是看大图（出牌也可以走大图下的「打出」按钮）。
   * ================================================================ */

  /** 卡牌当前是否可以拖出去（仅自己的出牌阶段、非响应/非 busy） */
  private canDragCard(c: CardId): boolean {
    if (this.pending || this.busy || this.resonanceBlocking) return false;
    const st = this.st;
    return (
      st.phase === 'play' &&
      st.gameOver == null &&
      st.active === this.me &&
      canPlay(st, this.me, c).ok
    );
  }

  /** 向上越过半张卡高度后进入“松手打出”状态；拖回下方会撤销。 */
  private updateDragArmed(clientY: number): void {
    if (this.dragId == null || this.dragThreshold <= 0) return;
    this.dragArmed = clientY <= this.dragStartY - this.dragThreshold;
    this.root.querySelector('.duel')?.classList.toggle('drag-armed', this.dragArmed);
  }

  private finishDragVisuals(): void {
    this.dragId = null;
    this.dragArmed = false;
    this.dragThreshold = 0;
    this.dragMoved = false;
    this.root.querySelector('.duel')?.classList.remove('drag-armed');
    this.root.querySelectorAll('.hand .card.dragging').forEach((x) => x.classList.remove('dragging'));
    this.removeDragGhost();
  }

  private bindHandDrag(): void {
    const hand = this.root.querySelector<HTMLElement>('.hand');
    if (!hand) return;

    /* ---------- 桌面：HTML5 DnD；root 上的 dragover/drop 在构造器统一接收 ---------- */
    hand.querySelectorAll<HTMLElement>('.card[draggable="true"]').forEach((el) => {
      el.addEventListener('dragstart', (ev) => {
        const c = Number(el.dataset.card);
        if (!this.canDragCard(c) || !ev.dataTransfer) {
          ev.preventDefault();
          return;
        }
        this.dragId = c;
        this.dragStartY = ev.clientY;
        this.dragThreshold = el.offsetHeight / 2;
        this.dragArmed = false;
        this.closeCardDock();
        el.classList.add('dragging');
        ev.dataTransfer.effectAllowed = 'move';
        // Firefox 必须 setData 才会启动拖拽
        ev.dataTransfer.setData('text/plain', String(c));
        const img = el.querySelector<HTMLImageElement>('img.cimg');
        if (img) {
          try {
            ev.dataTransfer.setDragImage(img, img.width / 2, 16);
          } catch {
            /* 某些浏览器不接受 <img> 作为 drag image，用默认即可 */
          }
        }
      });
      el.addEventListener('dragend', () => this.finishDragVisuals());
    });

    /* ---------- 手机 / 触屏：Pointer 拖拽 ---------- */
    hand.querySelectorAll<HTMLElement>('.card').forEach((el) => {
      el.addEventListener('pointerdown', (ev) => {
        // 鼠标走原生 HTML5 拖放，Pointer 只服务触屏
        if (ev.pointerType === 'mouse') return;
        const c = Number(el.dataset.card);
        if (!Number.isInteger(c) || !this.canDragCard(c)) return;
        this.pressStart = {
          x: ev.clientX,
          y: ev.clientY,
          pointerId: ev.pointerId,
          card: c,
          height: el.offsetHeight / 2,
        };
        this.dragMoved = false;
      });
    });
    hand.addEventListener(
      'pointermove',
      (ev) => {
        const start = this.pressStart;
        if (!start || ev.pointerId !== start.pointerId) return;
        const c = start.card;
        if (!this.dragMoved) {
          if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 10) return;
          if (!Number.isInteger(c) || !this.canDragCard(c)) {
            this.pressStart = null;
            return;
          }
          this.dragMoved = true;
          this.dragId = c;
          this.dragStartY = start.y;
          this.dragThreshold = start.height;
          this.closeCardDock();
          hand.querySelector<HTMLElement>(`.card[data-card="${c}"]`)?.classList.add('dragging');
          this.ghostEl = this.makeDragGhost(c);
          document.body.appendChild(this.ghostEl);
          try {
            hand.setPointerCapture(start.pointerId);
          } catch {
            /* 已 capture / 指针失效时忽略 */
          }
        }
        ev.preventDefault();
        this.moveDragGhost(ev.clientX, ev.clientY);
        this.updateDragArmed(ev.clientY);
      },
      { passive: false },
    );
    const finish = (ev: PointerEvent, cancelled: boolean) => {
      const start = this.pressStart;
      if (!start || ev.pointerId !== start.pointerId) return;
      this.pressStart = null;
      if (!this.dragMoved) return; // 没拖过 10px = 普通点按，交给 onclick
      this.updateDragArmed(ev.clientY);
      const c = this.dragId;
      const play = !cancelled && this.dragArmed && c != null && this.canDragCard(c);
      this.finishDragVisuals();
      this.suppressClickUntil = performance.now() + 400;
      if (play && c != null) void this.onPlay(c);
    };
    hand.addEventListener('pointerup', (ev) => finish(ev, false));
    hand.addEventListener('pointercancel', (ev) => finish(ev, true));
  }

  /** 拖拽时跟手的卡图幻影（手机上手指挡住原牌，幻影放在手指上方） */
  private makeDragGhost(c: CardId): HTMLElement {
    const d = this.st.def(c);
    const el = document.createElement('div');
    el.className = 'dragghost';
    el.innerHTML = cardImgHtml(d.name, 'cimg', true);
    return el;
  }

  private moveDragGhost(x: number, y: number): void {
    if (!this.ghostEl) return;
    const lift = window.innerWidth <= 980 ? 62 : 86;
    this.ghostEl.style.left = `${x}px`;
    this.ghostEl.style.top = `${y - lift}px`;
  }

  private removeDragGhost(): void {
    this.ghostEl?.remove();
    this.ghostEl = null;
  }

  private async onPlay(c: CardId): Promise<void> {
    if (this.pending) {
      this.resolveResponse(c);
      return;
    }
    if (this.resonanceBlocking) {
      this.flashResonance();
      return;
    }
    if (this.busy) return;
    // 点击 = 发意图，busy 由服务器的下一帧状态解除
    this.busy = true;
    this.render();
    this.net!.intent('play', c);
  }

  /** 点装备上的「发动」：主动技不是打出牌，不进连锁、不换区域 */
  private juezhiCanConfirm(c: CardId): boolean {
    if (this.st.name(c) !== '爵制' || !this.st.p[this.me].field.includes(c)) return false;
    return canUseActive(this.st, this.me, c).ok && !this.busy && !this.pending && !this.resonanceBlocking;
  }

  private juezhiIsReady(c: CardId): boolean {
    return this.juezhiCanConfirm(c);
  }

  private async confirmJuezhi(): Promise<void> {
    const c = this.juezhiConfirm;
    if (c == null || !this.juezhiCanConfirm(c)) {
      this.juezhiConfirm = null;
      this.render();
      return;
    }
    this.juezhiConfirm = null;
    await this.onActive(c);
  }

  /** 首帧后预载已知卡图；只处理视图里已公开/己方拥有的身份。 */
  private prepareDuelPresentation(): void {
    if (!this.artPreloadStarted) {
      this.artPreloadStarted = true;
      const st = this.st;
      const me = this.me;
      const own = st.p[me];
      const known: string[] = [];
      const add = (id: CardId): void => {
        const c = st.cards[id];
        if (c && c.defId >= 0) known.push(st.def(id).name);
      };
      // 起手与己方牌堆最优先；随后公开区域。
      own.hand.forEach(add);
      const openingNames = [...new Set(own.hand.map((c) => (c >= 0 && st.cards[c]?.defId >= 0 ? st.def(c).name : '')))];
      this.openingArtReady = preloadCardArtQueue(openingNames, 5);
      own.deck.forEach(add);
      for (const c of st.cards) {
        if (c.zone === 'field' || c.zone === 'grave' || c.zone === 'banished' || c.zone === 'chain') add(c.id);
      }
      void preloadCardArtQueue(known, 5).then(() => {
        // 全卡池约数十 MB，仅在浏览器空闲时低速预热；失败不影响对局。
        const idle = window.requestIdleCallback ?? ((fn: () => void) => window.setTimeout(fn, 1200));
        idle(() => void preloadCardArtQueue(allCardArtNames(), 2), { timeout: 5000 });
      });
      for (const p of [0, 1] as PlayerId[]) {
        const src = HERO_ART[st.p[p].hero]?.avatar;
        if (src) {
          const img = new Image();
          img.src = src;
        }
      }
    }
    if (this.introPlayed || this.st.turn > 2) return;
    this.introPlayed = true;
    const st = this.st;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const el = document.createElement('div');
    el.className = `duel-intro${reduce ? ' reduced' : ''}`;
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = `
      <div class="duel-intro-players">
        <div class="duel-intro-side">${this.avatarHtml(0)}<b>${esc(this.sideName(0))}</b></div>
        <div class="duel-intro-center"><span>DUEL</span><strong>对 决 开 始</strong><i></i></div>
        <div class="duel-intro-side right">${this.avatarHtml(1)}<b>${esc(this.sideName(1))}</b></div>
      </div>`;
    document.body.appendChild(el);
    const remove = (): void => el.remove();
    if (reduce) {
      window.setTimeout(remove, 900);
      return;
    }
    const earliest = new Promise<void>((resolve) => window.setTimeout(resolve, 1350));
    const timeout = new Promise<void>((resolve) => window.setTimeout(resolve, 2800));
    void Promise.race([Promise.all([this.openingArtReady, earliest]), timeout]).then(() => {
      if (!el.isConnected) return;
      el.classList.add('leaving');
      window.setTimeout(remove, 560);
    });
  }

  private async onActive(c: CardId): Promise<void> {
    if (this.busy || this.pending) return;
    if (this.resonanceBlocking) {
      this.flashResonance();
      return;
    }
    this.busy = true;
    this.render();
    this.net!.intent('active', c);
  }

  private async onAttack(): Promise<void> {
    if (this.busy || this.pending) return;
    if (this.resonanceBlocking) {
      this.flashResonance();
      return;
    }
    // 目标选择在服务器侧走 askTarget 通道弹回来
    this.busy = true;
    this.render();
    this.net!.intent('attack');
  }

  // -------------------------------------------------------------- 提问渲染

  /*
   * 服务器的提问（askResponse/askResonance/askTarget/askPick/askChoice/askScry）
   * 经 handleNetAsk 分发到下面这些 *UI 方法 —— 弹窗/提示条代码只有一份，
   * "谁在答"由协议层的 qid 回传决定。
   */

  private openModal(): { overlay: HTMLDivElement; box: HTMLDivElement } {
    this.modalOpen = true;
    // 任何需要阅读/选择的全屏窗口出现时，立即收起纯装饰的开局标题。
    document.querySelectorAll('.duel-intro').forEach((el) => el.remove());
    const overlay = document.createElement('div');
    overlay.className = 'overlay fullscreen-overlay';
    const box = document.createElement('div');
    box.className = 'modal fullscreen-panel';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    return { overlay, box };
  }

  private closeModal(overlay: HTMLDivElement): void {
    overlay.remove();
    this.modalOpen = false;
    if (!document.querySelector('.overlay, .rbover, .dkdetail, .deckwrap, .fs-confirm, .cardpeek.open')) {
      document.body.classList.remove('modal-open');
    }
    // 兼容旧的“隐藏后恢复”入口；新全屏层不再生成游离胶囊。
    document.querySelectorAll('.modalrestore').forEach((el) => el.remove());
  }

  /** 把各业务面板的标题/说明/内容/操作归入统一全屏骨架；保留原有元素与选择器。 */
  private normalizeModalChrome(box: HTMLElement, eyebrowText = '对局 · 决策'): void {
    if (box.querySelector('.fs-head')) return;
    const firstHeading = box.querySelector(':scope > h3, :scope > .mhead h3');
    const head = document.createElement('header');
    head.className = 'fs-head';
    const title = document.createElement('div');
    title.className = 'fs-title';
    const eyebrow = document.createElement('span');
    eyebrow.className = 'fs-eyebrow';
    eyebrow.textContent = eyebrowText;
    const h = document.createElement('h2');
    h.textContent = firstHeading?.textContent?.trim() || '对局操作';
    title.append(eyebrow, h);

    const tools = document.createElement('div');
    tools.className = 'fs-headtools';
    const oldMhead = box.querySelector(':scope > .mhead');
    const hide = oldMhead?.querySelector<HTMLElement>('#mhide');
    if (hide) {
      // 只保留一个「收起看战场」的图标入口，不再出现第二个文字按钮
      hide.classList.add('fs-hide');
      hide.setAttribute('aria-label', '收起弹窗查看战场');
      hide.title = '收起弹窗查看战场';
      tools.appendChild(hide);
    }

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'fs-close';
    close.setAttribute('aria-label', '关闭');
    close.title = '关闭';
    close.textContent = '✕';
    const canClose = !!box.querySelector('#cancel, #peekclose, [data-close]');
    if (canClose) {
      close.onclick = () => box.querySelector<HTMLElement>('#cancel, [data-close]')?.click();
    } else {
      close.classList.add('is-locked');
      close.disabled = true;
      close.title = '请先完成当前选择';
    }
    tools.appendChild(close);
    head.append(title, tools);
    firstHeading?.remove();
    oldMhead?.remove();

    const optionCount = box.querySelectorAll('[data-i], [data-t]').length;
    const complexBrowser = box.querySelector('.zgrid, .scryzone, .scryboard, .tablewrap');
    if (optionCount > 0 && optionCount <= 4 && !complexBrowser) box.classList.add('decision-compact');

    const body = document.createElement('div');
    body.className = 'fs-body';
    const footer = document.createElement('footer');
    footer.className = 'fs-foot';
    const children = [...box.childNodes];
    for (const node of children) {
      if (node instanceof HTMLElement && node.matches('.actions')) footer.appendChild(node);
      else body.appendChild(node);
    }
    box.replaceChildren(head, body, footer);
    if (!footer.childElementCount) footer.remove();
  }

  /** 连锁响应：不弹窗，改成手牌高亮 + 底部提示条 */
  /**
   * 共鸣询问：不做弹窗，改成牌河高亮 + 底部提示条。
   *
   * 跟"连锁响应"用同一套交互（不打断当前流程），因为玩家可能想先把
   * 眼前这手打完再决定要不要用共鸣。
   */
  /** 共鸣询问 UI：不做弹窗，改成牌河高亮 + 底部提示条。
   *
   * 跟"连锁响应"用同一套交互（不打断当前流程），因为玩家可能想先把
   * 眼前这手打完再决定要不要用共鸣。
   */
  private askResonanceUI(p: PlayerId, ctx: ResonCtx): Promise<boolean> {
    void p;
    return new Promise((resolve) => {
      this.resonPending = { card: ctx.card, ctx, resolve };
      this.render();
    });
  }

  private askResponseUI(p: PlayerId, ctx: ResponseCtx): Promise<CardId | null> {
    void p;
    return new Promise((resolve) => {
      this.pending = { p, ctx, resolve };
      this.render();
    });
  }

  private askChoiceUI(p: PlayerId, ctx: ChoiceCtx): Promise<number> {
    return new Promise((resolve) => {
      // 抽牌后的升阶（以及一切"状态已经变了才提问"的选择题）先把棋盘画一遍，
      // 否则弹窗背后还是提问前一帧的手牌 —— 玩家藏起弹窗也看不到刚抽的牌。
      this.render();

      const { overlay, box } = this.openModal();
      const inDraw = this.st.phase === 'draw';
      const isTier = /升阶|取牌/.test(ctx.title) || ctx.options.some((o) => /^(升阶：)?(法术|装备|状态)\s+\d+\s*→/.test(o));
      const hasUpgrade = ctx.options.some((o) => /^升阶：/.test(o));
      const hasRiver = ctx.options.some((o) => /^从牌河取/.test(o));

      const optHtml = (o: string, i: number): string => {
        if (!isTier) {
          return `<button type="button" class="opt" data-i="${i}">${esc(o)}${
            ctx.hints?.[i] ? `<div class="h">${esc(prettyTiers(ctx.hints[i]))}</div>` : ''
          }</button>`;
        }
        const up = o.match(/^(?:升阶：)?(法术|装备|状态)\s+(\d+)\s*→\s*(\d+)$/);
        if (up) {
          const cat = up[1];
          const cls = cat === '法术' ? 'spell' : cat === '装备' ? 'equip' : 'status';
          const glyph = cat === '法术' ? '法' : cat === '装备' ? '装' : '状';
          const tip = cat === '法术' ? '吟唱 / 速攻 / 反制' : cat === '装备' ? '武器 / 宝具' : '增益 / 减益';
          return `<button type="button" class="opt tieropt ${cls}" data-i="${i}">
            <span class="tierico" aria-hidden="true">${glyph}</span>
            <span class="tiertitle">${cat}等阶</span>
            <span class="tiernums"><b>${up[2]}</b><em>→</em><b>${up[3]}</b></span>
            <span class="tiertip">${tip}</span>
          </button>`;
        }
        const river = o.match(/^从牌河取\s*1\s*张（剩\s*(\d+)）$/);
        if (river) {
          const names = (ctx.hints?.[i] ?? '').replace(/^牌河顶：/, '').split('、').filter(Boolean);
          const cards =
            names
              .slice(0, 4)
              .map((n) => `<i>${esc(n)}</i>`)
              .join('') + (names.length > 4 ? `<i>等 ${names.length} 张</i>` : '');
          return `<button type="button" class="opt tieropt riveropt" data-i="${i}">
            <span class="omark">河</span>
            <span class="otitle">从牌河取 1 张</span>
            <span class="ocards">${cards}</span>
            <span class="oarrow">剩 ${river[1]}</span>
          </button>`;
        }
        return `<button type="button" class="opt" data-i="${i}">${esc(o)}</button>`;
      };

      const title = /抽牌/.test(ctx.title) ? '抽牌后' : prettyTiers(ctx.title);
      const tierNote = hasUpgrade
        ? hasRiver
          ? '选一类升阶，或从牌河取一张'
          : '只能抬最低的一类；几类并列最低时可以任选'
        : '从牌河取一张';
      // 决策句标题：玩家一眼知道要做什么，而不是「我方（先手）· 抽牌后」这种通报
      const headTitle = isTier
        ? hasUpgrade
          ? hasRiver
            ? '升阶或取牌 · 选择一项'
            : '升阶 · 选择类别'
          : '牌河取牌 · 选择一张'
        : prettyTiers(ctx.title);
      const hero = this.st.p[p].hero;
      const art = isHero(hero) ? HERO_ART[hero]?.portrait ?? '' : '';
      const t = this.st.p[p].tiers;
      const upCats = new Set(
        ctx.options
          .map((o) => o.match(/^(?:升阶：)?(法术|装备|状态)\s+\d+\s*→\s*\d+$/)?.[1])
          .filter((x): x is string => !!x),
      );
      const chip = (cat: string, v: number, cls: string): string =>
        `<span class="thchip ${cls}${upCats.has(cat) ? ' up' : ''}"><i>${cat}</i><b>${v}</b></span>`;
      const heroBand = isTier
        ? `<div class="tierhero">
            <span class="thart">${
              art
                ? `<img src="${esc(art)}" alt="${esc(hero)}" />`
                : `<i>${esc(isHero(hero) ? hero.slice(0, 1) : '侠')}</i>`
            }</span>
            <span class="thmeta">
              <b class="thname">${esc(isHero(hero) ? hero : '未结缘')}</b>
              <span class="thsub">${esc(this.sideName(p))} · 当前等阶</span>
            </span>
            <span class="thtiers">
              ${chip('法术', t.spell, 'spell')}${chip('装备', t.equip, 'equip')}${chip('状态', t.status, 'status')}
            </span>
            <span class="thnote">${esc(tierNote)}</span>
          </div>`
        : '';

      box.innerHTML = `
        <div class="mhead">
          <h3>${esc(headTitle)}</h3>
          ${isTier && inDraw ? '<button type="button" class="mhide" id="mhide" aria-label="收起弹窗查看战场" title="收起弹窗查看战场">▾</button>' : ''}
        </div>
        ${
          isTier
            ? `${heroBand}<div class="tierstate">${this.tiersHtml(t)}<span>${esc(this.sideName(p))} · ${esc(title)} · ${esc(tierNote)}</span></div>`
            : '<div class="sub">选择一个</div>'
        }
        <div class="opts${isTier ? ' tieropts' : ''}">${ctx.options.map(optHtml).join('')}</div>
        ${!isTier && ctx.note ? `<div class="note">${esc(prettyTiers(ctx.note))}</div>` : ''}`;
      this.normalizeModalChrome(box, isTier ? `${this.sideName(p)} · 抽牌阶段` : '对局 · 决策');

      let restore: HTMLButtonElement | null = null;
      const dropRestore = (): void => {
        restore?.remove();
        restore = null;
      };
      const hide = box.querySelector<HTMLButtonElement>('#mhide');
      if (hide)
        hide.onclick = () => {
          overlay.classList.add('is-hidden');
          dropRestore();
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'modalrestore';
          b.textContent = hasUpgrade ? '显示升阶' : '显示取牌';
          b.onclick = () => {
            overlay.classList.remove('is-hidden');
            dropRestore();
          };
          document.body.appendChild(b);
          restore = b;
        };

      box.querySelectorAll<HTMLElement>('[data-i]').forEach((el) => {
        el.onclick = () => {
          const i = Number(el.dataset.i);
          dropRestore();
          this.closeModal(overlay);
          resolve(i);
          this.render();
        };
      });
    });
  }

  private targetLabel(t: Target, fallback: string): string {
    if (t.kind === 'hero') {
      const ps = this.st?.p[t.player];
      return `${this.sideName(t.player)} · 英雄${ps ? `　生命 ${ps.hp}${ps.armor ? ` + 护甲 ${ps.armor}` : ''}` : ''}`;
    }
    if (t.kind === 'equip' && t.card != null) {
      const c = this.st?.cards[t.card];
      if (c && c.defId >= 0) {
        const owner = c.zoneOwner;
        return `${owner == null ? '' : `${this.sideName(owner)} · `}${this.st?.name(t.card) ?? fallback}`;
      }
    }
    return cnLog(fallback);
  }

  private askTargetUI(p: PlayerId, ctx: TargetCtx): Promise<Target | null> {
    return new Promise((resolve) => {
      const { overlay, box } = this.openModal();
      box.classList.add('target-dialog');
      box.innerHTML = `
        <h3>${this.sideName(p)} · ${esc(prettyTiers(ctx.title))}</h3>
        <div class="sub">${ctx.damage != null ? `本次基础伤害 ${ctx.damage}，请指定承受目标` : '请选择本次行动的目标'}${ctx.optional ? '；也可以取消' : ''}</div>
        <div class="opts">
          ${ctx.targets
            .map((t, i) => {
              const meta = t.kind === 'hero' ? '英雄' : t.kind === 'equip' ? '装备 / 场上卡牌' : '场上目标';
              return `<button class="opt targetopt" data-t="${i}">
                <span class="target-glyph" aria-hidden="true">${t.kind === 'hero' ? '将' : '牌'}</span>
                <span class="target-copy"><b>${esc(this.targetLabel(t, ctx.labels[i] ?? ''))}</b><small>${meta}</small></span>
                <span class="target-arrow" aria-hidden="true">›</span>
              </button>`;
            })
            .join('')}
        </div>
        ${ctx.optional ? `<div class="actions"><button class="btn" id="cancel">取消</button></div>` : ''}`;
      this.normalizeModalChrome(box);
      box.querySelectorAll<HTMLElement>('[data-t]').forEach((el) => {
        el.onclick = () => {
          const i = Number(el.dataset.t);
          this.closeModal(overlay);
          resolve(ctx.targets[i]);
          this.render();
        };
      });
      const cancel = box.querySelector<HTMLElement>('#cancel');
      if (cancel)
        cancel.onclick = () => {
          this.closeModal(overlay);
          resolve(null);
          this.render();
        };
    });
  }

  private askPickUI(p: PlayerId, ctx: PickCtx): Promise<CardId[]> {
    if (ctx.zones) return this.askSleevePickUI(p, ctx);
    return new Promise((resolve) => {
      const { overlay, box } = this.openModal();
      box.classList.add('pick-dialog');
      const chosen = new Set<CardId>();
      const pickOpt = (c: CardId, i: number): string => {
        const inst = this.st.cards[c];
        const known = !!inst && inst.defId >= 0;
        const d = known ? this.st.def(c) : null;
        const label = cnLog(ctx.labels[i] ?? '');
        const art = d
          ? cardImgHtml(d.name, 'pick-thumb-img', false)
          : '<span class="pick-thumb-seal" aria-hidden="true">?</span>';
        const meta = d ? `${esc(d.type)} · ${d.tier} 阶` : '隐藏卡牌';
        return `<button type="button" class="opt pickopt" data-i="${i}" aria-pressed="false">
          <span class="pick-thumb">${art}</span>
          <span class="pick-copy"><b>${esc(label)}</b><small>${meta}</small></span>
          <span class="pick-check" aria-hidden="true"></span>
        </button>`;
      };
      box.innerHTML = `
        <h3>${this.sideName(p)} · ${esc(prettyTiers(ctx.title))}</h3>
        <div class="sub">需选 ${ctx.min}${ctx.max !== ctx.min ? `~${ctx.max}` : ''} 张${ctx.optional ? '；也可以取消' : ''}</div>
        <div class="opts pickopts">
          ${ctx.cards.map(pickOpt).join('')}
        </div>
        <div class="actions">
          <span class="pick-count" id="pickcount" aria-live="polite"></span>
          ${ctx.optional ? '<button class="btn" id="cancel">取消</button>' : ''}
          <button class="btn primary" id="ok" disabled>确定</button>
        </div>`;
      this.normalizeModalChrome(box);
      const okBtn = box.querySelector<HTMLButtonElement>('#ok')!;
      const count = box.querySelector<HTMLElement>('#pickcount')!;
      const update = () => {
        okBtn.disabled = chosen.size < ctx.min || chosen.size > ctx.max;
        count.textContent = `已选 ${chosen.size} / ${ctx.min}${ctx.max !== ctx.min ? `–${ctx.max}` : ''}`;
        box.querySelectorAll<HTMLElement>('[data-i]').forEach((el) => {
          const i = Number(el.dataset.i);
          const selected = chosen.has(ctx.cards[i]);
          el.classList.toggle('selected', selected);
          el.setAttribute('aria-pressed', String(selected));
        });
      };
      box.querySelectorAll<HTMLElement>('[data-i]').forEach((el) => {
        el.onclick = () => {
          const c = ctx.cards[Number(el.dataset.i)];
          if (chosen.has(c)) chosen.delete(c);
          else if (chosen.size < ctx.max) chosen.add(c);
          update();
        };
      });
      okBtn.onclick = () => {
        this.closeModal(overlay);
        resolve([...chosen]);
        this.render();
      };
      const cancel = box.querySelector<HTMLElement>('#cancel');
      if (cancel)
        cancel.onclick = () => {
          this.closeModal(overlay);
          resolve([]);
          this.render();
        };
      update();
    });
  }

  /** 袖里乾坤：场上公开牌 + 手牌卡背；按 P0/P1 分别满足选择配额。 */
  private askSleevePickUI(p: PlayerId, ctx: PickCtx): Promise<CardId[]> {
    return new Promise((resolve) => {
      const { overlay, box } = this.openModal();
      box.classList.add('pick-dialog', 'sleeve-pick-dialog');
      const chosen = new Set<CardId>();
      const quota = ctx.zones!.quota;
      const ownerOf = (c: CardId): PlayerId => this.st.cards[c]?.zoneOwner ?? 0;
      const area = (title: string, cards: CardId[], isHand: boolean): string => `
        <section class="sleeve-area${isHand ? ' hand-area' : ' field-area'}">
          <h4>${title}<small>${isHand ? '卡背朝上 · 点击盲选' : '公开信息 · 点击选择'}</small></h4>
          <div class="opts pickopts">
            ${cards.map((c) => {
              const inst = this.st.cards[c];
              const known = !!inst && inst.defId >= 0 && !isHand;
              const d = known ? this.st.def(c) : null;
              const art = d
                ? cardImgHtml(d.name, 'pick-thumb-img', false)
                : '<span class="pick-thumb-seal sleeve-back" aria-hidden="true"></span>';
              const side = ownerOf(c) === p ? '我方' : '对方';
              const label = isHand
                ? `${side} · 手牌（保密）`
                : `${side} · ${d?.name ?? cnLog(ctx.labels[ctx.cards.indexOf(c)] ?? '场上牌')}`;
              const meta = d && !isHand ? `${esc(d.type)} · ${d.tier} 阶` : '卡背盲选';
              return `<button type="button" class="opt pickopt sleeve-opt" data-sleeve="${c}" aria-pressed="false">
                <span class="pick-thumb">${art}</span>
                <span class="pick-copy"><b>${esc(label)}</b><small>${meta}</small></span>
                <span class="pick-check" aria-hidden="true"></span>
              </button>`;
            }).join('')}
          </div>
        </section>`;
      box.innerHTML = `
        <h3>${this.sideName(p)} · ${esc(prettyTiers(ctx.title))}</h3>
        <div class="sub">场上与手牌可混选；我方需选 ${quota[p]} 张，对方需选 ${quota[other(p)]} 张（聚神各 2 张）</div>
        <div class="sleeve-groups">
          ${area('场上 · 公开', ctx.zones!.field, false)}
          ${area('手牌 · 卡背', ctx.zones!.hand, true)}
        </div>
        <div class="actions">
          <span class="pick-count" id="pickcount" aria-live="polite"></span>
          <button class="btn primary" id="ok" disabled>确定</button>
        </div>`;
      this.normalizeModalChrome(box);
      const okBtn = box.querySelector<HTMLButtonElement>('#ok')!;
      const count = box.querySelector<HTMLElement>('#pickcount')!;
      const selectedBy = (q: PlayerId): number => [...chosen].filter((c) => ownerOf(c) === q).length;
      const update = (): void => {
        const a = selectedBy(0);
        const b = selectedBy(1);
        const valid = ([0, 1] as PlayerId[]).every((q) => selectedBy(q) === quota[q]);
        okBtn.disabled = !valid;
        count.textContent = `先手 ${a}/${quota[0]} · 后手 ${b}/${quota[1]}（已选 ${chosen.size} 张）`;
        box.querySelectorAll<HTMLElement>('[data-sleeve]').forEach((el) => {
          const c = Number(el.dataset.sleeve);
          const selected = chosen.has(c);
          el.classList.toggle('selected', selected);
          el.setAttribute('aria-pressed', String(selected));
        });
      };
      box.querySelectorAll<HTMLElement>('[data-sleeve]').forEach((el) => {
        el.onclick = () => {
          const c = Number(el.dataset.sleeve);
          const q = ownerOf(c);
          if (chosen.has(c)) chosen.delete(c);
          else if (selectedBy(q) < quota[q]) chosen.add(c);
          update();
        };
      });
      okBtn.onclick = () => {
        this.closeModal(overlay);
        resolve([...chosen]);
        this.render();
      };
      update();
    });
  }

  /**
   * 占卜弹窗（wiki 7.8 / R-11）—— 三国杀「观星」式双行窗口。
   *
   * 第一行 = 牌顶（放回后按此顺序压在最上面），第二行 = 牌底（沉底）。
   * 点卡牌在两行之间移动，‹ › 调整同行顺序。默认全部在牌顶、原顺序放回，
   * 与"可以不操作"的规则一致（0~X 张都可以放牌底）。
   *
   * 牌底占卜（龟甲奇占，fromBottom）时两行标签换成"靠上 / 最底"：
   * 结算仍是 order 先、toBottom 后压入牌底。
   */
  private askScryUI(p: PlayerId, ctx: ScryCtx): Promise<ScryAnswer> {
    return new Promise((resolve) => {
      const { overlay, box } = this.openModal();
      box.classList.add('scry-dialog');
      let top: CardId[] = [...ctx.cards]; // 牌顶行（按顺序）
      let bottom: CardId[] = []; // 牌底行
      const label = (c: CardId) => cnLog(ctx.labels[ctx.cards.indexOf(c)] ?? '');
      const zone = (title: string, arr: CardId[], cls: string) => `
        <div class="scryzone ${cls}">
          <h4>${title}</h4>
          <div class="scrycards">
            ${
              arr.length === 0
                ? '<span class="scryempty">（空）</span>'
                : arr
                    .map(
                      (c, i) => `
              <div class="scrycard" data-card="${c}">
                <span class="cname" data-move="${c}" title="点击移到另一行">${esc(label(c))}</span>
                <span class="cops">
                  <button class="sbtn" data-movebtn="1" data-left="${c}" ${
                        i === 0 ? 'disabled' : ''
                      } title="前移">‹</button>
                  <button class="sbtn" data-movebtn="1" data-right="${c}" ${
                        i === arr.length - 1 ? 'disabled' : ''
                      } title="后移">›</button>
                </span>
              </div>`,
                    )
                    .join('')
            }
          </div>
        </div>`;
      const draw = () => {
        const topTitle = ctx.fromBottom ? '牌底（靠上放回）' : '牌顶（放回后在最上面）';
        const botTitle = ctx.fromBottom ? '牌底（最深）' : '牌底（沉底）';
        box.innerHTML = `
          <h3>${this.sideName(p)} · ${esc(prettyTiers(ctx.title))}</h3>
          <div class="sub">占卜 ${ctx.cards.length} 张（7.8.3 内容不公开）。点击卡牌在「牌顶 / 牌底」之间移动，‹ › 调整同行顺序。确认后按牌顶行顺序放回${ctx.fromBottom ? '牌底上方' : '顶部'}，牌底行沉底。</div>
          ${zone(topTitle, top, 'top')}
          ${zone(botTitle, bottom, 'bottom')}
          <div class="actions"><button class="btn primary" id="ok">确定</button></div>`;
        this.normalizeModalChrome(box);
        box.querySelectorAll<HTMLElement>('[data-move]').forEach((el) => {
          el.onclick = () => {
            const c = Number(el.dataset.move);
            if (top.includes(c)) {
              top = top.filter((x) => x !== c);
              bottom.push(c);
            } else {
              bottom = bottom.filter((x) => x !== c);
              top.push(c);
            }
            draw();
          };
        });
        const reorder = (c: CardId, dir: -1 | 1) => {
          const arr = top.includes(c) ? top : bottom;
          const i = arr.indexOf(c);
          const j = i + dir;
          if (i >= 0 && j >= 0 && j < arr.length) [arr[i], arr[j]] = [arr[j], arr[i]];
        };
        box.querySelectorAll<HTMLElement>('[data-left]').forEach((el) => {
          el.onclick = () => {
            reorder(Number(el.dataset.left), -1);
            draw();
          };
        });
        box.querySelectorAll<HTMLElement>('[data-right]').forEach((el) => {
          el.onclick = () => {
            reorder(Number(el.dataset.right), 1);
            draw();
          };
        });
        box.querySelector<HTMLElement>('#ok')!.onclick = () => {
          this.closeModal(overlay);
          resolve({ toBottom: [...bottom], order: [...top] });
          this.render();
        };
      };
      draw();
    });
  }

  /**
   * 运势判定掷完骰子：右上角飞一颗骰子。
   *
   * 纯表现 —— 规则信息（修正明细）已经在战报里，这里只给"掷骰子"
   * 一个看得见的动作。没有这个钩子游戏照常运转。
   */
  onDice(info: DiceInfo): void {
    document.querySelector('.dicetoast')?.remove();
    const el = document.createElement('div');
    el.className = `dicetoast ${info.success ? 'ok' : 'ng'}`;

    /*
     * 骰子只是"演一下"：结果在引擎里已经算完了（还经过了加算/固定值覆盖），
     * 这里滚动 0.5 秒后停在**骰面**上，最终点数照旧写在右边。
     * 动画不参与规则 —— 所以它卡住、被跳过、或者玩家把它当装饰，都不影响对局。
     */
    const die = document.createElement('span');
    die.className = 'die spin';
    die.textContent = '?';

    const mods = info.mods.length
      ? ` ${info.mods.map((m) => `${m.value > 0 ? '+' : ''}${m.value}`).join(' ')}`
      : '';
    const text = document.createElement('span');
    text.innerHTML = `${this.shortName(info.roller)} <b>${info.base}</b>${mods} → <b>${info.final}</b>${
      info.fixed ? '（固定）' : ''
    } ≥ ${info.need} ${info.success ? '成功' : '失败'}`;

    el.append(die, text);
    this.toastHost().appendChild(el);

    let tick = 0;
    const spin = window.setInterval(() => {
      die.textContent = String(((tick++ * 5 + info.base) % 6) + 1);
    }, 65);
    window.setTimeout(() => {
      window.clearInterval(spin);
      die.classList.remove('spin');
      die.classList.add('settle');
      // 停下来的面 = 骰面 base（修正值不改变骰子本身，改了就不是"掷出"了）
      die.textContent = String(info.base);
    }, 520);
    window.setTimeout(() => el.remove(), 2400);
  }
}
