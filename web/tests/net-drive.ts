/**
 * 联机驱动（用户 2026-10-22）：本地静态服务器 + 进程内 GameSession + 两个无头浏览器页面。
 *
 * 为什么是这条路而不是热座：
 *  - 热座已删除；这里走的是**线上同一条联机路径**（掩码视图 / 意图 / 提问 / qid 回传），
 *    能同时验证界面、协议、服务器侧视图隔离；
 *  - 不依赖 wrangler、不需要外网：静态文件用 node:http 起，WebSocket 用
 *    Playwright 的 routeWebSocket 在浏览器侧桥接到进程内的 GameSession。
 *
 * 用法：
 *   npm run drive                # 走 4 个回合，双端桌面截图 + 手机版截图，存 shots/
 *   npm run drive -- --turns=8
 *   npm run drive -- --w=1600 --h=900
 *
 * 产物：
 *   shots/ui-desktop-p0.png   先手视角（桌面 1280×860）
 *   shots/ui-desktop-p1.png   后手视角
 *   shots/ui-mobile-p0.png    手机 390×844（战报默认收起）
 *   shots/ui-mobile-log.png   手机 · 战报抽屉展开
 */
import { chromium, type Browser, type Page } from 'playwright-core';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GameSession } from '../src/net/session';
import type { ClientMsg, ServerMsg } from '../src/net/protocol';
import type { PlayerId } from '../src/core/types';

declare const process: { argv: string[]; exit(code?: number): void };

const __dirname = resolve(fileURLToPath(import.meta.url), '..');
const ROOT = resolve(__dirname, '..');
const SHOTS = join(ROOT, 'shots');

function arg(name: string, dflt: number): number {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : dflt;
}

const TURNS = arg('turns', 4);
const W = arg('w', 1280);
const H = arg('h', 860);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

async function main(): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });

  // ------------------------------------------------------------ 静态服务器
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    const rel = path === '/' ? '/index.html' : path;
    const file = join(ROOT, rel);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const buf = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
      res.end(buf);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  // ------------------------------------------------------------ 会话
  const keys: [string, string] = ['driveA', 'driveB'];
  const names: [string, string] = ['甲', '乙'];
  const sess = GameSession.create(arg('seed', 20261022), keys, names);

  // 提问追踪（--trace）：哪一次 ask 挂住了，一眼能看出来
  if (process.argv.includes('--trace')) {
    const rawIO = (sess as unknown as { io: Record<string, (...a: unknown[]) => Promise<unknown>> }).io;
    for (const k of ['askResponse', 'askResonance', 'askTarget', 'askPick', 'askChoice', 'askScry']) {
      const orig = rawIO[k].bind(rawIO);
      rawIO[k] = (...args: unknown[]) => {
        console.log(`  [ask] ${k} → P${String(args[0])} ${JSON.stringify(args[1]).slice(0, 150)}`);
        return orig(...args).then((v) => {
          console.log(`  [答] ${k} → ${JSON.stringify(v).slice(0, 90)}`);
          return v;
        });
      };
    }
  }

  const attach = (page: Page, seat: PlayerId): void => {
    page
      .routeWebSocket(/\/api\/room\/[^/]+\/ws$/, (ws) => {
        const send = (m: ServerMsg): void => {
          try {
            ws.send(JSON.stringify(m));
          } catch {
            /* 页面已关 */
          }
        };
        ws.onMessage((raw) => {
          let msg: ClientMsg;
          try {
            msg = JSON.parse(String(raw)) as ClientMsg;
          } catch {
            return;
          }
          if (msg.type === 'hello') {
            // 顺序照搬 do.ts：先 welcome（客户端据此确定座位），再 bindSeat 广播视图
            send({
              type: 'welcome',
              seat,
              playerKey: keys[seat],
              room: 'DEVR',
              resumed: false,
              name: names[seat],
            });
            sess.bindSeat(seat, keys[seat], names[seat], send);
            return;
          }
          sess.onMessage(seat, msg);
        });
      })
      .catch(() => {
        /* 同一个页面只挂一次 */
      });
  };

  // ------------------------------------------------------------ 浏览器
  const browser: Browser = await chromium.launch({
    executablePath: findChrome(),
  });
  const errors: string[] = [];
  const mk = async (w: number, h: number): Promise<Page> => {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(`PAGEERROR ${e.message}\n${(e.stack ?? '').split('\n').slice(0, 6).join('\n')}`));
    p.on('console', (m) => {
      if (m.type() !== 'error') return;
      // favicon 的 404 是浏览器自讨的，不算页面问题
      if (m.location().url.includes('favicon')) return;
      errors.push(m.text());
    });
    p.on('response', (r) => {
      // favicon 是浏览器自己讨的，不算页面问题
      if (r.status() >= 400 && !r.url().includes('favicon')) errors.push(`HTTP ${r.status()} ${r.url()}`);
    });
    return p;
  };

  const p0 = await mk(W, H);
  const p1 = await mk(W, H);
  /** 拖放后手牌数确实减少的次数（验证 HTML5 DnD 出牌链路） */
  let dragPlayed = 0;
  attach(p0, 0);
  attach(p1, 1);
  await p0.goto(`${origin}/?room=DEVR`);
  await p1.goto(`${origin}/?room=DEVR`);
  await p0.waitForSelector('.duel', { timeout: 15000 });
  await p1.waitForSelector('.duel', { timeout: 15000 });

  /*
   * 绑两个英雄：联机建局传的是空卡组码 → 双方都是"未选择英雄"的基线面板，
   * 左栏技能区会是空的，看不出这块的实际样子。驱动工具里直接补上
   * （只影响显示/技能按钮，不参与卡组校验）。
   */
  sess.st.assignHero(0, '薛涛');
  sess.st.assignHero(1, '鲁班');
  sess.broadcastAll();
  await p0.waitForTimeout(300);

  // ------------------------------------------------------------ 驱动
  const settle = async (page: Page, rounds = 10): Promise<void> => {
    for (let i = 0; i < rounds; i++) {
      const modal = page.locator('.modal');
      if ((await modal.count()) > 0) {
        const ok = modal.locator('#ok');
        const cancel = modal.locator('#cancel');
        const opts = modal.locator('.opt');
        const enabled = async (): Promise<boolean> =>
          (await ok.count()) > 0 && (await ok.isEnabled().catch(() => false));
        // 选牌类弹窗要选够张数 #ok 才亮：从第一张往下点，直到能确认
        if ((await opts.count()) > 0) {
          const n = await opts.count();
          for (let k = 0; k < Math.min(n, 3); k++) {
            if (await enabled()) break;
            await opts.nth(k).click({ timeout: 2000 }).catch(() => {});
            await page.waitForTimeout(60);
          }
        }
        if (await enabled()) {
          await ok.click({ timeout: 2000 }).catch(() => {});
        } else if ((await cancel.count()) > 0) {
          await cancel.click({ timeout: 2000 }).catch(() => {});
        }
        await page.waitForTimeout(160);
        continue;
      }
      const pass = page.locator('.respbar #pass');
      if ((await pass.count()) > 0) {
        await pass.click({ timeout: 2000 }).catch(() => {});
        await page.waitForTimeout(140);
        continue;
      }
      const resonPass = page.locator('#reson-pass');
      if ((await resonPass.count()) > 0) {
        await resonPass.click({ timeout: 2000 }).catch(() => {});
        await page.waitForTimeout(140);
        continue;
      }
      break;
    }
  };

  const pageStep = async (page: Page): Promise<boolean> => {
    await settle(page);
    let acted = false;
    // 图像化 UI：拖手牌到我方战场直接打出（炉石式）；
    // 拖不动时退回「点卡 → 悬浮卡图 → 打出」的备用路径。
    const cards = page.locator('.hand .card[draggable="true"]:not(.disabled)');
    if ((await cards.count()) > 0) {
      const before = await page.locator('.hand .card').count();
      const card = cards.first();
      // 扇形手牌右半边被下一张压住：从卡片左侧露出的牌面条起拖
      await card.dragTo(page.locator('.field.own'), { sourcePosition: { x: 16, y: 70 }, timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(500);
      await settle(page);
      const after = await page.locator('.hand .card').count();
      if (after < before) dragPlayed++;
      acted = true;
    } else {
      const anyCard = page.locator('.hand .card:not(.disabled)');
      if ((await anyCard.count()) > 0) {
        await anyCard.first().click({ timeout: 2000 }).catch(() => {});
        await page.waitForTimeout(160);
        const play = page.locator('#cardpeek #peekplay');
        if ((await play.count()) > 0 && (await play.isEnabled().catch(() => false))) {
          await play.click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(120);
        } else {
          await page.locator('#cardpeek #peekclose').click({ timeout: 2000 }).catch(() => {});
        }
        await page.waitForTimeout(140);
        await settle(page);
        acted = true;
      }
    }
    const end = page.locator('#end');
    if ((await end.count()) > 0 && (await end.isEnabled())) {
      await end.click({ timeout: 2000 }).catch(() => {});
      acted = true;
      await page.waitForTimeout(220);
      await settle(page);
    }
    return acted;
  };

  // 让场上有点东西（截图才看得出"对峙"这一片的信息层次）
  const dressUp = (): void => {
    const st = sess.st;
    for (const name of ['饮血剑', '天佑', '安如山', '百辟刀']) {
      for (const p of [0, 1] as PlayerId[]) {
        const c = [...st.p[p].deck, ...st.p[p].hand].find((x) => st.name(x) === name);
        if (c == null) continue;
        const zone = st.def(c).type === '装备' ? 'field' : 'field';
        st.place(c, zone, p);
        break;
      }
    }
    sess.broadcastAll();
  };

  const diag = async (tag: string): Promise<void> => {
    const meta = async (p: Page): Promise<string> => {
      const n = async (sel: string): Promise<number> => p.locator(sel).count();
      return `modal=${await n('.modal')} resp=${await n('.respbar')} reson=${await n('#reson-pass')} waiting=${await n('.waiting')} duel=${await n('.duel')}`;
    };
    const inner = sess as unknown as { pending: Map<number, { p: PlayerId; kind: string }> };
    const pend = [...inner.pending.entries()].map(([qid, q]) => `#${qid}:${q.kind}@P${q.p}`).join(',') || '无';
    console.log(
      `[${tag}] idle=${sess.idle} dead=${sess.dead} turn=${sess.st?.turn} phase=${sess.st?.phase} active=${sess.st?.active} chain=${sess.st?.chain?.length}`,
    );
    console.log(`  挂起提问：${pend}`);
    console.log(`  p0: ${await meta(p0)}`);
    console.log(`  p1: ${await meta(p1)}`);
    console.log(`  日志尾：${(sess.st?.log ?? []).slice(-5).join(' | ')}`);
  };
  // 布局体检（--probe）：谁超了、超了多少，一眼看清（溢出问题靠它定位）
  const probeLayout = async (tag: string): Promise<void> => {
    if (!process.argv.includes('--probe')) return;
    const box = await p0.evaluate(() => {
      const one = (sel: string) => {
        const el = document.querySelector(sel);
        if (el == null) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          h: Math.round(r.height),
          minH: cs.minHeight,
          maxH: cs.maxHeight,
          overflow: cs.overflowY,
        };
      };
      return {
        view: [innerWidth, innerHeight],
        app: one('#app'),
        duel: one('.duel'),
        stage: one('.stage'),
        lograil: one('.lograil'),
        logwrap: one('.lograil .logwrap'),
        dock: one('.dock'),
        railLeft: one('.rail-left'),
      };
    });
    console.log(`[布局 ${tag}]`, JSON.stringify(box, null, 1));
  };

  await diag('开局');
  await probeLayout('开局');

  let turns = 0;
  const maxSteps = TURNS * 26;
  for (let i = 0; i < maxSteps && sess.st.gameOver == null; i++) {
    const before = sess.st.turn;
    const a = await pageStep(p0);
    const b = await pageStep(p1);
    if (!a && !b) await p0.waitForTimeout(120);
    if (sess.st.turn !== before) {
      turns += 1;
      if (turns >= 2 && i > 3) dressUp();
      if (turns >= TURNS) break;
    }
  }

  // 收尾：把两边都停在"可行动"状态再截图
  await settle(p0);
  await settle(p1);
  await diag('收尾');
  await probeLayout('收尾');
  await p0.waitForTimeout(300);

  await p0.screenshot({ path: join(SHOTS, 'ui-desktop-p0.png') });
  await p1.screenshot({ path: join(SHOTS, 'ui-desktop-p1.png') });

  // 手机端：战报默认收起 → 展开
  await p0.setViewportSize({ width: 390, height: 844 });
  await p0.waitForTimeout(400);
  // 手机是整页纵向滚动：存全页，手牌坞和右下角工具才看得见
  await p0.screenshot({ path: join(SHOTS, 'ui-mobile-p0.png'), fullPage: true });
  const tab = p0.locator('#logtab');
  if ((await tab.count()) > 0) {
    // 抽屉是 fixed，先滚到底再拉，截图里才落在手牌/工具这一屏
    await p0.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await p0.waitForTimeout(250);
    await tab.click({ timeout: 3000 }).catch(() => {});
    await p0.waitForTimeout(500);
    await p0.screenshot({ path: join(SHOTS, 'ui-mobile-log.png') });
  }

  console.log(`回合数 ${sess.st.turn}｜阶段 ${sess.st.phase}｜日志 ${sess.st.log.length} 行`);
  console.log(`拖放成功出牌：${dragPlayed} 次`);
  console.log(`截图：shots/ui-desktop-p0.png / ui-desktop-p1.png / ui-mobile-p0.png / ui-mobile-log.png`);
  if (errors.length > 0) {
    console.log('控制台错误：', errors.slice(0, 12).join(' | '));
  } else {
    console.log('控制台错误：无');
  }

  await browser.close();
  server.close();
  if (errors.length > 0) process.exit(1);
}

function findChrome(): string {
  const base = join(homedir(), 'AppData/Local/ms-playwright');
  const cands = [
    join(base, 'chromium-1223/chrome-win64/chrome.exe'),
    join(base, 'chromium-1223/chrome-win/chrome.exe'),
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ];
  for (const c of cands) if (existsSync(c)) return c;
  throw new Error('找不到 chromium 可执行文件');
}

void main();
