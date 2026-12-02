/**
 * 字段登记表 —— 【风】【毒】【无效】这类"字段"归属。
 *
 * ## 判定规则（2026-10-19 设计者确认）
 *
 * > 「含风字段无效 说的就是卡名里含风的卡牌 比如神风 你只用搜索含风的 name」
 *
 * 所以字段不是单独一列数据，而是**从卡名派生**的：
 *
 * ```ts
 * hasField(cardName, '风') === cardName.includes('风')
 * ```
 *
 * 按这个规则扫 264 张卡：
 *
 * | 字段 | 卡名含该字的卡 | 数量 |
 * |---|---|---|
 * | 【风】 | 神风、惊风刃、狂风刃卷、流风回雪、奇异飓风、捕风捉影、好风借力、乘风起、疾风三刀、细风扶柳剑、朔风霰雪、随风潜夜、风不定、风卷残云、骤风纵云、定风珠、毒风冲灾宝杵 | 17 |
 * | 【毒】 | 巫毒娃娃、万毒菱华、僵毒、冰蟾毒息、南疆毒囊、毒燠苦、糜毒世、靡毒、毒风冲灾宝杵 | 9 |
 * | 【无效】 | 无效无效 | 1 |
 *
 * 派生而不是列名单，好处是**加新卡不用改这里**：卡名里带"风"就自动带【风】字段。
 *
 * ## ⚠ 派生规则的已知后果（两条，都记在这里备查）
 *
 * 1. **【毒风冲灾宝杵】同时带【风】和【毒】两个字段** —— 它的名字里两个字都有。
 *    这不是 bug，是名字使然；如果设计意图不是这样，需要额外排除规则。
 * 2. **【无效】字段全卡池只有【无效无效】自己一张**。而【无效无效】的余烬写的是
 *    「将**这张牌**和包含【无效】字段的一张牌除外」——需要第二张带【无效】的牌。
 *    牌堆里【无效无效】每方只有 1 张，所以这条余烬**目前不可能发动**。
 *    这不是实现的疏漏，是数据层面的死路，需要设计者决定：
 *    是给牌堆加一张同名卡、还是给别卡加"无效"字样、还是改卡面。
 *
 * ## 补充登记
 *
 * 名字里没有字段字、但设计上带字段的卡，加进 `FIELD_CARDS` 的显式集合。
 * 目前为空——现有字段全部能由卡名派生。
 */

/** 字段名 → 该字段在卡名里的"关键字" */
export const FIELD_TOKENS: Record<string, string> = {
  风: '风',
  毒: '毒',
  无效: '无效',
};

/**
 * 字段名 → 显式登记的卡名集合（补充：卡名里没有字段字、但设计上带字段的卡）。
 * 目前为空。加进来就能覆盖派生规则判不到的情况。
 */
export const FIELD_CARDS: Record<string, ReadonlySet<string>> = {
  风: new Set<string>([]),
  毒: new Set<string>([]),
  无效: new Set<string>([]),
};

/** 所有已登记字段名 */
export const FIELDS = Object.keys(FIELD_TOKENS);

/** 这张卡是否带有某个字段 */
export function hasField(cardName: string, field: string): boolean {
  if (FIELD_CARDS[field]?.has(cardName)) return true;
  const token = FIELD_TOKENS[field];
  return token != null && cardName.includes(token);
}

/** 某个字段目前覆盖到哪些卡（供文档、自检与测试） */
export function cardsWithField(allNames: Iterable<string>, field: string): string[] {
  return [...allNames].filter((n) => hasField(n, field));
}
