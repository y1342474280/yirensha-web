/**
 * 卡面半句切分（完整性清单的判据）。
 *
 * 只按句号/分号切，不按逗号切 —— 逗号两侧属于同一个"半句"，
 * 比如「一回合一次，自己牌效果被无效的场合才能发动」是一条完整条件。
 * 「共鸣：」「余烬：」保留在句子里，方便肉眼对回卡面。
 */

/** 去掉空白与句末标点，作为比对用的规范形 */
export function normalizeClause(s: string): string {
  return s.replace(/\s+/g, '').replace(/[。；]+$/g, '');
}

/** 把卡面正文切成若干半句（规范形，保持原顺序） */
export function splitCardText(text: string): string[] {
  return text
    .split(/[。；]/)
    .map(normalizeClause)
    .filter((s) => s.length > 0);
}
