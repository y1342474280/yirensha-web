/**
 * 生成 src/worker/assets.gen.ts：把前端页面、bundle 与大厅背景图内嵌为常量，
 * 让 Worker 单文件部署（不依赖静态资产桶）。
 *
 * 用法：先 npm run build（产出 dist/bundle.js），再 node tools/gen_assets.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, '..');
const html = readFileSync(join(web, 'index.html'), 'utf8');
const bundle = readFileSync(join(web, 'dist', 'bundle.js'), 'utf8');
// 界面主题：index.html 用 <link> 引它，本地双击能读到，Worker 也必须能下发
// （之前漏了这个路由，线上一直是 index.html 里的深色兜底主题，和本地长得不一样）
const theme = readFileSync(join(web, 'paper-theme.css'), 'utf8');
/*
 * 大厅背景（桌面 16:9 / 手机 9:16）与英雄立绘/头像**都不再内嵌** ——
 * 它们走 Cloudflare 的 Assets 绑定（见 wrangler.jsonc），是真实文件、可 CDN 缓存。
 * 内嵌会让 Worker 脚本涨到 4MB+，撞上 Cloudflare 的脚本体积上限。
 */

const out = `/**
 * 自动生成 —— 不要手改。运行 node tools/gen_assets.mjs 重新生成。
 */

export const INDEX_HTML = ${JSON.stringify(html)};

export const BUNDLE_JS = ${JSON.stringify(bundle)};

/** 界面主题 CSS（/paper-theme.css，由 src/ui/styles/*.css 拼接） */
export const THEME_CSS = ${JSON.stringify(theme)};

`;

writeFileSync(join(web, 'src', 'worker', 'assets.gen.ts'), out);
console.log(
  `assets.gen.ts written: index ${(html.length / 1024).toFixed(1)}KB, bundle ${(bundle.length / 1024).toFixed(1)}KB`,
);
