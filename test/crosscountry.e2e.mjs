// End-to-end-test för ögonblicksbilds-protokollet (längd, backhoppning,
// nordisk kombination). Laddar FIS riktiga längdsida (jQuery + XHR) men
// simulerar live.xml och event-title.json så att innehållet ändras varannan
// sekund. Kontrollerar att sidan visar innehåll som är DELAY sekunder gammalt.
//
// Kör: node test/crosscountry.e2e.mjs   (kräver nätåtkomst till live.fis-ski.com)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const { chromium } = createRequire(import.meta.url)('playwright');
const SCRIPT = readFileSync(new URL('../extension/skidtajming.js', import.meta.url), 'utf8');
const CODEX = process.env.CC_CODEX || 'cc-1587';
const PAGE = `https://live.fis-ski.com/${CODEX}/results-pda.htm`;
const DELAY = 8;
const STEP_MS = 2000;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

const start = Date.now();
const step = () => Math.floor((Date.now() - start) / STEP_MS);

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch({
  ...(proxy ? { proxy: { server: proxy } } : {}),
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
const context = await browser.newContext({ userAgent: UA, viewport: { width: 1100, height: 750 } });
await context.addInitScript((d) => localStorage.setItem('skidtajming:delay', String(d)), DELAY);
await context.addInitScript({ content: SCRIPT });
await context.route(/googletagmanager|media\.fis-ski\.com|fonts\.googleapis|data\.fis-ski\.com/, (r) => r.abort());
await context.route(/\/general\/serverList\.json/, (r) =>
  r.fulfill({ contentType: 'application/json', body: JSON.stringify({ servers: [['live.fis-ski.com', 100]] }) }));
await context.route(new RegExp(`/mobile/${CODEX}/live\\.xml`), (r) =>
  r.fulfill({ contentType: 'text/xml', body: `<lt>a:1:{s:4:"live";a:6:{i:0;i:2;i:1;i:${1000 + step()};i:2;s:2:"cc";i:3;i:9;i:4;i:99;i:5;i:99;}}</lt>` }));
await context.route(new RegExp(`/mobile/${CODEX}/event-title\\.json`), (r) =>
  r.fulfill({ contentType: 'application/json', body: JSON.stringify({ eventplace: `MOCK ${step()}`, eventtitle: '' }) }));

const page = await context.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
const xhrRequests = [];
page.on('request', (req) => { if (/\/mobile\//.test(req.url())) xhrRequests.push(req.url()); });
await page.goto(PAGE, { waitUntil: 'domcontentloaded' });

await page.waitForTimeout(3000);
let stats = await page.evaluate(() => window.__skidtajming.stats());
assert.ok(stats.firstDataAt !== null, 'ska ha hämtat data');
assert.ok(Date.now() < stats.firstDataAt + DELAY * 1000, 'överlägget ska fortfarande visas');
if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/cc-warmup.png` });

const samples = [];
for (let i = 0; i < 12; i += 1) {
  await page.waitForTimeout(2000);
  const shown = await page.evaluate(() => (document.getElementById('eventplace') || {}).textContent || '');
  const m = /MOCK (\d+)/.exec(shown);
  if (m) samples.push({ shown: Number(m[1]), real: step(), at: Date.now() - start });
}
console.log('visat vs verkligt steg:', samples.map((s) => `${s.shown}/${s.real}`).join(' '));
stats = await page.evaluate(() => window.__skidtajming.stats());
console.log('filer i historiken:', stats.snapshotFiles);
const late = samples.filter((s) => s.at > (DELAY + 4) * 1000);
assert.ok(late.length >= 3, 'för få mätpunkter efter uppstarten');
for (const s of late) {
  const lagSteps = s.real - s.shown;
  // DELAY 8 s = 4 steg. Tillåt polling-intervall och avrundning.
  assert.ok(lagSteps >= DELAY * 1000 / STEP_MS - 1 && lagSteps <= DELAY * 1000 / STEP_MS + 3, `fel fördröjning: ${JSON.stringify(s)}`);
}
// Sidan ska ha gått vidare (inte fastnat).
assert.ok(late[late.length - 1].shown > late[0].shown, 'innehållet ska uppdateras');

if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/cc-running.png` });
await browser.close();
console.log('OK – längd');
