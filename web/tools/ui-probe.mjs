import { chromium } from 'playwright-core';
const exe = process.env.HOME + '/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome';
const base = 'http://127.0.0.1:8788/index.html';
const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('404')) errors.push('CONSOLE ' + m.text()); });

async function clearOverlays() {
  for (let i = 0; i < 12; i++) {
    if (await page.locator('#peekclose').count()) await page.locator('#peekclose').click({ timeout: 1500 }).catch(() => {});
    const overlay = page.locator('.overlay').first();
    if (!(await overlay.count())) break;
    const ok = page.locator('.overlay #ok').first();
    if (await ok.count()) {
      if (!(await ok.isDisabled().catch(() => true))) { await ok.click({ timeout: 1500 }).catch(() => {}); await page.waitForTimeout(300); continue; }
      const opts = page.locator('.overlay .opt');
      const n = await opts.count();
      for (let k = 0; k < n; k++) await opts.nth(k).click({ timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(200);
      if (!(await ok.isDisabled().catch(() => true))) { await ok.click({ timeout: 1500 }).catch(() => {}); await page.waitForTimeout(300); continue; }
    }
    const opt = page.locator('.overlay .opt').first();
    if (await opt.count()) { await opt.click({ timeout: 1500 }).catch(() => {}); await page.waitForTimeout(400); continue; }
    const cancel = page.locator('.overlay #cancel').first();
    if (await cancel.count()) { await cancel.click({ timeout: 1500 }).catch(() => {}); await page.waitForTimeout(300); continue; }
    break;
  }
  await page.waitForTimeout(300);
}

await page.goto(base);
await page.waitForTimeout(400);
await page.click('#solo');
await page.waitForTimeout(300);
if (await page.locator('.gatepreset').count()) {
  await page.locator('.gatepreset').first().click();
  await page.waitForTimeout(1400);
}
await page.waitForSelector('.duel');
await clearOverlays();
await page.screenshot({ path: 'shots/ui/probe-1-board.png' });

// 打一张能打的牌（没有就跳过）
const playable = page.locator('.hand .card[data-play]:not([data-play=""])').first();
if (await playable.count()) {
  await playable.click();
  await page.waitForTimeout(400);
  if (await page.locator('#peekplay:not([disabled])').count()) {
    await page.locator('#peekplay').click();
    await page.waitForTimeout(1200);
  }
}
await clearOverlays();
await page.screenshot({ path: 'shots/ui/probe-2-played.png' });

// 结束回合 → AI 行动
console.log('overlay before end', await page.locator('.overlay').count(), (await page.locator('.overlay').first().innerHTML().catch(() => ''))?.slice(0, 240));
if (await page.locator('#end').count() && !(await page.locator('#end').isDisabled().catch(() => true))) {
  await page.locator('#end').click();
  await page.waitForTimeout(1800);
  await page.screenshot({ path: 'shots/ui/probe-3-thinking.png' });
  await page.waitForTimeout(7000);
}
await clearOverlays();
await page.screenshot({ path: 'shots/ui/probe-4-opp-turn.png' });

// 区域查看器
if (await page.locator('[data-z="grave"][data-zp="0"]').count()) {
  await page.locator('[data-z="grave"][data-zp="0"]').first().click({ force: true });
  await page.waitForTimeout(600);
  await page.screenshot({ path: 'shots/ui/probe-5-zone.png' });
  await clearOverlays();
}

console.log('errors:', errors.slice(0, 8));
await page.goto(base + '?ui=legacy');
await page.waitForTimeout(700);
await page.screenshot({ path: 'shots/ui/probe-6-legacy.png' });
await browser.close();
