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

const preloadPromises = new Map<string, Promise<void>>();

/** 预载单张卡图；同一实例化页面内复用 Promise，失败后允许下次重试。 */
export function preloadCardArt(name: string): Promise<void> {
  const key = name.trim();
  if (!hasCardArt(key)) return Promise.resolve();
  const old = preloadPromises.get(key);
  if (old) return old;
  const task = new Promise<void>((resolve) => {
    const img = new Image();
    img.onload = () => resolve();
    img.onerror = () => {
      preloadPromises.delete(key);
      resolve();
    };
    img.src = cardArtSrc(key);
  });
  preloadPromises.set(key, task);
  return task;
}

/** 限制并发预载，优先让手牌/牌堆图片抢占连接，避免一次性创建数百请求。 */
export async function preloadCardArtQueue(names: Iterable<string>, concurrency = 4): Promise<void> {
  const unique = [...new Set(names)].filter((n) => hasCardArt(n.trim()));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < unique.length) {
      const name = unique[cursor++];
      await preloadCardArt(name);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
}

/** 全部已生成卡图：仅用于当前对局公开资源就绪后的低优先级后台预热。 */
export function allCardArtNames(): string[] {
  return [...CARD_ART];
}

/**
 * 卡图 <img>（带占位退化）：图缺失时容器加 noart，露出卡名文字。
 * 用内联 onerror —— 这类图由字符串模板渲染，逐张绑事件不值得。
 *
 * `eager`：手牌 / 场上 / 悬浮大图这类「必须立刻能看见」的图不要 lazy。
 * 实战里这些 <img> 会随每次状态刷新重建，lazy 会一直停在 pending，
 * 表现为手牌一片空白（2026-12-04 实测复现）。
 */
export function cardImgHtml(name: string, cls = '', eager = false): string {
  if (!hasCardArt(name)) {
    return `<div class="noart-ph ${cls}"><span>${name}</span></div>`;
  }
  return `<img class="${cls}" src="${cardArtSrc(name)}" alt="${name}" draggable="false"${eager ? '' : ' loading="lazy"'} onerror="this.classList.add('broken')" />`;
}
