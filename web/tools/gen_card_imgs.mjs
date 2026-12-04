/**
 * 卡图资产管线：assets-src/cards/rendered/<卡名>.png → web/assets/cards/<卡名>.webp
 *
 * 源图 712×1232（tools/art/gen_card_images.py 以 S=2 渲染，文件名 = safe_name(卡名)，
 * 非法字符 \/:*?"<>| 换成下划线）。这里**不再降采样**，按原生 712 宽转 webp q80，
 * 供手牌 / 场上格子 / 悬浮卡图 / 卡组图鉴使用。
 *
 * 2026-12-04：原来降采样到 300 宽 + q82，1x 成品在 2x 屏上发糊
 * （悬浮大图 296 CSS px 宽 = 592 设备像素，素材只有 300）。改为 2x 源图直出。
 *
 * 用法：node tools/gen_card_imgs.mjs [--force]
 * 用户补了新卡图或重跑卡牌生成器后再跑一次即可。
 */
import sharp from 'sharp';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const SRC = join(root, 'assets-src', 'cards', 'rendered');
const OUT = join(root, 'web', 'assets', 'cards');
const MANIFEST = join(root, 'web', 'src', 'ui', 'cardArt.gen.ts');

const safe = (name) => name.replace(/[\\/:*?"<>|]/g, '_').trim();
const force = process.argv.includes('--force');

mkdirSync(OUT, { recursive: true });

const files = readdirSync(SRC).filter((f) => f.toLowerCase().endsWith('.png'));
let made = 0;
for (const f of files) {
  const name = basename(f, '.png');
  const out = join(OUT, name + '.webp');
  if (!force && existsSync(out) && statSync(out).mtimeMs >= statSync(join(SRC, f)).mtimeMs) continue;
  await sharp(join(SRC, f))
    .webp({ quality: 80 })
    .toFile(out);
  made++;
}
console.log(`卡图：共 ${files.length} 张，本次生成 ${made} 张 → ${OUT}`);

// 生成清单：编译进 bundle，界面层先查清单再给 <img>，缺失时退化成文字卡
const names = files.map((f) => basename(f, '.png'));
const ts = `/**
 * 由 tools/gen_card_imgs.mjs 生成 —— 勿手改。
 * 有卡图的卡名清单（文件名 = safe_name(卡名)，重跑生成脚本即更新）。
 */
export const CARD_ART: ReadonlySet<string> = new Set(${JSON.stringify(names, null, 0)});
`;
writeFileSync(MANIFEST, ts, 'utf8');
console.log(`清单 → ${MANIFEST}（${names.length} 个卡名）`);
