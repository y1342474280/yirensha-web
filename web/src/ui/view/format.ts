/**
 * 视图层共用格式化：转义、关键字、等阶、卡牌子类、内联图标。
 *
 * 只做字符串处理，不读全局状态 —— 组件函数因此可以在截图/测试里单独调用。
 */

export const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 卡面关键字（与卡组筛选共用一份词表，避免两处漂移）。 */
export function kwd(text: string, keywords: string[]): string {
  const re = new RegExp(`(${keywords.join('|')})`, 'g');
  return esc(text).replace(re, '<b class="kwb">$1</b>');
}

/**
 * 引擎文案 → 界面文案。引擎日志里写死的 P0/P1 与 `40HP` 不能直接露给玩家：
 *   · P0/P1 → 先手/后手（战报是共屏信息，不做「我方/对手」视角区分）
 *   · 40HP / 40 HP → 40 生命
 * 所有来自 core 的日志、标签都走这一个函数，避免各屏各写一套替换。
 */
export function cnLog(line: string): string {
  return line
    .replace(/P0/g, '先手')
    .replace(/P1/g, '后手')
    .replace(/(\d+)\s*HP/g, '$1 生命')
    .replace(/\bHP\b/g, '生命');
}

/** 「1/1/0」→「法术1·装备1·状态0」 */
export function prettyTiers(s: string): string {
  return s.replace(/(\d+)\/(\d+)\/(\d+)/g, '法术$1·装备$2·状态$3');
}

/** 战报里的等阶徽章 */
export function prettyTiersHtml(s: string): string {
  return s.replace(
    /(\d+)\/(\d+)\/(\d+)/g,
    '<span class="ltier"><i>法</i><b>$1</b><i>装</i><b>$2</b><i>态</i><b>$3</b></span>',
  );
}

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

export const subClass = (sub: string): string => SUB_CLASS[sub] ?? 'sub-neutral';

export const CATEGORY_LABEL: Record<string, string> = {
  spell: '法术',
  equip: '装备',
  status: '状态',
};

export const CATEGORY_SEAL: Record<string, string> = {
  spell: '法',
  equip: '装',
  status: '态',
};

/** 16–20px 线性图标，统一 currentColor。 */
export const ICON = {
  rules:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15.5H6.5A2.5 2.5 0 0 0 4 21z"/><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20"/><path d="M8 7h8M8 10.5h5"/></svg>',
  timing:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 1.8"/></svg>',
  log: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h11l3 3v13H5z"/><path d="M8 9h8M8 12.5h8M8 16h5"/></svg>',
  close:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  attack:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l7-7M14 4l6 6-3.5 3.5-6-6z"/><path d="M4 14l6 6"/></svg>',
  end: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12M6 21h12M8 3c0 4 8 6 8 9s-8 5-8 9M16 3c0 4-8 6-8 9s8 5 8 9"/></svg>',
  deck: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="12" height="16" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/></svg>',
  grave:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v9M8 8l4 4 4-4"/><path d="M5 14v6h14v-6"/></svg>',
  banish:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M6.5 6.5l11 11"/></svg>',
  river:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9c3-2 6 2 9 0s6 2 9 0M3 15c3-2 6 2 9 0s6 2 9 0"/></svg>',
  rotate:
    '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="16" y="8" width="16" height="30" rx="3"/><path d="M8 30a16 16 0 0 0 26 7"/><path d="M40 18a16 16 0 0 0-6-5"/><path d="M34 8v6h-6"/></svg>',
  hand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4h10v16l-5-3-5 3z"/></svg>',
} as const;
