// End-to-end-test för det inkrementella protokollet (alpint).
// Laddar FIS riktiga alpina livesida men ersätter livedatan med en simulerad
// tävling där räknaren ökar varannan sekund. Kontrollerar att appen får varje
// uppdatering först när den är minst så gammal som fördröjningen.
//
// Kör: node test/alpine.e2e.mjs   (kräver nätåtkomst till live.fis-ski.com)
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const SCRIPT = readFileSync(new URL('../extension/skidtajming.js', import.meta.url), 'utf8');
const CODEX = 'al5001';
const PAGE = `https://live.fis-ski.com/lv-${CODEX}.htm`;
const DELAY = 6;
const STEP_MS = 2000;
const BASE = 1000;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

const ser = (s) => `s:${Buffer.byteLength(s)}:"${s}";`;
const FINISH = 'a:9:{i:0;s:6:"finish";i:1;i:0;i:2;i:2;i:3;i:0;i:4;i:5;i:5;i:9;i:6;i:135650;i:7;i:830;i:8;i:7;}';

const start = Date.now();
const count = () => BASE + Math.floor((Date.now() - start) / STEP_MS);
const createdAt = (k) => start + (k - BASE) * STEP_MS;
const isFinish = (k) => k % 3 === 0;

function updt(n) {
  const c = count();
  if (n >= c) return `<lt>a:1:{s:4:"live";a:2:{i:0;i:1;i:1;i:${c};}}</lt>`;
  const events = [];
  for (let k = n + 1; k <= c; k += 1) {
    events.push(isFinish(k) ? FINISH : `a:2:{i:0;${ser('message')}i:1;${ser(`Mock ${k}`)}}`);
  }
  const ev = events.map((e, i) => `i:${i};${e}`).join('');
  return `<lt>a:2:{s:4:"live";a:2:{i:0;i:1;i:1;i:${c};}s:6:"events";a:${events.length}:{${ev}}}</lt>`;
}

const network = { main: 0, updt: 0 };
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch({
  ...(proxy ? { proxy: { server: proxy } } : {}),
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
const context = await browser.newContext({ userAgent: UA, viewport: { width: 1100, height: 750 }, deviceScaleFactor: process.env.SHOT_DIR ? 2 : 1 });
if (process.env.SHOT_DIR) await context.addInitScript(() => localStorage.setItem('skidtajming:collapsed', '0'));
const realMain = await (await context.request.get(`https://live.fis-ski.com/${CODEX}/main.xml?t=${Date.now()}`)).text();
assert.ok(realMain.startsWith('<lt>'), 'kunde inte hämta main.xml');
await context.addInitScript((d) => localStorage.setItem('skidtajming:delay', String(d)), DELAY);
await context.addInitScript({ content: SCRIPT });
await context.route(/googletagmanager|media\.fis-ski\.com|fonts\.googleapis|data\.fis-ski\.com/, (r) => r.abort());
await context.route(/\/general\/serverListFull\.xml/, (r) =>
  r.fulfill({ body: `<lt>a:1:{s:7:"servers";a:1:{i:0;a:3:{i:0;${ser('https://live.fis-ski.com')}i:1;i:100;i:2;i:0;}}}</lt>` }));
await context.route(new RegExp(`/${CODEX}/main\\.xml`), (r) => {
  network.main += 1;
  r.fulfill({ body: realMain.replace(/s:4:"live";a:2:\{i:0;i:\d+;i:1;i:\d+;\}/, `s:4:"live";a:2:{i:0;i:1;i:1;i:${count()};}`) });
});
await context.route(new RegExp(`/${CODEX}/updt(\\d+)\\.xml`), (r) => {
  network.updt += 1;
  const n = Number(/updt(\d+)\.xml/.exec(r.request().url())[1]);
  r.fulfill({ body: updt(n) });
});

const page = await context.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(PAGE, { waitUntil: 'domcontentloaded' });

const overlayVisible = () => page.evaluate(() => {
  // shadow root är stängd – läs status via felsöknings-API:t
  const s = window.__skidtajming.stats();
  return s.firstDataAt === null || Date.now() < s.firstDataAt + s.delay * 1000;
});

await page.waitForTimeout(2500);
assert.equal(await overlayVisible(), true, 'överlägget ska täcka sidan under uppstart');
const preparing = await page.evaluate(() => document.getElementById('root').innerText);
assert.match(preparing, /Preparing live application|LOADING/i, 'main.xml ska hållas tillbaka under fördröjningen');
if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/alpine-warmup.png` });

await page.waitForTimeout((DELAY + 2) * 1000);
assert.equal(await overlayVisible(), false, 'överlägget ska försvinna när fördröjningen är uppbyggd');
const rendered = await page.evaluate(() => document.getElementById('root').innerText);
assert.doesNotMatch(rendered, /Preparing live application|LOADING/i, 'appen ska ha fått main.xml');

await page.waitForTimeout(16000);
const stats = await page.evaluate(() => window.__skidtajming.stats());
const f = stats.followers[0];
console.log('serverade uppdateringar:', f.served.length, 'nätverk:', network);
assert.ok(f.served.length >= 6, 'appen ska ha fått flera uppdateringar');
for (const s of f.served) {
  const lag = s.servedAt - s.t;
  assert.ok(lag >= DELAY * 1000 - 20, `uppdatering ${s.from}->${s.to} kom för tidigt (${lag} ms)`);
  assert.ok(lag <= DELAY * 1000 + 2500, `uppdatering ${s.from}->${s.to} kom för sent (${lag} ms)`);
}
// Kedjan ska vara obruten: varje uppdatering börjar där den förra slutade.
for (let i = 1; i < f.served.length; i += 1) assert.equal(f.served[i].from, f.served[i - 1].to);
// Det appen visar ska ligga ungefär DELAY sekunder efter verkligheten.
const shownCount = f.served[f.served.length - 1].to;
const realLagMs = Date.now() - createdAt(shownCount);
console.log(`appen visar räknare ${shownCount}, verkligheten ${count()} (≈${(realLagMs / 1000).toFixed(1)} s efter)`);
assert.ok(realLagMs >= DELAY * 1000 && realLagMs <= (DELAY + 4) * 1000 + STEP_MS);
// Appen själv ska inte gå mot servern – bara följaren (≈1 anrop/s).
assert.ok(network.updt <= 32, `för många nätverksanrop: ${network.updt}`);

// Synk: senaste målgången kom för högst 3 steg sedan.
const sync = await page.evaluate(() => window.__skidtajming.sync());
console.log('synk:', sync);
assert.equal(sync.ok, true);
assert.equal(sync.kind, 'finish');
assert.ok(sync.delay >= 2 && sync.delay <= 2 + 3 * STEP_MS / 1000 + 2);

// Minska fördröjningen till 0 => appen ska komma ikapp inom några sekunder.
await page.evaluate(() => window.__skidtajming.setDelay(0));
await page.waitForTimeout(4000);
const after = await page.evaluate(() => window.__skidtajming.stats().followers[0].served.at(-1).to);
console.log('efter fördröjning 0: appen', after, 'verkligheten', count());
assert.ok(count() - after <= 2, 'appen ska ha kommit ikapp');

await page.evaluate(() => window.__skidtajming.setDelay(6));
if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/alpine-running.png` });
await browser.close();
console.log('OK – alpint');
