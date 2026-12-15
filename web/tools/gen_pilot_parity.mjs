#!/usr/bin/env node
/**
 * 生成 `tests/pilotParity.baseline.ts`（试点卡行为基线）。
 *
 * ⚠ 只在两轮改动之间跑：它记录的是"当前代码的行为"。
 *   - 迁移时：改动**之前**录，用来证明迁移没改行为；
 *   - 语义修复时：改动**之后**重录，并在提交里逐条说明基线漂移是
 *     哪条卡面语义带来的（例如"穷兵黩武 1,1,2,2 → 1,2,3"）。
 *   无说明的重录会让对照失去意义。
 *
 * 用法（在 web/ 下）：npm run parity:rec
 */

import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const result = await build({
  entryPoints: [path.join(root, 'tests/pilotParity.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  logLevel: 'warning',
});

const code = result.outputFiles[0].text;
const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const snaps = await mod.pilotSnapshots();

const content = `/**
 * 试点卡行为基线。
 *
 * ⚠ 生成物：由 \`npm run parity:rec\` 生成，不要手改。
 * 迁移轮次录一次（证明迁移未改行为）；之后每轮**语义修复**在修复后重录，
 * 基线漂移必须在提交说明里逐条对应到卡面原文。
 * \`npm test\` 会逐字段比对 —— 未解释的差异都是行为回归。
 */

import type { ScenarioSnap } from './pilotParity';

export const PILOT_PARITY_BASELINE: ScenarioSnap[] = ${JSON.stringify(snaps, null, 2)};
`;

fs.writeFileSync(path.join(root, 'tests/pilotParity.baseline.ts'), content);
console.log(`pilotParity.baseline.ts：${snaps.length} 个剧本`);
for (const s of snaps) console.log(`  - ${s.name}`);
