/**
 * 卡牌悬浮大图的补充信息（类型 / 时机 / 关键词解释 / 札记 / 相关卡）。
 *
 * 这里只做「把已经存在的规则事实读给人看」，不产生任何新的规则判定：
 *  - 关键词解释与规则书 `ui/rules.ts` 的「效果词条」同一套说法
 *  - 时机直接问 `core/timing.ts` 的 `timingOf`
 *  - 相关卡按共同关键词 / 同子类在 `data/cards.ts` 里就近取
 *
 * 之所以单独放一个文件：`app.ts` 已经很大，这些是纯数据映射，与渲染无关。
 */

import { CARDS, CardDef } from '../../../data/cards';
import { KEYWORDS } from '../../core/deck';
import { timingOf } from '../../core/timing';

/** 关键词 → 一句解释（与规则书「效果词条」保持同一口径） */
export const KEYWORD_GLOSS: Record<string, string> = {
  禁制: '有额外使用条件，条件不满足不能打；被无效也不退已付的条件资源。',
  引渡: '从牌河顶拿指定张数进手牌。',
  共鸣: '这张牌待在牌河时会激活另一段效果。',
  占卜: '看牌堆顶若干张，可把其中任意张放到牌堆底，其余按你指定顺序放回顶部。',
  运势: '掷一次骰子，点数 ≥X 触发额外效果；加算在掷骰后进行。',
  余烬: '这张牌在墓地时可以主动发动一次额外效果。',
  易伤: '下一次受到的伤害提高 X 点，回合结束时清空。',
  瞬发: '每回合第一张不消耗灵能。',
  压轴: '灵能为 0 时打出不耗灵能；每回合全局只能用一次。',
  破甲: '造成的伤害无视免疫、减伤与护甲。',
  连击: '打出这张牌之前已用过别的牌，就获得额外效果。',
  护主: '宝具专属。在场时对手无法以攻击指定你的英雄。',
  不破: '宝具专属。耐久大于 1 时最多被打到 1；生效后词条移除。',
  帷幕: '宝具专属。无法成为对方法术牌的目标。',
  贯通: '对宝具的过量伤害双倍转移到对方英雄。',
  腐蚀: '破坏受到这次伤害的宝具；对武器无效。',
  迅捷: '下一次攻击不消耗灵能，不能叠加。',
  战技: '下一次攻击附带额外效果，可叠加，回合开始时移除。',
  回响: '使用后回到手牌并永久失去「回响」，同一张牌能用两次。',
  聚神: '可以额外多花 1 点灵能换取更强的效果。',
  圆满: '打出时若三类等阶全是 3 阶，获得额外效果。',
};

/** 卡牌子类 → 一句定位（界面札记用，非官方设定文学） */
const SUB_NOTE: Record<string, string> = {
  吟唱: '需要主动铺开的基本盘，靠等阶与灵能换稳定收益。',
  速攻: '接在别人的动作后面抢节奏，是最常见的连锁起手式。',
  反制: '专门用来打断对手，留到最后一步再交往往更值。',
  武器: '给英雄本体加攻击的手段，耐久就是它的寿命。',
  宝具: '常驻场上的护身与资源件，槽位紧张时要挑最合适的那一件。',
  增益: '给自己滚雪球的持续效果，越早落地越赚。',
  减益: '压在对手头上的负担，注意它同样占一个状态格。',
  中性: '功能直接，按局面决定什么时候交。',
};

const TYPE_NOTE: Record<string, string> = {
  法术: '一次性结算，效果处理完进墓地。',
  装备: '上场后常驻，武器进武器槽、宝具进宝具槽。',
  状态: '上场后按持续回合倒数，归零时进墓地。',
};

export interface TimingInfo {
  label: string;
  detail: string;
}

/** 发动时机的人话版本（主动 / 响应 / 限定具体时点） */
export function timingInfo(name: string): TimingInfo {
  const t = timingOf(name);
  if (!t.proactive) {
    const detail = [t.why ?? '只能在卡面写明的时机发动'];
    if (t.at) detail.push('这个时机由阶段或事件触发，错过就要等下一次。');
    if (t.respond) detail.push('也可以作为连锁响应接在速度允许的连锁后。');
    return { label: '响应 · 特定时机', detail: detail.join('') };
  }
  if (t.respond) {
    return {
      label: '主动 / 响应',
      detail: '出牌阶段可以主动打出；也能作为连锁响应接在速度允许的连锁后。',
    };
  }
  return { label: '主动 · 出牌阶段', detail: '在自己回合的出牌阶段主动打出。' };
}

/** 札记：类型定位 + 子类定位 + 等阶门槛（全部来自卡面与规则书） */
export function cardNote(d: CardDef): string[] {
  const out: string[] = [];
  const type = TYPE_NOTE[d.type];
  if (type) out.push(type);
  const sub = SUB_NOTE[d.sub];
  if (sub) out.push(sub);
  out.push(`需要${d.type}等阶 ≥ ${d.tier} 才能打出，基础消耗 1 点灵能。`);
  return out;
}

/**
 * 相关卡：优先共同关键词多的，其次同子类，最后同类型。
 * 返回 defId（即 CARDS 下标），最多 `limit` 张。
 */
export function relatedCards(id: number, limit = 6): number[] {
  const base = CARDS[id];
  if (!base) return [];
  const kw = new Set(base.kw);
  const scored: { id: number; score: number; tierGap: number }[] = [];
  CARDS.forEach((c, i) => {
    if (i === id) return;
    let score = 0;
    for (const k of c.kw) if (kw.has(k)) score += 3;
    if (c.sub === base.sub) score += 2;
    if (c.type === base.type) score += 1;
    if (score <= 1) return;
    scored.push({ id: i, score, tierGap: Math.abs(c.tier - base.tier) });
  });
  scored.sort((a, b) => b.score - a.score || a.tierGap - b.tierGap || a.id - b.id);
  return scored.slice(0, limit).map((s) => s.id);
}

/** 卡池里所有关键词（按 core 的顺序，保证与筛选项一致） */
export const GLOSS_KEYWORDS: readonly string[] = KEYWORDS;
