/**
 * 三套预设对战卡组（用户 2026-12-04：「提供三套默认不同风格的卡组」）。
 *
 * 用途：新玩家没有合法对战卡组时，在大厅/房间拦截页一键导入并直接开局。
 * 这里只写「卡名 + 英雄」，defId 由 CARDS 现查；导出前统一过
 * `deckComplete` —— 规则校验仍然只有 core/deck 一份（见 deck.ts 头注释）。
 *
 * 三套风格：
 *   1. 星火燎原 · 白起   —— 法术直伤 / 自损换爆发（浴血：每损失 10 生命法术伤害 +1）
 *   2. 兵甲森然 · 鲁班   —— 武器宝具堆叠（机巧：宝具槽 +2、装备当速攻打出）
 *   3. 占卜问天 · 祖冲之 —— 占卜 + 牌河引渡 + 反制控场（九玄：开局牌顶 4 张进牌河）
 *
 * 构筑约束（deck.ts）：牌堆恰 30、牌河恰 5；同名（牌堆+牌河）≤ 2；
 * 传说卡（卡名带「·」）≤ 1。三套都按「法术 / 装备 / 状态」三类都带一点来配，
 * 因为升阶只能抬最低的那一类 —— 偏科会卡住自己的高阶牌。
 */

import { CARDS } from '../../data/cards';
import { DeckSpec, deckComplete, encodeDeckCode } from './deck';
import { isHero } from './heroes';

export interface PresetDeck {
  /** 稳定 id（localStorage / 按钮用） */
  id: string;
  /** 卡组名 */
  name: string;
  /** 一句话风格 */
  style: string;
  /** 绑定英雄 */
  hero: string;
  /** 牌堆 30 张（卡名，可重复） */
  deck: string[];
  /** 牌河 5 张（卡名，顺序即牌河顺序） */
  river: string[];
}

export const PRESETS: PresetDeck[] = [
  {
    id: 'preset-burn',
    name: '星火燎原',
    style: '法术直伤 · 自损换爆发',
    hero: '白起',
    deck: [
      // 法术 22：直伤 + 过牌 + 少量反制
      '星陨', '星陨',
      '星尘祈愿',
      '浮光掠影', '浮光掠影',
      '惊风刃',
      '枯荣乙木神光',
      '损魂烧命',
      '焚心断念',
      '痛觉残留',
      '鲜血革命',
      '斗转星移',
      '反复',
      '长考', '长考',
      '分岔路口',
      '命运预兆',
      '净化',
      '卸力',
      '神风',
      '无效无效',
      '妙手空空',
      // 装备 3：吸血 + 续航
      '饮血剑',
      '伤心奇花',
      '不语钟',
      // 状态 5：蓄势增伤 + 减伤 + 给对手挂减益
      '蓄势',
      '生生流转',
      '安如山',
      '终焉之刻',
      '妙品莲花',
    ],
    // 牌河：星尘祈愿的「共鸣」在牌河里给星陨永久 +4
    river: ['星尘祈愿', '惊风刃', '鲜血革命', '损魂烧命', '枯荣乙木神光'],
  },
  {
    id: 'preset-armor',
    name: '兵甲森然',
    style: '武器宝具堆叠 · 装备流',
    hero: '鲁班',
    deck: [
      // 装备 12（无限武装要求套牌内有 6 种不同装备）
      '饮血剑',
      '聚能法杖',
      '万宝槌',
      '不语钟',
      '伤心奇花',
      '占星宝珠',
      '福星',
      '百辟刀',
      '细风扶柳剑',
      '唤魂铃',
      '万宝符',
      '月下美人',
      // 状态 4
      '无限武装',
      '蓄势',
      '天佑',
      '安如山',
      // 法术 14：装备配套 + 过牌 + 反制
      '燕筑垒', '燕筑垒',
      '大海捞针',
      '锤炼',
      '精心保养',
      '巧夺天工',
      '长考', '长考',
      '浮光掠影',
      '净化',
      '卸力',
      '神风',
      '惊风刃',
      '妙手空空',
    ],
    // 牌河：百辟刀 / 唤魂铃 / 月下美人 / 饮血剑 都能被「燕筑垒」洗回牌组
    river: ['百辟刀', '唤魂铃', '无限武装', '月下美人', '饮血剑'],
  },
  {
    id: 'preset-divine',
    name: '占卜问天',
    style: '占卜引渡 · 反制控场',
    hero: '祖冲之',
    deck: [
      // 法术 25：占卜 / 运势 / 反制 / 破坏对手手牌
      '命运预兆', '命运预兆',
      '分岔路口', '分岔路口',
      '长考', '长考',
      '编织命运',
      '妙手空空', '妙手空空',
      '偷梁换柱',
      '净化',
      '卸力', '卸力',
      '无效无效',
      '神风',
      '不可大意',
      '伏兵',
      '收之桑榆',
      '波动命运',
      '龟甲奇占',
      '上上签',
      '下下签',
      '袖里乾坤',
      '料敌先机',
      '万全之策',
      // 装备 2
      '占星宝珠',
      '不语钟',
      // 状态 3
      '问卦',
      '破魔封禁',
      '巫毒娃娃',
    ],
    // 牌河：祖冲之「九玄」开局把牌顶 4 张塞进牌河，这里放最想被引渡的牌
    river: ['编织命运', '神风', '不可大意', '偷梁换柱', '上上签'],
  },
];

/** 卡名 → defId（找不到返回 undefined） */
function idOf(name: string): number | undefined {
  return CARDS.find((c) => c.name === name)?.id;
}

export interface ResolvedPreset {
  preset: PresetDeck;
  spec: DeckSpec | null;
  /** 卡组码（spec 合法时才有） */
  code: string;
  /** 校验失败原因（ok 时为空串） */
  why: string;
}

/** 预设 → DeckSpec + 校验结果；卡名写错 / 张数不对都会在这里暴露 */
export function resolvePreset(p: PresetDeck): ResolvedPreset {
  const missing = [...p.deck, ...p.river].filter((n) => idOf(n) === undefined);
  if (missing.length > 0) {
    return { preset: p, spec: null, code: '', why: `预设卡组里有不存在的卡：${missing.join('、')}` };
  }
  const spec: DeckSpec = {
    deck: p.deck.map((n) => idOf(n)!),
    river: p.river.map((n) => idOf(n)!),
    hero: p.hero,
  };
  if (!isHero(p.hero)) {
    return { preset: p, spec, code: '', why: `预设英雄不存在：${p.hero}` };
  }
  const chk = deckComplete(spec);
  return { preset: p, spec, code: chk.ok ? encodeDeckCode(spec) : '', why: chk.why };
}

/** 全部预设的解析结果（按声明顺序） */
export function resolvePresets(): ResolvedPreset[] {
  return PRESETS.map(resolvePreset);
}

/** 按 id 取一份已解析的预设；没有或非法 → null */
export function presetById(id: string): ResolvedPreset | null {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) return null;
  const r = resolvePreset(p);
  return r.spec && !r.why ? r : null;
}
