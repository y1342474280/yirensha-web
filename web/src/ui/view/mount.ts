/** 区域级增量渲染：只替换签名变化的区域，未变化的卡图 / 手牌节点保持原样。 */

const cache = new WeakMap<Element, string>();

/** 挂载页面壳（会清空旧节点；区域缓存随旧节点一起失效）。 */
export function mountShell(root: HTMLElement, shell: string): void {
  root.innerHTML = shell;
}

/**
 * 按 `[data-region]` 打补丁。
 * 返回本帧真正变化的区域名，供事件绑定只重绑这些区域。
 */
export function patchRegions(root: HTMLElement, regions: Record<string, string>): Set<string> {
  const changed = new Set<string>();
  for (const [name, html] of Object.entries(regions)) {
    const el = root.querySelector<HTMLElement>(`[data-region="${name}"]`);
    if (!el) continue;
    if (cache.get(el) === html) continue;
    // 战报：用户正在上翻时不抢滚动位置
    const oldLog = el.querySelector<HTMLElement>('#log');
    const stick = oldLog ? oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight < 48 : true;
    el.innerHTML = html;
    cache.set(el, html);
    changed.add(name);
    const log = el.querySelector<HTMLElement>('#log');
    if (log && stick) log.scrollTop = log.scrollHeight;
  }
  return changed;
}
