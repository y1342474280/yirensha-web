/**
 * 扫描 assets/heroes/{portrait,avatar}，生成英雄图片清单。
 *
 * ## 为什么要有这一步
 *
 * 网页是**单文件部署**（Worker 内嵌 bundle），不能靠运行时列目录；
 * 而本地又是 file:// 双击打开，不能 fetch 清单。
 * 所以构建时把"有哪些图"编译成常量：
 *
 *   - `src/ui/heroArt.gen.ts`     → 相对路径（本地 file:// 直接 <img src>）
 *   - `src/worker/heroArt.gen.ts` → base64（线上由 /assets/heroes/* 下发）
 *
 * 文件名 = 英雄名（不含扩展名）。认 png/jpg/jpeg/webp/avif。
 * 没放图的英雄**不进清单** —— 界面据此渲染占位版式，不会出现破图。
 *
 * ## 优先用压缩版
 *
 * `assets/heroes/opt/<kind>/<name>.jpg` 是 `tools/opt_hero_art.mjs` 压出来的
 * （原图动辄 7MB，全内嵌会把 Worker 脚本撑爆）。有压缩版就用它，
 * 清单里的路径也指向压缩版 —— 本地和线上看到的是同一张图。
 *
 * 用法：node tools/gen_hero_art.mjs（已挂进 npm run build）
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, '..');
const root = join(web, 'assets', 'heroes');

const EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif']);
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

/** 读一个子目录，返回 { 英雄名: 文件名 }（同名多扩展名时按目录顺序取第一个） */
function scan(kind) {
  const dir = join(root, kind);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    return {};
  }
  const out = {};
  for (const f of readdirSync(dir).sort()) {
    const ext = extname(f).toLowerCase();
    if (!EXTS.has(ext)) continue;
    const name = f.slice(0, -ext.length);
    if (name.startsWith('.')) continue;
    if (out[name] != null) continue; // 已有一张，忽略同名的第二种格式
    out[name] = f;
  }
  return out;
}

const portrait = scan('portrait');
const avatar = scan('avatar');
const names = [...new Set([...Object.keys(portrait), ...Object.keys(avatar)])].sort();

/**
 * 实际打包用的文件：优先压缩版（opt/<kind>/<stem>.jpg），没有就用原图。
 * 返回 { rel, abs, mime } —— rel 是给网页用的相对路径，abs 是要读的文件。
 */
function pick(kind, file) {
  const stem = file.replace(/\.[^.]+$/, '');
  const origExt = extname(file).toLowerCase();
  // 优先压缩版（opt/ 下的 .jpg）；没有就找 opt/ 下的原格式副本（没浏览器时的兜底）
  for (const [name, mime] of [
    [`${stem}.jpg`, 'image/jpeg'],
    [`${stem}${origExt}`, MIME[origExt] ?? 'application/octet-stream'],
  ]) {
    const abs = join(root, 'opt', kind, name);
    if (existsSync(abs)) {
      return { rel: `assets/heroes/opt/${kind}/${name}`, abs, mime };
    }
  }
  return {
    rel: `assets/heroes/${kind}/${file}`,
    abs: join(root, kind, file),
    mime: MIME[origExt] ?? 'application/octet-stream',
  };
}

/** URL 里中文/空格要编码，但保留路径分隔符 */
function enc(rel) {
  return rel
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/'/g, '%27'))
    .join('/');
}

// ---------------------------------------------------------------- 前端清单

const entries = names
  .map((n) => {
    const p = portrait[n] ? `'${enc(pick('portrait', portrait[n]).rel)}'` : 'undefined';
    const a = avatar[n] ? `'${enc(pick('avatar', avatar[n]).rel)}'` : 'undefined';
    return `  ${JSON.stringify(n)}: { portrait: ${p}, avatar: ${a} },`;
  })
  .join('\n');

const uiOut = `/**
 * 自动生成 —— 不要手改。放图到 assets/heroes/ 后跑 npm run build 会重新生成。
 *
 * 只列**确实存在**的图；缺图的英雄这里没有条目，界面会走占位版式。
 * 路径指向 assets/heroes/opt/ 下的压缩版（见 tools/opt_hero_art.mjs）。
 */

export interface HeroArt {
  /** 立绘（3:4），英雄选择界面用 */
  portrait?: string;
  /** 头像（1:1），决斗界面用 */
  avatar?: string;
}

export const HERO_ART: Record<string, HeroArt> = {
${entries}
};

/** 这张图存不存在（没图就别渲染 <img>，否则会出现破图图标） */
export const hasPortrait = (name: string): boolean => HERO_ART[name]?.portrait != null;
export const hasAvatar = (name: string): boolean => HERO_ART[name]?.avatar != null;
`;

writeFileSync(join(web, 'src', 'ui', 'heroArt.gen.ts'), uiOut);

// ---------------------------------------------------------------- Worker 清单

const files = [];
let rawBytes = 0;
let packedBytes = 0;
for (const [kind, map] of [
  ['portrait', portrait],
  ['avatar', avatar],
]) {
  for (const [name, file] of Object.entries(map)) {
    const picked = pick(kind, file);
    const buf = readFileSync(picked.abs);
    rawBytes += buf.length;
    packedBytes += buf.length;
    /*
     * 只登记**前端真正会请求的那条路径**。
     * 之前把原图路径和压缩路径都登记了一遍，base64 直接翻倍
     * （12 张图 → 3MB 的 worker 清单）。
     */
    files.push({
      path: `/${enc(picked.rel)}`,
      type: picked.mime,
      b64: buf.toString('base64'),
    });
  }
}

const workerOut = `/**
 * 自动生成 —— 不要手改。见 tools/gen_hero_art.mjs
 *
 * 英雄图片内嵌（base64）。线上由 src/worker/index.ts 的 /assets/heroes/* 路由下发，
 * 保证"双击本地打开"和"线上访问"看到的是同一套图。
 */

export interface HeroArtFile {
  type: string;
  b64: string;
}

/** key = URL 路径 */
export const HERO_ART_FILES: Record<string, HeroArtFile> = {
${files.map((f) => `  ${JSON.stringify(f.path)}: { type: ${JSON.stringify(f.type)}, b64: ${JSON.stringify(f.b64)} },`).join('\n')}
};
`;

writeFileSync(join(web, 'src', 'worker', 'heroArt.gen.ts'), workerOut);

const kb = (n) => `${(n / 1024).toFixed(0)}KB`;
console.log(
  `hero art: ${names.length} 个英雄有图（立绘 ${Object.keys(portrait).length} / 头像 ${Object.keys(avatar).length}）` +
    `，打包 ${kb(packedBytes)}` +
    (rawBytes !== packedBytes ? `（原图 ${kb(rawBytes)}，已压缩）` : ''),
);
if (names.length) console.log(`  ${names.join('、')}`);
