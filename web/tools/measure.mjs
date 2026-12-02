import { chromium } from 'playwright-core';
import os from 'node:os';
import { resolve } from 'node:path';
const exe = resolve(os.homedir(),'AppData/Local/ms-playwright/chromium-1223/chrome-win64/chrome.exe');
const b = await chromium.launch({executablePath: exe});
const p = await b.newPage({viewport:{width:1280,height:860}});
await p.goto('file:///E:/kapai/web/index.html');
await p.waitForTimeout(500);
const m = await p.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const r = (s) => { const e=q(s); if(!e) return null; const b=e.getBoundingClientRect(); return {t:Math.round(b.top),h:Math.round(b.height)}; };
  return {
    vh: window.innerHeight,
    bodyScroll: document.body.scrollHeight,
    app: r('#app'),
    bars: [...document.querySelectorAll('.pbar')].map(e=>{const b=e.getBoundingClientRect();return {t:Math.round(b.top),h:Math.round(b.height)}}),
    fields: [...document.querySelectorAll('.field')].map(e=>{const b=e.getBoundingClientRect();return {t:Math.round(b.top),h:Math.round(b.height)}}),
    mid: r('.mid'),
    hand: r('.handwrap'),
    card: r('.card'),
  };
});
console.log(JSON.stringify(m,null,1));
await b.close();
