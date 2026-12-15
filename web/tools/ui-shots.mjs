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
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import os from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const outDir = resolve(root, 'shots/ui');
mkdirSync(outDir, { recursive: true });

/*
 * 弹窗 / 终局这些状态靠随机对局很难稳定撞到，改成用真实引擎造夹具
 * （tools/mk_ui_fixtures.ts），再用假 WebSocket 回放同一条服务器消息链路。
 * 每次运行都重建夹具，避免拿到上一版卡的旧状态。
 */
const fixtureBundle = resolve(root, 'dist/ui-fixtures.mjs');
execFileSync(
  resolve(root, 'node_modules/.bin/esbuild'),
  ['tools/mk_ui_fixtures.ts', '--bundle', '--format=esm', '--platform=node', '--target=node18', `--outfile=${fixtureBundle}`],
  { cwd: root, stdio: 'ignore' },
);
const { buildFixtures } = await import(pathToFileURL(fixtureBundle).href);
const FIXTURES = buildFixtures();

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 1024, height: 768 },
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

async function ensurePreset(page) {
  const has = await page.evaluate(() => !!localStorage.getItem('kapaiDecks.v1'));
  if (has) return;
  await page.click('#solo');
  await page.waitForTimeout(350);
  if (await page.locator('.gatepreset').count()) {
    await page.locator('.gatepreset').first().click();
    await page.waitForTimeout(1200);
  }
}

/**
 * 假 WebSocket 回放一个夹具状态：握手后发 welcome → state → ask。
 * 走的是和真服务器完全相同的协议，所以界面代码不需要任何测试分支。
 */
async function roomState(page, code, vpName, label) {
  const fx = FIXTURES[code];
  if (!fx) {
    console.log('SKIP', code, '没有夹具');
    return;
  }
  await page.goto(base + '/index.html', { waitUntil: 'load' });
  await page.waitForTimeout(300);
  await ensurePreset(page);
  await page.routeWebSocket(new RegExp(`/api/room/${code}/ws`), (ws) => {
    ws.onMessage((raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type !== 'hello') return;
      ws.send(JSON.stringify({ type: 'welcome', seat: 0, playerKey: 'demo-key', room: code, resumed: false, name: '我方' }));
      ws.send(
        JSON.stringify({
          type: 'state',
          view: fx.view,
          logTotal: (fx.view.log || []).length,
          gameOver: code === 'GOV' ? 0 : null,
          thinking: null,
        }),
      );
      if (code === 'GOV') {
        ws.send(JSON.stringify({ type: 'gameOver', winner: 0 }));
        return;
      }
      if (fx.ask) ws.send(JSON.stringify({ type: 'ask', qid: 1, kind: fx.ask.kind, p: fx.ask.p, ctx: fx.ask.ctx }));
    });
  });
  await page.goto(base + '/index.html?room=' + code, { waitUntil: 'load' });
  await page.waitForSelector('.duel, .overlay, .over, .cardpeek.open', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
  await shot(page, label, vpName);
}

/** 弹窗 / 终局状态清单：房号 → 截图名 */
const ROOM_STATES = [
  ['TIER', 'probe-modal-tier'],
  ['TGT', 'probe-modal-target'],
  ['PCK', 'probe-modal-pick'],
  ['SCR', 'probe-modal-scry'],
  ['RSP', 'probe-modal-response'],
  ['FLD', 'probe-field'],
  ['GOV', 'probe-gameover'],
];

/**
 * 拖拽出牌：按住可打出的手牌向上拖出牌区 → 截「拖动中」，松手 → 截「已打出」。
 * 桌面与手机走同一套 Pointer Events（这里用鼠标指针驱动，触屏是同一段代码）。
 * 需要目标的牌松手后会弹现有的目标/选牌窗 —— 那张图本身就是「已打出」的证据。
 */
async function dragPlay(page, vpName) {
  const pick = () => page.locator('.hand .card[data-play]:not([data-play=""])').first();
  if (!(await pick().count())) {
    // 单人局里 AI 也可能抢先手：结束我方回合，等 AI 走完再看一次
    const end = page.locator('#end');
    if ((await end.count()) && (await end.isEnabled().catch(() => false))) {
      await end.click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(4000);
    }
  }
  const card = pick();
  if (!(await card.count())) {
    console.log('SKIP drag', vpName, '当前没有可打出的手牌（不是我的出牌阶段）');
    return;
  }
  const box = await card.boundingBox();
  if (!box) return;
  const before = await page.locator('.hand .card').count();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx, cy - 48, { steps: 5 });
  await page.mouse.move(cx, Math.max(24, box.y - 120), { steps: 12 });
  await page.waitForTimeout(260);
  await shot(page, 'probe-drag', vpName);
  await page.mouse.up();
  await page.waitForTimeout(1400);
  const after = await page.locator('.hand .card').count();
  const modal = await page.locator('.overlay').count();
  console.log('drag-play', vpName, `${before} -> ${after}`, modal ? '（弹目标/选牌窗）' : '');
  await shot(page, 'probe-played', vpName);
  // 收尾：把目标/选牌窗按默认选项点掉，后面不再需要它
  const opt = page.locator('.overlay .opt').first();
  if (await opt.count()) {
    await opt.click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(900);
  }
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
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
    // 悬浮大卡（左栏信息是否填满、卡名层级）
    if (await page.locator('.hand .card').count()) {
      await page.locator('.hand .card').first().click({ force: true }).catch(() => {});
      await page.waitForTimeout(450);
      if (await page.locator('.cardpeek.open').count()) {
        await shot(page, 'probe-2-peek', vpName);
        await page.keyboard.press('Escape');
        await page.locator('#peekclose').click({ force: true, timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(400);
      }
    }
    // 区域查看器（空态纹样 + 单一关闭入口）
    try {
      await page
        .locator('[data-z="grave"][data-zp="0"]:visible')
        .first()
        .click({ force: true, timeout: 4000 });
      await page.waitForTimeout(500);
      if (await page.locator('.overlay .zgrid, .overlay .zempty').count()) await shot(page, 'probe-zone', vpName);
      await page.locator('.overlay .fs-close').first().click({ force: true, timeout: 3000 }).catch(() => {});
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
    } catch (e) {
      console.log('SKIP zone', vpName, String(e.message).split('\n')[0]);
    }
    // 手机战报抽屉：顶栏关闭按钮 + 点遮罩收起，要单独留证据
    if (vpName === 'phone-land' && (await page.locator('#logtab').isVisible().catch(() => false))) {
      await page.keyboard.press('Escape').catch(() => {});
      await page.click('#logtab', { force: true, timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(500);
      await shot(page, '02-duel-log', vpName);
      await page.locator('#logclose').click({ force: true, timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(400);
      await shot(page, '02-duel-log-closed', vpName);
    }
    // 拖拽出牌（唯一出牌路径）：拖动中 + 松手已打出 两个状态各留一张
    await dragPlay(page, vpName);
  },
  async modals(page, vpName) {
    for (const [code, label] of ROOM_STATES) await roomState(page, code, vpName, label);
  },
  async gate(page, vpName) {
    // 备战页：没有可用对战卡组时的拦截（房间码 + 一键导入预设）
    await page.evaluate(() => localStorage.clear());
    await page.goto(base + '/index.html?room=GATE', { waitUntil: 'load' });
    await page.waitForSelector('.gate, .gatepreset, #gatego', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(600);
    await shot(page, 'probe-gate', vpName);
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
  modals: 'probe-modal-tier',
  gate: 'probe-gate',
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
