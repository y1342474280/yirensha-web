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

import { Engine, canAttackOutOfTurn, canPlay, canUseActive, costOf } from '../core/rules';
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
import { cardImgHtml } from './cardArt';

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
  /** 联机连接中途断开（服务器关房/网络断/无操作被踢）→ 整屏提示 */
  private netClosed = false;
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
  private pressStart: { x: number; y: number; pointerId: number; card: number } | null = null;
  private suppressClickUntil = 0;

  constructor() {
    this.root = document.getElementById('app')!;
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
    return `${p === this.me ? '我方' : '对手'}（${p === 0 ? '先手' : '后手'}）`;
  }

  /** 共屏信息（战报 / 连锁 / 骰子）里的短称呼：不做视角区分 */
  private shortName(p: number): string {
    return p === 0 ? '先手' : '后手';
  }

  /** 战报文案：引擎写死的 P0/P1 在显示层换成 先手/后手 */
  private cnLog(line: string): string {
    return line.replace(/P0/g, '先手').replace(/P1/g, '后手');
  }

  /** 进入联机模式：接线 NetClient 的事件 */
  bindNet(net: NetClient): void {
    this.net = net;
    net.setHooks({
      onWelcome: (seat) => {
        this.me = seat;
        this.render();
      },
      onState: (_view, _logTotal, _gameOver, thinking) => {
        this.busy = false;
        this.thinking = thinking;
        this.render();
      },
      onAsk: (qid, kind, p, ctx) => {
        void this.handleNetAsk(qid, kind, p, ctx);
      },
      onDice: (info) => this.onDice(info),
      onGameOver: () => this.render(),
      onOpp: (online, name) => this.toast(online ? `对手 ${name} 已上线` : `对手 ${name} 已掉线，等待重连…`),
      onError: (msg) => this.toast(`⚠ ${msg}`),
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

  /** 轻提示（1.8s 自动消失）。联机下服务器的 error/opp 事件走这里。 */
  private toast(msg: string): void {
    const el = document.createElement('div');
    el.className = 'dicetoast';
    el.textContent = msg;
    document.body.appendChild(el);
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
    return `<div class="waiting"><div class="wcard">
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
    return `<div class="waiting"><div class="wcard">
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

  render(): void {
    // 联机排队中：服务器还没发状态（对手未到 / 还在握手）→ 整屏等待界面
    if (this.net && !this.net.view) {
      this.root.innerHTML = this.waitingHtml();
      const copy = this.root.querySelector<HTMLButtonElement>('#wcopy');
      if (copy)
        copy.onclick = () => {
          void navigator.clipboard?.writeText(this.waitLink).then(() => this.toast('邀请链接已复制'));
        };
      const home = this.root.querySelector<HTMLButtonElement>('#whome');
      if (home) home.onclick = () => (location.href = location.pathname);
      return;
    }
    // 中途断连（服务器关房 / 网络断 / 20 分钟无操作被踢）：整屏告知，别留假死的棋盘
    if (this.netClosed) {
      this.root.innerHTML = this.netClosedHtml();
      const again = this.root.querySelector<HTMLButtonElement>('#ncreconnect');
      if (again) again.onclick = () => location.reload();
      const home = this.root.querySelector<HTMLButtonElement>('#nchome');
      if (home) home.onclick = () => (location.href = location.pathname);
      return;
    }
    if (this.modalOpen && !this.resonPending) return;
    const st = this.st;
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
    parts.push('<div class="duel">');

    // 左：双方档案
    parts.push(`<aside class="rail-left">
      ${this.playerBar(opp, false)}
      ${this.playerBar(me, true)}
    </aside>`);

    // 中：对峙战场
    parts.push('<main class="stage">');
    parts.push(`<div class="stagebar">
      <span class="sbturn">第 ${st.turn} 回合<i>·</i>${this.shortName(st.priority)} 优先</span>
      <div class="sbtools">
        <button type="button" class="rulebtn" id="rules" title="随时查阅游戏规则与词条">规 则</button>
        <button type="button" class="timingmode" id="timing" title="点击切换时点模式：&#10;自动：只在发动时刻（出牌/效果/攻击）问，簿记时刻不打扰。&#10;手动：每个时点都问，适合卡细节。&#10;关闭：时点与连锁响应一律不问（共鸣/余烬触发照常）。">
          <span>时点</span>
          <em class="on">${st.timingMode === 'auto' ? '自动' : st.timingMode === 'manual' ? '手动' : '关闭'}</em>
        </button>
      </div>
    </div>`);
    parts.push(`<section class="field opponent">${this.fieldHtml(opp, false)}</section>`);
    parts.push('<div class="vssplit" aria-hidden="true"><i></i><span>对 峙</span><i></i></div>');
    parts.push(`<section class="field own">${this.fieldHtml(me, true)}</section>`);
    parts.push('</main>');

    /*
     * 右：战报。桌面常驻（垂直居中），窄屏是 fixed 抽屉 —— 见 paper-theme.css
     * 的 v9 段；#logtab 是抽屉的拉手（桌面 display:none）。
     */
    parts.push(`<aside class="lograil${this.logOpen ? ' open' : ''}">
      <div class="logwrap" id="log">${this.logHtml()}</div>
      ${
        st.chain.length > 0
          ? `<div class="chainbox"><h4>连 锁<i>优先权 ${this.shortName(st.priority)}</i></h4>${this.chainHtml()}</div>`
          : ''
      }
    </aside>`);
    parts.push(
      `<button type="button" class="logtab" id="logtab" title="战报">${this.logOpen ? '收起' : '战 报'}</button>`,
    );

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
    const think = this.thinkingBar();
    if (think) parts.push(think);
    if (handOpen) {
      parts.push(`<div class="handwrap">
        <div class="handlabel"><span>手牌</span><b>${viewHand.length}</b>${
          this.pending ? '<i>· 点高亮的牌响应</i>' : '<i>· 拖到战场打出 · 点卡看全文 · 右键 / 长按看大图</i>'
        }</div>
        <div class="hand" style="--n:${viewHand.length}">${viewHand.map((c, i) => this.cardHtml(c, me, canAct, i, viewHand.length)).join('') || '<span class="empty">空</span>'}</div>
      </div>`);
    }
    parts.push('</div>');

    // 右下：手牌收起时的小牌叠 + 区域（我方/对方 各一套：墓地大、除外小）+ 行动
    parts.push(`<div class="docktools">
      ${handOpen ? '' : this.handMiniHtml(viewHand)}
      ${this.dockZonesHtml()}
      <div class="dtacts">
        <button class="btn atkbtn" id="atk" title="${esc(this.atkTip(me))}" ${this.canAttack() ? '' : 'disabled'}>攻击 · ${this.totalAtk(me)}</button>
        <button class="btn primary endbtn" id="end" ${
          st.phase === 'play' &&
          st.gameOver == null &&
          !this.pending &&
          !this.resonanceBlocking &&
          !this.busy &&
          st.active === this.me
            ? ''
            : 'disabled'
        }>结束回合</button>
      </div>
    </div>`);
    parts.push('</div>');

    parts.push('</div>');

    // 终局横幅
    if (st.gameOver != null) parts.push(this.gameOverHtml());

    this.root.innerHTML = parts.join('');

    // 绑定事件
    // 手牌点击：连锁响应中点可响应的牌 = 响应；否则 = 左侧悬浮完整卡图。
    // （图像化重构：卡面文字小，靠悬浮卡图看全，出牌经由卡图下方的「打出」。）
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
    // 场上格子点击：左侧悬浮完整卡图（「发动」按钮有自己的 data-active 分支）
    this.root.querySelectorAll<HTMLElement>('[data-fieldcard]').forEach((el) => {
      el.onclick = () => this.openCardDock(Number(el.dataset.fieldcard), false);
    });
    this.bindHandDrag();
    this.root.querySelectorAll<HTMLElement>('[data-active]').forEach((el) => {
      el.onclick = (ev) => {
        ev.stopPropagation(); // 别让点击冒泡去触发"打出这张牌"
        void this.onActive(Number(el.dataset.active));
      };
    });
    this.root.querySelectorAll<HTMLElement>('[data-heroskill]').forEach((el) => {
      el.onclick = () => void this.onHeroSkill(el.dataset.heroskill!);
    });
    const atkBtn = this.root.querySelector<HTMLButtonElement>('#atk');
    if (atkBtn) atkBtn.onclick = () => this.onAttack();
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
    // 规则入口：随时可查，不打断对局
    const rulesBtn = this.root.querySelector<HTMLElement>('#rules');
    if (rulesBtn) rulesBtn.onclick = () => openRulebook();
    // 时点模式：一键循环 自动 → 手动 → 关闭 → 自动（用户 2026-10-22，默认自动）。
    // 切换后下一个时点立刻生效（进行中的询问不打断）。这是全桌共享设置，
    // 交给服务器改并广播，本机等 state 回来。
    const timing = this.root.querySelector<HTMLElement>('#timing');
    if (timing)
      timing.onclick = () => {
        const mode: 'auto' | 'manual' | 'off' =
          st.timingMode === 'auto' ? 'manual' : st.timingMode === 'manual' ? 'off' : 'auto';
        this.net!.intent('timing', undefined, mode);
      };

    const resonGo = this.root.querySelector<HTMLButtonElement>('#reson-go');
    if (resonGo) resonGo.onclick = () => this.resolveResonance(true);
    const resonPass = this.root.querySelector<HTMLButtonElement>('#reson-pass');
    if (resonPass) resonPass.onclick = () => this.resolveResonance(false);
    // 手机端战报抽屉的拉手（桌面 display:none，点了也没关系）
    const logtab = this.root.querySelector<HTMLButtonElement>('#logtab');
    if (logtab)
      logtab.onclick = () => {
        this.logOpen = !this.logOpen;
        this.render();
      };
    // 墓地 / 除外区 / 牌河按钮：打开查看器
    this.root.querySelectorAll<HTMLElement>('[data-z]').forEach((el) => {
      el.onclick = () =>
        this.openZoneViewer(
          Number(el.dataset.zp) as PlayerId,
          el.dataset.z as 'river' | 'grave' | 'banished',
        );
    });
    // 终局 → 回大厅
    const goHome = this.root.querySelector<HTMLButtonElement>('#gohome');
    if (goHome) goHome.onclick = () => (location.href = location.pathname);

    // 手牌区：鼠标滚轮横扫翻看（手牌多时不必拖进度条）
    const hand = this.root.querySelector<HTMLElement>('.hand');
    if (hand)
      hand.addEventListener(
        'wheel',
        (ev) => {
          // 纵向滚轮 → 横向滚动；触控板横扫（deltaX）原生就能滚，不拦
          if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
            ev.preventDefault();
            hand.scrollLeft += ev.deltaY;
          }
        },
        { passive: false },
      );

    const log = this.root.querySelector('#log');
    if (log) log.scrollTop = log.scrollHeight;
  }

  /** 终局横幅：胜利 / 败北（联机按视角） */
  private gameOverHtml(): string {
    const w = this.st.gameOver!;
    const title = this.net ? (w === this.me ? '胜 利' : '败 北') : '游 戏 结 束';
    return `<div class="over"><div class="overbox">
      <div class="ovtitle">${title}</div>
      <div class="ovsub">${this.sideName(w)} 获得本局胜利</div>
      <button class="btn primary" id="gohome">返回大厅</button>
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
    return `<div class="seatwrap ${isBottom ? 'me' : 'opp'}">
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
        <span class="pn deckpn" title="牌堆剩余 ${ps.deck.length} 张"><b>${ps.deck.length}</b><i>牌堆</i></span>
        ${this.tiersHtml(ps.tiers)}
      </div>
      <div class="pzones">${this.riverBtnHtml(p)}</div>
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
    const max = Math.max(1, ps.energyMax);
    const lit = Math.min(ps.energy, max);
    const over = Math.max(0, ps.energy - max);
    const slots = Array.from({ length: max }, (_, i) => `<i class="eslot${i < lit ? ' on' : ''}"></i>`).join('');
    const overSlots = Array.from({ length: Math.min(over, 4) }, () => '<i class="eslot over on"></i>').join('');
    return `<div class="enrow" title="灵能 ${ps.energy}/${ps.energyMax}（回合开始回满、回合结束清零；普通攻击也消耗 1 点，迅捷可免）">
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
    if (st.phase !== 'play' || st.gameOver != null || this.pending) return false;
    /*
     * 默认只有回合玩家能攻击；【青行灯】聚神是唯一例外。
     * 注意这里必须用**自己**的资源算可用性 —— 以前直接用 st.active，
     * 在对方回合会拿对手的灵能/次数来判断自己的按钮。
     */
    const p = this.me;
    if (st.active !== p && !canAttackOutOfTurn(st, p)) return false;
    // 空手也能攻击：英雄本体有攻击力（wiki 9.1「英雄普通攻击」）
    const limit = st.weaponOf(p) != null && st.name(st.weaponOf(p)!) === '细风扶柳剑' ? 2 : 1;
    if (st.p[p].attacksUsed >= limit) return false;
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
          st.cards[c].activeTurn === st.turn ||
          Object.values(st.cards[c].fusedActTurn ?? {}).includes(st.turn);
        const ok = chk.ok && !this.busy && !this.pending;
        const tip = ok ? `${def.label}（一回合一次）\n\n${st.def(c).text}` : esc(chk.why);
        act = `<span class="act ${ok ? 'on' : 'off'}" ${ok ? `data-active="${c}"` : ''} title="${tip}">${used ? '已用' : '发动'}</span>`;
      }
      const seal = cat === 'equip' ? '装' : isStatus ? '态' : '卡';
      return `<div class="fcell type-${cat} ${subClass(sub)}" data-fieldcard="${c}" title="${esc(st.def(c).text)}">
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
    const st = this.st;
    const d = st.def(c);
    if (!d) return;
    if (!this.peekEl) {
      this.peekEl = document.createElement('div');
      this.peekEl.className = 'cardpeek';
      document.body.appendChild(this.peekEl);
    }
    const el = this.peekEl;
    const cost = fromHand ? costOf(st, this.me, c) : null;
    const chk = fromHand ? canPlay(st, this.me, c) : null;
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
    el.innerHTML = `
      <div class="cphead">
        <div class="cptitle"><b>${esc(d.name)}${isLegendary(d.name) ? '<span class="dklegend">传说</span>' : ''}</b><span>${esc(d.type)} · ${esc(d.sub)} · ${d.tier} 阶</span></div>
        <button class="cpclose" id="peekclose" title="收起（Esc）">✕</button>
      </div>
      <div class="cpimg">${cardImgHtml(d.name, '', true)}</div>
      <div class="cpops">
        ${
          fromHand
            ? `<button class="btn primary" id="peekplay" ${canPlayNow ? '' : 'disabled'}>${
                cost && cost.cost === 0 ? '免费打出' : `打出 · ${cost?.cost ?? 0} 灵能`
              }</button>`
            : ''
        }
        ${fromHand && !canPlayNow && chk ? `<span class="cpwhy">此刻不能打出：${esc(chk.why)}</span>` : ''}
      </div>`;
    el.classList.add('open');
    el.querySelector<HTMLElement>('#peekclose')!.onclick = () => this.closeCardDock();
    const play = el.querySelector<HTMLElement>('#peekplay');
    if (play)
      play.onclick = () => {
        this.closeCardDock();
        void this.onPlay(c);
      };
  }

  private closeCardDock(): void {
    this.peekEl?.classList.remove('open');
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
    if (!this.net || this.thinking == null || this.thinking === this.me) return '';
    return `<div class="respbar wait">
      <div class="ri"><b>对方思考中</b><span>对方正在决定是否响应，稍候就好</span></div>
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
    return `<div class="zones">
      <button class="zbtn ${hot ? 'hot' : ''}" data-z="river" data-zp="${p}" title="牌河：共鸣卡的安息处，点击查看">${
        hot ? `<span class="zbadge">${readyR ? '待裁决' : '可发动'}</span>` : ''
      }牌河 <span class="zn">${st.p[p].river.length}</span></button>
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
      ${z(me, 'grave', `grave${hot ? ' hot' : ''}`, '我方墓地', st.p[me].grave.length, '我方墓地：余烬卡可从这里发动，点击查看', hot ? '可发动' : '')}
      ${z(me, 'banished', 'banish', '我方除外', st.p[me].banished.length, '我方除外区：被放逐的牌，点击查看')}
      ${z(opp, 'grave', 'ograve', '对方墓地', st.p[opp].grave.length, '对方墓地（公开信息）：点击查看')}
      ${z(opp, 'banished', 'obanish', '对方除外', st.p[opp].banished.length, '对方除外区（公开信息）：点击查看')}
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
      box.innerHTML = `
        <h3>${this.sideName(p)} · 牌河</h3>
        <div class="sub">共 ${cards.length} 张，内容保密。</div>
        <div class="actions"><button class="btn" id="cancel">关闭</button></div>`;
      box.querySelector<HTMLElement>('#cancel')!.onclick = () => {
        this.closeModal(overlay);
        this.render();
      };
      return;
    }
    const ready = zone === 'river' ? st.resonReady : zone === 'grave' ? st.emberReady : [];
    const free = zone === 'river' ? eng.freeResonance(p) : zone === 'grave' ? eng.freeEmber(p) : [];
    // 启动式发动的时机 = 自己的出牌阶段（与 activateResonance / activateEmber 的判定一致）
    const canFree =
      st.phase === 'play' &&
      st.active === p &&
      !this.busy &&
      !this.pending &&
      !this.resonanceBlocking;
    // 悬停里解释"为什么亮不出来"的两批
    const blocked = new Map(eng.unavailableResonance(p).map((b) => [b.card, b.reason]));
    const notDone = new Set(eng.unimplementedEmber(p).map((u) => u.card));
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
            ? '<div class="empty">（空）</div>'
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
      </div>
      <div class="actions"><button class="btn" id="cancel">关闭</button></div>`;
    box.querySelector<HTMLElement>('#cancel')!.onclick = () => {
      this.closeModal(overlay);
      this.render();
    };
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

  /** 落点是否在我方战场（装备/状态都打在自己这一侧） */
  private inOwnField(x: number, y: number): boolean {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest('.stage .field.own');
  }

  private clearDropHighlight(): void {
    this.root.querySelectorAll('.field.dragover').forEach((f) => f.classList.remove('dragover'));
  }

  private bindHandDrag(): void {
    const hand = this.root.querySelector<HTMLElement>('.hand');
    if (!hand) return;

    /* ---------- 桌面：HTML5 DnD ---------- */
    hand.querySelectorAll<HTMLElement>('.card[draggable="true"]').forEach((el) => {
      el.addEventListener('dragstart', (ev) => {
        const c = Number(el.dataset.card);
        if (!this.canDragCard(c) || !ev.dataTransfer) {
          ev.preventDefault();
          return;
        }
        this.dragId = c;
        this.closeCardDock();
        el.classList.add('dragging');
        ev.dataTransfer.effectAllowed = 'move';
        // Firefox 必须 setData 才会启动拖拽
        ev.dataTransfer.setData('text/plain', String(c));
        // 拖拽影像用整张卡图；浏览器默认会拿 .card 元素，这里显式指定
        const img = el.querySelector<HTMLImageElement>('img.cimg');
        if (img) {
          try {
            ev.dataTransfer.setDragImage(img, img.width / 2, 16);
          } catch {
            /* 某些浏览器不接受 <img> 作为 drag image，用默认即可 */
          }
        }
      });
      el.addEventListener('dragend', () => {
        this.dragId = null;
        el.classList.remove('dragging');
        this.clearDropHighlight();
      });
    });

    const stage = this.root.querySelector<HTMLElement>('.stage');
    const ownField = this.root.querySelector<HTMLElement>('.field.own');
    if (stage && ownField) {
      // dragover 必须 preventDefault，否则 drop 事件不会触发
      stage.addEventListener('dragover', (ev) => {
        if (this.dragId == null) return;
        const onOwn = this.inOwnField(ev.clientX, ev.clientY);
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = onOwn ? 'move' : 'none';
        this.clearDropHighlight();
        if (onOwn) ownField.classList.add('dragover');
      });
      stage.addEventListener('dragleave', (ev) => {
        // 离开 stage（不是在子元素之间移动）才取消高亮
        const rel = ev.relatedTarget as Node | null;
        if (!rel || !stage.contains(rel)) this.clearDropHighlight();
      });
      stage.addEventListener('drop', (ev) => {
        ev.preventDefault();
        const c = this.dragId;
        const onOwn = this.inOwnField(ev.clientX, ev.clientY);
        this.dragId = null;
        this.clearDropHighlight();
        this.root.querySelectorAll('.hand .card.dragging').forEach((x) => x.classList.remove('dragging'));
        if (c == null || !onOwn || !this.canDragCard(c)) return;
        this.suppressClickUntil = performance.now() + 350;
        void this.onPlay(c);
      });
    }

    /* ---------- 手机 / 触屏：Pointer 拖拽 ---------- */
    hand.querySelectorAll<HTMLElement>('.card').forEach((el) => {
      el.addEventListener('pointerdown', (ev) => {
        // 鼠标走原生 HTML5 拖放，Pointer 只服务触屏
        if (ev.pointerType === 'mouse') return;
        const c = Number(el.dataset.card);
        if (!Number.isInteger(c) || !this.canDragCard(c)) return;
        this.pressStart = { x: ev.clientX, y: ev.clientY, pointerId: ev.pointerId, card: c };
        this.dragMoved = false;
      });
    });
    // 挂在 hand 上用捕获阶段统一处理（render 之前都有效）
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
          this.closeCardDock();
          const src = hand.querySelector<HTMLElement>(`.card[data-card="${c}"]`);
          src?.classList.add('dragging');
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
        const onOwn = this.inOwnField(ev.clientX, ev.clientY);
        this.clearDropHighlight();
        this.root.querySelector('.field.own')?.classList.toggle('dragover', onOwn);
      },
      { passive: false },
    );
    const finish = (ev: PointerEvent, cancelled: boolean) => {
      const start = this.pressStart;
      if (!start || ev.pointerId !== start.pointerId) return;
      this.pressStart = null;
      if (!this.dragMoved) return; // 没拖过阈值 = 普通点按，交给 onclick
      const c = this.dragId;
      const onOwn = !cancelled && this.inOwnField(ev.clientX, ev.clientY);
      this.dragId = null;
      this.dragMoved = false;
      this.removeDragGhost();
      this.clearDropHighlight();
      this.root.querySelectorAll('.hand .card.dragging').forEach((x) => x.classList.remove('dragging'));
      this.suppressClickUntil = performance.now() + 400;
      if (c != null && onOwn && this.canDragCard(c)) void this.onPlay(c);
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
    this.ghostEl.style.left = `${x}px`;
    this.ghostEl.style.top = `${y - 86}px`;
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
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    const box = document.createElement('div');
    box.className = 'modal';
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    return { overlay, box };
  }

  private closeModal(overlay: HTMLDivElement): void {
    overlay.remove();
    this.modalOpen = false;
    // 弹窗被"隐藏"过时，恢复按钮也要一起收掉，别留一个孤零零的胶囊
    document.querySelectorAll('.modalrestore').forEach((el) => el.remove());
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
          return `<button type="button" class="opt tieropt ${cls}" data-i="${i}">
            <span class="omark">${cat.slice(0, 1)}</span>
            <span class="otitle">${cat} <b>${up[2]}</b><em>→</em><b>${up[3]}</b></span>
            <span class="oarrow">↑</span>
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
          : '选一类升阶'
        : '从牌河取一张';

      box.innerHTML = `
        <div class="mhead">
          <h3>${this.sideName(p)} · ${esc(title)}</h3>
          ${isTier && inDraw ? '<button type="button" class="mhide" id="mhide">隐藏</button>' : ''}
        </div>
        ${
          isTier
            ? `<div class="tierstate">${this.tiersHtml(this.st.p[p].tiers)}<span>${tierNote}</span></div>`
            : '<div class="sub">选择一个</div>'
        }
        <div class="opts${isTier ? ' tieropts' : ''}">${ctx.options.map(optHtml).join('')}</div>
        ${!isTier && ctx.note ? `<div class="note">${esc(prettyTiers(ctx.note))}</div>` : ''}`;

      let restore: HTMLButtonElement | null = null;
      const dropRestore = (): void => {
        restore?.remove();
        restore = null;
      };
      const hide = box.querySelector<HTMLButtonElement>('#mhide');
      if (hide)
        hide.onclick = () => {
          overlay.style.display = 'none';
          dropRestore();
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'modalrestore';
          b.textContent = hasUpgrade ? '显示升阶' : '显示取牌';
          b.onclick = () => {
            overlay.style.display = '';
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

  private askTargetUI(p: PlayerId, ctx: TargetCtx): Promise<Target | null> {
    return new Promise((resolve) => {
      const { overlay, box } = this.openModal();
      box.innerHTML = `
        <h3>${this.sideName(p)} · ${esc(prettyTiers(ctx.title))}</h3>
        <div class="sub">伤害与攻击都必须指定目标（R-01）</div>
        <div class="opts">
          ${ctx.targets
            .map((t, i) => `<button class="opt" data-t="${i}">${esc(ctx.labels[i] ?? '')}</button>`)
            .join('')}
        </div>
        ${ctx.optional ? `<div class="actions"><button class="btn" id="cancel">取消</button></div>` : ''}`;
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
    return new Promise((resolve) => {
      const { overlay, box } = this.openModal();
      const chosen = new Set<CardId>();
      box.innerHTML = `
        <h3>${this.sideName(p)} · ${esc(prettyTiers(ctx.title))}</h3>
        <div class="sub">需选 ${ctx.min}${ctx.max !== ctx.min ? `~${ctx.max}` : ''} 张</div>
        <div class="opts">
          ${ctx.cards.map((c, i) => `<button class="opt" data-i="${i}">${esc(ctx.labels[i] ?? '')}</button>`).join('')}
        </div>
        <div class="actions">
          ${ctx.optional ? '<button class="btn" id="cancel">取消</button>' : ''}
          <button class="btn primary" id="ok" disabled>确定</button>
        </div>`;
      const okBtn = box.querySelector<HTMLButtonElement>('#ok')!;
      const update = () => {
        okBtn.disabled = chosen.size < ctx.min || chosen.size > ctx.max;
        box.querySelectorAll<HTMLElement>('[data-i]').forEach((el) => {
          const i = Number(el.dataset.i);
          el.style.borderColor = chosen.has(ctx.cards[i]) ? '#d8b26a' : '';
          el.style.background = chosen.has(ctx.cards[i]) ? '#242936' : '';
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
      let top: CardId[] = [...ctx.cards]; // 牌顶行（按顺序）
      let bottom: CardId[] = []; // 牌底行
      const label = (c: CardId) => ctx.labels[ctx.cards.indexOf(c)] ?? '';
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
    document.body.appendChild(el);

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
