/**
 * The story clock carries a fan only so far, and never while the tab is hidden.
 *
 * 12 Dec 2026: a tab left open with the YouTube player blocked ran the story hold through all
 * 420 served cards in two and a half hours, each one "completed", one fan counted as 420 views.
 * idle_cap is how many cards the clock may advance in a row with no touch, key or wheel from the
 * fan; at the cap the card waits, says so once (idle_stop), and the first touch starts the clock
 * again. A hidden tab holds its clock until the tab comes back. 0 turns the cap off.
 */
import { chromium } from 'playwright';
import { headlessShell } from './browser.mjs';

const CAP = process.env.IDLE_BASE || 'http://localhost:4407';      // idle_cap 2
const OFF = process.env.IDLE_OFF_BASE || 'http://localhost:4408';  // idle_cap 0
const b = await chromium.launch({ executablePath: headlessShell() });
const ok = [], bad = [];
const t = (n, c) => (c ? ok : bad).push(n);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function seed(B) {
  const j = async (p, o) => (await fetch(B + p, { headers: { 'content-type': 'application/json' }, ...o })).json();
  await j('/api/items', { method: 'DELETE', body: JSON.stringify({ ids: (await j('/api/items')).items.map((i) => i.id) }) });
  await j('/api/pull', { method: 'POST', body: JSON.stringify({ adapter: 'manual', config: {
    urls: Array.from({ length: 6 }, (_, i) => `https://a.example/i${i}.jpg`).join('\n'), collection: 'series' } }) });
  const items = (await j('/api/items')).items;
  for (const it of items) await j('/api/items', { method: 'PATCH', body: JSON.stringify({ id: it.id, changes: { status: 'published' } }) });
  return items.length;
}
async function open(B, pid) {
  const ctx = await b.newContext({ viewport: { width: 430, height: 880 } });
  const pg = await ctx.newPage();
  const posts = [], errs = [];
  pg.on('pageerror', (e) => errs.push(e.message));
  pg.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/events')) { try { posts.push(JSON.parse(r.postData() || '{}')); } catch { /* ignore */ } } });
  await pg.addInitScript(() => { navigator.sendBeacon = () => false; });
  await pg.route(/a\.example\//, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await pg.goto(`${B}/feed?pid=${pid}&qa=1`, { waitUntil: 'networkidle' });
  await pg.waitForTimeout(1200);
  const index = () => pg.evaluate(() => { const f = document.querySelector("#feed"); return Math.round(f.scrollTop / f.clientHeight); });
  return { pg, ctx, posts, errs, index, events: () => posts.flatMap((p) => p.events || []) };
}

t(`six cards seeded on the capped studio (${await seed(CAP)})`, true);
t(`six cards seeded on the uncapped studio (${await seed(OFF)})`, true);

/* ---------- the cap: two cards by the clock, then wait for the fan ---------- */
const cap = await open(CAP, `sess_${Date.now()}_idlecap`);
await cap.pg.waitForTimeout(22000);
const atCap = await cap.index();
t(`with idle_cap 2 the clock advanced two cards and stopped on the third (index ${atCap})`, atCap === 2);
await cap.pg.waitForTimeout(8000);
const still = await cap.index();
t(`eight seconds later it is still there (index ${still})`, still === 2);
const stops = cap.events().filter((e) => e.event === 'idle_stop');
t(`idle_stop was sent once, with idle_n 2 and the card at position 3 (${JSON.stringify(stops.map((e) => [e.params.idle_n, e.params.card_position]))})`,
  stops.length === 1 && stops[0].params.idle_n === 2 && stops[0].params.card_position === 3);
await cap.pg.mouse.move(215, 440); await cap.pg.mouse.down(); await cap.pg.mouse.up();
await cap.pg.waitForTimeout(8000);
const resumed = await cap.index();
t(`a tap starts the clock again and the feed moves on (index ${resumed})`, resumed === 3);
t('no page errors', cap.errs.length === 0);
await cap.ctx.close();

/* ---------- a hidden tab holds its clock ---------- */
const hid = await open(CAP, `sess_${Date.now()}_idlehidden`);
await hid.pg.evaluate(() => { Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); });
await hid.pg.waitForTimeout(9000);
const hiddenIdx = await hid.index();
t(`hidden for nine seconds, the feed stays on card 1 (index ${hiddenIdx})`, hiddenIdx === 0);
await hid.pg.evaluate(() => { Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); });
await hid.pg.waitForTimeout(8000);
const backIdx = await hid.index();
t(`back in view, the clock runs and the feed moves to card 2 (index ${backIdx})`, backIdx === 1);
await hid.ctx.close();

/* ---------- idle_cap 0: the clock runs on ---------- */
const off = await open(OFF, `sess_${Date.now()}_idleoff`);
await off.pg.waitForTimeout(22000);
const offIdx = await off.index();
t(`with idle_cap 0 the clock has passed three cards (index ${offIdx})`, offIdx >= 3);
t('no idle_stop was sent', off.events().every((e) => e.event !== 'idle_stop'));
await off.ctx.close();

await b.close();
for (const n of ok) console.log('PASS', n);
for (const n of bad) console.log('FAIL', n);
console.log(`\n${ok.length} passed, ${bad.length} failed`);
process.exit(bad.length ? 1 : 0);
