/**
 * 卡图路径助手（图像化 UI 共用：手牌 / 场上格子 / 悬浮卡图 / 卡组图鉴）。
 *
 * 图片由 tools/gen_card_imgs.mjs 从 assets-src/cards/rendered 降采样生成到
 * assets/cards/<卡名>.webp（文件名规则与 gen_card_images.py 的 safe_name
 * 一致：\\/:*?"<>| 换成下划线）。卡名清单编译在 cardArt.gen.ts 里，
 * 用户补卡图后重跑生成脚本即可。
 *
 * 不用 fetch —— <img src> 相对路径，file:// 双击 index.html 照常可用。
 */
import { CARD_ART } from './cardArt.gen';

export const CARD_RATIO = 356 / 616;

export function cardArtSrc(name: string): string {
  return `assets/cards/${name.replace(/[\\/:*?"<>|]/g, '_').trim()}.webp`;
}

export function hasCardArt(name: string): boolean {
  return CARD_ART.has(name.trim());
}

/**
 * 卡图 <img>（带占位退化）：图缺失时容器加 noart，露出卡名文字。
 * 用内联 onerror —— 这类图由字符串模板渲染，逐张绑事件不值得。
 */
export function cardImgHtml(name: string, cls = ''): string {
  if (!hasCardArt(name)) {
    return `<div class="noart-ph ${cls}"><span>${name}</span></div>`;
  }
  return `<img class="${cls}" src="${cardArtSrc(name)}" alt="${name}" draggable="false" loading="lazy" onerror="this.classList.add('broken')" />`;
}
