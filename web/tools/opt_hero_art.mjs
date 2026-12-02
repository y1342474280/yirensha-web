/**
 * 英雄立绘 / 头像压缩。
 *
 * ## 为什么需要这一步
 *
 * 立绘是给 132px 宽的小格子用的，但原图能到 3000×4000、单个 7MB。
 * 全部 base64 内嵌进 Worker 脚本会直接**超过 Cloudflare 的脚本体积上限**，
 * 部署会失败 —— 而且就算能过，首屏要下载十几 MB 的图，完全不可用。
 *
 * ## 为什么用 Playwright 而不是 sharp / Pillow
 *
 * 这个环境没有外网（pip / npm 都装不上新包），而 Playwright 是项目里
 * **已经装好**的依赖。用浏览器的 canvas 做缩放 + 重编码，零新增依赖。
 *
 * ## 缓存
 *
 * 输出写到 `assets/heroes/opt/<kind>/<name>.jpg`，按「文件名 + 修改时间 + 大小」
 * 判断缓存是否有效 —— 改过的图会重新压，没动过的直接跳过（重复构建秒过）。
 */
import { chromium } from 'playwright-core';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, extname } from 'node:path';
import os from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, '..');
const root = join(web, 'assets', 'heroes');
const optDir = join(root, 'opt');

/** 立绘：显示宽度 132px，留 4 倍余量给高分屏 */
const PORTRAIT_W = 600;
/** 头像：显示 46px 圆，256 足够 */
const AVATAR_W = 256;
/** JPEG 质量：肉眼看不出差别，体积差一半 */
const QUALITY = 0.84;


const EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif']);

function findChrome() {
  const base = resolveHome('AppData/Local/ms-playwright');
  for (const c of [
    join(base, 'chromium-1223/chrome-win64/chrome.exe'),
    join(base, 'chromium-1223/chrome-win/chrome.exe'),
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ]) if (existsSync(c)) return c;
  return null;
}
function resolveHome(p) {
  return join(os.homedir(), p);
}

function listSources(kind) {
  const dir = join(root, kind);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => EXTS.has(extname(f).toLowerCase()) && !f.startsWith('.'))
    .map((f) => ({ file: f, src: join(dir, f) }))
    .sort((a, b) => a.file.localeCompare(b.file, 'zh'));
}

/** 缓存键：源文件变了就重新压 */
function cacheValid(kind, file, srcStat) {
  const stem = file.replace(/\.[^.]+$/, '');
  const meta = join(optDir, kind, `.${stem}.json`);
  if (!existsSync(meta)) return false;
  const out = existsSync(join(optDir, kind, `${stem}.jpg`))
    ? join(optDir, kind, `${stem}.jpg`)
    : join(optDir, kind, `${stem}${extname(file).toLowerCase()}`);
  if (!existsSync(out)) return false;
  try {
    const m = JSON.parse(readFileSync(meta, 'utf8'));
    return m.mtime === srcStat.mtimeMs && m.size === srcStat.size;
  } catch {
    return false;
  }
}

async function main() {
  const jobs = [];
  for (const kind of ['portrait', 'avatar']) {
    for (const { file, src } of listSources(kind)) {
      const st = statSync(src);
      // 每张图都要有 opt/ 下的副本 —— 部署时只上传 opt/（.assetsignore 排除了源目录）
      if (cacheValid(kind, file, st)) continue;
      jobs.push({ kind, file, src, st });
    }
  }
  if (jobs.length === 0) {
    console.log('hero art: 全部命中缓存，无需压缩');
    return;
  }

  const exe = findChrome();
  if (exe == null) {
    /*
     * 找不到浏览器就**原样复制**进 opt/ —— 路径必须存在，
     * 否则线上会 404（源目录被 .assetsignore 排除了，不会上传）。
     * 代价是体积大，但至少能用。
     */
    for (const job of jobs) {
      const outDir = join(optDir, job.kind);
      mkdirSync(outDir, { recursive: true });
      const stem = job.file.replace(/\.[^.]+$/, '');
      const ext = extname(job.file).toLowerCase();
      writeFileSync(join(outDir, `${stem}${ext}`), readFileSync(job.src));
      writeFileSync(
        join(outDir, `.${stem}.json`),
        JSON.stringify({ mtime: job.st.mtimeMs, size: job.st.size, copy: true }),
      );
    }
    console.warn(
      `hero art: 找不到 chromium，${jobs.length} 张图原样复制到 opt/（体积会偏大）`,
    );
    return;
  }

  /*
   * --allow-file-access-from-files：file:// 的图片默认算"跨源"，
   * 画进 canvas 后 canvas 被污染，toDataURL 会抛 SecurityError。
   * 这个开关让 file:// 页面之间同源，canvas 才能导出。
   */
  const browser = await chromium.launch({
    executablePath: exe,
    args: ['--allow-file-access-from-files'],
  });
  const page = await browser.newPage();
  /*
   * 必须先落到一个 file:// 页面上：about:blank 是不透明源，
   * 浏览器会拒绝它去读 file:// 的图片（decode 直接报 EncodingError）。
   */
  await page.goto(pathToFileURL(join(web, 'index.html')).href);

  let saved = 0;
  let before = 0;
  let after = 0;
  for (const job of jobs) {
    const targetW = job.kind === 'portrait' ? PORTRAIT_W : AVATAR_W;
    const dataUrl = await page.evaluate(
      async ({ url, w, q }) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const scale = Math.min(1, w / img.naturalWidth);
        const cw = Math.max(1, Math.round(img.naturalWidth * scale));
        const ch = Math.max(1, Math.round(img.naturalHeight * scale));
        const cv = document.createElement('canvas');
        cv.width = cw;
        cv.height = ch;
        const ctx = cv.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, cw, ch);
        return cv.toDataURL('image/jpeg', q);
      },
      { url: pathToFileURL(job.src).href, w: targetW, q: QUALITY },
    );
    const buf = Buffer.from(dataUrl.split(',')[1], 'base64');
    const outDir = join(optDir, job.kind);
    mkdirSync(outDir, { recursive: true });
    const stem = job.file.replace(/\.[^.]+$/, '');
    writeFileSync(join(outDir, `${stem}.jpg`), buf);
    writeFileSync(
      join(outDir, `.${stem}.json`),
      JSON.stringify({ mtime: job.st.mtimeMs, size: job.st.size, w: targetW, q: QUALITY }),
    );
    before += job.st.size;
    after += buf.length;
    saved++;
    console.log(`  ${job.kind}/${job.file} → ${stem}.jpg  ${(buf.length / 1024).toFixed(0)}KB`);
  }
  await browser.close();
  console.log(
    `hero art: 压缩 ${saved} 张，${(before / 1024 / 1024).toFixed(1)}MB → ${(after / 1024 / 1024).toFixed(1)}MB`,
  );
}

await main();
