/**
 * 冒烟测试：用真实浏览器打开 index.html（file:// 协议，模拟双击打开的场景），
 * 收集控制台报错，走一遍大厅 → 我的卡组 面板。
 *
 * 2026-10-22：同屏热座模式已删除，此前的"打一轮牌"探针失去驱动入口，
 * 一并删除（引擎层断言在 tests/run.ts，联机层在 tests/net.test.ts）。
 * 这里只保底"页面能起来、面板能开、没有控制台报错"。
 */
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import os from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const shotDir = resolve(root, 'shots');
if (!existsSync(shotDir)) mkdirSync(shotDir);

function findChrome() {
  const base = resolve(os.homedir(), 'AppData/Local/ms-playwright');
  const cands = [
    resolve(base, 'chromium-1223/chrome-win64/chrome.exe'),
    resolve(base, 'chromium-1223/chrome-win/chrome.exe'),
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ];
  for (const c of cands) if (existsSync(c)) return c;
  throw new Error('找不到 chromium 可执行文件');
}

const browser = await chromium.launch({ executablePath: findChrome() });
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });

const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

await page.goto('file:///' + resolve(root, 'index.html').replace(/\\/g, '/'));
await page.waitForTimeout(600);

// 1) 大厅三件套
for (const id of ['create', 'join', 'mydecks', 'rules']) {
  const n = await page.locator('#' + id).count();
  console.log(`大厅按钮 #${id}：`, n > 0 ? '在' : '缺失！');
  if (n === 0) errors.push('大厅缺少 #' + id);
}
await page.screenshot({ path: resolve(shotDir, '01-lobby.png') });

// 2) 我的卡组面板能打开
await page.click('#mydecks');
await page.waitForTimeout(500);
const deckOpen = await page.locator('.deckwrap, .deckpanel').count();
console.log('卡组面板：', deckOpen > 0 ? '打开' : '没打开！');
if (deckOpen === 0) errors.push('卡组面板打不开');
await page.screenshot({ path: resolve(shotDir, '02-deck.png') });

// 3) 关掉面板，回大厅（首次打开会弹英雄选择，先点「稍后再说」）
if (await page.locator('#dkheroclose').count()) {
  await page.click('#dkheroclose');
  await page.waitForTimeout(250);
}
await page.click('#dkclose');
await page.waitForTimeout(250);

// 4) 规则手册：大厅入口 → 打开 → 关键词跳词典 → 搜索 → 关闭
await page.click('#rules');
await page.waitForTimeout(400);
const rbOpen = await page.locator('.rbpanel #rb-intro').count();
console.log('规则手册：', rbOpen > 0 ? '打开' : '没打开！');
if (rbOpen === 0) errors.push('规则手册打不开');
await page.screenshot({ path: resolve(shotDir, '03-rules.png') });

await page.locator('.rbkw[data-jump="瞬发"]').click();
await page.waitForTimeout(500);
const jumped = await page.locator('#rbpage-terms .rbterm[data-term="瞬发"]').count();
const termsOn = await page.locator('.rbtab[data-tab="terms"].on').count();
console.log('关键词跳词典：', jumped > 0 && termsOn > 0 ? '通' : '不通！');
if (jumped === 0 || termsOn === 0) errors.push('关键词跳转失败');

await page.fill('#rbsearch', '灵能');
await page.waitForTimeout(300);
const visibleTerms = await page.locator('#rbpage-terms .rbterm:not(.hide)').count();
console.log('词条搜索「灵能」：', visibleTerms, '条');
if (visibleTerms === 0) errors.push('词条搜索无结果');
await page.screenshot({ path: resolve(shotDir, '04-terms.png') });

await page.keyboard.press('Escape');
await page.waitForTimeout(200);
const rbClosed = await page.locator('.rbover').count();
console.log('规则手册关闭：', rbClosed === 0 ? '已关' : '残留！');
if (rbClosed > 0) errors.push('规则手册关不掉');

console.log('\n控制台错误：', errors.length === 0 ? '无' : errors.join(' | '));
await browser.close();
if (errors.length > 0) process.exit(1);
