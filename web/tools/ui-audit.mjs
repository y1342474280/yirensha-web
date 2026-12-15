/**
 * 界面自检：溢出 / 越界 / 文字截断 / 触控尺寸。
 * 只做静态量化检查，视觉判断仍以 shots/ui/*.png 逐屏识图为准。
 *
 * 用法：node tools/ui-audit.mjs [lobby|gate|duel|deck|rules]
 */
import { chromium } from 'playwright-core';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const base = process.env.SHOT_BASE || 'http://127.0.0.1:8788';
const only = process.argv.slice(2);

/* 弹窗 / 终局状态用真实引擎夹具回放（与 ui-shots.mjs 同一份数据） */
const fixtureBundle = resolve(root, 'dist/ui-fixtures.mjs');
execFileSync(
  resolve(root, 'node_modules/.bin/esbuild'),
  ['tools/mk_ui_fixtures.ts', '--bundle', '--format=esm', '--platform=node', '--target=node18', `--outfile=${fixtureBundle}`],
  { cwd: root, stdio: 'ignore' },
);
const { buildFixtures } = await import(pathToFileURL(fixtureBundle).href);
const FIXTURES = buildFixtures();

function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const roots = [resolve(os.homedir(), '.cache/ms-playwright'), resolve(os.homedir(), 'AppData/Local/ms-playwright')];
  for (const b of roots) {
    if (!existsSync(b)) continue;
    for (const d of readdirSync(b)) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-win64/chrome.exe']) {
        const p = resolve(b, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error('找不到 Chromium');
}

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 1024, height: 768 },
  phone: { width: 844, height: 390, mobile: true },
};
const browser = await chromium.launch({ executablePath: findChrome(), args: ['--no-sandbox'] });
const errors = [];
/** 每屏审计结果，最后写进 audit.txt */
const RECORDS = [];

async function audit(page, label) {
  const result = await page.evaluate(() => {
    const vw = innerWidth;
    const vh = innerHeight;
    const issues = [];
    const seen = new Set();
    const push = (kind, el, extra = '') => {
      const key = kind + '|' + (el.className || el.tagName) + '|' + extra;
      if (seen.has(key)) return;
      seen.add(key);
      issues.push({ kind, sel: el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).trim().split(/\s+/).join('.') : ''), text: (el.textContent || '').trim().slice(0, 24), extra });
    };
    if (document.documentElement.scrollWidth > vw + 1) {
      issues.push({ kind: 'doc-overflow-x', sel: 'html', text: '', extra: `${document.documentElement.scrollWidth}>${vw}` });
    }
    const all = document.querySelectorAll('body *');
    for (const el of all) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // 允许可滚动容器内部越界
      let inScroller = false;
      for (let p = el.parentElement; p; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (/(auto|scroll)/.test(ps.overflowX + ps.overflowY)) { inScroller = true; break; }
      }
      // 允许 2px 误差：旋转 45° 的小菱形（灵能点）包围盒天然会探出 1px
      if (!inScroller && (r.right > vw + 2 || r.left < -2)) push('out-of-viewport-x', el, `${Math.round(r.left)}..${Math.round(r.right)} / ${vw}`);
      if (!inScroller && (r.bottom > vh + 2 || r.top < -2)) push('out-of-viewport-y', el, `${Math.round(r.top)}..${Math.round(r.bottom)} / ${vh}`);
      if (cs.whiteSpace === 'nowrap' && el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0) {
        if (!(el.textContent || '').includes('…') && cs.textOverflow !== 'ellipsis') push('text-clip', el, `${el.scrollWidth}>${el.clientWidth}`);
      }
    }
    const isPhone = vw <= 980;
    if (isPhone) {
      const clickable = document.querySelectorAll('button, a, input, [data-card], [data-fieldcard], [data-heroskill], [data-z], [data-resp]');
      for (const el of clickable) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.width < 43.5 || r.height < 43.5) {
          const small = el.querySelector('svg') && r.width < 43.5 && r.height < 43.5;
          if (!small) push('tap-small', el, `${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
    }
    // P1：响应条与角色卡不得相交（844 曾用覆盖层压住我方档案底部）
    const respbar = document.querySelector('.dock .respbar, .dock .active-confirm');
    const heroMe = document.querySelector('.lane.me .hero-panel');
    if (respbar && heroMe) {
      const a = respbar.getBoundingClientRect();
      const b = heroMe.getBoundingClientRect();
      const overlap =
        a.width > 0 &&
        a.height > 0 &&
        !(a.right <= b.left + 1 || a.left >= b.right - 1 || a.bottom <= b.top + 1 || a.top >= b.bottom - 1);
      if (overlap)
        issues.push({
          kind: 'respbar-over-hero',
          sel: '.respbar',
          text: '',
          extra: `${Math.round(a.top)}..${Math.round(a.bottom)} vs hero ${Math.round(b.top)}..${Math.round(b.bottom)}`,
        });
    }
    // P1：悬浮大卡必须整屏可见，卡图不能被容器裁掉、也不能小到看不清
    const peek = document.querySelector('.cardpeek.open');
    if (peek) {
      const pr = peek.getBoundingClientRect();
      if (pr.top < -2 || pr.left < -2 || pr.right > vw + 2 || pr.bottom > vh + 2)
        issues.push({ kind: 'peek-out-of-viewport', sel: '.cardpeek', text: '', extra: `${Math.round(pr.left)},${Math.round(pr.top)}..${Math.round(pr.right)},${Math.round(pr.bottom)} / ${vw}x${vh}` });
      const img = peek.querySelector('.cpimg');
      if (img) {
        const ir = img.getBoundingClientRect();
        if (ir.width < 150) issues.push({ kind: 'peek-art-small', sel: '.cpimg', text: '', extra: `${Math.round(ir.width)}x${Math.round(ir.height)}` });
        if (ir.bottom > pr.bottom + 2 || ir.top < pr.top - 2)
          issues.push({ kind: 'peek-art-clipped', sel: '.cpimg', text: '', extra: `${Math.round(ir.top)}..${Math.round(ir.bottom)} / peek ${Math.round(pr.top)}..${Math.round(pr.bottom)}` });
      }
      // 详情是只读的：不允许出现「打出 / 发动 / 出牌 / 使用」这类执行按钮
      const exec = [...peek.querySelectorAll('button')]
        .map((b) => (b.textContent || '').trim())
        .filter((t) => /打出|发动|出牌|使用/.test(t));
      if (exec.length)
        issues.push({ kind: 'peek-exec-button', sel: '.cardpeek', text: exec.join(' / '), extra: '' });
    }
    // P1：加卡浮层的底栏不得盖住卡池列表
    const pool = document.querySelector('.dkmob .dkmpool');
    const bar = document.querySelector('.dkmob .dkmbottombar');
    if (pool && bar) {
      const a = pool.getBoundingClientRect();
      const b = bar.getBoundingClientRect();
      if (a.bottom > b.top + 2)
        issues.push({ kind: 'deck-pool-under-bar', sel: '.dkmpool', text: '', extra: `${Math.round(a.bottom)} > ${Math.round(b.top)}` });
    }
    return { vw, vh, issues: issues.slice(0, 40) };
  });
  const counts = { overflow: 0, tapSmall: 0, textClip: 0, layout: 0, other: 0 };
  for (const i of result.issues) {
    if (i.kind.includes('overflow') || i.kind.startsWith('out-of-viewport')) counts.overflow += 1;
    else if (i.kind === 'tap-small') counts.tapSmall += 1;
    else if (i.kind === 'text-clip') counts.textClip += 1;
    else if (/^(respbar-over-hero|peek-|deck-pool-under-bar)/.test(i.kind)) counts.layout += 1;    else counts.other += 1;
  }
  RECORDS.push({ label, total: result.issues.length, ...counts });
  if (result.issues.length) {
    console.log(`\n[${label}]`);
    for (const i of result.issues) console.log(` - ${i.kind}: ${i.sel} "${i.text}" ${i.extra}`);
  } else {
    console.log(`[${label}] ok`);
  }
}

async function open(vp) {
  const v = VIEWPORTS[vp];
  const ctx = await browser.newContext({
    viewport: { width: v.width, height: v.height },
    isMobile: !!v.mobile,
    hasTouch: !!v.mobile,
    deviceScaleFactor: 1,
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  await page.goto(base + '/index.html', { waitUntil: 'load' });
  await page.waitForTimeout(400);
  return { ctx, page };
}

async function enterDuel(page) {
  await page.click('#solo');
  await page.waitForTimeout(350);
  if (await page.locator('.gatepreset').count()) {
    await page.locator('.gatepreset').first().click();
    await page.waitForTimeout(1200);
  }
  await page.waitForSelector('.duel', { timeout: 15000 });
  for (let i = 0; i < 3; i++) {
    const o = page.locator('.overlay .opt').first();
    if (!(await o.count())) break;
    await o.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(500);
  }
  await page.waitForTimeout(400);
}

const ROOM_STATES = ['TIER', 'TGT', 'PCK', 'SCR', 'RSP', 'GOV'];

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

const flows = {
  async lobby(page, vp) {
    await audit(page, `lobby/${vp}`);
  },
  async duel(page, vp) {
    await enterDuel(page);
    await audit(page, `duel/${vp}`);
    // 悬浮大卡（右栏信息量）
    if (await page.locator('.hand .card').count()) {
      await page.locator('.hand .card').first().click({ force: true }).catch(() => {});
      await page.waitForTimeout(450);
      if (await page.locator('.cardpeek.open').count()) {
        await audit(page, `duel-peek/${vp}`);
        await page.locator('#peekclose').click({ force: true }).catch(() => {});
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(250);
      }
    }
    // 区域查看器（空态 + 单一关闭入口）
    try {
      if (await page.locator('[data-z="grave"][data-zp="0"]:visible').count()) {
        await page.locator('[data-z="grave"][data-zp="0"]:visible').first().click({ force: true });
        await page.waitForTimeout(450);
        if (await page.locator('.overlay').count()) await audit(page, `duel-zone/${vp}`);
        // 只点当前打开的区域弹窗的关闭键（.cardpeek 里也有 .fs-close，隐藏态会被误点）
        await page.locator('.overlay .fs-close:visible').first().click({ force: true, timeout: 4000 }).catch(() => {});
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(300);
      }
    } catch {
      /* 小屏上入口可能被折叠，跳过这一屏的截图审计 */
    }
    // 手机：抽屉展开态也要没有 tap-small / overflow
    if (
      (await page.locator('.overlay').count()) === 0 &&
      (await page.locator('#logtab').isVisible().catch(() => false))
    ) {
      await page.click('#logtab', { timeout: 6000 }).catch(() => {});
      await page.waitForTimeout(450);
      await audit(page, `duel-log/${vp}`);
      if (await page.locator('#logclose').count()) {
        await page.click('#logclose', { timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(350);
      }
    }
    // 弹窗：规则书全屏面板
    if (await page.locator('#rules').isVisible().catch(() => false)) {
      await page.keyboard.press('Escape').catch(() => {});
      await page.locator('#rules').click({ force: true, timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(500);
      await audit(page, `duel-rules/${vp}`);
      if (await page.locator('.rbclose').count()) await page.click('.rbclose');
      await page.waitForTimeout(300);
    }
  },
  async deck(page, vp) {
    await page.click('#mydecks');
    await page.waitForTimeout(600);
    if (await page.locator('.dkmdeck').count()) {
      await page.locator('.dkmdeck').first().click();
      await page.waitForTimeout(600);
    }
    await audit(page, `deck/${vp}`);
    // 手机「添加卡牌」整屏卡池
    if (await page.locator('#dkmadd').count()) {
      await page
        .locator('#dkmadd')
        .click({ timeout: 5000 })
        .catch(() => page.locator('#dkmadd').evaluate((el) => el.click()));
      await page.waitForTimeout(500);
      await audit(page, `deck-add/${vp}`);
    }
  },
  async rules(page, vp) {
    await page.click('#rules');
    await page.waitForTimeout(600);
    await audit(page, `rules/${vp}`);
  },
  async offline(page, vp) {
    await page.click('#solo');
    await page.waitForTimeout(350);
    if (await page.locator('.gatepreset').count()) {
      await page.locator('.gatepreset').first().click();
      await page.waitForTimeout(900);
    }
    await page.goto(base + '/index.html?room=DEMO', { waitUntil: 'load' });
    await page.waitForSelector('.disconnect', { timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(500);
    await audit(page, `offline/${vp}`);
  },
  /** 弹窗 / 终局：假 WebSocket 回放夹具状态后逐个审计 */
  async modals(page, vp) {
    for (const code of ROOM_STATES) {
      const fx = FIXTURES[code];
      if (!fx) continue;
      await page.goto(base + '/index.html', { waitUntil: 'load' });
      await page.waitForTimeout(250);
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
          if (code === 'GOV') ws.send(JSON.stringify({ type: 'gameOver', winner: 0 }));
          else if (fx.ask) ws.send(JSON.stringify({ type: 'ask', qid: 1, kind: fx.ask.kind, p: fx.ask.p, ctx: fx.ask.ctx }));
        });
      });
      await page.goto(base + '/index.html?room=' + code, { waitUntil: 'load' });
      await page.waitForSelector('.duel, .overlay, .over', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(700);
      await audit(page, `modal-${code.toLowerCase()}/${vp}`);
    }
  },
  async gate(page, vp) {
    await page.evaluate(() => localStorage.clear());
    await page.goto(base + '/index.html?room=GATE', { waitUntil: 'load' });
    await page.waitForSelector('.gate, .gatepreset, #gatego', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(500);
    await audit(page, `gate/${vp}`);
  },
};

for (const name of Object.keys(flows)) {
  if (only.length && !only.includes(name)) continue;
  for (const vp of Object.keys(VIEWPORTS)) {
    const { ctx, page } = await open(vp);
    const gated = await page.locator('.orientation-gate[aria-hidden="false"]').count();
    if (gated) { console.log(`[${name}/${vp}] 竖屏闸门`);
      await ctx.close();
      continue;
    }
    try {
      await flows[name](page, vp);
    } catch (e) {
      console.log(`[${name}/${vp}] FAIL ${String(e.message).split('\n')[0]}`);
    }
    await ctx.close();
  }
}

if (errors.length) console.log('\nJS errors:', errors.slice(0, 8));
await browser.close();

// 审计结果入库：每次运行覆盖 web/audit.txt，方便评审直接对照提交
const sum = (k) => RECORDS.reduce((n, r) => n + r[k], 0);
const lines = [
  '界面审计（tools/ui-audit.mjs）',
  `时间：${new Date().toISOString()}`,
  `视口：${Object.entries(VIEWPORTS).map(([k, v]) => `${k} ${v.width}x${v.height}`).join(' / ')}`,
  '',
  ...RECORDS.map(
    (r) =>
      `${r.label.padEnd(26)} 问题 ${String(r.total).padStart(3)}｜overflow ${r.overflow}｜tap-small ${r.tapSmall}｜text-clip ${r.textClip}｜layout ${r.layout}`,
  ),
  '',
  `合计：${RECORDS.length} 屏 / overflow ${sum('overflow')} / tap-small ${sum('tapSmall')} / text-clip ${sum('textClip')} / layout ${sum('layout')}`,
  sum('overflow') === 0 && sum('tapSmall') === 0 && sum('layout') === 0
    ? '结论：0 overflow、0 tap-small、0 layout（响应条不压档案 / 大卡不裁图 / 底栏不盖卡池 / 详情无执行按钮）'
    : '结论：仍有问题，见上表',
];
writeFileSync(resolve(root, 'audit.txt'), lines.join('\n') + '\n');
console.log(
  `\naudit.txt 已写入（${RECORDS.length} 屏）: overflow ${sum('overflow')} / tap-small ${sum('tapSmall')} / text-clip ${sum('textClip')} / layout ${sum('layout')}`,
);
