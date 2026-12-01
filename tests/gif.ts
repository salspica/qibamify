/** 导出 GIF：尺寸 / 帧数 / 体积 / 循环标志 */
import { chromium } from 'playwright-core';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const base = process.env.URL_BASE ?? 'http://127.0.0.1:5273/';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});

await page.goto(base, { waitUntil: 'networkidle' });
await page.waitForSelector('#view-upload[data-state="done"]', { timeout: 60000 });
await sleep(600);
await page.screenshot({ path: join(here, '.shots', 'gif-01-menu.png') });

const t0 = Date.now();
const dl = page.waitForEvent('download', { timeout: 180000 });
await page.click('#btn-menu');
await page.click('[data-act="gif"]');
await sleep(1200);
await page.screenshot({ path: join(here, '.shots', 'gif-02-recording.png') });
const file = await dl;
const out = join(here, '.tmp', 'qibamify.gif');
await file.saveAs(out);
console.log('suggested name:', file.suggestedFilename());
console.log('took', ((Date.now() - t0) / 1000).toFixed(1), 's');
await sleep(1500);
await page.screenshot({ path: join(here, '.shots', 'gif-03-after.png') });
await browser.close();
console.log('errors:', errors.length ? errors.join(' | ') : 'none');
