/**
 * 卡组构筑与卡组码（用户 2026-10-21 规则）。
 *
 * 纯函数模块：浏览器（构筑界面）、引擎（开局装牌）、服务器（联机校验）
 * 三方共用同一套规则与编解码 —— 校验只写一份，作弊与界面各走各的绕不过去。
 *
 * 构筑规则：
 *  1. 牌堆恰 30 张（无序）、牌河恰 5 张（有序），不多不少
 *  2. 同名卡（牌堆 + 牌河合计）≤ 2 张
 *  3. 传说卡（卡名带「·」，如 万法归流·恨江去）≤ 1 张
 *
 * 卡组码（copy-paste 友好，纯 [0-9a-z-|] 字符集）：
 *   YRD2-<英雄位>-<牌堆>|<牌河>
 *   英雄位 = 1 位 base36（英雄在 heroList() 里的下标；`z` = 未绑定英雄）
 *   牌堆段 = 每张「2 位 base36 defId + 1 位 base36 张数」按 defId 升序拼接
 *   牌河段 = 每张「2 位 base36 defId」按**牌河顺序**拼接（恰 5 张 = 10 字符）
 * 固定宽度免分隔符；版本前缀保证以后能换格式。
 *
 * 2026-10-21 用户裁定：**英雄绑定在卡组上**，每个卡组必须绑一个英雄
 * 才能当对战卡组。联机时服务器只能拿到卡组码，所以英雄必须进码里 ——
 * 否则对手那边算出来的血量/攻击力跟你本地看到的不一样。
 */

import { CARDS, CardDef } from '../../data/cards';
import { heroList, isHero } from './heroes';

/** 卡组码版本前缀（换格式时递增） */
export const DECK_CODE_PREFIX = 'YRD2-';
/** 上一版前缀（不带英雄）—— 只读兼容，导入后要求补绑英雄 */
export const DECK_CODE_PREFIX_V1 = 'YRD1-';
/** 未绑定英雄的占位字符 */
export const HERO_NONE = 'z';
export const DECK_SIZE = 30;
export const RIVER_SIZE = 5;

/** 同名卡上限（传说卡走 LEGEND_LIMIT） */
export const NAME_LIMIT = 2;
/** 传说卡同名上限 */
export const LEGEND_LIMIT = 1;

/**
 * 卡面关键字（用户 2026-10-21 清单）：效果文本加粗 + 构筑界面关键字筛选用。
 * UI 的 kwd() 与卡组管理器的筛选器共用这一份。
 */
export const KEYWORDS = [
  '辎重', '禁制', '共鸣', '余烬', '瞬发', '压轴', '破甲', '连击', '护主', '不破',
  '帷幕', '贯通', '腐蚀', '迅捷', '战技', '回响', '聚神', '圆满', '引渡', '占卜',
  '运势', '易伤',
] as const;

/** 传说卡判定：卡名带「·」 */
export const isLegendary = (name: string): boolean => name.includes('·');

/** 一张卡组 = 牌堆（无序）+ 牌河（有序）+ 绑定的英雄；都记 defId */
export interface DeckSpec {
  /** 30 个 defId，顺序无关（开局会洗） */
  deck: number[];
  /** 5 个 defId，**顺序即牌河顺序**（开局按此摆放，不洗） */
  river: number[];
  /**
   * 绑定的英雄名（见 heroes.ts）。
   *
   * 可选类型只是为了兼容"还没绑英雄"的草稿态；能当对战卡组的前提是
   * `deckComplete(spec).ok`，那里面强制要求它有值。
   */
  hero?: string;
}

export interface DeckCheck {
  ok: boolean;
  why: string;
}

/** defId → 卡定义；越界返回 undefined */
export function defOfId(id: number): CardDef | undefined {
  return Number.isInteger(id) && id >= 0 && id < CARDS.length ? CARDS[id] : undefined;
}

/**
 * 卡组合法性（规则 1/2/3）。
 * 空 why = 合法；否则给玩家看的中文原因。
 */
export function validateDeck(spec: DeckSpec): DeckCheck {
  if (!Array.isArray(spec.deck) || !Array.isArray(spec.river)) {
    return { ok: false, why: '卡组数据损坏' };
  }
  if (spec.deck.length !== DECK_SIZE) {
    return { ok: false, why: `牌堆必须恰 ${DECK_SIZE} 张（当前 ${spec.deck.length}）` };
  }
  if (spec.river.length !== RIVER_SIZE) {
    return { ok: false, why: `牌河必须恰 ${RIVER_SIZE} 张（当前 ${spec.river.length}）` };
  }
  const counts = new Map<string, number>();
  for (const id of [...spec.deck, ...spec.river]) {
    const def = defOfId(id);
    if (!def) return { ok: false, why: `不存在的卡牌（id ${id}）` };
    counts.set(def.name, (counts.get(def.name) ?? 0) + 1);
  }
  for (const [name, n] of counts) {
    const limit = isLegendary(name) ? LEGEND_LIMIT : NAME_LIMIT;
    if (n > limit) {
      return { ok: false, why: `【${name}】${isLegendary(name) ? '是传说卡，只能带 1 张' : `同名最多 ${NAME_LIMIT} 张`}（当前 ${n}）` };
    }
  }
  return { ok: true, why: '' };
}

/**
 * 「能不能当对战卡组」的完整判定 = 卡组合法 + 已绑定英雄。
 *
 * 与 `validateDeck` 分开的理由：导入旧卡组码（YRD1，不带英雄）时必须
 * **先能导进来**，再提示补绑英雄；如果导入端就用完整判定，旧码会直接
 * 报"格式非法"，玩家手里攒的卡组全废。
 */
export function deckComplete(spec: DeckSpec): DeckCheck {
  const v = validateDeck(spec);
  if (!v.ok) return v;
  if (!isHero(spec.hero)) {
    return { ok: false, why: '未绑定英雄（每个卡组必须选一个英雄才能对战）' };
  }
  return { ok: true, why: '' };
}

/**
 * 追加检查：往某区域加一张卡之前调用。
 * 返回错误原因（null = 可以加）。UI 靠它置灰按钮；服务器不靠它（整组 validateDeck）。
 */
export function checkAdd(spec: DeckSpec, id: number, zone: 'deck' | 'river'): DeckCheck {
  const def = defOfId(id);
  if (!def) return { ok: false, why: '不存在的卡牌' };
  if (zone === 'deck' && spec.deck.length >= DECK_SIZE) {
    return { ok: false, why: `牌堆已满 ${DECK_SIZE} 张` };
  }
  if (zone === 'river' && spec.river.length >= RIVER_SIZE) {
    return { ok: false, why: `牌河已满 ${RIVER_SIZE} 张` };
  }
  const n = [...spec.deck, ...spec.river].filter((x) => defOfId(x)?.name === def.name).length;
  const limit = isLegendary(def.name) ? LEGEND_LIMIT : NAME_LIMIT;
  if (n >= limit) {
    return {
      ok: false,
      why: `【${def.name}】${isLegendary(def.name) ? '是传说卡，只能带 1 张' : `同名最多 ${NAME_LIMIT} 张`}`,
    };
  }
  return { ok: true, why: '' };
}

// ---------------------------------------------------------------- 卡组码

const B36 = '0123456789abcdefghijklmnopqrstuvwxyz';
const pad36 = (n: number, width: number): string => n.toString(36).padStart(width, '0');

function read36(s: string): number {
  let v = 0;
  for (const ch of s) {
    const d = B36.indexOf(ch);
    if (d < 0) return NaN;
    v = v * 36 + d;
  }
  return v;
}

/**
 * 编码为卡组码。不要求卡组合法（草稿也能导出备份），
 * 但导入端会整组校验 —— 非法码导得出去、导不进来。
 */
export function encodeDeckCode(spec: DeckSpec): string {
  const counts = new Map<number, number>();
  for (const id of spec.deck) counts.set(id, (counts.get(id) ?? 0) + 1);
  const deckPart = [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, n]) => pad36(id, 2) + pad36(n, 1))
    .join('');
  const riverPart = spec.river.map((id) => pad36(id, 2)).join('');
  return DECK_CODE_PREFIX + heroChar(spec.hero) + '-' + deckPart + '|' + riverPart;
}

/** 英雄名 → 卡组码里的 1 位字符（未知/未绑 = `z`） */
function heroChar(hero: string | undefined): string {
  const i = heroList().indexOf(hero ?? '');
  return i < 0 ? HERO_NONE : pad36(i, 1);
}

/** 卡组码里的 1 位字符 → 英雄名（`z`/越界 = undefined） */
function heroFromChar(ch: string): string | undefined {
  if (ch === HERO_NONE) return undefined;
  const i = read36(ch);
  return Number.isInteger(i) ? heroList()[i] : undefined;
}

/**
 * 解码卡组码（结构层）。返回 null = 格式非法（前缀/字符/长度/计数）。
 * 解码成功不代表合法卡组 —— 规则校验用 validateDeck。
 *
 * 同时接受 YRD2（带英雄）与 YRD1（旧码，无英雄 → `hero` 为 undefined）。
 */
export function decodeDeckCode(code: string): DeckSpec | null {
  const s = (code ?? '').trim();
  let body: string;
  let hero: string | undefined;
  if (s.startsWith(DECK_CODE_PREFIX)) {
    const rest = s.slice(DECK_CODE_PREFIX.length);
    const dash = rest.indexOf('-');
    if (dash !== 1) return null;
    hero = heroFromChar(rest.slice(0, 1));
    if (hero === undefined && rest.slice(0, 1) !== HERO_NONE) return null;
    body = rest.slice(2);
  } else if (s.startsWith(DECK_CODE_PREFIX_V1)) {
    body = s.slice(DECK_CODE_PREFIX_V1.length);
  } else {
    return null;
  }
  const sep = body.indexOf('|');
  if (sep < 0) return null;
  const deckPart = body.slice(0, sep);
  const riverPart = body.slice(sep + 1);
  if (deckPart.length === 0 || deckPart.length % 3 !== 0) return null;
  if (riverPart.length !== RIVER_SIZE * 2) return null;
  if (!/^[0-9a-z]+$/.test(deckPart) || !/^[0-9a-z]+$/.test(riverPart)) return null;
  const deck: number[] = [];
  for (let i = 0; i < deckPart.length; i += 3) {
    const id = read36(deckPart.slice(i, i + 2));
    const n = read36(deckPart.slice(i + 2, i + 3));
    if (!Number.isInteger(id) || !Number.isInteger(n) || n < 1) return null;
    for (let k = 0; k < n; k++) deck.push(id);
  }
  const river: number[] = [];
  for (let i = 0; i < riverPart.length; i += 2) {
    const id = read36(riverPart.slice(i, i + 2));
    if (!Number.isInteger(id)) return null;
    river.push(id);
  }
  return { deck, river, hero };
}

/** 导入入口：结构解码 + 规则校验一把过 */
export function tryImportCode(code: string): { ok: boolean; spec: DeckSpec | null; why: string } {
  const spec = decodeDeckCode(code);
  if (!spec) return { ok: false, spec: null, why: '卡组码格式非法（复制完整了么？）' };
  const v = validateDeck(spec);
  if (!v.ok) return { ok: false, spec: null, why: v.why };
  return { ok: true, spec, why: '' };
}

/** defId 列表 → 卡名列表（Engine.makeCard 吃卡名）；无效 id 跳过 */
export function specToNames(spec: DeckSpec): { deck: string[]; river: string[] } {
  const names = (ids: number[]): string[] =>
    ids.map((id) => defOfId(id)?.name).filter((n): n is string => n != null);
  return { deck: names(spec.deck), river: names(spec.river) };
}
