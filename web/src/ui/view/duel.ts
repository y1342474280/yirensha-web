/**
 * 对局页面：纯视图组合，输入 DuelVM，输出页面壳与各区域 HTML。
 *
 * 区域切分的目的：状态刷新时只替换变化的那一块，手牌图片不再每次重建。
 * 事件绑定在 app.ts（数据属性契约见文件末尾注释）。
 */

import { esc, ICON, prettyTiersHtml } from './format';
import type { CardVM, DuelVM, FieldCellVM, SeatVM } from './model';

export interface DuelLayout {
  shell: string;
  regions: Record<string, string>;
}

const TIER_ROWS: { key: 'spell' | 'equip' | 'status'; label: string }[] = [
  { key: 'spell', label: '法' },
  { key: 'equip', label: '装' },
  { key: 'status', label: '态' },
];

function tiersHtml(t: { spell: number; equip: number; status: number }): string {
  return `<span class="tiers" title="等阶：法术 ${t.spell} · 装备 ${t.equip} · 状态 ${t.status}">${TIER_ROWS.map(
    (r) => `<i class="tchip ${r.key}"><em>${r.label}</em><b>${t[r.key]}</b></i>`,
  ).join('')}</span>`;
}

function energyHtml(seat: SeatVM): string {
  const max = Math.max(1, seat.energyMax);
  const lit = Math.min(seat.energy, max);
  const over = Math.min(seat.overEnergy, 4);
  return `<div class="enrow" title="灵能 ${seat.energy}/${seat.energyMax}">
    <span class="elabel">灵能</span>
    <span class="eslots">${Array.from({ length: max }, (_, i) => `<i class="eslot${i < lit ? ' on' : ''}"></i>`).join('')}${Array.from(
      { length: over },
      () => '<i class="eslot over on"></i>',
    ).join('')}</span>
    <b class="enum">${seat.energy}</b>
  </div>`;
}

function avatarHtml(seat: SeatVM): string {
  if (seat.avatar) return `<span class="pavatar"><img src="${esc(seat.avatar)}" alt="${esc(seat.hero)}" draggable="false" /></span>`;
  return `<span class="pavatar ph"><i>${esc(seat.avatarText)}</i></span>`;
}

function skillsHtml(seat: SeatVM): string {
  if (seat.skills.length === 0) return '<span class="bempty">未结缘</span>';
  return seat.skills
    .map(
      (s) =>
        `<button type="button" class="heroskill${s.ready ? ' ready' : ''}" data-heroskill="${esc(s.name)}" title="${esc(
          s.tip,
        )}" ${s.ready ? '' : 'disabled'}>${esc(s.name)}</button>`,
    )
    .join('');
}

function energyPips(seat: SeatVM): string {
  const max = Math.max(1, seat.energyMax);
  const lit = Math.min(seat.energy, max);
  const over = Math.min(seat.overEnergy, 4);
  return `<span class="pips">${Array.from({ length: max }, (_, i) => `<i class="${i < lit ? 'on' : ''}"></i>`).join('')}${'<i class="over on"></i>'.repeat(over)}</span>`;
}

/** 角色卡：立绘铺满左栏，档案信息叠在立绘下缘；手机压缩成窄条。 */
function heroPanel(seat: SeatVM): string {
  const badges = seat.status
    .slice(0, 3)
    .map((s) => `<span class="hp-badge${s.bad ? ' bad' : ''}" title="${esc(s.tip)}">${esc(s.label)}</span>`)
    .join('');
  const art = seat.portrait
    ? `<span class="hp-art" style="background-image:url('${esc(seat.portrait)}')" aria-hidden="true"></span>`
    : '';
  return `<section class="hero-panel ${seat.isMe ? 'me' : 'opp'}${seat.active ? ' active' : ''}" data-seat="${seat.p}" aria-label="${esc(seat.side)}角色">
    ${art}
    <span class="hp-flag" aria-hidden="true">${seat.isMe ? '我' : '敌'}</span>
    <div class="hp-body">
      <div class="hp-head">
        ${avatarHtml(seat)}
        <div class="hp-id">
          <b class="hp-side">${esc(seat.side)}${seat.active ? '<span class="tag">行动</span>' : ''}</b>
          <span class="hp-hero" title="${esc(seat.hero)} · ${esc(seat.heroTitle)}">${esc(seat.hero)}</span>
        </div>
        <span class="hp-hp" title="生命 ${seat.hp}/${seat.maxHp}"><b>${seat.hp}</b><i>/${seat.maxHp}</i></span>
      </div>
      <div class="hp-bar${seat.low ? ' low' : ''}">
        <i style="width:${seat.hpPct}%"></i>
        ${seat.armor > 0 ? `<s>甲 ${seat.armor}</s>` : ''}
      </div>
      <div class="hp-meta">
        <span class="hp-energy" title="灵能 ${seat.energy}/${seat.energyMax}">${energyPips(seat)}<b>${seat.energy}</b><i>/${seat.energyMax}</i></span>
        <span class="hp-atk" title="${esc(seat.atkTip)}">${ICON.attack}<b>${seat.atk}</b></span>
        ${tiersHtml(seat.tiers)}
      </div>
      <div class="hp-sub"><span>手牌 <b>${seat.handCount}</b></span><span>牌堆 <b>${seat.deckCount}</b></span></div>
      <div class="hp-skills" aria-label="英雄技能">${skillsHtml(seat)}</div>
      ${badges ? `<div class="hp-badges">${badges}</div>` : ''}
    </div>
  </section>`;
}

function zoneGroup(kind: 'equip' | 'status', cells: FieldCellVM[], slots: number, seat: SeatVM): string {
  const n = Math.max(slots, cells.length);
  const label = kind === 'equip' ? '装备区' : '状态区';
  const count = `${cells.length}`;
  return `<div class="zgroup ${kind}">
    <div class="zcap"><span>${label}</span><i>${count}</i></div>
    <div class="zgrid${cells.length ? '' : ' vacant'}" style="--slots:${n}" aria-label="${esc(seat.side)}${label}">${cells
      .map(fieldCell)
      .join('')}</div>
  </div>`;
}

function zonesHtml(seat: SeatVM, equip: FieldCellVM[], status: FieldCellVM[]): string {
  return `<div class="zones">${zoneGroup('equip', equip, seat.equipSlots, seat)}${zoneGroup('status', status, seat.statusSlots, seat)}</div>`;
}

/** 资源区：牌堆 / 牌河 / 墓地 / 除外 / 手牌。牌河与墓地、除外是入口按钮。 */
function pilesHtml(seat: SeatVM, vm: DuelVM): string {
  const own = seat.isMe;
  const grave = own ? vm.status.grave : vm.status.oppGrave;
  const banish = own ? vm.status.banished : vm.status.oppBanished;
  const graveHot = own && vm.status.graveHot;
  return `<div class="piles" aria-label="${esc(seat.side)}资源">
    <div class="pile deck" title="牌堆剩余 ${seat.deckCount} 张"><span class="pstack" aria-hidden="true"><i></i><i></i><i></i></span><b>${seat.deckCount}</b><em>牌堆</em></div>
    <button type="button" class="pile link${seat.riverHot ? ' hot' : ''}" data-z="river" data-zp="${seat.p}" title="${own ? '我方牌河：点击查看' : '对方牌河：仅公开数量'}"><b>${seat.riverCount}</b><em>牌河</em>${seat.riverBadge ? `<s>${esc(seat.riverBadge)}</s>` : ''}</button>
    <button type="button" class="pile link${graveHot ? ' hot' : ''}" data-z="grave" data-zp="${seat.p}" title="${own ? '我方墓地：余烬可从这里发动' : '对方墓地（公开）'}"><b>${grave}</b><em>墓地</em>${graveHot ? '<s>可发动</s>' : ''}</button>
    <button type="button" class="pile link" data-z="banished" data-zp="${seat.p}" title="${own ? '我方除外区' : '对方除外区（公开）'}"><b>${banish}</b><em>除外</em></button>
    <div class="pile hand" title="${own ? '手牌' : '对手手牌（保密）'}"><b>${seat.handCount}</b><em>${own ? '手牌' : '手牌·保密'}</em></div>
  </div>`;
}

function laneHtml(seat: SeatVM, cells: { equip: FieldCellVM[]; status: FieldCellVM[] }, vm: DuelVM): string {
  return `<section class="lane ${seat.isMe ? 'me' : 'opp'}${seat.active ? ' active' : ''}" aria-label="${esc(seat.side)}半场">
    ${heroPanel(seat)}
    ${zonesHtml(seat, cells.equip, cells.status)}
    ${pilesHtml(seat, vm)}
  </section>`;
}

function axisHtml(vm: DuelVM): string {
  return `<div class="axis" aria-label="回合与阶段">
    <span class="axis-line" aria-hidden="true"></span>
    <div class="axis-medal"><b>第 ${vm.turn} 回合</b><i>${esc(vm.phase)}</i></div>
    <span class="axis-prio${vm.active === vm.me ? ' mine' : ''}"><i></i>${esc(vm.priority)}</span>
  </div>`;
}

function fieldCell(c: FieldCellVM): string {
  return `<div class="fcell fslot filled type-${c.category} ${c.subClass}${c.juezhiReady ? ' juezhi-ready' : ''}" data-fieldcard="${c.id}" title="${esc(c.tip)}">
    ${c.art}
    <span class="fseal">${esc(c.seal)}</span>
    <span class="fname">${esc(c.name)}</span>
    <span class="fstats">${esc(c.stat)}</span>
    ${c.activeLabel ? `<span class="act ${c.activeReady ? 'on' : 'off'}" ${c.activeReady ? `data-active="${c.id}"` : ''} title="${esc(c.activeTip)}">${esc(c.activeLabel)}</span>` : ''}
  </div>`;
}

function handCard(c: CardVM, idx: number): string {
  const extra = [c.responsive ? 'responsive' : '', c.timing ? 'timing' : '', c.todo ? 'todo' : '', c.legendary ? 'legendary' : '']
    .filter(Boolean)
    .join(' ');
  return `<div class="card imgcard type-${c.category} ${c.subClass}${c.enabled ? '' : ' disabled'}${extra ? ` ${extra}` : ''}" data-play="${c.enabled ? c.id : ''}" data-card="${
    c.id
  }" draggable="${c.draggable ? 'true' : 'false'}" style="--i:${idx}" title="${esc(c.tip)}">
    ${c.art}
    <span class="cost${c.cost === 0 ? ' free' : ''}"><b>${c.cost === 0 ? '免' : c.cost}</b><i>${c.cost === 0 ? '费' : '灵'}</i></span>
    ${c.legendary ? '<span class="legend">传</span>' : ''}
    <span class="cname-strip" title="${esc(c.name)}">${esc(c.name)}</span>
  </div>`;
}

function responseBar(vm: DuelVM): string {
  const r = vm.dock.response!;
  return `<div class="respbar" role="status">
    <div class="ri"><b>${esc(r.title)}</b><span>${esc(r.sub)}</span></div>
    <div class="ropts">${r.options
      .map(
        (o) =>
          `<button class="rchip" data-resp="${o.card}">${o.field ? '<span class="tag">场上</span>' : ''}${esc(
            o.name,
          )}<span>${esc(o.hint)}</span></button>`,
      )
      .join('')}</div>
    <button class="btn ghost" id="pass">${esc(r.pass)}</button>
  </div>`;
}

function resonanceBar(vm: DuelVM): string {
  const r = vm.dock.resonance!;
  return `<div class="respbar resonance ${r.kind}">
    <div class="ri"><b>${esc(r.title)}</b><span>${esc(r.sub)} · ${esc(r.prompt)}</span></div>
    <div class="ractions">
      <button class="btn primary" id="reson-go">发动</button>
      <button class="btn ghost" id="reson-pass">放弃</button>
    </div>
  </div>`;
}

function dockSkillsHtml(seat: SeatVM): string {
  if (seat.skills.length === 0) return '';
  return `<div class="dockskills" aria-label="英雄技能">${seat.skills
    .map(
      (s) =>
        `<button type="button" class="heroskill${s.ready ? ' ready' : ''}" data-heroskill="${esc(s.name)}" title="${esc(
          s.tip,
        )}" ${s.ready ? '' : 'disabled'}>${esc(s.name)}</button>`,
    )
    .join('')}</div>`;
}

function dockHtml(vm: DuelVM): string {
  const d = vm.dock;
  const parts: string[] = [];
  parts.push('<div class="dockmain">');
  if (d.response) parts.push(responseBar(vm));
  if (d.resonance) parts.push(resonanceBar(vm));
  if (d.juezhi) {
    parts.push(`<div class="active-confirm"><span>发动【爵制】？</span><button class="btn primary" id="juezhi-yes">发动</button><button class="btn ghost" id="juezhi-no">取消</button></div>`);
  }
  if (d.thinking) parts.push(`<div class="respbar wait"><div class="ri"><b>${esc(d.thinking.title)}</b><span>${esc(d.thinking.sub)}</span></div><span class="thinkdots"><i></i><i></i><i></i></span></div>`);
  parts.push(`<div class="handwrap">
    <div class="handhead"><span>手牌</span><b>${d.handCount}</b><i>${esc(d.hint)}</i></div>
    <div class="hand" style="--n:${d.hand.length}">${
      d.hand.length ? d.hand.map(handCard).join('') : '<span class="hand-empty">手牌为空</span>'
    }</div>
  </div>`);
  parts.push('</div>');

  parts.push(`<div class="docktools">
    ${dockSkillsHtml(vm.mySeat)}
    <div class="dtzones">
      <button class="dtzone${vm.mySeat.riverHot ? ' hot' : ''}" data-z="river" data-zp="${vm.me}" title="我方牌河：点击查看">
        <span class="dzi">${ICON.river}</span><b>${vm.mySeat.riverCount}</b><i>牌河</i>
      </button>
      <button class="dtzone${vm.status.graveHot ? ' hot' : ''}" data-z="grave" data-zp="${vm.me}" title="我方墓地：余烬可从这里发动">
        <span class="dzi">${ICON.grave}</span><b>${vm.status.grave}</b><i>墓地</i>${vm.status.graveHot ? '<span class="zbadge">可发动</span>' : ''}
      </button>
      <button class="dtzone" data-z="banished" data-zp="${vm.me}" title="我方除外区">
        <span class="dzi">${ICON.banish}</span><b>${vm.status.banished}</b><i>除外</i>
      </button>
      <button class="dtzone dim" data-z="river" data-zp="${vm.opp}" title="对方牌河：仅公开数量">
        <span class="dzi">${ICON.river}</span><b>${vm.oppSeat.riverCount}</b><i>对河</i>
      </button>
      <button class="dtzone dim" data-z="grave" data-zp="${vm.opp}" title="对方墓地（公开）">
        <span class="dzi">${ICON.grave}</span><b>${vm.status.oppGrave}</b><i>对墓</i>
      </button>
      <button class="dtzone dim" data-z="banished" data-zp="${vm.opp}" title="对方除外区（公开）">
        <span class="dzi">${ICON.banish}</span><b>${vm.status.oppBanished}</b><i>对除</i>
      </button>
    </div>
    <div class="dtacts">
      <button class="btn atkbtn" id="atk" title="${esc(d.atkTip)}" ${d.canAttack ? '' : 'disabled'}>
        <span class="ai">${ICON.attack}</span><span class="al">攻击</span><b>${d.atk}</b>
      </button>
      <button class="btn endbtn${d.canEnd && !d.hand.some((c) => c.enabled) ? ' primary' : ''}" id="end" ${d.canEnd ? '' : 'disabled'}><span>结束</span><small>回合</small></button>
    </div>
  </div>`);
  return parts.join('');
}

/** 战报正文（导出给测试做「界面不出现 P0/P1/HP」的断言）。 */
export function logRowsHtml(rows: DuelVM['log']): string {
  return rows
    .map((row) => {
      if (row.cls.startsWith('head')) {
        const inner = esc(row.text.replace(/^[─=\s]+|[─=\s]+$/g, ''));
        return `<div class="l head"><span class="turnbadge">${inner}</span></div>`;
      }
      let h = esc(row.text);
      h = prettyTiersHtml(h);
      h = h.replace(/【([^】]+)】/g, '<span class="lcard">【$1】</span>');
      h = h.replace(/(打出|发动|伤害|恢复|抽牌|弃置|除外|升阶)/g, '<b class="kwb">$1</b>');
      return `<div class="l ${row.cls}">${h}</div>`;
    })
    .join('');
}

function logHtml(vm: DuelVM): string {
  const rows = logRowsHtml(vm.log);
  const body = rows || `<div class="logempty">
      <span class="leseal">续</span>
      <b>待续</b>
      <i>落子之后，战报在此展开</i>
    </div>`;
  return `<div class="loghead"><span>战报</span><i>${vm.gameOver != null ? '终局' : `第 ${vm.turn} 回合`}</i></div>
    <div class="loginner">${body}${rows ? '<div class="logend">— 待续 —</div>' : ''}</div>`;
}

function sidebarHtml(vm: DuelVM): string {
  const chain = vm.chain.length
    ? `<div class="chainbox"><h4>连锁<i>优先 ${esc(vm.priority)}</i></h4><div class="chainlist">${vm.chain
        .map(
          (l) =>
            `<div class="link${l.negated ? ' neg' : ''}"><b>${esc(l.name)}</b><span><em>速 ${l.speed}</em>${esc(l.caster)}${l.negated ? ' · 已无效' : ''}</span></div>`,
        )
        .join('')}</div></div>`
    : '';
  return `${chain}<div class="logwrap" id="log">${logHtml(vm)}</div>`;
}

/**
 * 数据属性契约（app.ts 绑定事件用）：
 * `.hand .card[data-card]`、`[data-play]`、`[data-fieldcard]`、`[data-active]`、
 * `[data-resp]`、`[data-heroskill]`、`[data-z][data-zp]`、
 * `#atk/#end/#pass/#reson-go/#reson-pass/#timing/#rules/#logtab/#log/#gohome`。
 */
export function composeDuel(vm: DuelVM): DuelLayout {
  const shell = `<div class="duel" data-ui="v3">
    <header class="k-top" data-region="top"></header>
    <div class="k-body">
      <main class="stage" data-region="stage" aria-label="战场"></main>
      <aside class="lograil${vm.logOpen ? ' open' : ''}" data-region="sidebar" aria-label="战报"></aside>
    </div>
    <footer class="dock" data-region="dock"></footer>
    <div class="k-gameover" data-region="gameover"></div>
  </div>`;

  const top = `<div class="k-brand"><span class="k-seal">异</span><span class="k-wordmark">异人杀</span></div>
    <div class="k-turn">
      <span class="k-turn-no">第 <b>${vm.turn}</b> 回合</span>
      <span class="k-turn-phase">${esc(vm.phase)}</span>
      <span class="k-turn-prio${vm.active === vm.me ? ' mine' : ''}"><i></i>${esc(vm.priority)}</span>
    </div>
    <div class="k-tools">
      <div class="k-deckmini" aria-label="手牌与牌堆">
        <span title="手牌">手<b>${vm.mySeat.handCount}</b></span>
        <span title="我方牌堆">堆<b>${vm.mySeat.deckCount}</b></span>
        <span title="对方牌堆">敌堆<b>${vm.oppSeat.deckCount}</b></span>
      </div>
      <button type="button" class="k-iconbtn" id="rules" title="随时查阅规则与词条">${ICON.rules}</button>
      <button type="button" class="k-iconbtn" id="timing" title="时点模式：自动 / 手动 / 关闭">${ICON.timing}<span>${vm.timingMode === 'auto' ? '自动' : vm.timingMode === 'manual' ? '手动' : '关闭'}</span></button>
      <button type="button" class="k-iconbtn${vm.logOpen ? ' on' : ''}" id="logtab" title="战报">${ICON.log}<span>战报</span></button>
      ${vm.logOpen ? `<button type="button" class="k-iconbtn logclose" id="logclose" title="关闭战报" aria-label="关闭战报">${ICON.close}</button>` : ''}
    </div>`;

  const stage = `<div class="board">
    ${laneHtml(vm.oppSeat, vm.field[0], vm)}
    ${axisHtml(vm)}
    ${laneHtml(vm.mySeat, vm.field[1], vm)}
  </div>`;

  const gameover =
    vm.gameOver != null
      ? `<div class="over"><div class="overbox">
          <span class="ov-kicker">对局结束</span>
          <b class="ovtitle">${vm.gameOver === vm.me ? '胜 利' : '败 北'}</b>
          <p>${vm.gameOver === vm.me ? '我方' : '对手'}赢下本局</p>
          ${
            vm.summary
              ? `<dl class="ovstats">
                  <div><dt>回合</dt><dd>${vm.summary.turns}</dd></div>
                  <div><dt>造成伤害</dt><dd>${vm.summary.damage}</dd></div>
                  <div><dt>剩余生命</dt><dd>${vm.summary.hp}<i>/${vm.summary.maxHp}</i></dd></div>
                  <div><dt>使用卡牌</dt><dd>${vm.summary.used}</dd></div>
                </dl>`
              : ''
          }
          <div class="ovactions">
            <button class="btn primary" id="ovagain">${vm.solo ? '再来一局' : '返回房间'}</button>
            <button class="btn ghost" id="gohome">返回大厅</button>
          </div>
        </div></div>`
      : '';

  return {
    shell,
    regions: { top, stage, sidebar: sidebarHtml(vm), dock: dockHtml(vm), gameover },
  };
}
