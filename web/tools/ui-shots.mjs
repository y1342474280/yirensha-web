/**
 * UI 截图自检：按「屏 × 视口」批量出图，供识图逐轮复核。
 *
 * 沙箱里没有系统 Chromium；脚本按以下顺序找可执行文件：
 *   1. $CHROME_PATH
 *   2. <home>/.cache/ms-playwright 下任意 chromium 版本（linux64 chrome）
 *   3. <home>/AppData/Local/ms-playwright 下的 Windows 版 chrome.exe
 *
 * 用法：
 *   node tools/ui-shots.mjs            # 全部屏 × 全部视口
 *   node tools/ui-shots.mjs lobby      # 只拍某几屏
 * 产物：shots/ui/<屏>-<视口>.png
 */
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import os from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const outDir = resolve(root, 'shots/ui');
mkdirSync(outDir, { recursive: true });

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  'phone-land': { width: 844, height: 390, isMobile: true, hasTouch: true },
  'phone-port': { width: 390, height: 844, isMobile: true, hasTouch: true },
};

function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const roots = [resolve(os.homedir(), '.cache/ms-playwright'), resolve(os.homedir(), 'AppData/Local/ms-playwright')];
  for (const base of roots) {
    if (!existsSync(base)) continue;
    for (const dir of readdirSync(base)) {
      for (const rel of [
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-win64/chrome.exe',
        'chrome-win/chrome.exe',
      ]) {
        const p = resolve(base, dir, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error('找不到 Chromium：请运行 npx playwright install chromium 或设置 CHROME_PATH');
}

const base = process.env.SHOT_BASE || 'http://127.0.0.1:8788';
const only = process.argv.slice(2);

const browser = await chromium.launch({ executablePath: findChrome(), args: ['--no-sandbox'] });

async function open(vpName) {
  const vp = VIEWPORTS[vpName];
  const ctx = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    isMobile: !!vp.isMobile,
    hasTouch: !!vp.hasTouch,
    deviceScaleFactor: 1,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('CONSOLE ' + m.text());
  });
  await page.goto(base + '/index.html' + (process.env.SHOT_QUERY || ''), { waitUntil: 'load' });
  await page.waitForTimeout(500);
  return { ctx, page, errors };
}

async function shot(page, name, vpName) {
  const file = resolve(outDir, `${name}-${vpName}.png`);
  await page.screenshot({ path: file });
  console.log('shot', file);
}

async function enterSolo(page) {
  await page.click('#solo');
  await page.waitForTimeout(400);
  if (await page.locator('.gatepreset').count()) {
    await page.locator('.gatepreset').first().click();
    await page.waitForTimeout(1200);
  }
  await page.waitForSelector('.duel', { timeout: 15000 });
  // 抽牌阶段的升阶询问会盖住棋盘：按默认选项过掉，露出对局界面
  for (let i = 0; i < 3; i++) {
    const opt = page.locator('.overlay .opt').first();
    if (!(await opt.count())) break;
    await opt.click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(700);
  }
  await page.waitForTimeout(900);
}

const screens = {
  async lobby(page, vpName) {
    await shot(page, '01-lobby', vpName);
  },
  async deck(page, vpName) {
    // 先导入一套预设卡组，让编辑器有真实内容（localStorage 跨刷新保留）
    await page.click('#solo');
    await page.waitForTimeout(350);
    if (await page.locator('.gatepreset').count()) {
      await page.locator('.gatepreset').first().click();
      await page.waitForTimeout(900);
    }
    await page.goto(base + '/index.html' + (process.env.SHOT_QUERY || ''), { waitUntil: 'load' });
    await page.waitForTimeout(500);
    await page.click('#mydecks');
    await page.waitForTimeout(700);
    if (await page.locator('.dkmdeck').count()) {
      await page.locator('.dkmdeck').first().click();
      await page.waitForTimeout(800);
    }
    await shot(page, '03-deck', vpName);
    // 手机「添加卡牌」整屏卡池：3–4 列大卡 + 底部安全区
    if (await page.locator('#dkmadd').count()) {
      await page.click('#dkmadd');
      await page.waitForTimeout(600);
      await shot(page, '06-deck-add', vpName);
    }
  },
  async rules(page, vpName) {
    await page.click('#rules');
    await page.waitForTimeout(700);
    await shot(page, '04-rules', vpName);
  },
  async duel(page, vpName) {
    await enterSolo(page);
    await shot(page, '02-duel', vpName);
    // 手机战报抽屉：顶栏关闭按钮 + 点遮罩收起，要单独留证据
    if (vpName === 'phone-land' && (await page.locator('#logtab').count())) {
      await page.click('#logtab');
      await page.waitForTimeout(500);
      await shot(page, '02-duel-log', vpName);
      await page.click('#logclose');
      await page.waitForTimeout(400);
      await shot(page, '02-duel-log-closed', vpName);
    }
  },
  async offline(page, vpName) {
    // 先导入预设卡组（否则会停在「先备一副卡组」拦截页），再连一个不存在的房间，
    // 触发 main.ts 的 renderDisconnected()（房间码 + 重连倒计时 + 回大厅）
    await page.click('#solo');
    await page.waitForTimeout(350);
    if (await page.locator('.gatepreset').count()) {
      await page.locator('.gatepreset').first().click();
      await page.waitForTimeout(1100);
    }
    await page.goto(base + '/index.html?room=DEMO', { waitUntil: 'load' });
    await page.waitForSelector('.disconnect', { timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(700);
    await shot(page, '05-offline', vpName);
  },
  async waiting(page, vpName) {
    // 用 Playwright 的 WebSocket 路由假造一个「握手成功但迟迟不开局」的房间，
    // 才能截到等待页（房间码 + 邀请链接 + 返回大厅）。不支持时跳过并说明。
    if (typeof page.routeWebSocket !== 'function') {
      console.log('SKIP waiting：当前 playwright-core 不支持 routeWebSocket');
      return;
    }
    await page.routeWebSocket(/\/api\/room\/WAIT\/ws/, (ws) => {
      ws.onMessage(() => {
        ws.send(JSON.stringify({ type: 'welcome', seat: 0, playerKey: 'demo-key', room: 'WAIT' }));
      });
    });
    await page.click('#solo');
    await page.waitForTimeout(350);
    if (await page.locator('.gatepreset').count()) {
      await page.locator('.gatepreset').first().click();
      await page.waitForTimeout(1000);
    }
    await page.goto(base + '/index.html?room=WAIT', { waitUntil: 'load' });
    await page.waitForSelector('.wcode', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(600);
    await shot(page, '07-waiting', vpName);
  },
};

const labels = {
  lobby: '01-lobby',
  duel: '02-duel',
  deck: '03-deck',
  rules: '04-rules',
  offline: '05-offline',
  waiting: '07-waiting',
};

for (const name of Object.keys(screens)) {
  if (only.length && !only.includes(name)) continue;
  for (const vpName of Object.keys(VIEWPORTS)) {
    const { ctx, page, errors } = await open(vpName);
    try {
      // 竖屏手机：按设计只展示旋转提示，不继续点按
      const gated = await page.locator('.orientation-gate[aria-hidden="false"]').count();
      if (gated) await shot(page, labels[name], vpName);
      else await screens[name](page, vpName);
    } catch (e) {
      console.log('FAIL', name, vpName, e.message.split('\n')[0]);
    }
    if (errors.length) console.log('ERRORS', name, vpName, errors.slice(0, 6));
    await ctx.close();
  }
}

await browser.close();
