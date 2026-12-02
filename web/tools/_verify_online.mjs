import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import os from 'node:os';
const base = resolve(os.homedir(), 'AppData/Local/ms-playwright');
const exe = [resolve(base,'chromium-1223/chrome-win64/chrome.exe'), resolve(base,'chromium-1223/chrome-win/chrome.exe'), 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
const b = await chromium.launch({ executablePath: exe });
const p = await b.newPage({ viewport: { width: 1280, height: 880 }, deviceScaleFactor: 2 });
const bad = [];
p.on('response', (r) => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`); });
p.on('pageerror', (e) => bad.push('PAGEERROR ' + e.message));
await p.goto('http://127.0.0.1:8788/');
await p.waitForSelector('#mydecks', { timeout: 10000 });
// 主题是否生效：body 背景应该是宣纸色
const bg = await p.evaluate(() => getComputedStyle(document.body).backgroundColor);
await p.click('#mydecks');
await p.waitForSelector('.dklist .dkcard', { timeout: 8000 });
await p.evaluate(() => {
  const seen = new Set();
  for (const btn of document.querySelectorAll('.dklist [data-add="deck"]')) {
    const t = btn.closest('.dkcard').querySelector('.dkctype').textContent.trim();
    if (!seen.has(t)) { seen.add(t); btn.click(); btn.click(); }
    if (seen.size === 3) break;
  }
});
await p.waitForTimeout(150);
await p.screenshot({ path: resolve('E:/kapai/web/shots/online-deck.png') });
console.log('body bg =', bg);
console.log('4xx/错误:', bad.length ? bad.join(' | ') : '无');
await b.close();
