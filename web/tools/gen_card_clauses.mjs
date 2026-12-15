#!/usr/bin/env node
/**
 * 生成 `src/core/cards/legacyClauses.ts`（未迁移卡的卡面半句基线）。
 *
 * 用法（在 web/ 下）：npm run cards:clauses
 *
 * 只允许缩小：迁移一张卡就把它的模块登记进 cards/index.ts，再重跑本脚本，
 * 该卡会从基线里消失；`LEGACY_CLAUSE_TOTAL` 随之下调，作为"基线只减不增"的闸门。
 */

import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const result = await build({
  stdin: {
    contents: `
import { CARDS } from '../../../data/cards';
import { CARD_MODULES } from './index';
import { splitCardText } from './clauses';

const migrated = new Set(CARD_MODULES.map((m) => m.name));
const map = {};
let total = 0;
for (const d of CARDS) {
  if (migrated.has(d.name)) continue;
  const segs = splitCardText(d.text);
  map[d.name] = segs;
  total += segs.length;
}
globalThis.__CARD_CLAUSES__ = { map, total, cards: CARDS.length, migrated: [...migrated] };
`,
    resolveDir: path.join(root, 'src/core/cards'),
    sourcefile: 'gen-card-clauses.ts',
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  logLevel: 'warning',
});

const code = result.outputFiles[0].text;
await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const data = globalThis.__CARD_CLAUSES__;
if (!data) throw new Error('生成失败：没拿到卡面数据');

const target = path.join(root, 'src/core/cards/legacyClauses.ts');

/*
 * R3：基线只允许缩小。
 * 迁移一张卡 → 该卡从基线消失（句数下降），允许；
 * 往卡表加新卡/给卡面加句子 → 句数上升，拒绝生成 —— 必须写卡模块，
 * 不能让"未逐句核对"的池子悄悄变大。
 */
if (fs.existsSync(target)) {
  const prev = fs.readFileSync(target, 'utf8');
  const m = prev.match(/LEGACY_CLAUSE_TOTAL\s*=\s*(\d+)/);
  if (m) {
    const oldTotal = Number(m[1]);
    if (data.total > oldTotal) {
      console.error(
        `[拒绝生成] 新基线半句数 ${data.total} > 旧值 ${oldTotal}。\n` +
          `legacy 基线只允许缩小：新增卡/新增卡面半句必须写成 cards/pilot/ 模块，` +
          `而不是扩大"未逐句核对"的基线。`,
      );
      process.exit(1);
    }
  }
}

const entries = Object.entries(data.map)
  .map(([name, segs]) => `  ${JSON.stringify(name)}: ${JSON.stringify(segs)},`)
  .join('\n');

const content = `/**
 * 未迁移卡的卡面半句基线（生成物，不要手改）。
 *
 * 生成：cd web && npm run cards:clauses
 * 语义：\`Record<卡名, 卡面半句[]>\`。审计（\`cards/audit.ts\`）要求：
 *  - 卡表里每张卡要么有卡模块，要么在这里逐句登记；
 *  - 这里登记的半句必须与该卡当前卡面完全一致（卡面改了必须重生成/迁移）；
 *  - 总句数只允许缩小（\`LEGACY_CLAUSE_TOTAL\` 是上限闸门）。
 *
 * 迁移一张卡 = 写模块 + 登记进 \`cards/index.ts\` + 重跑生成脚本。
 */

export const LEGACY_CLAUSES: Record<string, string[]> = {
${entries}
};

/** 生成时的基线半句总数（只允许缩小） */
export const LEGACY_CLAUSE_TOTAL = ${data.total};
`;

fs.writeFileSync(target, content);
console.log(
  `legacyClauses.ts：${Object.keys(data.map).length} 张未迁移卡 / ${data.total} 个半句 ` +
    `（卡表 ${data.cards} 张，已迁移 ${data.migrated.length} 张：${data.migrated.join('、')}）`,
);
