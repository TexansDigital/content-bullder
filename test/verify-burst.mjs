/**
 * A like spray is marked by the page itself.
 *
 * Crawlers and accessibility checkers click every button on every card half a second
 * apart. The outbox flushes every 20 events, so no batch holds ten of one tap and the
 * server's burst rule never fires; between 1 and 10 Dec 2026 eighteen such sessions went in
 * as fans with 11 to 33 likes each. The page sees the whole session: a tap on a slide that
 * is inert (more than one card from the screen, unreachable by a person) marks the session
 * at once, and ten taps of one kind inside ten seconds mark it as a backstop; every event
 * sent from then on says automated, the ones already queued too. A fan who likes the card
 * on screen at a human pace is never marked.
 */
import { chromium } from 'playwright';
import { headlessShell } from './browser.mjs';

const B = process.env.CONTROL_BASE || 'http://localhost:4400';
const b = await chromium.launch({ executablePath: headlessShell() });
const j = async (p, o) => (await fetch(B + p, { headers: { 'content-type': 'application/json' }, ...o })).json();
const ok = [], bad = [];
const t = (n, c) => (c ? ok : bad).push(n);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

await j('/api/items', { method: 'DELETE', body: JSON.stringify({ ids: (await j('/api/items')).items.map((i) => i.id) }) });
await j('/api/pull', { method: 'POST', body: JSON.stringify({ adapter: 'manual', config: {
  urls: Array.from({ length: 14 }, (_, i) => `https://a.example/c${i}.jpg`).join('\n'), collection: 'series' } }) });
const items = (await j('/api/items')).items;
for (const it of items) await j('/api/items', { method: 'PATCH', body: JSON.stringify({ id: it.id, changes: { status: 'published' } }) });
t(`fourteen cards are published (${items.length})`, items.length === 14);

async function visit(pid) {
  const ctx = await b.newContext({ viewport: { width: 430, height: 880 } });
  const pg = await ctx.newPage();
  const posts = []; const errs = [];
  pg.on('pageerror', (e) => errs.push(e.message));
  pg.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/events')) { try { posts.push(JSON.parse(r.postData() || '{}')); } catch { /* ignore */ } } });
  await pg.addInitScript(() => { navigator.sendBeacon = () => false; });
  await pg.route(/a\.example\//, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await pg.goto(`${B}/feed?pid=${pid}&qa=1`, { waitUntil: 'networkidle' });
  await pg.waitForTimeout(1200);
  return { pg, ctx, posts, errs, events: () => posts.flatMap((p) => p.events || []) };
}

/* ---------- the spray: twelve likes by script, half a second apart ---------- */
const spray = await visit(`sess_${Date.now()}_burst`);
await spray.pg.evaluate(async () => {
  const likes = [...document.querySelectorAll('#feed .slide .like')].slice(0, 12);
  for (const el of likes) { el.click(); await new Promise((r) => setTimeout(r, 450)); }
});
await spray.pg.waitForTimeout(3000);
const se = spray.events();
const sprayLikes = se.filter((e) => e.event === 'card_like');
t(`twelve likes half a second apart reach the server (${sprayLikes.length})`, sprayLikes.length === 12);
// The very first like can leave with the page-load batch, whose two-second timer runs
// out about then; everything from the first off-screen tap (the third like) is marked,
// and the second like, still queued, is marked with it.
t('from the third like, an off-screen tap, every like says automated', sprayLikes.slice(2).every((e) => e.params.automated === true));
t('the second like, queued when the third arrived, was marked with it', sprayLikes[1]?.params.automated === true);
const after = se.filter((e) => Date.parse(e.at) >= Date.parse(sprayLikes[2].at) && e.event !== 'card_like');
t(`everything after the off-screen tap is marked (${after.length} events)`, after.length > 0 && after.every((e) => e.params.automated === true));
const before = se.filter((e) => Date.parse(e.at) < Date.parse(sprayLikes[0].at));
t(`the load and the first card view before the spray stay as they were (${before.length} events)`, before.length >= 2 && before.every((e) => !('automated' in e.params)));
t('no page errors', spray.errs.length === 0);
await spray.ctx.close();

/* ---------- a fan: three likes at a human pace, each on the card on screen ---------- */
const fan = await visit(`sess_${Date.now()}_fan`);
await fan.pg.evaluate(async () => {
  const slides = [...document.querySelectorAll('#feed .slide')].slice(0, 3);
  for (const s of slides) {
    s.scrollIntoView({ block: 'start' });
    await new Promise((r) => setTimeout(r, 900));
    s.querySelector('.like').click();
    await new Promise((r) => setTimeout(r, 600));
  }
});
await fan.pg.waitForTimeout(3000);
const fe = fan.events();
t(`three likes a second and a half apart reach the server (${fe.filter((e) => e.event === 'card_like').length})`, fe.filter((e) => e.event === 'card_like').length === 3);
t('and nothing in that session is marked', fe.length > 0 && fe.every((e) => !('automated' in e.params)));
await fan.ctx.close();

await b.close();
console.log('PASS ' + ok.length); ok.forEach((x) => console.log('  + ' + x));
if (bad.length) { console.log('FAIL ' + bad.length); bad.forEach((x) => console.log('  - ' + x)); process.exit(1); }
