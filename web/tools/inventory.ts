/**
 * 实现盘点：哪些卡还没有效果实现。
 *
 * 口径与引擎一致 —— 引擎判定"能不能打"看的是 `EFFECTS[卡名]` 是否存在
 * （见 rules.ts 的 `!st.allowUnimplemented && EFFECTS[...] === undefined`），
 * 装备主动技则看 `ACTIVES[卡名]`。所以这里比 `CARDS` 与两者的并集，
 * 不再另立一份"已实现清单"。
 *
 * 用法：
 *   node dist/inv.mjs            → 总览（按子类型分组统计）
 *   node dist/inv.mjs 运势        → 只列带该关键词的卡，并标注实现状态
 */
import { CARDS } from '../data/cards';
import { IMPLEMENTED } from '../src/core/effects';

const filter = process.argv[2];
const pool = filter ? CARDS.filter((c) => c.kw.includes(filter)) : CARDS;
/*
 * 口径 = `IMPLEMENTED`（EFFECTS ∪ ACTIVES ∪ PREVENTS ∪ TRIGGERS）。
 * 不能只看 EFFECTS/ACTIVES：免疫窗口（无畏/乘风起…）和装备触发式响应
 * （伤心奇花/定风珠…）本来就没有 EFFECTS 条目，但它们**确实能打出**，
 * 只算前两张表会把它们误报成"未实现"。
 */
const hasImpl = (name: string) => IMPLEMENTED.has(name);
const missing = pool.filter((c) => !hasImpl(c.name));

if (filter) {
  console.log(`【${filter}】共 ${pool.length} 张，已实现 ${pool.length - missing.length} 张，未实现 ${missing.length} 张\n`);
  for (const c of pool) {
    const done = hasImpl(c.name);
    console.log(`${done ? '✓' : '✗'} ${c.name}｜${c.sub}${c.kw.length ? `｜${c.kw.join('/')}` : ''}`);
    console.log(`    ${c.text}`);
  }
} else {
  const bySub = new Map<string, typeof missing>();
  for (const c of missing) {
    const arr = bySub.get(c.sub) ?? [];
    arr.push(c);
    bySub.set(c.sub, arr);
  }
  console.log(`卡池 ${CARDS.length} 张，已实现 ${CARDS.length - missing.length} 张，未实现 ${missing.length} 张`);
  // 名字 + 卡面一起列出来：只看"每类还剩几张"没法安排下一批做哪些
  for (const [sub, list] of bySub) {
    console.log(`\n  ${sub}：${list.length} 张未实现`);
    for (const c of list) {
      console.log(`    · ${c.name}（${c.tier} 阶${c.kw.length ? `｜${c.kw.join('/')}` : ''}）`);
      console.log(`      ${c.text}`);
    }
  }
}
