/**
 * 卡面完整性清单审计（P1 第一阶段新增的"防漏"检查）。
 *
 * 判定口径：
 *  ① 已迁移的卡：卡面的**每个半句**都必须在该卡模块的 `clauses` 里显式声明
 *     （`implemented` + 挂载点，或 `none`）—— 少一句就报错；
 *     反过来，声明了卡面里没有的句子也报错（防止卡面改了、清单没跟上）。
 *  ② 未迁移的卡：必须在 `legacyClauses.ts` 的基线里逐句登记。基线是生成物，
 *     只允许缩小；卡面半句与基线不一致（卡面改了）也报错。
 *  ③ 每张卡必须被上面两者之一覆盖 —— 新卡既没模块也没基线 → 报错。
 *
 * 这个检查跑在 `npm test` 里；`auditCardModules()` 返回问题列表而不是抛异常，
 * 便于测试构造反例（少声明一句必须能被抓出来）。
 */

import { CARDS } from '../../../data/cards';
import type { CardDef } from '../../../data/cards';
import { splitCardText, normalizeClause } from './clauses';
import { CARD_MODULES } from './index';
import { LEGACY_CLAUSES, LEGACY_CLAUSE_TOTAL } from './legacyClauses';
import type { CardModule, MountPoint } from './spec';

export interface ClauseIssue {
  card: string;
  problem: string;
}

/** 关键词声明可以是一条半句里并列多个词条（如「压轴，回响」），按标点拆开 */
function keywordTokens(text: string): string[] {
  return normalizeClause(text)
    .split(/[，,、/]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 挂载点自证：声明 `implemented` 就必须真的有对应成员。
 * `keyword` 由下面单独的 kw 守卫校验（引擎统一实现，模块里没有成员）。
 */
function hasMount(m: CardModule, mount: MountPoint): boolean {
  switch (mount) {
    case 'main':
      return m.main != null;
    case 'resonance':
      return m.resonance != null;
    case 'ember':
      return m.ember != null;
    case 'passive':
      return m.passive != null;
    case 'leave':
      return m.leave != null;
    case 'timing':
      return (
        m.timing != null &&
        (m.timing.profile != null ||
          m.timing.trigger != null ||
          m.timing.prevent != null ||
          m.timing.active != null ||
          m.timing.enterField != null)
      );
    case 'requirement':
      return m.requirement != null;
    case 'keyword':
      return true;
  }
}

export function auditCardModules(
  cards: readonly (Pick<CardDef, 'name' | 'text'> & { kw?: readonly string[] })[] = CARDS,
  modules: readonly CardModule[] = CARD_MODULES,
  legacy: Record<string, string[]> = LEGACY_CLAUSES,
): ClauseIssue[] {
  const issues: ClauseIssue[] = [];
  const byName = new Map(cards.map((c) => [c.name, c]));
  const modNames = new Set<string>();

  // ① 已迁移的卡：逐半句核对
  for (const m of modules) {
    if (modNames.has(m.name)) {
      issues.push({ card: m.name, problem: '同一张卡登记了多个模块' });
      continue;
    }
    modNames.add(m.name);
    if (legacy[m.name]) {
      issues.push({ card: m.name, problem: '已迁入模块，但仍留在 legacy 基线里' });
    }
    const card = byName.get(m.name);
    if (!card) {
      issues.push({ card: m.name, problem: '模块存在，但卡表里没有这张卡' });
      continue;
    }
    const segs = splitCardText(card.text);
    const declared = new Set<string>();
    const kwSet = new Set(card.kw ?? []);
    const declaredKw = new Set<string>();
    for (const cl of m.clauses) {
      const t = normalizeClause(cl.text);
      if (!t) {
        issues.push({ card: m.name, problem: '存在空的半句声明' });
        continue;
      }
      if (declared.has(t)) {
        issues.push({ card: m.name, problem: `半句重复声明：${t}` });
      }
      declared.add(t);
      if (!segs.includes(t)) {
        issues.push({ card: m.name, problem: `声明的半句在卡面里不存在：${t}` });
      }
      if (cl.status === 'implemented' && !cl.mount) {
        issues.push({ card: m.name, problem: `声明为已实现但没写挂载点：${t}` });
      }
      if (cl.status === 'implemented' && cl.mount && !hasMount(m, cl.mount)) {
        issues.push({
          card: m.name,
          problem: `挂载点自证失败：声明 ${cl.mount}，但模块没有对应成员：${t}`,
        });
      }
      if (cl.status === 'none' && cl.mount) {
        issues.push({ card: m.name, problem: `声明为 none 却写了挂载点：${t}` });
      }
      // keyword 守卫：声明文本必须是卡表 kw 的真实成员。
      if (cl.mount === 'keyword') {
        for (const k of keywordTokens(cl.text)) {
          declaredKw.add(k);
          if (!kwSet.has(k)) {
            issues.push({ card: m.name, problem: `声明了卡面没有的词条：${k}` });
          }
        }
      }
    }
    // 反向：卡表里的每个 kw 都必须被声明（keyword 挂载点或对应半句）。
    for (const k of kwSet) {
      if (declaredKw.has(k)) continue;
      if (m.clauses.some((cl) => cl.mount !== 'keyword' && normalizeClause(cl.text).includes(k))) {
        continue;
      }
      issues.push({ card: m.name, problem: `未声明的词条：${k}` });
    }
    for (const s of segs) {
      if (!declared.has(s)) {
        issues.push({ card: m.name, problem: `未声明的半句：${s}` });
      }
    }
  }

  // ② 未迁移的卡：与基线逐句对齐
  let legacyTotal = 0;
  for (const [name, list] of Object.entries(legacy)) {
    const card = byName.get(name);
    if (!card) {
      issues.push({ card: name, problem: 'legacy 基线里有卡表不存在的卡' });
      continue;
    }
    if (modNames.has(name)) continue; // 已在 ① 报过
    const segs = splitCardText(card.text);
    const base = list.map(normalizeClause);
    legacyTotal += base.length;
    if (base.length !== segs.length || base.some((s, i) => s !== segs[i])) {
      issues.push({
        card: name,
        problem: `卡面半句与 legacy 基线不一致（卡面 ${segs.length} 句 / 基线 ${base.length} 句），请重新生成基线或迁移此卡`,
      });
    }
  }

  // ③ 每张卡都必须被覆盖
  for (const c of cards) {
    if (!modNames.has(c.name) && !legacy[c.name]) {
      issues.push({ card: c.name, problem: '既没有卡模块，也没有登记进 legacy 基线' });
    }
  }

  // ④ 基线只允许缩小（常量必须与基线当前句数一致；增长一律失败）
  if (legacyTotal !== LEGACY_CLAUSE_TOTAL) {
    issues.push({
      card: '(基线)',
      problem:
        `legacy 半句数 ${legacyTotal} ≠ 记录的 ${LEGACY_CLAUSE_TOTAL}：基线只允许缩小，` +
        `缩小后须同步下调常量（npm run cards:clauses）；新增半句必须走模块声明`,
    });
  }

  return issues;
}

export function formatCardIssues(issues: readonly ClauseIssue[]): string {
  return issues.map((i) => `【${i.card}】${i.problem}`).join('\n');
}
