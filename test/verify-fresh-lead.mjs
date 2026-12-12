/**
 * A card the fan finished today never leads their return.
 *
 * 12 Dec 2026: a fan saved "more fun" from the chip, came back two minutes later, and the
 * personal order opened on the Short they had just watched to the end; they left on it. The
 * page now keeps the cards a fan finished (txfeed.done, a day) and, with fresh_lead on, moves
 * them out of the opening window before the lead is chosen. Off, the order stands.
 */
import { chromium } from 'playwright';
import { headlessShell } from './browser.mjs';

const ON = process.env.FRESH_BASE || 'http://localhost:4401';
const OFF = process.env.FRESH_OFF_BASE || 'http://localhost:4403';
const b = await chromium.launch({ executablePath: headlessShell() });
const ok = [], bad = [];
const t = (n, c) => (c ? ok : bad).push(n);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function seed(B) {
  const j = async (p, o) => (await fetch(B + p, { headers: { 'content-type': 'application/json' }, ...o })).json();
  await j('/api/items', { method: 'DELETE', body: JSON.stringify({ ids: (await j('/api/items')).items.map((i) => i.id) }) });
  await j('/api/pull', { method: 'POST', body: JSON.stringify({ adapter: 'manual', config: { urls: [1, 2, 3, 4].map((n) => `https://a.example/f${n}.jpg`).join('\n'), collection: 'players' } }) });
  const items = (await j('/api/items')).items;
  const heads = ['First card', 'Second card', 'Third card', 'Fourth card'];
  for (let i = 0; i < items.length; i++) await j('/api/items', { method: 'PATCH', body: JSON.stringify({ id: items[i].id, changes: { headline: heads[i], status: 'published', sortIndex: 1_000_000 - i } }) });
  return (await j('/api/items')).items;
}
async function open(B, pid, before) {
  const ctx = await b.newContext({ viewport: { width: 430, height: 880 } });
  const pg = await ctx.newPage();
  const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
  await pg.route(/a\.example\//, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  if (before) await pg.addInitScript(before.fn, before.arg);
  await pg.goto(`${B}/feed?pid=${pid}&qa=1`, { waitUntil: 'networkidle' });
  await pg.waitForTimeout(1200);
  const cards = await pg.evaluate(() => [...document.querySelectorAll('#feed .slide')].slice(0, 4).map((s) => ({ id: s.dataset.id, head: (s.querySelector('h2, .headline, .h') || s).textContent.trim().slice(0, 16) })));
  return { pg, ctx, cards, heads: cards.map((c) => c.head), errs };
}

await seed(ON); await seed(OFF);
// The page's own opening order, read rather than assumed: the shared order ranks by score.
const plain = await open(ON, `sess_${Date.now()}_freshplain`);
const first = plain.cards[0];
t(`the feed opens on a card (${plain.heads.join(' | ')})`, plain.cards.length === 4 && Boolean(first?.id));
await plain.ctx.close();

/* ---------- the fan who finished card 1 today ---------- */
const stamp = { fn: ([id]) => { localStorage.setItem('txfeed.done', JSON.stringify({ [id]: Date.now() - 120000 })); }, arg: [first.id] };
const back = await open(ON, `sess_${Date.now()}_freshback`, stamp);
t(`with fresh_lead on, the card finished two minutes ago no longer leads (${back.heads.join(' | ')})`, back.cards[0]?.id !== first.id);
t('it is still in the opening window, after the fresh cards', back.cards.slice(1).some((c) => c.id === first.id));
t('the other cards keep their order', back.heads.filter((h) => h !== first.head).join('|') === plain.heads.filter((h) => h !== first.head).join('|'));
t('no page errors', back.errs.length === 0);
await back.ctx.close();

const stale = { fn: ([id]) => { localStorage.setItem('txfeed.done', JSON.stringify({ [id]: Date.now() - 2 * 86400e3 })); }, arg: [first.id] };
const old = await open(ON, `sess_${Date.now()}_freshold`, stale);
t(`a card finished two days ago leads again (${old.heads[0]})`, old.cards[0]?.id === first.id);
await old.ctx.close();

const offPlain = await open(OFF, `sess_${Date.now()}_freshoffplain`);
const offFirst = offPlain.cards[0]; await offPlain.ctx.close();
const off = await open(OFF, `sess_${Date.now()}_freshoff`, { fn: stamp.fn, arg: [offFirst.id] });
t(`with the knob off the order stands (${off.heads[0]})`, off.cards[0]?.id === offFirst.id);
await off.ctx.close();

/* ---------- finishing a card writes the store ---------- */
const watch = await open(ON, `sess_${Date.now()}_freshwatch`);
let done = {};
for (let i = 0; i < 30; i++) {
  done = await watch.pg.evaluate(() => JSON.parse(localStorage.getItem('txfeed.done') || '{}'));
  if (done[first.id]) break;
  await watch.pg.waitForTimeout(500);
}
t(`a card that plays through is recorded as done (${Object.keys(done).length} id)`, Boolean(done[first.id]));
t('no page errors on the watch', watch.errs.length === 0);
await watch.ctx.close();

await b.close();
console.log('PASS ' + ok.length); ok.forEach((x) => console.log('  + ' + x));
if (bad.length) { console.log('FAIL ' + bad.length); bad.forEach((x) => console.log('  - ' + x)); process.exit(1); }
