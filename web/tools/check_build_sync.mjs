/**
 * 构建一致性检查：防止「线上仍是旧界面」。
 *
 * 检查三件事（全部只读，不写入任何文件）：
 *   1. paper-theme.css 与 src/ui/styles/*.css 的拼接结果一致
 *   2. src/worker/assets.gen.ts 与「index.html + dist/bundle.js + paper-theme.css」一致
 *   3. dist/worker.js 存在（build:worker 的产物）
 *
 * 用法：
 *   node tools/check_build_sync.mjs        # 只检查
 *   npm run check:build                   # 同上（CI/提交前）
 * build:worker 末尾也会跑一次：改了样式或 bundle 却忘了重建 Worker 时直接失败。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');

/** 缺文件时给一句人话，而不是把 ENOENT 堆栈甩给 CI */
function requireFile(p, hint) {
  if (existsSync(resolve(root, p))) return;
  console.error('✗ 构建一致性检查未通过：');
  console.error(`  - 缺少 ${p}`);
  console.error(`    ${hint}`);
  process.exit(1);
}
const problems = [];

requireFile('src/ui/styles', '样式目录缺失，仓库不完整');
requireFile('index.html', '请先运行 npm run build:worker');
requireFile('paper-theme.css', '请先运行 npm run build:css（或直接 npm run build:worker）');
requireFile('dist/bundle.js', '请先运行 npm run build:worker');

// 1) CSS 拼接
const dir = resolve(root, 'src/ui/styles');
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.css'))
  .sort();
const cssExpected =
  '/* 由 tools/build_css.mjs 从 src/ui/styles/*.css 生成，勿手改。 */\n' +
  files
    .map((f) => {
      const body = readFileSync(resolve(dir, f), 'utf8');
      return `/* ---- ${f} ---- */\n${body.trim()}\n`;
    })
    .join('\n');
if (read('paper-theme.css') !== cssExpected) {
  problems.push('paper-theme.css 与 src/ui/styles/*.css 不一致：请运行 npm run build:css');
}

// 2) Worker 内嵌资源（生成逻辑必须与 tools/gen_assets.mjs 保持同等字符串）
const html = read('index.html');
const bundle = read('dist/bundle.js');
const theme = read('paper-theme.css');
const assetsExpected = `/**
 * 自动生成 —— 不要手改。运行 node tools/gen_assets.mjs 重新生成。
 */

export const INDEX_HTML = ${JSON.stringify(html)};

export const BUNDLE_JS = ${JSON.stringify(bundle)};

/** 界面主题 CSS（/paper-theme.css，由 src/ui/styles/*.css 拼接） */
export const THEME_CSS = ${JSON.stringify(theme)};

`;
if (read('src/worker/assets.gen.ts') !== assetsExpected) {
  problems.push('src/worker/assets.gen.ts 与构建产物不一致：请先运行 npm run build:worker 再提交');
}

// 3) Worker 产物
if (!existsSync(resolve(root, 'dist/worker.js'))) {
  problems.push('缺少 dist/worker.js：请先运行 npm run build:worker（会顺带生成 assets.gen.ts）');
}

if (problems.length) {
  console.error('✗ 构建一致性检查未通过：');
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log(`✓ 构建产物一致：paper-theme.css（${files.length} 个样式文件）、assets.gen.ts、dist/worker.js`);
