/**
 * 界面自检：溢出 / 越界 / 文字截断 / 触控尺寸。
 * 只做静态量化检查，视觉判断仍以 shots/ui/*.png 逐屏识图为准。
 *
 * 用法：node tools/ui-audit.mjs [lobby|gate|duel|deck|rules]
 */
import { chromium } from 'playwright-core';
import { existsSync, readdirSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const base = process.env.SHOT_BASE || 'http://127.0.0.1:8788';
const only = process.argv.slice(2);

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
      if (!inScroller && (r.right > vw + 1 || r.left < -1)) push('out-of-viewport-x', el, `${Math.round(r.left)}..${Math.round(r.right)} / ${vw}`);
      if (!inScroller && (r.bottom > vh + 1 || r.top < -1)) push('out-of-viewport-y', el, `${Math.round(r.top)}..${Math.round(r.bottom)} / ${vh}`);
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
    return { vw, vh, issues: issues.slice(0, 40) };
  });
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

const flows = {
  async lobby(page, vp) {
    await audit(page, `lobby/${vp}`);
  },
  async duel(page, vp) {
    await enterDuel(page);
    await audit(page, `duel/${vp}`);
    // 手机：抽屉展开态也要没有 tap-small / overflow
    if (await page.locator('#logtab').count()) {
      await page.click('#logtab');
      await page.waitForTimeout(450);
      await audit(page, `duel-log/${vp}`);
      if (await page.locator('#logclose').count()) {
        await page.click('#logclose');
        await page.waitForTimeout(350);
      }
    }
    // 弹窗：规则书全屏面板
    if (await page.locator('#rules').count()) {
      await page.click('#rules');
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
