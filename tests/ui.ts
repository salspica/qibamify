/**
 * 新版界面回归：自动跑示例 → 菜单 → 播放 → 换图 → 下载 → 画板 → 原理 → 手机
 * 需要 dev server 在跑（URL_BASE 可覆盖）。
 */
import { chromium, type Page } from 'playwright-core';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const base = process.env.URL_BASE ?? 'http://127.0.0.1:5273/';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const shots = (n: string) => join(here, '.shots', n);

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const page: Page = await ctx.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});

const menu = async (act: string) => {
  await page.click('#btn-menu');
  await sleep(160);
  await page.click(`[data-act="${act}"]`);
  await sleep(120);
};
const waitDone = async () => {
  await page.waitForSelector('#view-upload[data-state="done"]', { timeout: 60000 });
  await sleep(600);
};

await page.goto(base, { waitUntil: 'networkidle' });
await sleep(900);
await page.screenshot({ path: shots('q-01-loading.png') });
await waitDone();
await page.screenshot({ path: shots('q-02-done.png') });

// 菜单
await page.click('#btn-menu');
await sleep(250);
await page.screenshot({ path: shots('q-03-menu.png') });
await page.keyboard.press('Escape');

// 播放变换
await menu('play');
await sleep(1500);
await page.screenshot({ path: shots('q-04-play.png') });
await menu('play');

// 换一张图（走隐藏的 file input）
await page.setInputFiles('input[type=file]', join(here, '..', 'public', 'samples', 'demo.png'));
await waitDone();
await page.screenshot({ path: shots('q-05-uploaded.png') });

// 一键互换底图/示例图
await menu('swap');
await waitDone();
await sleep(600);
await page.screenshot({ path: shots('q-06-swapped.png') });
console.log('swap label:', await page.textContent('#mi-swap'));
await menu('swap');
await waitDone();
await sleep(400);
console.log('swap back label:', await page.textContent('#mi-swap'));

// 下载
const dl = page.waitForEvent('download');
await menu('download');
const file = await dl;
await file.saveAs(join(here, '.tmp', 'ui-download.png'));
const okDownload = (await file.path()) !== null;

// 画板
await menu('draw');
await sleep(1500);
const box = (await page.locator('#stage-draw').boundingBox())!;
const cx = box.x + box.width / 2;
const cy = box.y + box.height / 2;
await page.mouse.move(cx - 110, cy - 40);
await page.mouse.down();
for (let i = 0; i <= 18; i++) await page.mouse.move(cx - 110 + i * 12, cy - 40 + Math.sin(i / 2.2) * 52);
await page.mouse.up();
await sleep(900);
await page.screenshot({ path: shots('q-06-draw.png') });

// 撤销 / 清空
await page.click('#btn-undo');
await sleep(300);
await page.click('#btn-reset');
await sleep(500);

// 原理
await menu('about');
await sleep(500);
await page.screenshot({ path: shots('q-07-about.png') });

// 手机
const m = await browser.newPage({ viewport: { width: 390, height: 844 } });
await m.goto(base, { waitUntil: 'networkidle' });
await m.waitForSelector('#view-upload[data-state="done"]', { timeout: 60000 });
await sleep(700);
await m.screenshot({ path: shots('q-08-mobile.png') });
await m.click('#btn-menu');
await sleep(300);
await m.screenshot({ path: shots('q-09-mobile-menu.png') });

const stats = await page.evaluate('window.__uploadStats');
await browser.close();

console.log('stats:', JSON.stringify(stats));
console.log('download ok:', okDownload);
console.log('errors:', errors.length ? errors.join(' | ') : 'none');
