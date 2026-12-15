/**
 * 玩家手册（规则速览 + 词条词典）。
 *
 * 内容来自仓库根目录的《游戏规则书.md》与《词条与解释.md》：
 * 去掉文档元信息、版本变更和开发者备注，重排成玩家能直接看懂的版面。
 * 大厅与对局内的「规则」入口共用这一个面板，互不依赖界面状态。
 */

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------------------------------------------------------------- 规则页导航

const RULES_NAV: Array<[string, string]> = [
  ['rb-intro', '开局一句话'],
  ['rb-prep', '一 · 准备'],
  ['rb-start', '二 · 开局'],
  ['rb-turn', '三 · 一个回合'],
  ['rb-core', '四 · 三个核心概念'],
  ['rb-kw', '五 · 关键词速查'],
  ['rb-win', '六 · 怎么赢'],
  ['rb-newbie', '七 · 新手建议'],
  ['rb-faq', '八 · 常见争议'],
];

// ---------------------------------------------------------------- 关键词速查

/** [显示名, 一句话, 词典跳转键] */
const QUICK_KW: Array<[string, string, string]> = [
  ['瞬发', '每回合第一张不花灵能', '瞬发'],
  ['压轴', '没灵能时也能打，每回合一次', '压轴'],
  ['禁制', '有额外使用条件，条件不满足不能打', '禁制'],
  ['连击', '这回合已经打过别的牌，就多一个效果', '连击'],
  ['聚神', '多花 1 点灵能，换个更强的效果', '聚神'],
  ['圆满', '三类等阶全满 3 阶时，多一个效果', '圆满'],
  ['回响', '用完回手，但这张牌失去「回响」', '回响'],
  ['运势：X', '掷一颗骰，点数 ≥X 就触发额外效果', '运势'],
  ['占卜：X', '看牌堆顶 X 张，随便调顺序', '占卜'],
  ['引渡：X', '从牌河顶拿 X 张进手牌', '引渡'],
  ['共鸣', '这张牌待在牌河里时，有另一个效果', '共鸣'],
  ['余烬', '在墓地时可以主动发动一次额外效果', '余烬'],
  ['易伤', '下次受伤多挨 X 点，回合结束清空', '易伤'],
  ['破甲', '这一下伤害无视免疫、减伤和护甲', '破甲'],
  ['贯通', '打宝具溢出的伤害，双倍打到对面英雄', '贯通'],
  ['腐蚀', '这一下直接打碎被打中的宝具', '腐蚀'],
  ['护主', '这件宝具在场时，对手无法攻击你的英雄', '护主'],
  ['不破', '耐久 >1 时，最多被打到 1 点，然后失效', '不破'],
  ['帷幕', '对手的法术指不到它', '帷幕'],
  ['辎重', '宝具槽放满时自动获得，手牌上限 -2', '辎重'],
];

// ---------------------------------------------------------------- 词条词典

interface Term {
  /** 搜索/跳转用的键（显示名可能带后缀，如「运势：X」） */
  key?: string;
  name: string;
  text: string;
}

interface TermGroup {
  id: string;
  /** 侧栏短名 */
  nav: string;
  title: string;
  terms: Term[];
}

const TERM_GROUPS: TermGroup[] = [
  {
    id: 'rbg-basic',
    nav: '基础资源',
    title: '基础资源与区域',
    terms: [
      {
        name: '灵能',
        text: '出牌要花的资源。单张牌默认消耗 1 点；每回合上限 2 点，自己的回合开始时自动回满，用不完不保留。',
      },
      {
        name: '阶数（Tier）',
        key: '阶数',
        text: '限制卡牌强度的门槛。你只能打出等阶不高于自己对应类别等阶的牌。法术、装备、状态三类各自独立，初始都是 0 阶，上限 3 阶；每次升阶只能让某一类 +1。',
      },
      {
        name: '场上',
        text: '放置状态卡与装备卡的区域。每位玩家的场上最多 8 张牌，满场时无法再放置新卡。',
      },
    ],
  },
  {
    id: 'rbg-types',
    nav: '卡牌类型',
    title: '卡牌类型与分类',
    terms: [
      {
        name: '法术 · 吟唱',
        key: '吟唱',
        text: '只能在你的出牌阶段发动，不能插任何人的队，也无法连锁响应其他法术。',
      },
      {
        name: '法术 · 速攻',
        key: '速攻',
        text: '任何玩家的回合都能发动，可以插入任何始发效果；唯一的限制是不能反制【反制】类法术。',
      },
      {
        name: '法术 · 反制',
        key: '反制',
        text: '任何玩家的回合都能发动，优先级最高，可以响应游戏内任意法术与效果。',
      },
      {
        name: '状态卡',
        text: '分为增益与减益。只能在你的出牌阶段放置：增益放己方场上，减益放敌方场上，中性无限制。带回合倒计时，每次回合结束减 1，归零进墓地。多个状态同时触发时，后发先至。',
      },
      {
        name: '装备 · 武器',
        key: '武器',
        text: '只能在你的出牌阶段使用，初始 1 个武器槽。有独立耐久：每次发起攻击后 -1，归零进墓地。',
      },
      {
        name: '装备 · 宝具',
        key: '宝具',
        text: '只能在你的出牌阶段放置，初始 3 个宝具槽，提供全局光环或被动效果。',
      },
    ],
  },
  {
    id: 'rbg-advanced',
    nav: '高阶词条',
    title: '高阶词条',
    terms: [
      {
        name: '连锁',
        text: '同一时序里连续发动的效果进入连锁队列，结算时「后发先至」——最后打出的最先结算。',
      },
      {
        name: '辎重',
        text: '惩罚性状态。宝具槽被占满时自动获得；处于此状态时手牌上限 -2。',
      },
    ],
  },
  {
    id: 'rbg-effects',
    nav: '效果词条',
    title: '卡牌效果词条',
    terms: [
      {
        name: '禁制',
        text: '这张牌有额外的使用条件，条件不满足就不能打。若发动后被无效，已经付出的条件资源也不退回。',
      },
      {
        name: '引渡：X',
        key: '引渡',
        text: '从牌河顶拿 X 张进手牌。牌河不足 X 张时按实际数量拿；牌河为空则不发生任何事，也不触发「引渡时」的效果。',
      },
      {
        name: '共鸣',
        text: '这张牌待在牌河时，会激活另一段效果。',
      },
      {
        name: '占卜：X',
        key: '占卜',
        text: '看牌堆顶 X 张，可以把其中 0~X 张放到牌堆底，其余按你指定的顺序放回顶部。内容不公开。卡面注明「从牌底」时改为从底部取。',
      },
      {
        name: '运势：X',
        key: '运势',
        text: '掷一次骰子，最终点数 ≥X 就触发额外效果。加算与覆盖都在掷骰之后进行，结果不封顶，可以超过 6。',
      },
      {
        name: '余烬',
        text: '这张牌在墓地时，可以主动发动一次额外效果（不是自动触发）。',
      },
      {
        name: '易伤：X',
        key: '易伤',
        text: '下一次受到的伤害提高 X 点，回合结束时清空。',
      },
      {
        name: '瞬发',
        text: '每回合第一张不消耗灵能。',
      },
      {
        name: '压轴',
        text: '当前灵能为 0 时打出不消耗灵能。每回合全局只能用一次（不是每张卡各一次），打出后即使回复灵能也不重置。',
      },
      {
        name: '破甲',
        text: '造成的伤害无视免疫、减伤和护甲。',
      },
      {
        name: '连击',
        text: '打出这张牌之前已经用过别的牌，就获得额外效果。',
      },
      {
        name: '护主',
        text: '宝具专属。这件宝具在场时，对手无法以攻击指定你的英雄；但法术与状态伤害仍可打英雄。',
      },
      {
        name: '不破',
        text: '宝具专属。耐久大于 1 时，最多只会受到使它降到 1 的伤害；生效后词条移除。',
      },
      {
        name: '帷幕',
        text: '宝具专属。无法成为对方法术牌的目标。',
      },
      {
        name: '贯通',
        text: '对宝具造成的过量伤害，会双倍转移到对方英雄身上。',
      },
      {
        name: '腐蚀',
        text: '破坏受到这次伤害的宝具。可以附着在任何类型的伤害上（含状态伤害）；对武器无效。',
      },
      {
        name: '迅捷',
        text: '下一次攻击不消耗灵能，不能叠加。',
      },
      {
        name: '战技',
        text: '下一次攻击附带额外效果，可以叠加，回合开始时移除。',
      },
      {
        name: '回响',
        text: '使用后回到手牌，但该牌永久失去「回响」；第二次使用后按正常流程进墓地。同一张牌能用两次。',
      },
      {
        name: '聚神',
        text: '可以额外多花 1 点灵能，换取更强的效果。',
      },
      {
        name: '圆满',
        text: '打出这张牌时，如果三类等阶全是 3 阶，就获得额外效果。临时提升的等阶也算。',
      },
    ],
  },
  {
    id: 'rbg-extra',
    nav: '补充定义',
    title: '补充定义',
    terms: [
      {
        name: '除外 / 除外区',
        key: '除外',
        text: '被「除外」的牌进入的独立区域，和场上、墓地、牌堆、手牌并列。除外区公开，双方都能看；写「里侧除外」的则背面向下，双方都不能看。除非卡牌效果写明，否则除外区的牌回不到其他区域。',
      },
      {
        name: '护甲',
        text: '生命护盾。受伤时先扣护甲，护甲归零后才扣生命；扣护甲不算生命损失。临时护甲通常来自状态卡，状态离场时一并清除。',
      },
      {
        name: '免疫',
        text: '让该次伤害无效。没写范围或次数时，默认只挡当前这一次；持续型会写明「装备期间 / 状态持续期间 / 一回合一次」。',
      },
      {
        name: '持续型免疫',
        text: '三张牌是持续型：空城计免疫所有法术伤害；赶山覆海法剑在装备期间免疫攻击伤害；不伤石一回合一次免疫状态伤害。',
      },
      {
        name: '法术强度',
        text: '法术伤害的加成。拥有法术强度 X 时，你造成的法术伤害 +X。',
      },
      {
        name: '封印',
        text: '把目标按「里侧除外」处理：被封印的卡或技能不在任何可用区域，双方不能使用、不能查看，直到封印解除。被封印的英雄技能无法发动，其持续效果同时失效。',
      },
    ],
  },
  {
    id: 'rbg-values',
    nav: '数值读法',
    title: '卡面数值怎么看',
    terms: [
      {
        name: '武器 · x/y',
        key: '武器数值',
        text: 'x 是攻击力，y 是耐久度。例：3/2 = 攻击 3、耐久 2。',
      },
      { name: '宝具 · 数值', key: '宝具数值', text: '数值就是耐久度。' },
      {
        name: '状态 · 数值',
        key: '状态数值',
        text: '数值是持续回合数。每回合结束减 1，归零进墓地。',
      },
      { name: '法术 · 数值', key: '法术数值', text: '法术没有这个字段。' },
    ],
  },
  {
    id: 'rbg-hero',
    nav: '英雄技能',
    title: '英雄技能术语',
    terms: [
      { name: '限定技', text: '每局对战只能使用一次，用完后本局不能再发动。' },
      {
        name: '转换技',
        text: '有两种模式（如阳 / 阴），满足卡面条件时自动切换，切换本身不消耗资源。',
      },
    ],
  },
  {
    id: 'rbg-calc',
    nav: '运算约定',
    title: '通用运算约定',
    terms: [
      { name: '向下取整', text: '涉及乘法、除法的运算，结果默认向下取整。' },
      {
        name: '「每回合」与「一回合一次」',
        key: '每回合',
        text: '「每回合」指自己的回合；「一回合一次」在对方回合与自己的回合各自独立计算。',
      },
    ],
  },
];

// ---------------------------------------------------------------- 页面组装

const navHtml = (items: Array<[string, string]>, title: string): string =>
  `<nav class="rbnav"><div class="rbnavtitle">${esc(title)}</div>${items
    .map(([id, label]) => `<button type="button" data-goto="${id}">${esc(label)}</button>`)
    .join('')}</nav>`;

const quickKwHtml = QUICK_KW.map(
  ([name, line, key]) =>
    `<button type="button" class="rbkw" data-jump="${esc(key)}"><b>${esc(name)}</b><span>${esc(
      line,
    )}</span></button>`,
).join('');

const termGroupsHtml = TERM_GROUPS.map(
  (g) => `<section class="rbgroup" id="${g.id}">
    <h3 class="rbh">${esc(g.title)}</h3>
    <div class="rbterms">${g.terms
      .map(
        (t) =>
          `<div class="rbterm" data-term="${esc(t.key ?? t.name)}"><b>${esc(
            t.name,
          )}</b><p>${esc(t.text)}</p></div>`,
      )
      .join('')}</div>
  </section>`,
).join('');

const termNav: Array<[string, string]> = TERM_GROUPS.map((g) => [g.id, g.nav]);

const termChips = TERM_GROUPS.map(
  (g) => `<button type="button" class="rbchip" data-goto="${g.id}">${esc(g.nav)}</button>`,
).join('');

const html = `
<div class="rbpanel" role="dialog" aria-modal="true" aria-label="异人杀玩家手册">
  <header class="rbhead">
    <div class="rbtitlewrap">
      <div class="rbseal" aria-hidden="true">规</div>
      <div>
        <h1>异人杀 · 玩家手册</h1>
        <p class="rbsub">两名英雄 · 三十张牌 · 先见血者胜</p>
      </div>
    </div>
    <nav class="rbtabs" aria-label="手册页签">
      <button type="button" class="rbtab on" data-tab="rules">规则速览</button>
      <button type="button" class="rbtab" data-tab="terms">词条词典</button>
    </nav>
    <button type="button" class="rbclose" aria-label="关闭">×</button>
  </header>
  <div class="rbbody">
    <div class="rbpage" id="rbpage-rules">
      ${navHtml(RULES_NAV, '规则速览')}
      <div class="rbcontent">
        <section id="rb-intro" class="rbhero">
          <div class="rbkick">异人杀 · 规则速览</div>
          <h2>两名英雄，三十张牌，<br />先见血者胜。</h2>
          <p>各选一位英雄、各带三十张牌对打。谁先把对方英雄的生命值打到 0，谁就赢。规则不复杂，读完这一页就能开局。</p>
          <div class="rbheroStats">
            <div><b>30</b><span>张主卡组</span></div>
            <div><b>5</b><span>张牌河</span></div>
            <div><b>2</b><span>点灵能 / 回合</span></div>
            <div><b>3</b><span>类等阶</span></div>
          </div>
        </section>

        <section class="rbsec" id="rb-prep">
          <h3 class="rbh"><i>壹</i>准备</h3>
          <p>桌面上的东西不多。</p>
          <div class="rbkit">
            <div class="rbkititem"><b>英雄</b><span>双方各 1 位</span></div>
            <div class="rbkititem"><b>主卡组</b><span>正好 30 张</span></div>
            <div class="rbkititem"><b>牌河</b><span>最多 5 张</span></div>
            <div class="rbkititem"><b>六面骰</b><span>2 颗</span></div>
            <div class="rbkititem"><b>标记物</b><span>若干（记灵能、记回合数）</span></div>
          </div>
          <div class="rbcallout">
            <b>组牌规则</b>　同名卡最多 2 张；名字里带「·」的是传说卡，同名只能放 1 张。<br />
            <b>牌河是什么</b>　一小叠额外卡组，盖着放、顺序由你定。它不参与抽牌，只用来被「引渡」或触发「共鸣」。
          </div>
        </section>

        <section class="rbsec" id="rb-start">
          <h3 class="rbh"><i>贰</i>开局</h3>
          <ol class="rbsteps">
            <li><i class="n">1</i><b>选英雄</b><span>双方暗着选，同时亮出。拿好英雄的攻击力、生命值和技能。</span></li>
            <li><i class="n">2</i><b>定先后手</b><span>各掷一颗骰，点数大的先手，平局重掷。后手玩家在自己的第 3 个回合开始时，能额外升一阶。</span></li>
            <li><i class="n">3</i><b>起手</b><span>各从牌堆顶抽 4 张。</span></li>
            <li><i class="n">4</i><b>免费升阶</b><span>双方各自免费升一阶：三类里选一类 +1，即从 0/0/0 升到 1/0/0。</span></li>
            <li><i class="n">5</i><b>换牌</b><span>每人有一次机会，把最多 2 张手牌塞回牌堆底，再抽同样数量。</span></li>
          </ol>
          <p>准备完毕，先手玩家开始第 1 个回合。</p>
        </section>

        <section class="rbsec" id="rb-turn">
          <h3 class="rbh"><i>叁</i>你的回合做什么</h3>
          <p>一个回合分 <b>5 个阶段</b>，按顺序走完，就交给对手。</p>
          <div class="rbphases">
            <div class="rbphase"><i>1</i><div><b>回合开始</b><span>灵能回满；结算所有「回合开始时」的效果。</span></div></div>
            <div class="rbphase"><i>2</i><div><b>抽牌</b><span>抽 2 张牌；然后升 1 阶 —— 只能升最低的那一类（也可以放弃升阶，改从牌河顶拿 1 张）。</span></div></div>
            <div class="rbphase"><i>3</i><div><b>出牌</b><span>想打几张打几张，想打什么打什么 —— 但普通攻击每回合只有 1 次。</span></div></div>
            <div class="rbphase"><i>4</i><div><b>弃牌</b><span>手牌超过 6 张，弃到 6 张。</span></div></div>
            <div class="rbphase"><i>5</i><div><b>结束</b><span>结算所有「回合结束时」的效果；场上状态卡倒计时 -1，归零的进墓地。</span></div></div>
          </div>
          <p style="margin-bottom:7px">出牌阶段能做这些事：</p>
          <div class="rbpills">
            <span>打出法术，付掉灵能，结算效果</span>
            <span>上装备（同槽位会顶掉旧的，旧件进墓地）</span>
            <span>普通攻击 1 次（选目标：对方英雄 / 武器 / 宝具）</span>
            <span>发动英雄技能</span>
            <span>对手出牌时，用速攻或反制插进去</span>
          </div>
        </section>

        <section class="rbsec" id="rb-core">
          <h3 class="rbh"><i>肆</i>三个必须懂的概念</h3>

          <div class="rbconcept">
            <div class="rbconcepthead"><span class="rbtag">核心</span><h4>灵能：出牌的钱</h4></div>
            <p>每张牌默认花 1 点灵能。<b>灵能上限默认 2 点，你的回合开始时自动回满</b>，用不完不保留。所以一回合通常只够打 2 张牌 —— 怎么花这 2 点，是这个游戏最核心的取舍。</p>
          </div>

          <div class="rbconcept">
            <div class="rbconcepthead"><span class="rbtag">核心</span><h4>等阶：卡牌的等级门槛</h4></div>
            <p>卡牌分 1、2、3 阶。<b>你只能打出等阶不高于你当前对应类别等阶的牌。</b>法术、装备、状态三类各有一条独立的等阶线，开局都是 0 阶 —— 所以刚开局你一张牌都打不出来，得先升阶。</p>
            <p style="margin-top:8px"><b>最重要的一条：升阶只能升「最低的那一类」。</b>三类里哪一类最低，你就只能抬它；几类并列最低，才可以从里面挑一个。</p>
            <div class="rbexample">
              <div class="rbexTitle">举例：你现在是 1 / 0 / 0</div>
              <div class="rbtiers">
                <div class="rbtier on"><span>法术</span><div class="rbtpips"><i class="on"></i><i></i><i></i></div></div>
                <div class="rbtier"><span>装备</span><div class="rbtpips"><i></i><i></i><i></i></div></div>
                <div class="rbtier"><span>状态</span><div class="rbtpips"><i></i><i></i><i></i></div></div>
              </div>
              <p>下一次升阶<b>只能</b>把装备或状态抬上去 → <b>1/1/0</b> 或 <b>1/0/1</b>，不能把法术抬到 2 阶。想打 3 阶法术？得先把装备和状态都抬到 2 阶（2/2/2）。</p>
            </div>
            <p style="margin-top:10px">这条规则意味着：<b>三类等阶的差距永远不超过 1</b>，不存在「一门专精、两门荒废」的玩法。从 0/0/0 走到 3/3/3 固定要 9 次升阶，正常情况在第 8 个回合满阶。开局免费升一次（1/0/0），第 1 回合抽牌阶段升第二次，第 2 回合才是 1/1/1 —— 真正的展开从第 3 回合开始。</p>
          </div>

          <div class="rbconcept">
            <div class="rbconcepthead"><span class="rbtag">核心</span><h4>连锁：你出牌，我插嘴</h4></div>
            <p>对手出牌时，你可以打出带【速攻】或【反制】的牌<b>插进去</b>。插进去的牌会先结算 —— 这叫「后发先至」：<b>最后打出的那张，最先结算。</b></p>
            <table class="rbtable">
              <thead><tr><th>类型</th><th>什么时候能打</th><th>能不能插别人的队</th></tr></thead>
              <tbody>
                <tr><td><b>吟唱</b></td><td>只能自己回合、自己出牌阶段</td><td>不能，只能老老实实打</td></tr>
                <tr><td><b>速攻</b></td><td>任何时候</td><td>能插任何牌，但插不了【反制】</td></tr>
                <tr><td><b>反制</b></td><td>任何时候</td><td>能插任何牌，优先级最高</td></tr>
              </tbody>
            </table>
            <p><b>不只是法术。</b>状态卡、装备、英雄技能，还有「余烬」这类触发效果，只要有效果要结算，都会进连锁，也都能被速攻、反制插队。唯一的例外是<b>普通攻击</b> —— 它本身不是效果，不占连锁，但会给你开一个插队的窗口（对手可以在这时打出「取消攻击」之类的牌）。</p>
          </div>
        </section>

        <section class="rbsec" id="rb-kw">
          <h3 class="rbh"><i>伍</i>关键词一句话速查</h3>
          <p>点任意关键词，会跳到「词条词典」里的完整解释。</p>
          <div class="rbkwgrid">${quickKwHtml}</div>
        </section>

        <section class="rbsec" id="rb-win">
          <h3 class="rbh"><i>陆</i>怎么赢</h3>
          <p>三条路，达成任意一条就结束：</p>
          <div class="rbwins">
            <div class="rbwin"><i>一</i><b>打死</b><span>对方英雄生命值 ≤0。</span></div>
            <div class="rbwin"><i>二</i><b>特胜</b><span>某张牌上写着「直接获得游戏胜利」，照做即可。</span></div>
            <div class="rbwin"><i>三</i><b>耗死</b><span>一方牌堆抽空了，他原本该抽的牌改由对手抽；两边都空了，先抽空的那方判负。</span></div>
          </div>
        </section>

        <section class="rbsec" id="rb-newbie">
          <h3 class="rbh"><i>柒</i>新手建议</h3>
          <p>先玩这三个英雄（技能直白，容错高）：</p>
          <div class="rbheroes">
            <div class="rbherocard"><b>项羽</b><em>2 / 40</em><p>弃掉一类手牌换资源，爆发简单粗暴。</p></div>
            <div class="rbherocard"><b>白起</b><em>4 / 40</em><p>卖血换牌，越残血打得越狠。</p></div>
            <div class="rbherocard"><b>萧何</b><em>3 / 40</em><p>多摸牌、多增伤，最标准的「过牌流」。</p></div>
          </div>
          <p style="margin-bottom:7px">三个常见新手坑：</p>
          <ul class="rblist">
            <li><b>开局打不出牌是正常的。</b>三类等阶都从 0 起，第 1 回合你手上只有 1 阶牌能打，而且只有两个类别可用。前三个回合怎么升阶，直接决定你后面能打多强的牌 —— 但记住升阶只能抬最低的那一类，所以别只囤一类的牌，三类都要有货。</li>
            <li><b>手牌不是越多越好。</b>弃牌阶段超过 6 张要弃，弃掉的牌等于白抽。</li>
            <li><b>别忽略牌河。</b>5 张牌河是你的弹药库，共鸣牌放进去才有用，引渡能从里面掏牌。</li>
          </ul>
        </section>

        <section class="rbsec" id="rb-faq">
          <h3 class="rbh"><i>捌</i>桌上最容易吵起来的 5 件事</h3>
          <div class="rbfaq">
            <div class="rbfaqitem"><div class="q">我 1/0/0，想把法术升到 2 阶</div><div class="a"><b>不行。</b>升阶只能抬最低的那一类，你只能升装备或状态 → 1/1/0 或 1/0/1。</div></div>
            <div class="rbfaqitem"><div class="q">满血时被治疗</div><div class="a"><b>多出来的部分直接浪费</b>，不能超过生命上限。</div></div>
            <div class="rbfaqitem"><div class="q">生命上限被砍（如 30 → 25）</div><div class="a">当前生命<b>跟着减 5</b>，但这<b>不算受到伤害</b>，护甲挡不住、也不触发「受伤时」效果。</div></div>
            <div class="rbfaqitem"><div class="q">牌河只剩 1 张，却要【引渡：3】</div><div class="a"><b>有几张拿几张</b>，拿 1 张。牌河空了就什么也不发生。</div></div>
            <div class="rbfaqitem"><div class="q">后手补偿到底在什么时候</div><div class="a">后手在<b>自己的第 3 个回合</b>多升 1 阶，不是第 1 回合。</div></div>
          </div>
          <div class="rbfooter">
            <p>卡面上看不懂的词，都可以在「词条词典」里查到。</p>
            <button type="button" class="rbmore" data-tabgo="terms">打开词条词典</button>
          </div>
        </section>
      </div>
      <aside class="rbaside" aria-label="本页词条边注">
        <h4>本页词条</h4>
        ${quickKwHtml}
        <p>点词条直接跳到解释；完整列表在「词条词典」。</p>
        <button type="button" class="rbmore" data-tabgo="terms">打开词条词典</button>
      </aside>
    </div>

    <div class="rbpage hide" id="rbpage-terms">
      ${navHtml(termNav, '词条词典')}
      <div class="rbcontent">
        <div class="rbtermhead">
          <h2>词条词典</h2>
          <p>关键词的唯一解释在这里。卡面文本里看不懂的词，先查这里。</p>
          <div class="rbsearch"><input id="rbsearch" type="search" placeholder="搜索词条，例如：灵能、余烬、护主" autocomplete="off" /></div>
          <div class="rbchips">${termChips}</div>
        </div>
        ${termGroupsHtml}
        <div class="rbnohit hide" id="rbnohit">没有找到匹配的词条，换个说法试试。</div>
      </div>
    </div>
  </div>
</div>`;

// ---------------------------------------------------------------- 交互

/**
 * 打开玩家手册。已打开时只切页签，不叠第二层。
 * @param tab 初始页签（默认规则速览）
 */
export function openRulebook(tab: 'rules' | 'terms' = 'rules'): void {
  const existing = document.querySelector<HTMLElement>('.rbover');
  if (existing) {
    const btn = existing.querySelector<HTMLElement>(`.rbtab[data-tab="${tab}"]`);
    btn?.click();
    return;
  }

  const overlay = document.createElement('div');
  overlay.className = 'rbover fs-overlay';
  overlay.innerHTML = html;
  document.body.appendChild(overlay);
  document.body.classList.add('modal-open');

  const setTab = (t: 'rules' | 'terms'): void => {
    overlay.querySelectorAll<HTMLElement>('.rbtab').forEach((b) => {
      b.classList.toggle('on', b.dataset.tab === t);
    });
    overlay.querySelectorAll<HTMLElement>('.rbpage').forEach((p) => {
      p.classList.toggle('hide', p.id !== `rbpage-${t}`);
    });
  };

  const search = overlay.querySelector<HTMLInputElement>('#rbsearch')!;
  const nohit = overlay.querySelector<HTMLElement>('#rbnohit')!;
  const filter = (): void => {
    const q = search.value.trim().toLowerCase();
    let hits = 0;
    overlay.querySelectorAll<HTMLElement>('#rbpage-terms .rbterm').forEach((el) => {
      const hit =
        !q ||
        (el.dataset.term ?? '').toLowerCase().includes(q) ||
        (el.textContent ?? '').toLowerCase().includes(q);
      el.classList.toggle('hide', !hit);
      if (hit) hits++;
    });
    overlay.querySelectorAll<HTMLElement>('#rbpage-terms .rbgroup').forEach((g) => {
      g.classList.toggle('hide', g.querySelectorAll('.rbterm:not(.hide)').length === 0);
    });
    nohit.classList.toggle('hide', hits > 0);
  };
  search.addEventListener('input', filter);

  // 侧栏 / 分类 chips：平滑滚到小节
  overlay.querySelectorAll<HTMLElement>('[data-goto]').forEach((el) => {
    el.onclick = () => {
      const target = overlay.querySelector<HTMLElement>(`#${el.dataset.goto}`);
      target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      if (el.parentElement?.classList.contains('rbnav')) {
        overlay.querySelectorAll('.rbnav button').forEach((b) => b.classList.remove('on'));
        el.classList.add('on');
      }
    };
  });

  // 规则页的关键词 → 词典里的对应词条
  overlay.querySelectorAll<HTMLElement>('#rbpage-rules [data-jump]').forEach((el) => {
    el.onclick = () => {
      const key = el.dataset.jump ?? '';
      setTab('terms');
      search.value = '';
      filter();
      const hit = overlay.querySelector<HTMLElement>(
        `#rbpage-terms .rbterm[data-term="${esc(key)}"]`,
      );
      if (!hit) return;
      hit.scrollIntoView({ block: 'center', behavior: 'smooth' });
      hit.classList.remove('flash');
      void hit.offsetWidth;
      hit.classList.add('flash');
      window.setTimeout(() => hit.classList.remove('flash'), 1600);
    };
  });

  overlay.querySelectorAll<HTMLElement>('.rbtab').forEach((el) => {
    el.onclick = () => setTab(el.dataset.tab === 'terms' ? 'terms' : 'rules');
  });
  overlay.querySelectorAll<HTMLElement>('[data-tabgo]').forEach((el) => {
    el.onclick = () => setTab(el.dataset.tabgo === 'terms' ? 'terms' : 'rules');
  });

  const close = (): void => {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
    if (!document.querySelector('.overlay, .dkdetail, .deckwrap, .fs-confirm, .cardpeek.open')) {
      document.body.classList.remove('modal-open');
    }
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);
  overlay.querySelector<HTMLElement>('.rbclose')!.onclick = close;
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });

  setTab(tab);
}
