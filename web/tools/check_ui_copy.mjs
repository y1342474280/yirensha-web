/**
 * 界面文案闸门：UI 里不得出现内部代号。
 *
 * 起因（视觉评审 2026-12-15）：「KAPAI」是工程内部项目代号，不该出现在玩家
 * 能看到的任何文案里。这种事靠人工复核必漏，所以做成脚本挂进 `npm run check`。
 *
 * 只扫玩家可见层：`src/ui/`、`index.html`、卡组/规则文案与样式（content:）。
 * 不扫 `data/cards.ts` 这类生成物与引擎内部字符串 —— 它们不是界面文案。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BANNED = [
  { word: 'KAPAI', why: '内部项目代号，玩家界面不得出现' },
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = resolve(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|css|html)$/.test(name) && !name.endsWith('.gen.ts')) out.push(p);
  }
  return out;
}

const files = [resolve(root, 'index.html'), resolve(root, 'src/main.ts'), ...walk(resolve(root, 'src/ui'))];
const hits = [];
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  const lines = text.split('\n');
  const lower = lines.map((l) => l.toLowerCase());
  lines.forEach((line, i) => {
    // 存储键名 / 调试句柄不是玩家可见文案：该行加 `ui-copy-allow` 显式豁免
    if (line.includes('ui-copy-allow')) return;
    for (const b of BANNED) {
      // 大小写不敏感：kapai / Kapai 同样算内部代号
      if (lower[i].includes(b.word.toLowerCase())) hits.push(`${f.slice(root.length + 1)}:${i + 1}  ${b.word}（${b.why}）`);
    }
  });
}

if (hits.length) {
  console.error('界面文案闸门失败：');
  for (const h of hits) console.error('  - ' + h);
  process.exit(1);
}
console.log(`界面文案闸门通过（${files.length} 个文件，未出现内部代号）`);
