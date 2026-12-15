/**
 * 样式构建：把 src/ui/styles/*.css 按文件名顺序拼成 web/paper-theme.css。
 *
 * 拆分是为了可维护（token / 基础 / 组件 / 页面 / 响应式），
 * 线上仍只请求一个文件；worker 的 /paper-theme.css 路由不用改。
 * legacy.css 是旧版回退主题，作为 esbuild text 资源进 bundle，不参与拼接。
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = resolve(root, 'src/ui/styles');
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.css') && f !== 'legacy.css')
  .sort();

const chunks = files.map((f) => {
  const body = readFileSync(resolve(dir, f), 'utf8');
  return `/* ---- ${f} ---- */\n${body.trim()}\n`;
});

const banner = `/* 由 tools/build_css.mjs 从 src/ui/styles/*.css 生成，勿手改。 */\n`;
const out = resolve(root, 'paper-theme.css');
writeFileSync(out, banner + chunks.join('\n'));
console.log(`css: ${files.length} files -> paper-theme.css (${(banner + chunks.join('\n')).length} bytes)`);
