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

function seatPanel(seat: SeatVM): string {
  return `<section class="seat ${seat.isMe ? 'me' : 'opp'}${seat.active ? ' active' : ''}" data-seat="${seat.p}">
    <div class="seat-head">
      ${avatarHtml(seat)}
      <div class="seat-id">
        <div class="pname">${esc(seat.side)}${seat.active ? '<span class="tag">行动</span>' : ''}</div>
        <div class="ptitle" title="${esc(seat.heroTitle)}">${esc(seat.hero)} · ${esc(seat.heroTitle)}</div>
      </div>
      <span class="seat-hand" title="手牌 ${seat.handCount} 张">${seat.handCount}</span>
      <span class="seat-deck" title="牌堆剩余 ${seat.deckCount} 张">堆${seat.deckCount}</span>
    </div>
    <div class="hpbar${seat.low ? ' low' : ''}" title="生命 ${seat.hp}/${seat.maxHp}${seat.armor ? ` · 护甲 ${seat.armor}` : ''}">
      <i class="hpfill" style="width:${seat.hpPct}%"></i>
      <span class="hptxt"><b>${seat.hp}</b><em>/${seat.maxHp}</em>${seat.armor > 0 ? `<s>甲 ${seat.armor}</s>` : ''}</span>
    </div>
    ${energyHtml(seat)}
    <div class="seat-stats">
      <span class="stat atk" title="${esc(seat.atkTip)}"><b>${seat.atk}</b><i>攻击</i></span>
      ${tiersHtml(seat.tiers)}
      <span class="stat deck" title="牌堆剩余 ${seat.deckCount} 张"><b>${seat.deckCount}</b><i>牌堆</i></span>
    </div>
    <div class="seat-skills" aria-label="英雄技能">${skillsHtml(seat)}</div>
    ${
      seat.status.length
        ? `<div class="buffs">${seat.status
            .map((b) => `<span class="buff${b.bad ? ' bad' : ''}" title="${esc(b.tip)}">${esc(b.label)}</span>`)
            .join('')}</div>`
        : ''
    }
  </section>`;
}

function riverBtn(seat: SeatVM): string {
  return `<button type="button" class="river-btn${seat.riverHot ? ' hot' : ''}" data-z="river" data-zp="${seat.p}" title="${
    seat.isMe ? '牌河：点击查看，可发动的共鸣会高亮' : '对方牌河：内容保密，仅公开数量'
  }">
    <span class="river-icon">${ICON.river}</span>
    <span class="river-copy"><small>${seat.isMe ? '我方' : '对方'}</small><b>牌河</b></span>
    <span class="zn">${seat.riverCount}</span>
    ${seat.riverBadge ? `<span class="zbadge">${esc(seat.riverBadge)}</span>` : ''}
  </button>`;
}

function fieldCell(c: FieldCellVM): string {
  return `<div class="fcell type-${c.category} ${c.subClass}${c.juezhiReady ? ' juezhi-ready' : ''}" data-fieldcard="${c.id}" title="${esc(
    c.tip,
  )}">
    ${c.art}
    <span class="fseal">${esc(c.seal)}</span>
    <span class="fstats">${esc(c.stat)}</span>
    ${c.activeLabel ? `<span class="act ${c.activeReady ? 'on' : 'off'}" ${c.activeReady ? `data-active="${c.id}"` : ''} title="${esc(c.activeTip)}">${esc(c.activeLabel)}</span>` : ''}
  </div>`;
}

function fieldRow(seat: SeatVM, equip: FieldCellVM[], status: FieldCellVM[]): string {
  const pad = (cells: FieldCellVM[], n: number): string =>
    cells.map(fieldCell).join('') +
    Array.from({ length: Math.max(0, n - cells.length) }, () => '<div class="fcell emptycell"><i></i></div>').join('');
  return `<div class="fgrid">
    <div class="fzonegrid fzone-equip" aria-label="${esc(seat.side)}装备区">${pad(equip, 5)}</div>
    <div class="fdivider" aria-hidden="true"><span>装</span><i></i><span>态</span></div>
    <div class="fzonegrid fzone-status" aria-label="${esc(seat.side)}状态区">${pad(status, 5)}</div>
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
    <div class="dtzones">
      <button class="dtzone${vm.status.graveHot ? ' hot' : ''}" data-z="grave" data-zp="${vm.me}" title="我方墓地：余烬可从这里发动">
        <span class="dzi">${ICON.grave}</span><b>${vm.status.grave}</b><i>墓地</i>${vm.status.graveHot ? '<span class="zbadge">可发动</span>' : ''}
      </button>
      <button class="dtzone" data-z="banished" data-zp="${vm.me}" title="我方除外区">
        <span class="dzi">${ICON.banish}</span><b>${vm.status.banished}</b><i>除外</i>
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
      <button class="btn primary endbtn" id="end" ${d.canEnd ? '' : 'disabled'}><span>结束</span><small>回合</small></button>
    </div>
  </div>`);
  return parts.join('');
}

function logHtml(vm: DuelVM): string {
  const rows = vm.log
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
  return `<div class="loghead"><span>战报</span><i>${vm.gameOver != null ? '终局' : `第 ${vm.turn} 回合`}</i></div>
    <div class="loginner">${rows || '<div class="l notice">对局开始</div>'}<div class="logend">— 待续 —</div></div>`;
}

function sidebarHtml(vm: DuelVM): string {
  const deck = vm.deck
    .map(
      (d) =>
        `<div class="deckpile${d.mine ? ' mine' : ''}" title="${d.label}牌堆剩余 ${d.count} 张"><span class="dp-label">${d.label}</span><span class="dp-art" aria-hidden="true"><i></i><i></i><i></i></span><b>${d.count}</b><small>牌堆</small></div>`,
    )
    .join('');
  const chain = vm.chain.length
    ? `<div class="chainbox"><h4>连锁<i>优先 ${esc(vm.priority)}</i></h4><div class="chainlist">${vm.chain
        .map(
          (l) =>
            `<div class="link${l.negated ? ' neg' : ''}"><b>${esc(l.name)}</b><span><em>速 ${l.speed}</em>${esc(l.caster)}${l.negated ? ' · 已无效' : ''}</span></div>`,
        )
        .join('')}</div></div>`
    : '';
  return `<div class="k-decks">${deck}</div>${chain}
    <div class="logwrap" id="log">${logHtml(vm)}</div>
    ${vm.logOpen ? '<button type="button" class="fs-close logclose" id="logclose" aria-label="关闭战报">✕</button>' : ''}`;
}

/**
 * 数据属性契约（app.ts 绑定事件用）：
 * `.hand .card[data-card]`、`[data-play]`、`[data-fieldcard]`、`[data-active]`、
 * `[data-resp]`、`[data-heroskill]`、`[data-z][data-zp]`、
 * `#atk/#end/#pass/#reson-go/#reson-pass/#timing/#rules/#logtab/#log/#gohome`。
 */
export function composeDuel(vm: DuelVM): DuelLayout {
  const shell = `<div class="duel" data-ui="v2">
    <header class="k-top" data-region="top"></header>
    <div class="k-body">
      <aside class="rail-left" data-region="seats" aria-label="双方档案"></aside>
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
      <div class="k-river-mini">
        <button type="button" class="river-mini" data-z="river" data-zp="${vm.opp}" title="对方牌河">对河<b>${vm.oppSeat.riverCount}</b></button>
        <button type="button" class="river-mini" data-z="river" data-zp="${vm.me}" title="我方牌河">我河<b>${vm.mySeat.riverCount}</b></button>
      </div>
      <button type="button" class="k-iconbtn" id="rules" title="随时查阅规则与词条">${ICON.rules}</button>
      <button type="button" class="k-iconbtn" id="timing" title="时点模式：自动 / 手动 / 关闭">${ICON.timing}<span>${vm.timingMode === 'auto' ? '自动' : vm.timingMode === 'manual' ? '手动' : '关闭'}</span></button>
      <button type="button" class="k-iconbtn${vm.logOpen ? ' on' : ''}" id="logtab" title="战报">${ICON.log}<span>战报</span></button>
    </div>`;

  const seats = `${seatPanel(vm.oppSeat)}<div class="river-rail">${riverBtn(vm.oppSeat)}${riverBtn(vm.mySeat)}</div>${seatPanel(vm.mySeat)}`;

  const stage = `<div class="opp-hand" aria-label="对手手牌 ${vm.oppSeat.handCount} 张，内容保密">
      <span class="opp-hand-fan">${Array.from({ length: vm.oppHandBacks }, () => '<i></i>').join('')}</span>
      <span class="opp-hand-count">手牌 <b>${vm.oppSeat.handCount}</b> · 保密</span>
    </div>
    <section class="field opponent" aria-label="对方场地">${fieldRow(vm.oppSeat, vm.field[0].equip, vm.field[0].status)}</section>
    <div class="vssplit" aria-hidden="true"><i></i><span>对 峙</span><i></i></div>
    <section class="field own" aria-label="我方场地">${fieldRow(vm.mySeat, vm.field[1].equip, vm.field[1].status)}</section>`;

  const gameover =
    vm.gameOver != null
      ? `<div class="over"><div class="overbox">
          <span class="ov-kicker">对局结束</span>
          <b class="ovtitle">${vm.gameOver === vm.me ? '胜 利' : '败 北'}</b>
          <p>${vm.gameOver === vm.me ? '我方' : '对手'}赢下本局</p>
          <button class="btn primary" id="gohome">返回大厅</button>
        </div></div>`
      : '';

  return {
    shell,
    regions: { top, seats, stage, sidebar: sidebarHtml(vm), dock: dockHtml(vm), gameover },
  };
}
