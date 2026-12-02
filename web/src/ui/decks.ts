/**
 * 「我的卡组」：自定义构筑、导入导出（卡组码）、管理、设为对战卡组。
 *
 * 数据都存 localStorage（本机浏览器）；卡组码走 core/deck 的同一套
 * 编解码与校验 —— 界面拦一道（checkAdd），服务器还会整组再校一道。
 *
 * 规则（用户 2026-10-21）：
 *  - 牌堆恰 30 张（无序）、牌河恰 5 张（**有序**，↑↓ 可调）
 *  - 同名 ≤2（牌堆+牌河合计）；传说卡（卡名带·）≤1
 */

import { CARDS } from '../../data/cards';
import {
  DeckSpec,
  KEYWORDS,
  DECK_SIZE,
  RIVER_SIZE,
  NAME_LIMIT,
  LEGEND_LIMIT,
  checkAdd,
  deckComplete,
  defOfId,
  encodeDeckCode,
  isLegendary,
  tryImportCode,
  validateDeck,
} from '../core/deck';
import { HEROES, heroDef, heroList, isHero } from '../core/heroes';
import { HERO_ART } from './heroArt.gen';

export interface SavedDeck {
  id: string;
  name: string;
  deck: number[];
  river: number[];
  /**
   * 绑定的英雄（见 core/heroes.ts）。
   *
   * 可选类型只为兼容加英雄系统之前存下的卡组（localStorage 里没有这个字段）；
   * 界面一打开就会弹英雄选择，不选就不能当对战卡组。
   */
  hero?: string;
  ts: number;
}

interface DeckFile {
  battle: string | null;
  decks: SavedDeck[];
}

const LS_KEY = 'kapaiDecks.v1';

/** 卡池滚动位置：关掉面板再打开时接着看（只活在本次页面，不落盘） */
let lastPoolScroll = 0;

function loadFile(): DeckFile {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const f = JSON.parse(raw) as DeckFile;
      if (Array.isArray(f.decks)) {
        return {
          battle: typeof f.battle === 'string' ? f.battle : null,
          decks: f.decks.filter((d) => d && Array.isArray(d.deck) && Array.isArray(d.river)),
        };
      }
    }
  } catch {
    /* 隐私模式 / 数据损坏 → 从空开始 */
  }
  return { battle: null, decks: [] };
}

function saveFile(f: DeckFile): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(f));
  } catch {
    /* 隐私模式忽略 */
  }
}

function deckSpec(d: SavedDeck): DeckSpec {
  return { deck: [...d.deck], river: [...d.river], hero: d.hero };
}

function newId(): string {
  return `dk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 对战卡组码（联机 hello 带给服务器）；没有对战卡组/不合法 → '' */
export function battleDeckCode(): string {
  const f = loadFile();
  const d = f.decks.find((x) => x.id === f.battle);
  if (!d) return '';
  const v = deckComplete(deckSpec(d));
  return v.ok ? encodeDeckCode(deckSpec(d)) : '';
}

/** 对战卡组（本机热座开局用）；没有/不合法 → null（回默认牌池） */
export function battleDeckSpec(): DeckSpec | null {
  const f = loadFile();
  const d = f.decks.find((x) => x.id === f.battle);
  if (!d) return null;
  const spec = deckSpec(d);
  return deckComplete(spec).ok ? spec : null;
}

// ================================================================ 管理界面

interface Filters {
  q: string;
  cat: string; // '' | 法术 | 装备 | 状态
  sub: string; // '' | 吟唱 | …
  tier: string; // '' | 1 | 2 | 3
  kws: Set<string>;
  /** 只看已收藏的卡 */
  favOnly: boolean;
}

class DeckManager {
  private file: DeckFile;
  private curId = '';
  private draftName = '';
  private draftDeck: number[] = [];
  private draftRiver: number[] = [];
  /** 草稿绑定的英雄（'' = 还没选） */
  private draftHero = '';
  /**
   * 英雄选择界面开着吗。
   *
   * 用户 2026-10-21：「英雄选择放在我的卡组里，一点进去就弹出英雄选择界面」。
   * 没绑英雄时进面板必弹；绑了之后想换英雄点顶部「英雄」按钮再弹。
   */
  private heroOpen = false;
  private filters: Filters = { q: '', cat: '', sub: '', tier: '', kws: new Set(), favOnly: false };
  /**
   * 筛选区默认收起吗（用户 2026-10-23：手机一屏放不下，筛选先收起，
   * 要筛点「筛选」再展开）。桌面端保持展开 —— 那里横得开。
   */
  private filtersOpen = !window.matchMedia('(max-width: 760px)').matches;
  /** 卡组码（导入/导出）区：同理手机默认收起，它平时只用一次 */
  private ioOpen = !window.matchMedia('(max-width: 760px)').matches;
  /** 收藏卡（defId），持久化在 localStorage */
  private favs: Set<number> = loadFavs();
  private root: HTMLDivElement;
  private status = '';
  /** 最近生成的卡组码（重绘后回填 textarea，否则一渲染就被抹掉） */
  private lastCode = '';
  /** 桌面构筑器左栏当前预览的卡牌 */
  private previewCardId: number | null = null;
  /** 卡组目录 → 编辑器；手机端另有整屏选卡视图 */
  private mobileView: 'list' | 'edit' | 'add' = 'list';
  private narrow = false;
  private readonly mq = window.matchMedia('(max-width: 760px)');
  /** 主卡组分区在手机上是否折叠 */
  private mainCollapsed = false;
  /** 手机端编辑器滚动位置：重绘后放回去 */
  private mobileScroll = 0;

  /** 断点变化：桌面 → 手机时保留当前视图，手机 → 桌面直接回双栏 */
  private readonly onMqChange = (): void => {
    this.narrow = this.mq.matches;
    if (!this.narrow && this.mobileView === 'add') this.mobileView = 'edit';
    this.render();
  };

  constructor() {
    this.file = loadFile();
    if (this.file.decks.length === 0) {
      this.file.decks.push({
        id: newId(),
        name: '新卡组',
        deck: [],
        river: [],
        ts: Date.now(),
      });
    }
    const first =
      this.file.decks.find((d) => d.id === this.file.battle) ?? this.file.decks[0];
    this.pick(first.id);
    this.narrow = this.mq.matches;
    this.mobileView = 'list';
    this.root = document.createElement('div');
    this.root.className = 'deckwrap';
    document.body.appendChild(this.root);
    this.mq.addEventListener('change', this.onMqChange);
    this.render();
    // 接着上次浏览的位置（关掉面板再打开不用从头翻）
    const list = this.root.querySelector<HTMLElement>('.dklist');
    if (list && lastPoolScroll > 0) list.scrollTop = lastPoolScroll;
  }

  // ---------------------------------------------------------- 草稿存取

  private pick(id: string): void {
    this.flush();
    const d = this.file.decks.find((x) => x.id === id);
    if (!d) return;
    this.curId = id;
    this.draftName = d.name;
    this.draftDeck = [...d.deck];
    this.draftRiver = [...d.river];
    this.draftHero = d.hero ?? '';
    this.status = '';
  }

  /** 草稿写回 file 并落盘（自动保存） */
  private flush(): void {
    const d = this.file.decks.find((x) => x.id === this.curId);
    if (!d) return;
    d.name = this.draftName.trim() || '未命名卡组';
    d.deck = [...this.draftDeck];
    d.river = [...this.draftRiver];
    d.hero = this.draftHero || undefined;
    d.ts = Date.now();
    saveFile(this.file);
  }

  private get draft(): DeckSpec {
    return { deck: this.draftDeck, river: this.draftRiver, hero: this.draftHero || undefined };
  }

  /**
   * 加入一张牌。
   *
   * 关键：这里**不能** render() 整个面板 —— 那会把左侧卡池的滚动位置清零，
   * 一边翻卡池一边加牌的人每次都被弹回顶部。改成 refresh() 局部刷新：
   * 左侧列表原封不动（只改按钮灰不灰），右侧只重绘牌河/牌堆两段。
   */
  private add(zone: 'deck' | 'river', id: number): void {
    const chk = checkAdd(this.draft, id, zone);
    if (!chk.ok) {
      this.setStatus(`⚠ ${chk.why}`);
      return;
    }
    (zone === 'deck' ? this.draftDeck : this.draftRiver).push(id);
    this.flush();
    const n = zone === 'deck' ? this.draftDeck.length : this.draftRiver.length;
    const max = zone === 'deck' ? DECK_SIZE : RIVER_SIZE;
    this.setStatus(`＋ ${defOfId(id)?.name ?? ''} → ${zone === 'deck' ? '牌堆' : '牌河'}（${n}/${max}）`);
    this.refreshOrRender(id);
  }

  /** 手机端编辑视图没有常驻的牌河/牌堆两块，改动后整屏重绘（滚动位置由 render 保住） */
  private refreshOrRender(flashId?: number): void {
    if (this.narrow && this.mobileView === 'edit') this.render();
    else this.refresh(flashId);
  }

  private removeOne(zone: 'deck' | 'river', id: number): void {
    const arr = zone === 'deck' ? this.draftDeck : this.draftRiver;
    const i = arr.indexOf(id);
    if (i < 0) return;
    arr.splice(i, 1);
    this.flush();
    this.setStatus(`－ ${defOfId(id)?.name ?? ''} ← ${zone === 'deck' ? '牌堆' : '牌河'}`);
    this.refreshOrRender();
  }

  private moveRiver(i: number, dir: -1 | 1): void {
    const j = i + dir;
    if (j < 0 || j >= this.draftRiver.length) return;
    [this.draftRiver[i], this.draftRiver[j]] = [this.draftRiver[j], this.draftRiver[i]];
    this.flush();
    this.refreshOrRender();
  }

  /** 手机端：主卡组 ↔ 牌河移动一张 */
  private moveZone(from: 'deck' | 'river', id: number): void {
    const src = from === 'deck' ? this.draftDeck : this.draftRiver;
    const dst = from === 'deck' ? this.draftRiver : this.draftDeck;
    const i = src.indexOf(id);
    if (i < 0) return;
    const max = from === 'deck' ? RIVER_SIZE : DECK_SIZE;
    if (dst.length >= max) {
      this.setStatus(`⚠ ${from === 'deck' ? '牌河' : '主卡组'}已满 ${max} 张`);
      return;
    }
    src.splice(i, 1);
    dst.push(id);
    this.flush();
    this.setStatus(`${defOfId(id)?.name ?? ''} → ${from === 'deck' ? '牌河' : '主卡组'}`);
    this.refreshOrRender();
  }

  // ---------------------------------------------------------- 局部刷新
  //
  // 面板分四块：状态条 / 卡池 / 牌河 / 牌堆。加牌减牌只影响后三块里的
  // 「牌河/牌堆」和卡池按钮的可用性，所以只重绘这些，其它 DOM 一律不碰，
  // 滚动位置、输入框焦点、选中文本全都留着。

  /** 状态条（英雄 + 计数 + 完整性 + 提示） */
  private statHtml(): string {
    const done = deckComplete(this.draft);
    const hero = isHero(this.draftHero) ? this.draftHero : '';
    const hd = heroDef(hero);
    return `
          <button class="dkherochip ${hero ? 'on' : 'off'}" id="dkherobtn" title="点击更换英雄">${
            hero ? `英雄 · ${esc(hero)}<i>${hd.atk} 攻 / ${hd.hp} 血</i>` : '⚠ 未绑定英雄 · 点此选择'
          }</button>
          <span>牌堆 <b class="${this.draftDeck.length === DECK_SIZE ? 'good' : 'bad'}">${this.draftDeck.length}/${DECK_SIZE}</b></span>
          <span>牌河 <b class="${this.draftRiver.length === RIVER_SIZE ? 'good' : 'bad'}">${this.draftRiver.length}/${RIVER_SIZE}</b></span>
          ${
            done.ok
              ? '<span class="dkvalid good">✓ 可作对战卡组</span>'
              : '<button class="dkvalid bad" id="dkvalid" title="点击查看原因">✗ 未完成</button>'
          }
          <span class="dkstatus">${esc(this.status)}</span>`;
  }

  /** 状态条里的英雄/完整性按钮（每次局部刷新都会重绘，所以每次都要重绑） */
  private bindStatBtns(): void {
    // 手机端「添加卡牌」整屏卡池没有状态条，局部刷新时这里会取空，跳过
    const hero = this.root.querySelector<HTMLElement>('#dkherobtn');
    if (hero) hero.onclick = () => this.openHeroPicker();
    const valid = this.root.querySelector<HTMLElement>('#dkvalid');
    if (valid)
      valid.onclick = () => {
        // 不常驻一长串红字：想看原因点一下，弹个小窗说完就消失
        const done = deckComplete(this.draft);
        if (!done.ok) this.toast(`⚠ ${done.why}`, 3600);
      };
  }

  private openHeroPicker(): void {
    this.heroOpen = true;
    this.render();
  }

  /**
   * 提示文字：桌面进状态条；所有端都同时弹一个几秒的小 toast。
   *
   * 用户 2026-10-23：「字太多，很多警告可以以小弹窗提醒的形式而不是常在」——
   * 所以红字警告不再常驻状态条，说完就消失（手机端状态条干脆隐藏，只看 toast）。
   */
  private setStatus(msg: string): void {
    this.status = msg;
    const el = this.root.querySelector<HTMLElement>('.dkstatus');
    if (el) el.textContent = msg;
    this.toast(msg);
  }

  private toastTimer = 0;

  /**
   * 小弹窗提醒。挂 document.body：render() 会重绘整个面板，
   * 挂面板里会被一起抹掉。多条连续触发时后者顶掉前者。
   */
  private toast(msg: string, ms = 2400): void {
    document.querySelectorAll('.dktoast').forEach((t) => t.remove());
    const el = document.createElement('div');
    el.className = 'dktoast';
    el.textContent = msg;
    document.body.appendChild(el);
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => el.remove(), ms);
  }

  /** 局部刷新：右侧牌河/牌堆重绘，左侧卡池只更新按钮可用性（列表本身不动） */
  private refresh(flashId?: number): void {
    const stat = this.root.querySelector<HTMLElement>('.dkstat');
    if (stat) stat.innerHTML = this.statHtml();
    this.bindStatBtns();
    const river = this.root.querySelector<HTMLElement>('.dkriver');
    if (river) river.innerHTML = this.riverHtml();
    const deckList = this.root.querySelector<HTMLElement>('.dkdecklist');
    if (deckList) deckList.innerHTML = this.deckHtml();
    this.bindEditRows();
    this.refreshPoolButtons();
    this.refreshBattleBtn();
    const preview = this.root.querySelector<HTMLElement>('.dkpreview');
    if (preview) {
      preview.innerHTML = this.previewHtml();
      this.bindPreview();
    }
    // 手机端「添加卡牌」页头部的实时计数
    const addCount = this.root.querySelector<HTMLElement>('#dkmaddcount');
    if (addCount)
      addCount.textContent = `主卡组 ${this.draftDeck.length}/${DECK_SIZE} · 牌河 ${this.draftRiver.length}/${RIVER_SIZE}`;
    if (flashId != null) {
      // 刚加入的那一行在右侧闪一下，告诉玩家「收到了」，但不滚动、不抢视线
      const row = this.root
        .querySelector<HTMLElement>(`.dkriver [data-rm][data-id="${flashId}"], .dkdecklist [data-rm][data-id="${flashId}"]`)
        ?.closest('.dkrow');
      if (row) {
        row.classList.add('flash');
        setTimeout(() => row.classList.remove('flash'), 800);
      }
    }
  }

  /** 卡池每张卡的「入牌堆/入牌河」按钮：同名上限、牌堆满没满都会变 */
  private refreshPoolButtons(): void {
    this.root.querySelectorAll<HTMLButtonElement>('.dklist [data-add]').forEach((btn) => {
      const zone = btn.dataset.add as 'deck' | 'river';
      const chk = checkAdd(this.draft, Number(btn.dataset.id), zone);
      btn.disabled = !chk.ok;
      if (chk.ok) btn.removeAttribute('title');
      else btn.title = chk.why;
    });
  }

  /** 「设为对战卡组」按钮的可用性 + 高亮 */
  private refreshBattleBtn(): void {
    const btn = this.root.querySelector<HTMLButtonElement>('#dkbattle');
    if (!btn) return;
    const battle = this.file.battle === this.curId;
    btn.disabled = !deckComplete(this.draft).ok;
    btn.textContent = battle ? '★ 对战卡组' : '设为对战卡组';
    btn.classList.toggle('on', battle);
  }

  /** 卡组下拉框（改名 / 设为对战卡组后要跟着变） */
  private refreshSelect(): void {
    const sel = this.root.querySelector<HTMLSelectElement>('#dksel');
    if (!sel) return;
    sel.innerHTML = this.file.decks
      .map(
        (d) =>
          `<option value="${d.id}" ${d.id === this.curId ? 'selected' : ''}>${esc(d.name)}${
            d.id === this.file.battle ? ' ★' : ''
          }</option>`,
      )
      .join('');
  }

  /**
   * 收藏状态变了：只改那颗星，不重排整个卡池。
   * 例外：正开着「只看收藏」又刚取消收藏 —— 这张卡必须从列表消失，只能重绘卡池，
   * 但滚动位置照样保住。
   */
  private refreshFav(id: number, fav: boolean): void {
    if (this.filters.favOnly && !fav) {
      const list = this.root.querySelector<HTMLElement>('.dklist');
      const top = list?.scrollTop ?? 0;
      if (list) {
        list.innerHTML = this.poolHtml();
        this.bindPool();
        list.scrollTop = top;
      }
    } else {
      const star = this.root.querySelector<HTMLElement>(`.dklist [data-detail="${id}"] .dkfav`);
      if (star) {
        star.textContent = fav ? '★' : '☆';
        star.classList.toggle('off', !fav);
      }
    }
    this.refresh();
  }

  // ---------------------------------------------------------- 事件

  private onNew(): void {
    this.flush();
    const d: SavedDeck = {
      id: newId(),
      name: `新卡组 ${this.file.decks.length + 1}`,
      deck: [],
      river: [],
      hero: this.draftHero || undefined,
      ts: Date.now(),
    };
    this.file.decks.push(d);
    saveFile(this.file);
    this.pick(d.id);
    this.mobileView = 'edit';
    this.mobileScroll = 0;
    this.heroOpen = !isHero(this.draftHero);
    this.render();
  }

  private onDelete(): void {
    if (this.file.decks.length <= 1) {
      this.toast('⚠ 至少保留一个卡组');
      this.render();
      return;
    }
    const i = this.file.decks.findIndex((d) => d.id === this.curId);
    if (i < 0) return;
    this.file.decks.splice(i, 1);
    if (this.file.battle === this.curId) this.file.battle = null;
    saveFile(this.file);
    this.pick(this.file.decks[0].id);
    this.status = '';
    this.toast('已删除');
    this.render();
  }

  private onSetBattle(): void {
    const v = deckComplete(this.draft);
    if (!v.ok) {
      this.setStatus(`⚠ 不能设为对战卡组：${v.why}`);
      if (!isHero(this.draftHero)) this.heroOpen = true;
      this.render();
      return;
    }
    this.flush();
    this.file.battle = this.curId;
    saveFile(this.file);
    this.setStatus('★ 已设为对战卡组，联机/热座对局将加载它');
    this.refreshBattleBtn();
    this.refreshSelect();
  }

  private onExport(): void {
    this.flush();
    this.lastCode = encodeDeckCode(this.draft);
    const v = deckComplete(this.draft);
    this.setStatus(v.ok ? '卡组码已生成（含英雄），复制发给朋友即可导入' : `⚠ 当前草稿未完成（${v.why}），此码无法通过导入校验`);
    const ta = this.root.querySelector<HTMLTextAreaElement>('#dkcode');
    if (ta) {
      ta.value = this.lastCode;
      ta.select();
    }
  }

  private onImport(): void {
    const inp = this.root.querySelector<HTMLInputElement>('#dkimport');
    const code = inp?.value ?? '';
    const imp = tryImportCode(code);
    if (!imp.ok || !imp.spec) {
      this.setStatus(`⚠ 导入失败：${imp.why}`);
      return;
    }
    this.flush();
    const d: SavedDeck = {
      id: newId(),
      name: '导入的卡组',
      deck: [...imp.spec.deck],
      river: [...imp.spec.river],
      hero: imp.spec.hero,
      ts: Date.now(),
    };
    this.file.decks.push(d);
    saveFile(this.file);
    this.pick(d.id);
    this.status = isHero(imp.spec.hero)
      ? `已导入（30 牌堆 + 5 牌河 + 英雄 ${imp.spec.hero}）`
      : '已导入（旧版卡组码不带英雄，请补选一个英雄）';
    if (!isHero(imp.spec.hero)) this.heroOpen = true;
    this.render();
  }

  private onCopy(): void {
    const ta = this.root.querySelector<HTMLTextAreaElement>('#dkcode');
    if (!ta) return;
    ta.select();
    void navigator.clipboard?.writeText(ta.value).then(() => {
      this.setStatus('卡组码已复制到剪贴板');
    });
  }

  close(): void {
    this.flush();
    window.clearTimeout(this.toastTimer);
    document.querySelectorAll('.dktoast').forEach((t) => t.remove());
    lastPoolScroll = this.root.querySelector<HTMLElement>('.dklist')?.scrollTop ?? 0;
    this.mq.removeEventListener('change', this.onMqChange);
    this.root.remove();
  }

  // ---------------------------------------------------------- 渲染

  /** 卡池行：符合筛选的全部卡（效果文本直接展开两行，点击行看大图详情） */
  private poolHtml(): string {
    const f = this.filters;
    const q = f.q.trim();
    return CARDS.map((c, id) => {
      if (f.favOnly && !this.favs.has(id)) return '';
      if (f.cat && c.type !== f.cat) return '';
      if (f.sub && c.sub !== f.sub) return '';
      if (f.tier && String(c.tier) !== f.tier) return '';
      if (f.kws.size > 0) {
        const hit = [...f.kws].some((k) => c.kw.includes(k) || c.text.includes(k));
        if (!hit) return '';
      }
      if (q && !c.name.includes(q) && !c.text.includes(q)) return '';
      const dk = checkAdd(this.draft, id, 'deck');
      const rk = checkAdd(this.draft, id, 'river');
      const legend = isLegendary(c.name) ? '<span class="dklegend">传说</span>' : '';
      const fav = this.favs.has(id);
      return `<div class="dkcard ${typeCls(c.type)} sub-${subCls(c.sub)}" data-detail="${id}" title="点击放大查看详情">
        <div class="dkcmain">
          <div class="dkcname">${esc(c.name)}${legend}<span class="dkfav ${fav ? '' : 'off'}" title="收藏">${fav ? '★' : '☆'}</span></div>
          <div class="dkcmeta"><span class="dkctype">${esc(c.type)}</span> · ${esc(c.sub)} · ${c.tier} 阶${
            c.kw.length ? ` · ${esc(c.kw.join('、'))}` : ''
          }</div>
          <div class="dkctext">${kwd(c.text)}</div>
        </div>
        <button class="dkbtn" data-add="deck" data-id="${id}" ${dk.ok ? '' : `disabled title="${esc(dk.why)}"`}>入牌堆</button>
        <button class="dkbtn" data-add="river" data-id="${id}" ${rk.ok ? '' : `disabled title="${esc(rk.why)}"`}>入牌河</button>
      </div>`;
    }).join('');
  }

  private riverHtml(): string {
    if (this.draftRiver.length === 0) return '<div class="dkempty">（空 · 点左侧「入牌河」加牌，共 5 张）</div>';
    return this.draftRiver
      .map((id, i) => {
        const def = defOfId(id)!;
        return `<div class="dkrow ${typeCls(def.type)}" data-detail="${id}" title="点击放大查看详情">
          <span class="dkidx">${i + 1}</span>
          ${sealHtml(def.type)}
          <div class="dkcmain" style="flex:1;min-width:0">
            <div class="dkrname">${esc(def.name)}${this.favs.has(id) ? '<span class="dkfav">★</span>' : ''}</div>
            <div class="dkctext">${kwd(def.text)}</div>
          </div>
          <span class="dkops">
            <button class="dkbtn sm" data-up="${i}" ${i === 0 ? 'disabled' : ''} title="上移">↑</button>
            <button class="dkbtn sm" data-down="${i}" ${i === this.draftRiver.length - 1 ? 'disabled' : ''} title="下移">↓</button>
            <button class="dkbtn sm" data-rm="river" data-id="${id}" title="移除">✕</button>
          </span>
        </div>`;
      })
      .join('');
  }

  private deckHtml(): string {
    if (this.draftDeck.length === 0) return '<div class="dkempty">（空 · 点左侧「入牌堆」加牌，共 30 张）</div>';
    const counts = new Map<number, number>();
    for (const id of this.draftDeck) counts.set(id, (counts.get(id) ?? 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([id, n]) => {
        const def = defOfId(id)!;
        return `<div class="dkrow ${typeCls(def.type)}" data-detail="${id}" title="点击放大查看详情">
          ${sealHtml(def.type)}
          <div class="dkcmain" style="flex:1;min-width:0">
            <div class="dkrname">${esc(def.name)}${
              isLegendary(def.name) ? '<span class="dklegend">传说</span>' : ''
            }${this.favs.has(id) ? '<span class="dkfav">★</span>' : ''}</div>
            <div class="dkctext">${kwd(def.text)}</div>
          </div>
          <span class="dkops">
            <span class="dkcount">×${n}</span>
            <button class="dkbtn sm" data-rm="deck" data-id="${id}" title="移除一张">✕</button>
          </span>
        </div>`;
      })
      .join('');
  }

  /** 桌面三列编辑器左栏：英雄札记与当前选中卡牌 */
  private previewHtml(): string {
    const hero = isHero(this.draftHero) ? this.draftHero : '';
    const hd = hero ? heroDef(hero) : null;
    const art = hero ? HERO_ART[hero]?.portrait : '';
    const selected = this.previewCardId == null ? undefined : defOfId(this.previewCardId);
    const heroBlock = hero
      ? `<div class="dkpreviewhero">
          ${art ? `<img src="${esc(art)}" alt="${esc(hero)}" />` : `<span class="dkpreviewseal">侠</span>`}
          <div><small>本卡组主将</small><b>${esc(hero)}</b><span>${hd?.atk ?? 0} 攻 · ${hd?.hp ?? 0} 血</span></div>
          <button class="dkbtn" id="dkpreviewhero">更换</button>
        </div>`
      : `<button class="dkpreviewhero empty" id="dkpreviewhero"><span class="dkpreviewseal">侠</span><span><small>尚未结缘</small><b>选择本命英雄</b><span>对战卡组必须绑定英雄</span></span>›</button>`;
    if (!selected) {
      return `<div class="dkpreviewinner">
        ${heroBlock}
        <div class="dkpreviewempty"><span class="dkprevieworn">❖</span><b>卡牌札记</b><p>在右侧点选一张卡，查看完整效果与构筑操作。</p></div>
      </div>`;
    }
    const dk = checkAdd(this.draft, this.previewCardId!, 'deck');
    const rk = checkAdd(this.draft, this.previewCardId!, 'river');
    const atk = selected.atk != null ? ` · ${selected.atk} 攻` : '';
    const dur = selected.dur != null ? ` · ${selected.dur} ${selected.type === '装备' ? '耐久' : '回合'}` : '';
    return `<div class="dkpreviewinner">
      ${heroBlock}
      <div class="dkpreviewcard ${typeCls(selected.type)} sub-${subCls(selected.sub)}">
        <div class="dkprevieweyebrow">卡牌札记 <span>${selected.tier} 阶</span></div>
        <h3>${esc(selected.name)}${isLegendary(selected.name) ? '<span class="dklegend">传说</span>' : ''}</h3>
        <div class="dkpreviewmeta"><b>${esc(selected.type)}</b> · ${esc(selected.sub)}${atk}${dur}</div>
        ${selected.kw.length ? `<div class="bgkw">${selected.kw.map((k) => `<span class="kwchip">${esc(k)}</span>`).join('')}</div>` : ''}
        <div class="dkpreviewtext">${kwd(selected.text)}</div>
        <div class="dkpreviewactions">
          <button class="dkbtn" data-previewadd="deck" ${dk.ok ? '' : `disabled title="${esc(dk.why)}"`}>＋ 入主卡组</button>
          <button class="dkbtn" data-previewadd="river" ${rk.ok ? '' : `disabled title="${esc(rk.why)}"`}>＋ 入牌河</button>
        </div>
      </div>
    </div>`;
  }

  /** 左栏预览的按钮与英雄入口 */
  private bindPreview(): void {
    const hero = this.root.querySelector<HTMLElement>('#dkpreviewhero');
    if (hero) hero.onclick = () => this.openHeroPicker();
    this.root.querySelectorAll<HTMLElement>('[data-previewadd]').forEach((btn) => {
      btn.onclick = () => {
        if (this.previewCardId != null) this.add(btn.dataset.previewadd as 'deck' | 'river', this.previewCardId);
      };
    });
  }

  /** 在桌面编辑器更新左栏，不重绘两侧列表或打断滚动 */
  private selectPreviewCard(id: number): void {
    this.previewCardId = id;
    const preview = this.root.querySelector<HTMLElement>('.dkpreview');
    if (!preview) return;
    preview.innerHTML = this.previewHtml();
    this.bindPreview();
  }

  // ---------------------------------------------------------- 卡组目录 / 手机端视图
  //
  // 用户 2026-10-23：手机端照「异人杀助手」小程序的结构，改成
  // 列表（卡组卡片）→ 编辑（主卡组/牌河分区 + 底部操作栏）→ 选卡（整屏卡池）。
  // 桌面端也使用卡组目录；编辑器再按桌面三列 / 手机分步布局渲染。

  /** 卡组列表：一屏看完所有卡组，点卡片进编辑器 */
  private renderList(): void {
    const decks = [...this.file.decks].sort((a, b) => b.ts - a.ts);
    const cards = decks.map((d) => this.mobileDeckCardHtml(d)).join('');
    this.root.innerHTML = `
      <div class="deckpanel dkmob dkcatalog">
        <div class="dkmhead">
          <div class="dkmheadinfo">
            <div class="dkmheadtitle">我的卡组</div>
            <div class="dkmheadsub">共 ${decks.length} 个卡组</div>
          </div>
          <button class="dkbtn dkmclose" id="dkclose">关闭</button>
        </div>
        <div class="dkmbody">
          <div class="dkmrule">主卡组 ${DECK_SIZE} + 牌河 ${RIVER_SIZE} = ${DECK_SIZE + RIVER_SIZE} 张 · 同名卡至多 ${NAME_LIMIT} 张 · 传说卡至多 ${LEGEND_LIMIT} 张</div>
          <div class="dkmdecks">
            <button class="dkmcreate" id="dknew"><span>＋</span><b>开宗立派</b><small>新建卡组</small></button>
            ${cards || '<div class="dkmempty">还没有卡组，点「开宗立派」开始组建。</div>'}
          </div>
        </div>
      </div>`;

    this.root.querySelector<HTMLElement>('#dkclose')!.onclick = () => this.close();
    this.root.querySelector<HTMLElement>('#dknew')!.onclick = () => this.onNew();
    this.root.querySelectorAll<HTMLElement>('.dkmdeck').forEach((card) => {
      card.onclick = (ev) => {
        const id = card.dataset.open!;
        if ((ev.target as HTMLElement).closest('[data-del]')) {
          this.deleteDeckById(id);
          return;
        }
        this.openMobileDeck(id);
      };
      card.onkeydown = (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          this.openMobileDeck(card.dataset.open!);
        }
      };
    });
  }

  /** 列表里的一张卡组卡片 */
  private mobileDeckCardHtml(d: SavedDeck): string {
    const main = d.deck.length;
    const river = d.river.length;
    const total = main + river;
    const pct = Math.min(100, Math.round((total / (DECK_SIZE + RIVER_SIZE)) * 100));
    const done = deckComplete(deckSpec(d));
    const countsOk = main === DECK_SIZE && river === RIVER_SIZE;
    const status = total === 0 ? '未开始' : done.ok ? '已完成' : countsOk ? '待选英雄' : '组建中';
    const hero = isHero(d.hero ?? '') ? (d.hero as string) : '';
    const portrait = hero ? HERO_ART[hero]?.portrait : '';
    const battle = this.file.battle === d.id;
    return `<div class="dkmdeck" data-open="${d.id}" role="button" tabindex="0" title="点击编辑这个卡组">
      <div class="dkmdeckhead">
        <span class="dkmseal">${portrait ? `<img src="${esc(portrait)}" alt="${esc(hero)}" loading="lazy" />` : '组'}</span>
        <div class="dkmdecknamewrap">
          <div class="dkmdeckname">${esc(d.name)}${
            battle ? '<span class="dkbattletag">对战</span>' : ''
          }</div>
          <div class="dkmdeckmeta"><span class="dkmstatus ${done.ok ? 'ok' : ''}">${status}</span><span>更新于 ${fmtDate(d.ts)}</span></div>
        </div>
        <span class="dkmchev">›</span>
      </div>
      <div class="dkmdeckstats">
        <div><span class="num"><b>${main}</b><i>/${DECK_SIZE}</i></span><span class="lab">主卡组</span></div>
        <div><span class="num"><b>${river}</b><i>/${RIVER_SIZE}</i></span><span class="lab">牌河</span></div>
        <div><span class="num"><b class="${done.ok ? 'ok' : ''}">${total}</b><i>/${DECK_SIZE + RIVER_SIZE}</i></span><span class="lab">合计</span></div>
      </div>
      <div class="dkmprogress">
        <div class="dkmbar"><i style="width:${pct}%"></i></div>
        <span>${pct}%</span>
      </div>
      <div class="dkmdeckfoot">
        <span class="dkmhero">${hero ? `英雄 · ${esc(hero)}` : '⚠ 未绑定英雄'}</span>
        <span class="dkmopen">入阵编辑 <i>›</i></span>
      </div>
    </div>`;
  }

  /** 进某个卡组的编辑器 */
  private openMobileDeck(id: string): void {
    this.pick(id);
    this.mobileView = 'edit';
    this.mobileScroll = 0;
    this.previewCardId = null;
    this.heroOpen = !isHero(this.draftHero);
    this.render();
  }

  /** 手机端删除卡组（列表和编辑器里都走这里） */
  private deleteDeckById(id: string): void {
    this.flush();
    const i = this.file.decks.findIndex((d) => d.id === id);
    if (i < 0) return;
    const d = this.file.decks[i];
    if (!window.confirm(`删除「${d.name}」？此操作不可恢复。`)) return;
    this.file.decks.splice(i, 1);
    if (this.file.battle === id) this.file.battle = null;
    if (this.curId === id) {
      this.curId = '';
      const next = this.file.decks[0];
      if (next) {
        this.pick(next.id);
      } else {
        this.draftName = '';
        this.draftDeck = [];
        this.draftRiver = [];
        this.draftHero = '';
      }
    }
    saveFile(this.file);
    this.toast('已删除卡组');
    this.mobileView = 'list';
    this.render();
  }

  /** 手机端编辑器：主卡组 / 牌河两张分区 + 底部固定操作栏 */
  private renderMobileEdit(): void {
    const prevBody = this.root.querySelector<HTMLElement>('.dkmbody');
    const scroll = prevBody ? prevBody.scrollTop : this.mobileScroll;
    const v = deckComplete(this.draft);
    const hero = isHero(this.draftHero) ? this.draftHero : '';
    const allNames = [...this.draftDeck, ...this.draftRiver]
      .map((id) => defOfId(id)?.name ?? '')
      .filter(Boolean);
    const legends = allNames.filter((n) => isLegendary(n)).length;
    const battle = this.file.battle === this.curId;
    const violations = this.mobileViolations();
    const pill = (label: string, n: number, max: number) =>
      `<div class="dkmpill ${n === max ? 'ok' : 'warn'}"><span class="num"><b>${n}<i>/${max}</i></b></span><span>${label}</span></div>`;
    this.root.innerHTML = `
      <div class="deckpanel dkmob">
        <div class="dkmhead">
          <button class="dkbtn dkmback" id="dkmback" title="返回卡组列表">‹ 卡组</button>
          <div class="dkmheadinfo">
            <input class="dkmtitleinput" id="dkname" value="${esc(this.draftName)}" maxlength="20" aria-label="卡组名称" />
            <div class="dkmheadsub">${hero ? `英雄 · ${esc(hero)}` : '⚠ 未绑定英雄，不能设为对战卡组'}</div>
          </div>
          <button class="dkbtn dkmclose" id="dkclose">关闭</button>
        </div>
        <div class="dkmbody">
          <div class="dkmstatpills">
            ${pill('主卡组', this.draftDeck.length, DECK_SIZE)}
            ${pill('牌河', this.draftRiver.length, RIVER_SIZE)}
            ${pill('合计', this.draftDeck.length + this.draftRiver.length, DECK_SIZE + RIVER_SIZE)}
            <div class="dkmpill ${legends <= 1 ? 'ok' : 'warn'}"><span class="num"><b>${legends}</b></span><span>传说</span></div>
          </div>
          ${
            violations.length
              ? `<div class="dkmviol"><b>还差几步才能用于对战</b><ul>${violations
                  .map((x) => `<li>${esc(x)}</li>`)
                  .join('')}</ul></div>`
              : '<div class="dkmok">✓ 卡组完整，可以设为对战卡组</div>'
          }
          <div class="dkmsection">
            <button class="dkmsectionhead" id="dkmfold" aria-expanded="${!this.mainCollapsed}">
              <span class="dkmsbar"></span>主卡组
              <span class="dkmscount ${this.draftDeck.length === DECK_SIZE ? 'ok' : ''}">${
                this.draftDeck.length
              }/${DECK_SIZE}</span>
              <span class="dkmchev2">${this.mainCollapsed ? '▸' : '▾'}</span>
            </button>
            <div class="dkmsectionbody ${this.mainCollapsed ? 'hide' : ''}" id="dkmsmain">${
              this.mobileDeckRowsHtml() ||
              '<div class="dkempty">（空 · 点底部「添加卡牌」加牌）</div>'
            }</div>
          </div>
          <div class="dkmsection">
            <div class="dkmsectionhead static">
              <span class="dkmsbar gold"></span>牌河
              <span class="dkmscount ${this.draftRiver.length === RIVER_SIZE ? 'ok' : ''}">${
                this.draftRiver.length
              }/${RIVER_SIZE}</span>
              <span class="dkmshint">顺序即对局中的摆放顺序</span>
            </div>
            <div class="dkmsectionbody">${
              this.mobileRiverRowsHtml() || '<div class="dkempty">（空 · 点底部「添加卡牌」加牌）</div>'
            }</div>
          </div>
          <div class="dkio ${this.ioOpen ? '' : 'collapsed'}">
            <button class="dkbtn iotoggle" id="dkiotoggle" aria-expanded="${
              this.ioOpen
            }" title="展开/收起卡组码">卡组码 · 导入 / 导出<i class="fchev">${
              this.ioOpen ? '▴' : '▾'
            }</i></button>
            <div class="dkiobody">
              <div class="dkiorow">
                <button class="dkbtn" id="dkexport">生成卡组码</button>
                <button class="dkbtn" id="dkcopy">复制</button>
              </div>
              <textarea id="dkcode" readonly placeholder="点「生成卡组码」后复制分享">${esc(this.lastCode)}</textarea>
              <div class="dkiorow">
                <input id="dkimport" placeholder="粘贴卡组码…" />
                <button class="dkbtn" id="dkimp">导入</button>
              </div>
            </div>
          </div>
          <div class="dkmdangerrow">
            <button class="dkbtn" id="dkmclear">清空卡组</button>
            <button class="dkbtn dkmdanger" id="dkmdel">删除卡组</button>
          </div>
        </div>
        <div class="dkmbottombar">
          <button class="dkbtn dkmprimary" id="dkmadd">＋ 添加卡牌</button>
          <button class="dkbtn" id="dkherobtn">${hero ? '英雄' : '选英雄'}</button>
          <button class="dkbtn ${battle ? 'battle on' : ''}" id="dkbattle" ${
            v.ok ? '' : 'disabled'
          }>${battle ? '★ 对战' : '设为对战'}</button>
        </div>
        ${this.heroOpen ? this.heroPickerHtml() : ''}
      </div>`;

    const q = (sel: string) => this.root.querySelector<HTMLElement>(sel);
    q('#dkmback')!.onclick = () => {
      this.heroOpen = false;
      this.mobileView = 'list';
      this.render();
    };
    q('#dkclose')!.onclick = () => this.close();
    q('#dkmadd')!.onclick = () => {
      this.mobileScroll = this.root.querySelector<HTMLElement>('.dkmbody')?.scrollTop ?? 0;
      this.mobileView = 'add';
      this.render();
    };
    q('#dkherobtn')!.onclick = () => this.openHeroPicker();
    q('#dkbattle')!.onclick = () => this.onSetBattle();
    q('#dkmclear')!.onclick = () => this.clearDraft();
    q('#dkmdel')!.onclick = () => this.deleteDeckById(this.curId);
    q('#dkmfold')!.onclick = () => {
      this.mainCollapsed = !this.mainCollapsed;
      const body = this.root.querySelector<HTMLElement>('#dkmsmain');
      if (body) body.classList.toggle('hide', this.mainCollapsed);
      const chev = this.root.querySelector<HTMLElement>('#dkmfold .dkmchev2');
      if (chev) chev.textContent = this.mainCollapsed ? '▸' : '▾';
      q('#dkmfold')!.setAttribute('aria-expanded', String(!this.mainCollapsed));
    };
    const nameInp = this.root.querySelector<HTMLInputElement>('#dkname')!;
    nameInp.onchange = () => {
      this.draftName = nameInp.value;
      this.flush();
      this.setStatus('名称已保存');
    };
    this.bindIo();
    this.bindEditRows();
    this.bindHeroPicker();
    this.bindStatBtns();
    const body = this.root.querySelector<HTMLElement>('.dkmbody');
    if (body) body.scrollTop = scroll;
  }

  /**
   * 手机端选卡行：窄屏放不下桌面卡池的「入牌堆 / 入牌河」双按钮排版
   * （会互相压住），改成左侧信息 + 右侧竖排两个小按钮。
   */
  private mobilePoolHtml(): string {
    const f = this.filters;
    const q = f.q.trim();
    return CARDS.map((c, id) => {
      if (f.favOnly && !this.favs.has(id)) return '';
      if (f.cat && c.type !== f.cat) return '';
      if (f.sub && c.sub !== f.sub) return '';
      if (f.tier && String(c.tier) !== f.tier) return '';
      if (f.kws.size > 0) {
        const hit = [...f.kws].some((k) => c.kw.includes(k) || c.text.includes(k));
        if (!hit) return '';
      }
      if (q && !c.name.includes(q) && !c.text.includes(q)) return '';
      const dk = checkAdd(this.draft, id, 'deck');
      const rk = checkAdd(this.draft, id, 'river');
      const legend = isLegendary(c.name) ? '<span class="dklegend">传说</span>' : '';
      const fav = this.favs.has(id);
      return `<div class="dkmpick ${typeCls(c.type)} sub-${subCls(c.sub)}" data-detail="${id}">
        ${sealHtml(c.type)}
        <div class="dkmpickmain">
          <div class="dkmpickhead">
            <span class="dkmpickname">${esc(c.name)}</span>${legend}<span class="dkfav ${fav ? '' : 'off'}">${fav ? '★' : '☆'}</span>
            <span class="dkmpickmeta">${esc(c.type)} · ${esc(c.sub)} · ${c.tier} 阶</span>
          </div>
          <div class="dkmpicktext">${kwd(c.text)}</div>
        </div>
        <div class="dkmpickops">
          <button class="dkbtn sm" data-add="deck" data-id="${id}" ${dk.ok ? '' : `disabled title="${esc(dk.why)}"`}>＋牌堆</button>
          <button class="dkbtn sm" data-add="river" data-id="${id}" ${rk.ok ? '' : `disabled title="${esc(rk.why)}"`}>＋牌河</button>
        </div>
      </div>`;
    }).join('');
  }

  /** 手机端「添加卡牌」：整屏卡池，加完点「完成」回编辑器 */
  private renderMobileAdd(resetList = false): void {
    const listTop = resetList ? 0 : (this.root.querySelector<HTMLElement>('.dklist')?.scrollTop ?? 0);
    this.root.innerHTML = `
      <div class="deckpanel dkmob">
        <div class="dkmhead">
          <button class="dkbtn dkmback" id="sback" title="返回编辑器">‹ 返回</button>
          <div class="dkmheadinfo">
            <div class="dkmheadtitle">添加卡牌</div>
            <div class="dkmheadsub" id="dkmaddcount">主卡组 ${this.draftDeck.length}/${DECK_SIZE} · 牌河 ${this.draftRiver.length}/${RIVER_SIZE}</div>
          </div>
        </div>
        <div class="dkpool dkmpool">
          ${this.filtersHtml()}
          <div class="dklist">${this.mobilePoolHtml()}</div>
        </div>
        <div class="dkmbottombar">
          <button class="dkbtn dkmprimary" id="dkmdone">完成</button>
        </div>
      </div>`;

    const back = () => {
      this.mobileView = 'edit';
      this.render();
    };
    this.root.querySelector<HTMLElement>('#sback')!.onclick = back;
    this.root.querySelector<HTMLElement>('#dkmdone')!.onclick = back;
    this.bindFilters();
    this.bindPool();
    const list = this.root.querySelector<HTMLElement>('.dklist');
    if (list) list.scrollTop = listTop;
  }

  /** 主卡组按卡名合并成行（和桌面端的牌堆一致，只是操作不同） */
  private mobileDeckRowsHtml(): string {
    const counts = new Map<number, number>();
    for (const id of this.draftDeck) counts.set(id, (counts.get(id) ?? 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => {
        const da = defOfId(a[0])!;
        const db = defOfId(b[0])!;
        return db.tier - da.tier || da.name.localeCompare(db.name, 'zh');
      })
      .map(([id, n]) => this.mobileRowHtml(id, n, 'deck'))
      .join('');
  }

  /** 牌河按顺序列出（可上移下移） */
  private mobileRiverRowsHtml(): string {
    return this.draftRiver
      .map((id, i) => this.mobileRowHtml(id, 1, 'river', i))
      .join('');
  }

  private mobileRowHtml(
    id: number,
    n: number,
    zone: 'deck' | 'river',
    index = -1,
  ): string {
    const def = defOfId(id)!;
    const legend = isLegendary(def.name) ? '<span class="dkmrowlegend">传</span>' : '';
    const order = zone === 'river' ? `<span class="dkmrowidx">${index + 1}</span>` : '';
    const upDown =
      zone === 'river'
        ? `<button class="dkbtn sm" data-up="${index}" ${
            index === 0 ? 'disabled' : ''
          } title="上移">↑</button><button class="dkbtn sm" data-down="${index}" ${
            index === this.draftRiver.length - 1 ? 'disabled' : ''
          } title="下移">↓</button>`
        : '';
    return `<div class="dkmrow ${typeCls(def.type)}" data-detail="${id}" title="点击放大查看详情">
      ${order}
      ${sealHtml(def.type)}
      <div class="dkmrowmain">
        <div class="dkmrowtitle">
          <span class="dkmrowname">${esc(def.name)}</span>${legend}
          <span class="dkmrowcount">×${n}</span>
        </div>
        <div class="dkmrowtags">
          <span class="dkmrowtag">${esc(def.type)}</span>
          <span class="dkmrowtag">${esc(def.sub)}</span>
          <span class="dkmrowtag">${def.tier} 阶</span>
        </div>
        <div class="dkmrowtext">${kwd(def.text)}</div>
      </div>
      <div class="dkmrowops">
        ${upDown}
        <button class="dkbtn sm" data-move="${zone}" data-id="${id}" title="移到${
          zone === 'deck' ? '牌河' : '主卡组'
        }">⇄</button>
        <button class="dkbtn sm" data-rm="${zone}" data-id="${id}" title="移除一张">−</button>
      </div>
    </div>`;
  }

  /** 手机端：还差哪些条件才能设为对战 */
  private mobileViolations(): string[] {
    const out: string[] = [];
    if (this.draftDeck.length !== DECK_SIZE)
      out.push(`主卡组需 ${DECK_SIZE} 张，当前 ${this.draftDeck.length} 张`);
    if (this.draftRiver.length !== RIVER_SIZE)
      out.push(`牌河需 ${RIVER_SIZE} 张，当前 ${this.draftRiver.length} 张`);
    const counts = new Map<string, number>();
    for (const id of [...this.draftDeck, ...this.draftRiver]) {
      const name = defOfId(id)?.name;
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const [name, n] of counts) {
      const limit = isLegendary(name) ? LEGEND_LIMIT : NAME_LIMIT;
      if (n > limit)
        out.push(
          `「${name}」${isLegendary(name) ? '传说卡至多 1 张' : `同名卡至多 ${NAME_LIMIT} 张`}（当前 ${n} 张）`,
        );
    }
    if (!isHero(this.draftHero)) out.push('还没绑定英雄');
    return out;
  }

  /** 手机端清空当前卡组（保留卡组本身与英雄） */
  private clearDraft(): void {
    if (this.draftDeck.length === 0 && this.draftRiver.length === 0) return;
    if (!window.confirm('清空这个卡组的主卡组和牌河？英雄绑定会保留。')) return;
    this.draftDeck = [];
    this.draftRiver = [];
    this.flush();
    this.toast('已清空');
    this.render();
  }

  /** 卡组码区的展开/复制/导入（桌面和手机共用） */
  private bindIo(): void {
    this.root.querySelector<HTMLElement>('#dkexport')!.onclick = () => this.onExport();
    this.root.querySelector<HTMLElement>('#dkcopy')!.onclick = () => this.onCopy();
    this.root.querySelector<HTMLElement>('#dkimp')!.onclick = () => this.onImport();
    this.root.querySelector<HTMLElement>('#dkiotoggle')!.onclick = () => {
      this.ioOpen = !this.ioOpen;
      const io = this.root.querySelector<HTMLElement>('.dkio')!;
      io.classList.toggle('collapsed', !this.ioOpen);
      const t = this.root.querySelector<HTMLElement>('#dkiotoggle')!;
      t.setAttribute('aria-expanded', String(this.ioOpen));
      t.querySelector<HTMLElement>('.fchev')!.textContent = this.ioOpen ? '▴' : '▾';
    };
  }

  /** 筛选区的 HTML（桌面左栏与手机端选卡页共用） */
  private filtersHtml(): string {
    const kws = KEYWORDS.map(
      (k) =>
        `<button class="dkkw ${this.filters.kws.has(k) ? 'on' : ''}" data-kw="${k}">${k}</button>`,
    ).join('');
    const favFilter = `<button class="dkkw fav ${this.filters.favOnly ? 'on' : ''}" id="dkfavfilter">★ 只看收藏</button>`;
    return `<div class="dkfilters">
        <input id="dkq" placeholder="搜索卡名 / 效果文本…" value="${esc(this.filters.q)}" />
        <button class="dkbtn ftoggle ${this.filtersOpen ? 'on' : ''}" id="dkftoggle" aria-expanded="${
          this.filtersOpen
        }" title="展开/收起筛选">筛选${
          this.filterCount() ? `<i class="fcount">${this.filterCount()}</i>` : ''
        }<i class="fchev">${this.filtersOpen ? '▴' : '▾'}</i></button>
      </div>
      <div class="dkfilterbody ${this.filtersOpen ? '' : 'collapsed'}">
        <div class="dkfselects">
          <select id="dkcat">
            ${opts(['', '法术', '装备', '状态'], this.filters.cat, ['全部类型', '法术', '装备', '状态'])}
          </select>
          <select id="dksub">
            ${opts(['', '吟唱', '速攻', '反制', '武器', '宝具', '增益', '减益', '中性'], this.filters.sub, ['全部子类', '吟唱', '速攻', '反制', '武器', '宝具', '增益', '减益', '中性'])}
          </select>
          <select id="dktier">
            ${opts(['', '1', '2', '3'], this.filters.tier, ['全部等阶', '1 阶', '2 阶', '3 阶'])}
          </select>
        </div>
        <div class="dkkws"><span class="dkkwlabel">关键字</span>${kws}${favFilter}</div>
      </div>
      <div class="dkfchips">${this.filtersOpen ? '' : this.filterChipsHtml()}</div>`;
  }

  /** 筛选区事件（桌面左栏与手机端选卡页共用） */
  private bindFilters(): void {
    const q = (sel: string) => this.root.querySelector<HTMLElement>(sel);
    q('#dkftoggle')!.onclick = () => {
      this.filtersOpen = !this.filtersOpen;
      this.applyFilterVisibility();
    };
    const search = this.root.querySelector<HTMLInputElement>('#dkq')!;
    search.oninput = () => {
      this.filters.q = search.value;
      // 只重绘列表，保住输入焦点
      this.root.querySelector<HTMLElement>('.dklist')!.innerHTML = this.poolHtml();
      this.bindPool();
      this.refreshFilterBar();
    };
    this.root.querySelector<HTMLSelectElement>('#dkcat')!.onchange = (e) => {
      this.filters.cat = (e.target as HTMLSelectElement).value;
      this.render(true);
    };
    this.root.querySelector<HTMLSelectElement>('#dksub')!.onchange = (e) => {
      this.filters.sub = (e.target as HTMLSelectElement).value;
      this.render(true);
    };
    this.root.querySelector<HTMLSelectElement>('#dktier')!.onchange = (e) => {
      this.filters.tier = (e.target as HTMLSelectElement).value;
      this.render(true);
    };
    this.root.querySelectorAll<HTMLElement>('[data-kw]').forEach((el) => {
      el.onclick = () => {
        const k = el.dataset.kw!;
        if (this.filters.kws.has(k)) this.filters.kws.delete(k);
        else this.filters.kws.add(k);
        this.render(true);
      };
    });
    const favBtn = this.root.querySelector<HTMLElement>('#dkfavfilter');
    if (favBtn)
      favBtn.onclick = () => {
        this.filters.favOnly = !this.filters.favOnly;
        this.render(true);
      };
    this.bindFilterChips();
  }

  /**
   * 整面板重绘（切卡组 / 换筛选 / 新建删除时才需要）。
   *
   * 即便如此也尽量不打断浏览：重绘前记下左右两栏的滚动位置，画完再放回去。
   * `resetList` = 换筛选条件时用，卡池回到顶部（结果集变了，接着原位置没有意义）。
   */
  render(resetList = false): void {
    if (this.mobileView === 'list') {
      this.mobileScroll = 0;
      this.renderList();
      return;
    }
    if (this.narrow) {
      if (this.mobileView === 'add') {
        this.renderMobileAdd(resetList);
        return;
      }
      this.renderMobileEdit();
      return;
    }
    if (this.mobileView === 'add') this.mobileView = 'edit';
    const prevList = this.root.querySelector<HTMLElement>('.dklist');
    const prevEdit = this.root.querySelector<HTMLElement>('.dkedit');
    const listTop = resetList ? 0 : (prevList?.scrollTop ?? 0);
    const editTop = prevEdit?.scrollTop ?? 0;

    const v = deckComplete(this.draft);
    const battle = this.file.battle === this.curId;
    this.root.innerHTML = `
      <div class="deckpanel dkeditor">
        <div class="dkhead">
          <button class="dkbtn dkback" id="dkback">‹ 卡组</button>
          <div class="dktitle">我的卡组</div>
          <div class="dktools">
            <select id="dksel">
              ${this.file.decks
                .map(
                  (d) =>
                    `<option value="${d.id}" ${d.id === this.curId ? 'selected' : ''}>${esc(d.name)}${
                      d.id === this.file.battle ? ' ★' : ''
                    }</option>`,
                )
                .join('')}
            </select>
            <button class="dkbtn herobtn" id="dkhero">英雄</button>
            <button class="dkbtn" id="dknew">新建</button>
            <button class="dkbtn" id="dkdel">删除</button>
            <button class="dkbtn ${battle ? 'battle on' : 'battle'}" id="dkbattle" ${
              v.ok ? '' : 'disabled'
            }>${battle ? '★ 对战卡组' : '设为对战卡组'}</button>
            <button class="dkbtn" id="dkclose">关闭</button>
          </div>
        </div>
        <div class="dkstat">${this.statHtml()}
        </div>
        <div class="dkbody">
          <aside class="dkpreview">${this.previewHtml()}</aside>
          <div class="dkpool">
            ${this.filtersHtml()}
            <div class="dklist">${this.poolHtml()}</div>
          </div>
          <div class="dkedit">
            <div class="dkname">
              <input id="dkname" value="${esc(this.draftName)}" maxlength="20" />
            </div>
            <h4>牌河（有序 · ${RIVER_SIZE} 张）<span class="dkhint">顺序即对局中的摆放顺序</span></h4>
            <div class="dkriver">${this.riverHtml()}</div>
            <h4>牌堆（无序 · ${DECK_SIZE} 张）</h4>
            <div class="dkdecklist">${this.deckHtml()}</div>
            <div class="dkio ${this.ioOpen ? '' : 'collapsed'}">
              <button class="dkbtn iotoggle" id="dkiotoggle" aria-expanded="${
                this.ioOpen
              }" title="展开/收起卡组码">卡组码 · 导入 / 导出<i class="fchev">${
                this.ioOpen ? '▴' : '▾'
              }</i></button>
              <div class="dkiobody">
                <div class="dkiorow">
                  <button class="dkbtn" id="dkexport">生成卡组码</button>
                  <button class="dkbtn" id="dkcopy">复制</button>
                </div>
                <textarea id="dkcode" readonly placeholder="点「生成卡组码」后复制分享">${esc(this.lastCode)}</textarea>
                <div class="dkiorow">
                  <input id="dkimport" placeholder="粘贴卡组码…" />
                  <button class="dkbtn" id="dkimp">导入</button>
                </div>
              </div>
            </div>
          </div>
        </div>
        ${this.heroOpen ? this.heroPickerHtml() : ''}
      </div>`;

    // ------------------------------------------------ 事件绑定
    const q = (sel: string) => this.root.querySelector<HTMLElement>(sel);
    this.root.querySelector<HTMLSelectElement>('#dksel')!.onchange = (e) => {
      this.pick((e.target as HTMLSelectElement).value);
      this.render();
    };
    q('#dkhero')!.onclick = () => this.openHeroPicker();
    q('#dkback')!.onclick = () => {
      this.heroOpen = false;
      this.mobileView = 'list';
      this.render();
    };
    this.bindStatBtns();
    this.bindPreview();
    this.bindHeroPicker();
    q('#dknew')!.onclick = () => this.onNew();
    q('#dkdel')!.onclick = () => this.onDelete();
    q('#dkbattle')!.onclick = () => this.onSetBattle();
    q('#dkclose')!.onclick = () => this.close();
    this.bindIo();
    const nameInp = this.root.querySelector<HTMLInputElement>('#dkname')!;
    nameInp.onchange = () => {
      this.draftName = nameInp.value;
      this.flush();
      this.refreshSelect(); // 下拉框里的名字跟着改，面板其余部分不动
      this.setStatus('名称已保存');
    };
    this.bindFilters();
    this.bindPool();
    this.bindEditRows();
    // 点遮罩空白处关闭
    this.root.onclick = (e) => {
      if (e.target === this.root) this.close();
    };

    // 画完把滚动位置放回去（换筛选时 listTop 为 0）
    const list = this.root.querySelector<HTMLElement>('.dklist');
    if (list) list.scrollTop = listTop;
    const edit = this.root.querySelector<HTMLElement>('.dkedit');
    if (edit) edit.scrollTop = editTop;
  }

  // ---------------------------------------------------------- 筛选展开/收起

  /** 正在生效的筛选条件个数（搜索 + 三个下拉 + 关键字 + 收藏） */
  private filterCount(): number {
    const f = this.filters;
    return (
      (f.q.trim() ? 1 : 0) +
      (f.cat ? 1 : 0) +
      (f.sub ? 1 : 0) +
      (f.tier ? 1 : 0) +
      f.kws.size +
      (f.favOnly ? 1 : 0)
    );
  }

  /** 收起时那排小 chips：正在生效的筛选，点一下直接去掉这一个 */
  private filterChipsHtml(): string {
    const f = this.filters;
    const chips: string[] = [];
    const chip = (key: string, label: string) =>
      `<button class="dkfchip" data-clear="${key}" title="去掉这个筛选">${esc(label)}<i>✕</i></button>`;
    if (f.q.trim()) chips.push(chip('q', `搜：${f.q.trim()}`));
    if (f.cat) chips.push(chip('cat', f.cat));
    if (f.sub) chips.push(chip('sub', f.sub));
    if (f.tier) chips.push(chip('tier', `${f.tier} 阶`));
    for (const k of f.kws) chips.push(chip(`kw:${k}`, k));
    if (f.favOnly) chips.push(chip('fav', '★ 收藏'));
    return chips.join('');
  }

  private bindFilterChips(): void {
    this.root.querySelectorAll<HTMLElement>('[data-clear]').forEach((el) => {
      el.onclick = () => {
        const key = el.dataset.clear!;
        const f = this.filters;
        if (key === 'q') f.q = '';
        else if (key === 'cat') f.cat = '';
        else if (key === 'sub') f.sub = '';
        else if (key === 'tier') f.tier = '';
        else if (key === 'fav') f.favOnly = false;
        else if (key.startsWith('kw:')) f.kws.delete(key.slice(3));
        this.render(true);
      };
    });
  }

  /** 展开/收起筛选区：只切 class，不重绘（保住输入焦点与卡池滚动位置） */
  private applyFilterVisibility(): void {
    const body = this.root.querySelector<HTMLElement>('.dkfilterbody');
    if (body) body.classList.toggle('collapsed', !this.filtersOpen);
    const btn = this.root.querySelector<HTMLElement>('#dkftoggle');
    if (btn) {
      btn.classList.toggle('on', this.filtersOpen);
      btn.setAttribute('aria-expanded', String(this.filtersOpen));
      const chev = btn.querySelector<HTMLElement>('.fchev');
      if (chev) chev.textContent = this.filtersOpen ? '▴' : '▾';
    }
    const chips = this.root.querySelector<HTMLElement>('.dkfchips');
    if (chips) {
      chips.innerHTML = this.filtersOpen ? '' : this.filterChipsHtml();
      this.bindFilterChips();
    }
  }

  /** 只改筛选按钮上的计数徽章和收起时的 chips（不重绘，不打断输入） */
  private refreshFilterBar(): void {
    const btn = this.root.querySelector<HTMLElement>('#dkftoggle');
    if (btn) {
      const n = this.filterCount();
      const badge = btn.querySelector<HTMLElement>('.fcount');
      if (n) {
        if (badge) badge.textContent = String(n);
        else btn.insertAdjacentHTML('afterbegin', `<i class="fcount">${n}</i>`);
      } else badge?.remove();
    }
    const chips = this.root.querySelector<HTMLElement>('.dkfchips');
    if (chips && !this.filtersOpen) {
      chips.innerHTML = this.filterChipsHtml();
      this.bindFilterChips();
    }
  }

  /**
   * 英雄选择界面。
   *
   * 用户 2026-10-21：「一点进去就弹出英雄选择界面，每个卡组必须绑定一个英雄
   * 才算完整，否则警告其不能当做对战卡组」。所以这里不是"设置项"，是
   * 进面板的第一屏 —— 没绑英雄时连关都关不掉（只能「稍后再说」，但状态条
   * 会一直红着，设为对战卡组的按钮是灰的）。
   */
  private heroPickerHtml(): string {
    const cur = isHero(this.draftHero) ? this.draftHero : '';
    const cards = heroList()
      .map((name) => {
        const d = HEROES[name];
        const sel = name === cur;
        const art = HERO_ART[name]?.portrait;
        /*
         * 立绘 3:4。没放图时**不渲染 <img>**（会得到破图图标），
         * 改成"竖排英雄名 + 朱砂印"的占位版式 —— 缺图也要像设计过的。
         */
        const portrait = art
          ? `<div class="hportrait"><img src="${esc(art)}" alt="${esc(name)}" draggable="false" loading="lazy" /></div>`
          : `<div class="hportrait empty">
               <span class="hpv">${esc(name)}</span>
               <span class="hpseal">${esc(d.title.slice(0, 2))}</span>
             </div>`;
        const skills = d.skills
          .map(
            (sk) =>
              `<div class="hskill"><b>${esc(sk.name)}</b>${
                sk.active ? '<i class="htag act">主动</i>' : ''
              }${sk.once ? '<i class="htag once">限定</i>' : ''}<span>${esc(sk.desc)}</span></div>`,
          )
          .join('');
        return `<button class="hcard ${sel ? 'sel' : ''}" data-hero="${esc(name)}">
          ${portrait}
          <div class="hinfo">
            <div class="hhead">
              <span class="hname">${esc(name)}</span>
              <span class="htitle">${esc(d.title)}</span>
            </div>
            <div class="hstat">
              <span class="hatk">${d.atk}<i>攻</i></span>
              <span class="hhp">${d.hp}<i>血</i></span>
              <span class="hstar">${'●'.repeat(d.stars)}${'○'.repeat(Math.max(0, 5 - d.stars))}</span>
            </div>
            <div class="hskills">${skills}</div>
          </div>
          ${sel ? '<span class="hsel">已选</span>' : ''}
        </button>`;
      })
      .join('');
    return `
      <div class="dkheromask">
        <div class="dkheropanel">
          <div class="dkherohead">
            <div class="dkherotitle">选择英雄<span class="dkhint">每个卡组必须绑定一个英雄，否则不能作为对战卡组</span></div>
            <div class="dkherotools">
              <span class="dkherocur">${cur ? `当前：${esc(cur)}` : '当前：未绑定'}</span>
              <button class="dkbtn" id="dkheroclose">${cur ? '关闭' : '稍后再说'}</button>
            </div>
          </div>
          <div class="dkherolist">${cards}</div>
        </div>
      </div>`;
  }

  private bindHeroPicker(): void {
    const mask = this.root.querySelector<HTMLElement>('.dkheromask');
    if (!mask) return;
    this.root.querySelectorAll<HTMLElement>('[data-hero]').forEach((el) => {
      el.onclick = () => {
        const name = el.dataset.hero!;
        this.draftHero = name;
        this.flush();
        this.heroOpen = false;
        this.status = `英雄已绑定：${name}`;
        this.render();
      };
    });
    const close = this.root.querySelector<HTMLElement>('#dkheroclose');
    if (close)
      close.onclick = () => {
        this.heroOpen = false;
        this.render();
      };
    // 点遮罩空白处不关：没绑英雄时这是必经步骤，误点关掉会让人以为坏了
    mask.onclick = (e) => {
      e.stopPropagation();
    };
  }

  private bindPool(): void {
    this.root.querySelectorAll<HTMLElement>('.dklist [data-add]').forEach((el) => {
      el.onclick = (ev) => {
        ev.stopPropagation(); // 行点击 = 开详情，别误触
        this.add(el.dataset.add as 'deck' | 'river', Number(el.dataset.id));
      };
    });
    this.root.querySelectorAll<HTMLElement>('.dklist [data-detail]').forEach((el) => {
      el.onclick = () => {
        const id = Number(el.dataset.detail);
        if (!this.narrow && this.mobileView === 'edit') this.selectPreviewCard(id);
        else this.openCardDetail(id);
      };
    });
  }

  /** 右侧牌河/牌堆里的行操作（上移下移移除 + 点行看详情） */
  private bindEditRows(): void {
    this.root.querySelectorAll<HTMLElement>('[data-up]').forEach((el) => {
      el.onclick = (ev) => {
        ev.stopPropagation(); // 行点击 = 开详情，别误触
        this.moveRiver(Number(el.dataset.up), -1);
      };
    });
    this.root.querySelectorAll<HTMLElement>('[data-down]').forEach((el) => {
      el.onclick = (ev) => {
        ev.stopPropagation();
        this.moveRiver(Number(el.dataset.down), 1);
      };
    });
    this.root.querySelectorAll<HTMLElement>('[data-rm]').forEach((el) => {
      el.onclick = (ev) => {
        ev.stopPropagation();
        this.removeOne(el.dataset.rm as 'deck' | 'river', Number(el.dataset.id));
      };
    });
    this.root.querySelectorAll<HTMLElement>('[data-move]').forEach((el) => {
      el.onclick = (ev) => {
        ev.stopPropagation();
        this.moveZone(el.dataset.move as 'deck' | 'river', Number(el.dataset.id));
      };
    });
    this.root
      .querySelectorAll<HTMLElement>('.dkriver [data-detail], .dkdecklist [data-detail], .dkmrow[data-detail]')
      .forEach((el) => {
        el.onclick = () => {
          const id = Number(el.dataset.detail);
          if (!this.narrow && this.mobileView === 'edit') this.selectPreviewCard(id);
          else this.openCardDetail(id);
        };
      });
  }

  /**
   * 卡牌详情弹窗：放大查看完整效果 + 收藏 + 快捷加入。
   * 点遮罩或「关闭」退出；收藏/加入后局部刷新（星标与筛选即时反映，但不打断滚动）。
   */
  private openCardDetail(id: number): void {
    const def = defOfId(id);
    if (!def) return;
    const fav = this.favs.has(id);
    const dk = checkAdd(this.draft, id, 'deck');
    const rk = checkAdd(this.draft, id, 'river');
    const atk = def.atk != null ? ` · ${def.atk} 攻` : '';
    const dur = def.dur != null ? ` · ${def.dur} ${def.type === '装备' ? '耐久' : '回合'}` : '';
    const el = document.createElement('div');
    el.className = 'dkdetail';
    el.innerHTML = `
      <div class="bigcard ${typeCls(def.type)} sub-${subCls(def.sub)}">
        <div class="bgname">${esc(def.name)}${
          isLegendary(def.name) ? '<span class="dklegend">传说</span>' : ''
        }<span class="dkfav ${fav ? '' : 'off'}">${fav ? '★' : '☆'}</span></div>
        <div class="bgmeta"><span class="bgtype">${esc(def.type)}</span> · ${esc(def.sub)} · ${def.tier} 阶${atk}${dur}</div>
        ${
          def.kw.length
            ? `<div class="bgkw">${def.kw.map((k) => `<span class="kwchip">${esc(k)}</span>`).join('')}</div>`
            : ''
        }
        <div class="bgtext">${kwd(def.text)}</div>
        ${
          // 加不了时把原因写在按钮上方（手机点不到 disabled 的 tooltip）
          !dk.ok || !rk.ok
            ? `<div class="bgwhy">⚠ ${esc(!dk.ok ? dk.why : rk.why)}</div>`
            : ''
        }
        <div class="bgops">
          <button class="btn" id="bgfav">${fav ? '★ 已收藏' : '☆ 收藏'}</button>
          <button class="btn primary" id="bgdeck" ${
            dk.ok ? '' : `disabled title="${esc(dk.why)}"`
          }>入牌堆</button>
          <button class="btn" id="bgriver" ${
            rk.ok ? '' : `disabled title="${esc(rk.why)}"`
          }>入牌河</button>
          <button class="btn" id="bgclose">关闭</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    const close = () => el.remove();
    el.onclick = (e) => {
      if (e.target === el) close();
    };
    el.querySelector<HTMLElement>('#bgclose')!.onclick = close;
    el.querySelector<HTMLElement>('#bgfav')!.onclick = () => {
      const nowFav = !this.favs.has(id);
      if (nowFav) this.favs.add(id);
      else this.favs.delete(id);
      saveFavs(this.favs);
      close();
      this.refreshFav(id, nowFav);
    };
    el.querySelector<HTMLElement>('#bgdeck')!.onclick = () => {
      close();
      this.add('deck', id);
    };
    el.querySelector<HTMLElement>('#bgriver')!.onclick = () => {
      close();
      this.add('river', id);
    };
  }
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 卡面关键字加粗（与对局界面 kwd 同词表） */
const KWD_RE = new RegExp(`(${KEYWORDS.join('|')})`, 'g');
const kwd = (text: string): string => esc(text).replace(KWD_RE, '<b class="kwb">$1</b>');

// ---------------------------------------------------------------- 收藏

const FAV_KEY = 'kapaiFavs.v1';

function loadFavs(): Set<number> {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    if (raw) {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr)) return new Set(arr.filter((n): n is number => Number.isInteger(n)));
    }
  } catch {
    /* 隐私模式/损坏 → 从空开始 */
  }
  return new Set();
}

function saveFavs(favs: Set<number>): void {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify([...favs]));
  } catch {
    /* 隐私模式忽略 */
  }
}

const opts = (values: string[], cur: string, labels: string[]): string =>
  values
    .map((v, i) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${labels[i]}</option>`)
    .join('');

/** 手机端卡组卡片上的「更新于 2026-10-23」 */
const fmtDate = (ts: number): string => {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const SUB_CLS: Record<string, string> = {
  吟唱: 'chant',
  速攻: 'quick',
  反制: 'counter',
  武器: 'weapon',
  宝具: 'treasure',
  增益: 'buff',
  减益: 'debuff',
  中性: 'neutral',
};
const subCls = (sub: string): string => SUB_CLS[sub] ?? 'neutral';

/**
 * 卡牌「类型」→ 底色 class。
 *
 * 两级配色分工（用户 2026-10-21：三种类型底色区分不明显）：
 *   底色  = 类型（法术 / 装备 / 状态，三分，一眼扫得出来）
 *   细条  = 子类（吟唱 / 速攻 / 反制 / 武器 / 宝具 / 增益 / 减益 / 中性）
 * 以前底色是按子类 7% 微染，纸上几乎看不出差别，等于没分。
 */
const TYPE_CLS: Record<string, string> = {
  法术: 'type-spell',
  装备: 'type-equip',
  状态: 'type-status',
};
const typeCls = (type: string): string => TYPE_CLS[type] ?? 'type-spell';

/** 行首的小类型印记：法 / 装 / 态（不依赖颜色也能认，色弱也看得懂） */
const sealHtml = (type: string): string =>
  `<span class="dkseal" title="${esc(type)}">${esc(type.slice(0, 1))}</span>`;

/** 打开「我的卡组」管理器 */
export function openDeckManager(): void {
  new DeckManager();
}

/** 构筑规则与上限导出给界面/文档用 */
export const DECK_RULES = { DECK_SIZE, RIVER_SIZE, NAME_LIMIT, LEGEND_LIMIT };
