/**
 * 卡组界面「加牌不跳位」验证。
 *
 * 用户反馈：翻着卡池点「入牌堆」，整个面板重绘、滚动位置被清零，浏览被打断。
 * 这里用真实浏览器（file:// 协议，等同双击打开）复现操作并断言：
 *   1. 连加 6 张牌后，左侧卡池的 scrollTop 不变
 *   2. 右侧牌堆面板的 scrollTop 不变
 *   3. 状态条计数、右侧牌堆行数确实更新了（不是"什么都没发生"）
 *   4. 详情弹窗里加入、收藏之后也不跳位
 *   5. 换筛选条件时卡池回到顶部（结果集变了，回顶部是对的）
 */
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? ' —— ' + extra : ''}`);
  }
};

const browser = await chromium.launch({ executablePath: findChrome() });
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});

await page.goto(pathToFileURL(resolve(root, 'index.html')).href);
await page.waitForSelector('#mydecks', { timeout: 8000 });
await page.click('#mydecks');
await page.waitForSelector('.dklist .dkcard', { timeout: 8000 });

// 未绑定英雄时，进入「我的卡组」会先盖一层英雄选择；本探针只测卡池滚动，先关掉它
const dismissHero = async () => {
  const btn = await page.$('#dkheroclose');
  if (!btn) return;
  await btn.click();
  await page.waitForSelector('.dkheromask', { state: 'detached', timeout: 4000 });
};
await dismissHero();

const listTop = () => page.$eval('.dklist', (el) => el.scrollTop);
const editTop = () => page.$eval('.dkedit', (el) => el.scrollTop);
const stat = () => page.$eval('.dkstat', (el) => el.textContent.replace(/\s+/g, ' ').trim());
const deckRows = () => page.$$eval('.dkdecklist .dkrow', (els) => els.length);
// 牌堆列表同名合并成一行（×2），所以张数要按 ×N 求和，不能数行
const deckCards = () =>
  page.$$eval('.dkdecklist .dkcount', (els) =>
    els.reduce((n, e) => n + Number(e.textContent.replace(/\D/g, '')), 0),
  );

console.log('\n【卡池里连点「入牌堆」】');
await page.$eval('.dklist', (el) => (el.scrollTop = 1500));
await page.$eval('.dkedit', (el) => (el.scrollTop = 200));
const before = { list: await listTop(), edit: await editTop() };
ok(before.list > 1000, `卡池先滚到 ${before.list}px`, '滚动没生效');

// 连加 6 张不同的牌（点可见区域内的按钮，模拟真人边翻边加）
const clicked = [];
for (let i = 0; i < 6; i++) {
  const name = await page.evaluate(() => {
    const list = document.querySelector('.dklist');
    const lr = list.getBoundingClientRect();
    const btns = [...list.querySelectorAll('[data-add="deck"]')].filter((b) => {
      if (b.disabled) return false;
      const r = b.getBoundingClientRect();
      return r.top > lr.top && r.bottom < lr.bottom; // 只点视野里看得见的
    });
    const b = btns[Math.floor(btns.length / 2)];
    if (!b) return '';
    const n = b.closest('.dkcard').querySelector('.dkcname').textContent.trim();
    b.click();
    return n;
  });
  clicked.push(name);
  await page.waitForTimeout(30);
}
console.log(`  实际点了：${clicked.join('、')}`);

const after = { list: await listTop(), edit: await editTop() };
ok(after.list === before.list, `加 6 张后卡池仍在 ${after.list}px`, `被弹到 ${after.list}px`);
ok(after.edit === before.edit, `加 6 张后右侧面板仍在 ${after.edit}px`, `被弹到 ${after.edit}px`);

const s = await stat();
ok(/牌堆 6\/30/.test(s), '状态条牌堆计数 = 6/30', s);
ok((await deckCards()) === 6, '右侧牌堆列表合计 6 张', `实际 ${await deckCards()} 张`);
ok(/＋/.test(s), '状态条显示刚才加了哪张', s);

console.log('\n【详情弹窗里加入 / 收藏】');
await page.$eval('.dklist', (el) => (el.scrollTop = 900));
const before2 = { list: await listTop(), edit: await editTop() };
await page.evaluate(() => {
  const list = document.querySelector('.dklist');
  const lr = list.getBoundingClientRect();
  const cards = [...list.querySelectorAll('.dkcard')].filter((c) => {
    const r = c.getBoundingClientRect();
    return r.top > lr.top + 40 && r.bottom < lr.bottom - 40;
  });
  cards[0].click();
});
await page.waitForSelector('.dkdetail', { timeout: 4000 });
await page.click('.dkdetail #bgfav');
await page.waitForTimeout(50);
ok((await listTop()) === before2.list, '弹窗里收藏后卡池不跳位', `被弹到 ${await listTop()}px`);

await page.evaluate(() => {
  const list = document.querySelector('.dklist');
  const lr = list.getBoundingClientRect();
  const cards = [...list.querySelectorAll('.dkcard')].filter((c) => {
    const r = c.getBoundingClientRect();
    return r.top > lr.top + 40 && r.bottom < lr.bottom - 40;
  });
  cards[1].click();
});
await page.waitForSelector('.dkdetail', { timeout: 4000 });
await page.click('.dkdetail #bgdeck');
await page.waitForTimeout(50);
ok((await listTop()) === before2.list, '弹窗里入牌堆后卡池不跳位', `被弹到 ${await listTop()}px`);
ok(/牌堆 7\/30/.test(await stat()), '牌堆变成 7/30', await stat());
ok((await deckCards()) === 7, '右侧牌堆合计 7 张', `实际 ${await deckCards()} 张`);
ok((await deckRows()) <= 7, '牌堆行数 ≤ 7（同名合并）', `${await deckRows()} 行`);

console.log('\n【同名上限：加到 2 张后按钮自动变灰（不重绘也要跟着变）】');
const limitCase = await page.evaluate(() => {
  const card = document.querySelector('.dklist .dkcard');
  const btn = card.querySelector('[data-add="deck"]');
  const id = card.dataset.detail;
  // 加到加不动为止
  let n = 0;
  while (!btn.disabled && n < 5) {
    btn.click();
    n++;
  }
  return { id, clicks: n, disabled: btn.disabled, title: btn.title, riverDisabled: card.querySelector('[data-add="river"]').disabled };
});
ok(limitCase.clicks === 2, '同一张卡能加 2 张', `实际点了 ${limitCase.clicks} 次`);
ok(limitCase.disabled === true, '第 3 张时「入牌堆」自动变灰');
ok(/同名|传说/.test(limitCase.title), '悬停提示给出原因', limitCase.title);
ok(limitCase.riverDisabled === true, '「入牌河」同步变灰（同名合计）');

console.log('\n【换筛选条件：卡池回顶部】');
await page.selectOption('#dkcat', '法术');
await page.waitForTimeout(60);
ok((await listTop()) === 0, '换类型筛选后卡池回到顶部', `停在 ${await listTop()}px`);

console.log('\n【关掉面板再打开，接着上次的位置】');
await page.$eval('.dklist', (el) => (el.scrollTop = 1200));
const kept = await listTop();
await page.click('#dkclose');
await page.waitForSelector('.deckwrap', { state: 'detached', timeout: 4000 });
await page.click('#mydecks');
await page.waitForSelector('.dklist .dkcard', { timeout: 4000 });
await dismissHero();
await page.waitForTimeout(80);
ok((await listTop()) === kept, `重开后仍停在 ${kept}px`, `停在 ${await listTop()}px`);

await page.screenshot({ path: resolve(shotDir, 'deck-scroll.png') });
await page.selectOption('#dkcat', '');
await page.waitForTimeout(60);
await page.screenshot({ path: resolve(shotDir, 'deck-scroll-full.png') });

ok(errors.length === 0, '控制台无报错', errors.join(' | '));

await browser.close();
console.log('\n==================================================');
console.log(`通过 ${pass}｜失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
