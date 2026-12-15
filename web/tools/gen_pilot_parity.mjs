#!/usr/bin/env node
/**
 * 生成 `tests/pilotParity.baseline.ts`（试点卡行为基线）。
 *
 * ⚠ 只在**改动实现之前**跑：它记录的是"当前代码的行为"。
 *   迁移完成后重跑会把新行为写成基线，对照就失去意义。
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
 * 试点卡行为基线（迁移前捕获）。
 *
 * ⚠ 生成物：由 \`npm run parity:rec\` 在**迁移前**的代码上生成，不要手改。
 * 迁移后 \`npm test\` 会逐字段比对 —— 任何差异都是行为变化，必须解释清楚。
 */

import type { ScenarioSnap } from './pilotParity';

export const PILOT_PARITY_BASELINE: ScenarioSnap[] = ${JSON.stringify(snaps, null, 2)};
`;

fs.writeFileSync(path.join(root, 'tests/pilotParity.baseline.ts'), content);
console.log(`pilotParity.baseline.ts：${snaps.length} 个剧本`);
for (const s of snaps) console.log(`  - ${s.name}`);
