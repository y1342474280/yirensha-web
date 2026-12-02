/**
 * Worker 入口：
 *  - /api/room/<房间码>/ws  → WebSocket 升级，转发给对应 GameDO
 *  - 其它路径               → 静态资源（嵌入的前端页面与 bundle）
 *
 * 静态资源在构建时由 tools/gen_assets.mjs 生成为字符串常量
 * （src/worker/assets.gen.ts），单文件上传，无需配置 R2 / 静态资产桶。
 */

import { GameDO, type Env } from './do';
import { INDEX_HTML, BUNDLE_JS, THEME_CSS } from './assets.gen';

export { GameDO };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/api\/room\/([A-Za-z0-9]+)\/ws$/);
    if (m) {
      const id = env.GAME.idFromName(m[1].toUpperCase());
      const stub = env.GAME.get(id);
      // ⚠ 原样转发：new Request(url, request) 的 init 读不到 Request 实例上的
      // method/headers（在原型上），Upgrade 头会丢，DO 端握手直接 400
      return stub.fetch(request);
    }
    // 健康检查
    if (url.pathname === '/api/health') return new Response('ok');
    // 静态资源
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return html(INDEX_HTML);
    }
    // index.html 里的引用是 dist/bundle.js（本地双击可用的相对路径），两种都接住
    if (url.pathname === '/bundle.js' || url.pathname === '/dist/bundle.js') {
      return new Response(BUNDLE_JS, {
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
      });
    }
    // 宣纸主题样式表：index.html 里是 <link rel="stylesheet" href="paper-theme.css">
    // 以前没有这条路由，线上拿不到 CSS → 退回 index.html 的深色兜底样式，
    // 和本地双击看到的效果完全不同。现在打包内嵌，两边一致。
    if (url.pathname === '/paper-theme.css') {
      return new Response(THEME_CSS, {
        headers: {
          'content-type': 'text/css; charset=utf-8',
          'cache-control': 'public, max-age=300',
        },
      });
    }
    /*
     * /assets/* -> 转发给 Cloudflare 的 **Assets 绑定**。
     *
     * 为什么要转发而不是让平台直接命中：assets 目录的根是 `web/assets`，
     * 所以文件 `web/assets/heroes/opt/portrait/X.jpg` 对应的 URL 是
     * `/heroes/opt/portrait/X.jpg`；而网页里写的是 `assets/heroes/...`
     * （本地 file:// 双击打开时就是这么写的）。两边路径差一层 `/assets`，
     * 所以这里把前缀剥掉再交给 ASSETS 取 —— 本地和线上用同一份 URL。
     *
     * 图片不再内嵌进脚本：11 张立绘 base64 之后脚本涨到 4.3MB，
     * 撞 Cloudflare 的脚本体积上限（免费 3MB / 付费 10MB）。走 Assets 之后
     * 脚本回到 1.7MB，图片还能被 CDN 缓存。
     */
    if (url.pathname.startsWith('/assets/') && env.ASSETS != null) {
      const p2 = new URL(request.url);
      p2.pathname = p2.pathname.slice('/assets'.length);
      const hit = await env.ASSETS.fetch(new Request(p2.toString(), request));
      if (hit.status !== 404) return hit;
    }
    // 图片路径找不到就是找不到 —— 不能回主页面（浏览器会拿到一段 HTML 当图片，显示破图）
    if (url.pathname.startsWith('/assets/')) {
      return new Response('not found', { status: 404 });
    }
    // SPA 兜底：任何未知路径都回主页面（房间链接可直接分享）
    return html(INDEX_HTML);
  },
};

function html(body: string): Response {
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}


