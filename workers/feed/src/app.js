/**
 * The public feed, as a Cloudflare Worker. Same feed.html as the local studio serves, same
 * ContentItem shape, same adapters — but no file store: cards come from Supabase.
 *
 *   GET  /  /feed        the embeddable feed (what goes in the iframe on houstontexans.com)
 *   GET  /api/feed       published cards as JSON: studio-curated first, then the catalogue,
 *                        reordered for the watcher when ?sid= or ?did= names a known profile
 *   POST /api/events     what fans do in the feed, written to feed_events
 *   GET  /health         liveness plus how much of each source is being served
 *
 * Two sources merge into one feed. feed_items holds cards an editor published in the studio
 * (a community activation that should live evergreen, a composed promo). The catalogue
 * holds every Short the pipeline has typed, labelled and tagged. Curated cards keep their
 * editorial order and sit first; catalogue cards follow, newest first. A curated card with
 * the same id as a catalogue card replaces it, so an editor can take over any Short.
 *
 * Everything here reads with the publishable key under RLS, except the event write, which
 * needs the service key and is the one secret this Worker holds.
 */
import { makeItem, feedSort, liveCollections, STATUS } from '../../../src/content.js';
import catalogue, { excludedMatchers } from '../../../src/adapters/catalogue.js';
import { fetchPocket, pocketItems } from '../../../src/adapters/pocket.js';
import { rankFeed, makePrefs, resolveExperiments, displayName, MAX_PICKS, MIN_EVENTS, TYPE_NAMES, laneOf, offerHit, lanesWithCards, mixFormats, mixEvery, dedupeTitles } from '../../../src/rank.js';
import { createMedia, applyMedia } from './media.js';
import { createEloqua } from './eloqua.js';
import { createTagger } from './tagger.js';
import { createTags } from './tags.js';

const ID_SHAPE = /^[A-Za-z0-9._:-]{6,128}$/;
const ELQ_GUID = /^[0-9a-f]{32}$/i;
/** A player slug as the dictionary spells it: the page the feed is framed on names one. */
const SLUG = /^[a-z0-9][a-z0-9-]{1,59}$/;
const FORM_NAME = /^[A-Za-z0-9_.-]{3,120}$/;
const MAX_PREFS_BODY = 8 * 1024;
/** How many players the picker offers. The most-tagged in the catalogue being served. */
const PICKER_PLAYERS = 12;
const EVENT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_EVENTS = 50;
/** This many rail tiles opened inside one second is not a person. */
const AUTOMATED_OPENS = 10;
// A person taps one thing at a time. Ten of the same tap inside ten seconds is a script
// (4 Nov 2026: one session sent 106 shares and 18 likes in half a minute; 8 Dec 2026: two
// sessions liked 29 and 11 different cards half a second apart, with a source open and a
// sound toggle on each and one card viewed, and the old three-second window let them through).
// A fan who likes a card every two or three seconds while scrolling stays a person.
const AUTOMATED_TAPS = new Set(['rail_open', 'card_like', 'card_share', 'card_play', 'card_action', 'card_source_open']);
const AUTOMATED_WINDOW_MS = 10000;
const MAX_EVENT_BODY = 64 * 1024;
const MAX_PARAMS_JSON = 4096;
/** How long an /api/feed answer may be reused before Supabase is asked again. */
const FEED_TTL_S = 60;

const FRAME_ANCESTORS_DEFAULT = "'self' https://www.houstontexans.com https://houstontexans.com";

/** Only an absolute http(s) URL can be shown from this origin: a studio upload at /content/uploads/ cannot. */
const servable = (item) => {
  const urls = [item.media?.url, item.media?.src, ...(item.poster || [])].filter(Boolean);
  if (item.media?.kind === 'youtube' && item.media?.videoId) return true;
  return urls.length > 0 && urls.every((u) => /^https?:\/\//i.test(String(u)));
};

const jsonHeaders = (extra = {}) => ({
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
  ...extra,
});

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createApp({ feedHtml, enterHtml, uploadHtml, tagsHtml, mineHtml, assets = {}, deps = {} } = {}) {
  /** A bundled brand asset at /app/assets/<name>: bytes, a type, and a year of cache. */
  function asset(name) {
    const a = assets[name];
    if (!a) return new Response('not found', { status: 404 });
    return new Response(a.body, { headers: { 'content-type': a.type, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
  }
  const get = deps.fetch || ((...a) => globalThis.fetch(...a));
  const now = deps.now || (() => new Date());
  const media = createMedia({ now });
  const eloqua = createEloqua({ fetch: get, now: () => now().getTime() });
  const tagger = createTagger({ fetch: get, now });
  const tags = createTags({ fetch: get, authorized: media.authorized, html: tagsHtml });

  const supa = (env) => ({
    base: String(env.SUPABASE_URL || 'https://xisvulbabqsyxnlyuwcz.supabase.co').replace(/\/$/, ''),
    key: env.SUPABASE_KEY || 'sb_publishable_9Tipf7u3W0i5I_GeJEkCgw_bdu8ZbGe',
  });

  const rest = async (env, path, key) => {
    const { base, key: anon } = supa(env);
    const k = key || anon;
    const r = await get(`${base}/rest/v1/${path}`, {
      headers: { apikey: k, authorization: `Bearer ${k}`, accept: 'application/json' },
    });
    if (r.status === 404) return [];
    if (!r.ok) throw new Error(`feed: ${path.split('?')[0]} ${r.status}`);
    return r.json();
  };

  /** Studio-published cards, in editorial order, minus anything naming an excluded player. */
  async function curated(env, banned) {
    const rows = await rest(env,
      'feed_items?select=item&status=eq.published&order=sort_index.asc,published_at.desc.nullslast&limit=500');
    return rows.map((r) => makeItem({ ...r.item, status: STATUS.PUBLISHED }))
      .filter((i) => !banned.some((rx) => rx.test(`${i.headline}\n${i.caption || ''}`)));
  }

  async function buildFeed(env) {
    const months = Number(env.CATALOGUE_MONTHS) || 12;
    const max = Number(env.CATALOGUE_MAX) || 300;
    const warnings = [];
    // Curated cards need the denylist before they can be filtered, so that pair is one
    // promise: if the list cannot be read, curated cards are not served without it.
    const banP = rest(env, 'excluded_players?select=name').then((ex) => excludedMatchers(ex.map((e) => e.name)));
    const curP = banP.then((banned) => curated(env, banned));
    // The site's own stories, galleries, video pages and podcast, as cards. POCKET_FEEDS names
    // the feeds to read; blank turns the source off. A feed failing is a warning, not a dark feed.
    const pocketKeys = String(env.POCKET_FEEDS ?? 'news,galleries,videos,audio').split(',').map((s) => s.trim()).filter(Boolean);
    const pocketP = pocketKeys.length ? fetchPocket({ feeds: pocketKeys }, { fetch: get }) : Promise.resolve({ entries: [], warnings: [] });
    // The preference layer's public config rides along: player display names for the
    // picker and the reason pills, presets a fan can follow, live boost offers, running
    // experiments. Each is optional; a failure is a warning, never a dark feed.
    const side = (path, label) => rest(env, path).catch((e) => { warnings.push(`${label}: ${e.message}`); return []; });
    // Is there anywhere to save a preference yet? Under RLS the publishable key gets an empty
    // list from a table that exists and a 404 from one that does not; the picker is withheld
    // until the table is there, so no fan is offered a save that cannot land.
    const { base, key: anon } = supa(env);
    const probe = get(`${base}/rest/v1/feed_preferences?select=session_id&limit=1`, { headers: { apikey: anon, authorization: `Bearer ${anon}`, accept: 'application/json' } })
      .then((r) => r.status !== 404).catch(() => false);
    // Masters and studio cards from R2. No binding, or a failed read, means the embeds serve as before.
    const mediaP = env.MEDIA ? media.readIndex(env) : Promise.resolve({ items: [] });
    // The next kickoff, for pick'em: the one game from six hours before now on, so a game in
    // progress still reads as "the game" and the window logic below decides what to show.
    const gamesP = side(`texans_games?select=id,opponent,home,kickoff_ct,week&kickoff_ct=gte.${encodeURIComponent(new Date(now().getTime() - 6 * 3600e3).toISOString())}&order=kickoff_ct.asc&limit=1`, 'games');
    const [cur, cat, aliases, presetRows, offerRows, expRows, ready, pocketRaw, bannedRes, mediaIdx, gameRows] = await Promise.allSettled([
      curP, catalogue.fetch({ months, max }, { fetch: get, env }),
      side('feed_entity_aliases?select=entity_slug,alias&entity_type=eq.player&tier=eq.1&limit=1000', 'aliases'),
      side('feed_presets?select=slug,name,blurb,entity_weights,content_type_weights&active=is.true&limit=50', 'presets'),
      side('feed_boost_offers?select=key,label,blurb,content_types,keywords,ends_at&active=is.true&limit=20', 'offers'),
      side('feed_experiments?select=key,arms,knobs,traffic&status=eq.running&limit=50', 'experiments'),
      probe,
      pocketP,
      banP,
      mediaP,
      gamesP,
    ]);
    const nextGame = gameRows.status === 'fulfilled' && Array.isArray(gameRows.value) && gameRows.value[0] ? gameRows.value[0] : null;
    const prefsReady = ready.status === 'fulfilled' && ready.value === true;
    if (!prefsReady) warnings.push('feed_preferences: table not found; the picker is withheld');
    if (cur.status === 'rejected') warnings.push(`feed_items: ${cur.reason.message}`);
    if (cat.status === 'rejected') warnings.push(`catalogue: ${cat.reason.message}`);
    const shortsAll = cat.status === 'fulfilled' ? cat.value : [];
    const byId = new Map(shortsAll.map((i) => [i.id, i]));
    // An editor who takes over a Short keeps its tags: the takeover is about the copy and the
    // place in the order, not about forgetting which player the clip shows. Without this a
    // taken-over card fell out of the picker and out of every "because you picked" reason.
    const editorial = (cur.status === 'fulfilled' ? cur.value : []).map((i) => {
      const src = byId.get(i.id);
      if (!src) return i;
      const bare = !(i.entities?.players?.length) && !i.entities?.opponent && !(i.entities?.themes?.length);
      return { ...i, entities: bare ? src.entities : i.entities, contentType: i.contentType || src.contentType, shelfLife: i.shelfLife || src.shelfLife };
    });
    // Prefer the alias with initials ("c.j. stroud") over the spelled-out one.
    const names = {};
    for (const a of aliases.value || []) {
      if (!a?.entity_slug || !a?.alias) continue;
      if (!names[a.entity_slug] || (a.alias.includes('.') && !names[a.entity_slug].includes('.'))) names[a.entity_slug] = a.alias;
    }
    const presets = Object.fromEntries((presetRows.value || []).filter((p) => p?.slug).map((p) => [p.slug, p]));
    const nowMs = now().getTime();
    const offers = Object.fromEntries((offerRows.value || [])
      .filter((o) => o?.key && Date.parse(o.ends_at || '') > nowMs).map((o) => [o.key, o]));
    const experiments = (expRows.value || []).filter((x) => x?.key && x?.arms);
    // Site cards join the pool only with the denylist in hand; without it none are served.
    let pocket = [];
    if (pocketRaw.status === 'fulfilled' && bannedRes.status === 'fulfilled') {
      for (const w of pocketRaw.value.warnings || []) warnings.push(w);
      pocket = pocketItems(pocketRaw.value.entries, { names, banned: bannedRes.value, max: Number(env.POCKET_MAX) || 40 })
        .map((i) => ({ ...i, status: STATUS.PUBLISHED, sortIndex: 1_000_000 }));
    } else if (pocketRaw.status === 'rejected') warnings.push(`pocket: ${pocketRaw.reason?.message}`);
    const taken = new Set(editorial.map((i) => i.id));
    // Catalogue cards rank after every curated card and keep publishedAt order among themselves.
    const shorts = shortsAll
      .filter((i) => !taken.has(i.id))
      .map((i) => ({ ...i, status: STATUS.PUBLISHED, sortIndex: 1_000_000 }));
    let all = [...editorial, ...shorts, ...pocket.filter((i) => !taken.has(i.id))];
    // Our own masters replace the embed on the cards they were uploaded for; new studio cards join.
    let masters = { replaced: 0, added: 0 };
    if (mediaIdx.status === 'fulfilled' && (mediaIdx.value.items || []).length) {
      const merged = applyMedia(all, mediaIdx.value, { base: media.base(env), banned: bannedRes.status === 'fulfilled' ? bannedRes.value : [] });
      all = merged.items; masters = { replaced: merged.replaced, added: merged.added };
    } else if (mediaIdx.status === 'rejected') warnings.push(`media: ${mediaIdx.reason?.message}`);
    const unservable = all.filter((i) => !servable(i)).length;
    if (unservable) warnings.push(`${unservable} card(s) skipped: media is not an absolute URL`);
    const live = all.filter(servable).sort(feedSort);
    // An offer is a promise to lift something. It is only made when at least one live card
    // would actually move for it; "Chargers week" waits until the first Chargers card exists.
    // Every live offer still ranks a boost already accepted, so content arriving later counts.
    const offered = {}, withheld = [];
    for (const [key, o] of Object.entries(offers)) {
      const hits = live.filter((i) => offerHit(i, o));
      // The card shows what it promises: the first three posters it would lift.
      const preview = hits.map((i) => (i.media?.kind === 'image' ? i.media.url : (i.poster || [])[0]) || null).filter(Boolean).slice(0, 3);
      if (hits.length > 0) offered[key] = { ...o, cards: hits.length, preview }; else withheld.push(key);
    }
    // The picker offers the players this feed actually has cards about, most-tagged first,
    // named from the dictionary. The dictionary refuses excluded names, so none can appear.
    const tally = {};
    for (const i of live) for (const p of i.entities?.players || []) tally[p] = (tally[p] || 0) + 1;
    const pickerPlayers = Object.entries(tally).filter(([slug]) => names[slug])
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, PICKER_PLAYERS)
      .map(([slug, cards]) => ({ slug, name: displayName(slug, names), cards }));
    const picker = {
      players: pickerPlayers,
      // Only lanes with cards behind them: an empty lane is a choice that moves nothing.
      lanes: lanesWithCards(live),
      presets: Object.values(presets).map((p) => ({ slug: p.slug, name: p.name, blurb: p.blurb || '' })),
      offers: Object.values(offered).map((o) => ({ key: o.key, label: o.label, blurb: o.blurb || '', ends_at: o.ends_at, cards: o.cards, preview: o.preview })),
      max_players: MAX_PICKS,
    };
    return { live, counts: { curated: editorial.length, catalogue: shorts.length, pocket: pocket.length, masters: masters.replaced, studio: masters.added, served: live.length }, warnings,
      names, presets, offers, offered, withheld, experiments, picker, prefsReady, nextGame };
  }

  // ---- pick'em: one call per fan per game, from six days before kickoff until kickoff ----
  const PICKS = new Set(['texans', 'opponent']);
  const svcHeaders = (env) => ({ apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'content-type': 'application/json', accept: 'application/json' });
  const shortOpponent = (name) => String(name || '').trim().split(/\s+/).pop() || 'Opponent';
  /** The game fans can call right now, or null: picks open six days out and close at kickoff. */
  function pickemGame(game, at) {
    if (!game) return null;
    const kick = Date.parse(game.kickoff_ct || '');
    if (!Number.isFinite(kick) || kick <= at || kick - at > 6 * 86400e3) return null;
    return { game_id: Number(game.id), opponent: shortOpponent(game.opponent), home: Boolean(game.home), kickoff: new Date(kick).toISOString(), week: String(game.week || '') };
  }
  /** How fans split on a game, from feed_pick_tally (service key; qa and test ids never count). */
  async function pickTally(env, gameId) {
    try {
      const { base } = supa(env);
      const r = await get(`${base}/rest/v1/rpc/feed_pick_tally`, { method: 'POST', headers: svcHeaders(env), body: JSON.stringify({ gid: gameId }) });
      if (!r.ok) throw new Error(`rpc ${r.status}`);
      const t = await r.json();
      return { texans: Number(t?.texans) || 0, opponent: Number(t?.opponent) || 0 };
    } catch (e) { console.error('feed_pick_tally', e?.message); return { texans: 0, opponent: 0 }; }
  }
  /** This fan's own call on the game, so the card is never asked twice. */
  async function myPick(env, who, gameId) {
    if (!who || !ID_SHAPE.test(who)) return null;
    try {
      const rows = await rest(env, `feed_picks?select=pick&session_id=eq.${encodeURIComponent(who)}&game_id=eq.${Number(gameId)}&limit=1`, env.SUPABASE_SERVICE_KEY);
      return Array.isArray(rows) && rows[0] && PICKS.has(rows[0].pick) ? rows[0].pick : null;
    } catch (e) { console.error('feed_picks read', e?.message); return null; }
  }
  /**
   * POST /api/pick { pocket_id | device_id, game_id, pick: texans | opponent, placement?, qa? }
   * -> { ok, game_id, pick, tally }. One row per fan per game, latest call wins. A qa load is
   * answered with the tally but never stored, so verification never moves the split.
   */
  async function apiPick(request, env, ctx) {
    if (!env.SUPABASE_SERVICE_KEY) return new Response(JSON.stringify({ error: 'picks are not enabled' }), { status: 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
    const text = await request.text();
    if (text.length > 2000) return new Response('too large', { status: 413 });
    let body;
    try { body = JSON.parse(text || '{}'); } catch { return new Response('bad json', { status: 400 }); }
    const who = [body?.pocket_id, body?.device_id].map((v) => String(v ?? '')).find((v) => ID_SHAPE.test(v));
    if (!who) return new Response(JSON.stringify({ error: 'no id' }), { status: 400, headers: jsonHeaders() });
    const pick = String(body?.pick || '');
    if (!PICKS.has(pick)) return new Response(JSON.stringify({ error: 'bad pick' }), { status: 400, headers: jsonHeaders() });
    const { nextGame = null } = await shared(request, env, ctx);
    const game = pickemGame(nextGame, now().getTime());
    if (!game || Number(body?.game_id) !== game.game_id) return new Response(JSON.stringify({ error: 'no open game' }), { status: 409, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
    if (body?.qa !== true) {
      const { base } = supa(env);
      const r = await get(`${base}/rest/v1/feed_picks?on_conflict=session_id,game_id`, {
        method: 'POST', headers: { ...svcHeaders(env), prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ session_id: who, game_id: game.game_id, pick, placement: /^[a-z]{1,20}$/.test(String(body?.placement || '')) ? body.placement : null, picked_at: now().toISOString() }),
      });
      if (!r.ok) {
        console.error('feed_picks write', r.status);
        return new Response(JSON.stringify({ error: 'could not save' }), { status: 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
      }
    }
    const tally = await pickTally(env, game.game_id);
    return new Response(JSON.stringify({ ok: true, game_id: game.game_id, pick, tally }), {
      status: 200, headers: jsonHeaders({ 'cache-control': 'private, no-store', 'access-control-allow-origin': '*' }),
    });
  }

  const ga4 = (env) => (/^G-[A-Z0-9]{4,20}$/i.test(env.GA_MEASUREMENT_ID || '') ? env.GA_MEASUREMENT_ID : null);

  /**
   * The shared feed, built once per FEED_TTL_S and kept in the Cache API as JSON so every
   * visitor's request, personalised or not, starts from the same cards.
   */
  async function shared(request, env, ctx) {
    const cache = deps.cache === null ? null : (deps.cache || globalThis.caches?.default);
    const key = new Request(new URL(`/__shared?m=${env.CATALOGUE_MONTHS || 12}&x=${env.CATALOGUE_MAX || 300}`, request.url).toString(), { method: 'GET' });
    if (cache) {
      const hit = await cache.match(key);
      if (hit) return hit.json();
    }
    const built = await buildFeed(env);
    if (cache && built.live.length) {
      const put = cache.put(key, new Response(JSON.stringify(built), {
        headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${FEED_TTL_S}` } }));
      if (ctx?.waitUntil) ctx.waitUntil(put); else await put;
    }
    return built;
  }

  /**
   * The watcher's profile, by pocket id or device id, read with the service key: profiles
   * are never readable with the publishable key. Any failure is "no profile", never an error
   * in the feed.
   */
  async function profileFor(env, who) {
    if (!who || !env.SUPABASE_SERVICE_KEY || !ID_SHAPE.test(who)) return null;
    try {
      const rows = await rest(env,
        `feed_profiles?select=entity_weights,content_type_weights,events,site_weights&session_id=eq.${encodeURIComponent(who)}&limit=1`,
        env.SUPABASE_SERVICE_KEY);
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    } catch (e) {
      console.error('feed_profiles read', e?.message);
      return null;
    }
  }

  /**
   * One fan's site weights scored right now from their own page views (feed_site_weights_live),
   * for the fan who read the site minutes ago and whom the two-hourly rollup has not reached.
   * Service key only; any failure or an empty result is "no weights".
   */
  async function siteWeightsLive(env, who) {
    if (!who || !env.SUPABASE_SERVICE_KEY || !ID_SHAPE.test(who)) return null;
    try {
      const { base } = supa(env);
      const r = await get(`${base}/rest/v1/rpc/feed_site_weights_live`, {
        method: 'POST',
        headers: { apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sid: who }),
      });
      if (!r.ok) throw new Error(`rpc ${r.status}`);
      const w = await r.json();
      return w && typeof w === 'object' && !Array.isArray(w) && Object.keys(w).length ? w : null;
    } catch (e) {
      console.error('feed_site_weights_live read', e?.message);
      return null;
    }
  }

  /** What the fan told us, by the same id as their profile. Service key only; failure is "nothing". */
  async function prefsFor(env, who) {
    if (!who || !env.SUPABASE_SERVICE_KEY || !ID_SHAPE.test(who)) return null;
    try {
      const rows = await rest(env,
        `feed_preferences?select=players,wants,format,follow,boosts,going,watch,updated_at&session_id=eq.${encodeURIComponent(who)}&limit=1`,
        env.SUPABASE_SERVICE_KEY);
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    } catch (e) {
      console.error('feed_preferences read', e?.message);
      return null;
    }
  }

  /**
   * One fan's last seven days, for the "your week" card: views, top players, top content types,
   * from the feed_week function (service key only). Named here so the page never sees a slug it
   * has to spell out. Any failure is "no week", never an error in the feed.
   */
  async function weekFor(env, who, names = {}) {
    if (!who || !env.SUPABASE_SERVICE_KEY || !ID_SHAPE.test(who)) return null;
    try {
      const { base } = supa(env);
      const r = await get(`${base}/rest/v1/rpc/feed_week`, {
        method: 'POST',
        headers: { apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sid: who }),
      });
      if (!r.ok) throw new Error(`rpc ${r.status}`);
      const w = await r.json();
      if (!w || typeof w !== 'object') return null;
      return {
        views: Number(w.views) || 0,
        players: (Array.isArray(w.players) ? w.players : []).filter((p) => names[p.slug]).map((p) => ({ slug: p.slug, name: displayName(p.slug, names), n: Number(p.n) || 0 })),
        types: (Array.isArray(w.types) ? w.types : []).filter((t) => TYPE_NAMES[t.type]).map((t) => ({ type: t.type, name: TYPE_NAMES[t.type], lane: laneOf(t.type), n: Number(t.n) || 0 })),
      };
    } catch (e) {
      console.error('feed_week read', e?.message);
      return null;
    }
  }

  /** The shape the page gets back: what was saved, nothing about how it is stored. */
  const publicPrefs = (p) => (p ? { players: p.players, wants: p.wants, format: p.format, follow: p.follow, boosts: p.boosts, going: p.going ?? null, watch: p.watch ?? null, updated_at: p.updated_at || null } : null);

  async function apiFeed(request, env, ctx) {
    const url = new URL(request.url);
    const built = await shared(request, env, ctx);
    const { live, counts, warnings, names = {}, presets = {}, offers = {}, experiments = [], picker = null, prefsReady = false, nextGame = null } = built;
    // Who is watching: the host's pocket id if the handshake answered, else the feed's own
    // device id. Either ranks; neither is required.
    const who = url.searchParams.get('sid') || url.searchParams.get('did') || '';
    // The player whose page this is, when the roster frames the feed. Only a name the
    // dictionary knows counts, so an excluded or misspelled slug changes nothing.
    const wanted = url.searchParams.get('focus') || '';
    const focus = SLUG.test(wanted) && names[wanted] ? wanted : null;
    const [profile, prefRow, week] = await Promise.all([profileFor(env, who), prefsFor(env, who), weekFor(env, who, names)]);
    const prefs = prefRow ? makePrefs(prefRow) : null;
    const assigned = resolveExperiments(experiments, who);
    // site_rank: a fan the feed has not watched enough to rank, but who has read about players on the
    // site (handshake v5 page views, rolled up nightly), is ranked on that reading instead of the shared
    // order. The site weights use the same keys as the watch weights, so they stand in for them.
    // The rollup's weights first; when it has not reached this fan yet (they read the site minutes
    // ago, as most do), score their own page views now. Only asked when the knob would use the answer.
    const siteEligible = Boolean(Number(assigned.knobs.site_rank) && !prefs?.explicit && (Number(profile?.events) || 0) < MIN_EVENTS);
    const rolled = profile?.site_weights && typeof profile.site_weights === 'object' && Object.keys(profile.site_weights).length ? profile.site_weights : null;
    const siteWeights = siteEligible ? (rolled || await siteWeightsLive(env, who)) : null;
    const siteRanked = Boolean(siteWeights);
    const rankProfile = siteRanked ? { entity_weights: siteWeights, content_type_weights: {}, events: MIN_EVENTS, source: 'site' } : profile;
    // pick'em: only when the knob shows the card to this fan and a kickoff is within six days;
    // the tally and the fan's own call are read then, never for a fan who will not see the card.
    const game = (Number(assigned.knobs.pickem_position) >= 0 || Number(assigned.knobs.pick_chip_game)) && env.SUPABASE_SERVICE_KEY && who ? pickemGame(nextGame, now().getTime()) : null;
    const [tally, mine] = game ? await Promise.all([pickTally(env, game.game_id), myPick(env, who, game.game_id)]) : [null, null];
    const pickem = game ? { ...game, tally, mine } : null;
    const ranked0 = rankFeed(live, rankProfile, { prefs, presets, offers, names, focus, now: now().getTime() });
    const { ranked, focus: focused } = ranked0;
    // Stories and podcasts take at most one slot in every few, by the fan's answer.
    const items = dedupeTitles(mixFormats(ranked0.items, { every: mixEvery(prefs?.format) }));
    const only = url.searchParams.get('collection');
    // ?formats=video,listen keeps only those card formats: the news page lists its own stories.
    const fmts = new Set(String(url.searchParams.get('formats') || '').split(',').map((s) => s.trim()).filter((s) => ['video', 'read', 'listen'].includes(s)));
    const shown = fmts.size ? items.filter((i) => fmts.has(i.format || 'video')) : items;
    const body = JSON.stringify({
      generatedAt: now().toISOString(),
      analytics: { ga4: ga4(env), events: env.SUPABASE_SERVICE_KEY ? '/api/events' : null,
        rank: !ranked ? 'shared' : prefs?.explicit ? 'personal' : siteRanked ? 'site' : profile && (Number(profile.events) || 0) >= MIN_EVENTS ? 'implicit' : 'focused',
        ...(ranked && siteRanked ? { site: rolled ? 'rollup' : 'live' } : {}) },
      ...(focused ? { focus: { slug: focused, name: displayName(focused, names) } } : {}),
      collections: liveCollections(shown),
      clips: only ? shown.filter((i) => i.collection === only) : shown,
      counts,
      prefs: prefs ? publicPrefs({ ...prefs, updated_at: prefRow?.updated_at }) : null,
      // The picker needs an id to save against; with none it is not offered.
      picker: who && env.SUPABASE_SERVICE_KEY && prefsReady ? picker : null,
      week: week && week.views > 0 ? week : null,
      pickem,
      experiments: assigned.experiments,
      knobs: assigned.knobs,
      ...(warnings.length ? { warnings } : {}),
    });
    return new Response(body, {
      status: items.length ? 200 : 503,
      headers: jsonHeaders({
        // A personalised answer is one person's; it must never be cached for the next.
        'cache-control': !items.length ? 'no-store' : who ? 'private, no-store' : `public, max-age=${FEED_TTL_S}`,
        'access-control-allow-origin': '*',
        'vary': 'Accept',
      }),
    });
  }

  /** One client event into one feed_events row. Returns null for anything malformed. */
  function toRow(e, received) {
    if (!e || typeof e !== 'object') return null;
    const event = String(e.event || '');
    if (!EVENT_NAME.test(event) || event === 'hello') return null;
    const p = e.params && typeof e.params === 'object' && !Array.isArray(e.params) ? { ...e.params } : {};
    const sess = ID_SHAPE.test(String(p.pocket_id ?? '')) ? String(p.pocket_id) : null;
    const dev = ID_SHAPE.test(String(p.device_id ?? '')) ? String(p.device_id) : null;
    delete p.pocket_id; delete p.device_id;
    const cardId = typeof p.card_id === 'string' && p.card_id.length <= 80 ? p.card_id : null;
    const videoId = cardId && /^yt-[A-Za-z0-9_-]{6,20}$/.test(cardId) ? cardId.slice(3) : null;
    let at = received;
    const t = Date.parse(e.at || '');
    // Trust the client clock within a day either way; outside that, the arrival time wins.
    if (Number.isFinite(t) && Math.abs(t - received.getTime()) < 86400e3) at = new Date(t);
    let params = JSON.stringify(p);
    if (params.length > MAX_PARAMS_JSON) params = JSON.stringify({ truncated: true, event });
    return { session_id: sess, device_id: dev, event, card_id: cardId, video_id: videoId, params: JSON.parse(params), at: at.toISOString() };
  }

  async function apiEvents(request, env, ctx) {
    if (!env.SUPABASE_SERVICE_KEY) return new Response(null, { status: 204 });
    const len = Number(request.headers.get('content-length') || 0);
    if (len > MAX_EVENT_BODY) return new Response('too large', { status: 413 });
    let text = await request.text();
    if (text.length > MAX_EVENT_BODY) return new Response('too large', { status: 413 });
    let body;
    try { body = JSON.parse(text || '{}'); } catch { return new Response('bad json', { status: 400 }); }
    const list = Array.isArray(body?.events) ? body.events : [body];
    const received = now();
    const rows = list.slice(0, MAX_EVENTS).map((e) => toRow(e, received)).filter(Boolean);
    if (!rows.length) return new Response(null, { status: 204 });
    // A person opens one tile at a time. A batch that opens ten or more rail tiles inside one
    // second is a crawler or an accessibility checker clicking every button; its events are kept
    // for debugging but say so, and the reviews leave them out like qa traffic.
    let burst = false;
    for (const type of AUTOMATED_TAPS) {
      const taps = rows.filter((r) => r.event === type).map((r) => Date.parse(r.at)).sort((a, b) => a - b);
      const win = type === 'rail_open' ? 1000 : AUTOMATED_WINDOW_MS;
      for (let i = 0; i + AUTOMATED_OPENS - 1 < taps.length; i++) if (taps[i + AUTOMATED_OPENS - 1] - taps[i] <= win) { burst = true; break; }
      if (burst) break;
    }
    if (burst) for (const r of rows) r.params = { ...r.params, automated: true };
    const { base } = supa(env);
    const write = get(`${base}/rest/v1/feed_events`, {
      method: 'POST',
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        'content-type': 'application/json', prefer: 'return=minimal',
      },
      body: JSON.stringify(rows),
    }).then((r) => { if (!r.ok) console.error('feed_events write', r.status); })
      .catch((e) => console.error('feed_events write', e?.message));
    // Reply before the write lands: the beacon is fire-and-forget on the client too.
    if (ctx?.waitUntil) ctx.waitUntil(write); else await write;
    return new Response(null, { status: 204 });
  }

  /**
   * What a fan picked, saved against their pseudonymous id. Validated to the shapes ranking
   * understands: three players at most, lanes from the fixed list, a preset that exists, boosts
   * from live offers (the offer's end date is stamped on, so a boost cannot outlive it).
   */
  async function apiPrefs(request, env, ctx) {
    if (!env.SUPABASE_SERVICE_KEY) return new Response(JSON.stringify({ error: 'preferences are not enabled' }), { status: 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
    const len = Number(request.headers.get('content-length') || 0);
    if (len > MAX_PREFS_BODY) return new Response('too large', { status: 413 });
    const text = await request.text();
    if (text.length > MAX_PREFS_BODY) return new Response('too large', { status: 413 });
    let body;
    try { body = JSON.parse(text || '{}'); } catch { return new Response('bad json', { status: 400 }); }
    const who = [body?.pocket_id, body?.device_id].map((v) => String(v ?? '')).find((v) => ID_SHAPE.test(v));
    if (!who) return new Response(JSON.stringify({ error: 'no id' }), { status: 400, headers: jsonHeaders() });
    const { presets = {}, offers = {} } = await shared(request, env, ctx);
    const p = makePrefs(body);
    const row = {
      session_id: who,
      players: p.players,
      wants: p.wants,
      format: p.format,
      follow: p.follow && presets[p.follow] ? p.follow : null,
      // A boost keeps the offer's end date and label, so the feed can say "Draft week is over"
      // after the offer itself has stopped being served.
      boosts: p.boosts.filter((b) => offers[b.key] || b.label).map((b) => (offers[b.key]
        ? { key: b.key, until: offers[b.key].ends_at, label: offers[b.key].label }
        : { key: b.key, until: b.until, label: b.label })),
      going: p.going,
      watch: p.watch,
      source: ['edit', 'offer', 'week', 'welcome', 'chip', 'like', 'mine'].includes(body?.source) ? body.source : 'picker',
      updated_at: now().toISOString(),
    };
    const { base } = supa(env);
    const r = await get(`${base}/rest/v1/feed_preferences?on_conflict=session_id`, {
      method: 'POST',
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        'content-type': 'application/json', prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify(row),
    });
    if (!r.ok) {
      console.error('feed_preferences write', r.status);
      return new Response(JSON.stringify({ error: 'could not save' }), { status: 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
    }
    return new Response(JSON.stringify({ ok: true, prefs: publicPrefs(row) }), {
      status: 200, headers: jsonHeaders({ 'cache-control': 'private, no-store', 'access-control-allow-origin': '*' }),
    });
  }

  /**
   * GET /api/mine?sid=|did= -> what the feed has inferred about one fan, for the My Texans page:
   * the picks they saved, the players they watch most (feed_profiles.entity_weights), the players
   * they read about on the site (site_weights, handshake v5) and every game they called, with the
   * final where there is one. Service key only; a missing or malformed id is a 400, never a guess.
   * Each list is short (three names) because the page asks the fan to keep or correct each one.
   */
  const MINE_TOP = 3;
  const MINE_MIN_WEIGHT = 0.2;
  function topEntities(weights, names, skip = new Set()) {
    return Object.entries(weights && typeof weights === 'object' ? weights : {})
      .map(([k, w]) => { const [type, slug] = String(k).split(':'); return { type, slug, w: Number(w) || 0 }; })
      .filter((e) => (e.type === 'player' || e.type === 'coach') && SLUG.test(e.slug) && e.w >= MINE_MIN_WEIGHT && !skip.has(e.slug) && names[e.slug])
      .sort((a, b) => b.w - a.w)
      .slice(0, MINE_TOP)
      .map((e) => ({ slug: e.slug, name: displayName(e.slug, names), kind: e.type, weight: Math.round(e.w * 100) / 100 }));
  }
  async function callsFor(env, who) {
    if (!who || !env.SUPABASE_SERVICE_KEY || !ID_SHAPE.test(who)) return [];
    try {
      const picks = await rest(env, `feed_picks?select=game_id,pick,picked_at&session_id=eq.${encodeURIComponent(who)}&order=picked_at.desc&limit=10`, env.SUPABASE_SERVICE_KEY);
      if (!Array.isArray(picks) || !picks.length) return [];
      const ids = picks.map((p) => Number(p.game_id)).filter(Number.isFinite);
      const games = await rest(env, `texans_games?select=id,opponent,home,kickoff_ct,week,result,texans_score,opp_score&id=in.(${ids.join(',')})`, env.SUPABASE_SERVICE_KEY);
      const byId = new Map((Array.isArray(games) ? games : []).map((g) => [Number(g.id), g]));
      return picks.map((p) => {
        const g = byId.get(Number(p.game_id));
        if (!g || !PICKS.has(p.pick)) return null;
        const result = g.result === 'W' || g.result === 'L' || g.result === 'T' ? g.result : null;
        const right = !result ? null : result === 'T' ? null : (result === 'W') === (p.pick === 'texans');
        return { game_id: Number(g.id), opponent: shortOpponent(g.opponent), home: Boolean(g.home), kickoff: g.kickoff_ct, week: String(g.week || ''),
          pick: p.pick, picked_at: p.picked_at, result, texans_score: result ? Number(g.texans_score) : null, opp_score: result ? Number(g.opp_score) : null, right };
      }).filter(Boolean);
    } catch (e) { console.error('feed_picks list', e?.message); return []; }
  }
  /**
   * What a fan watched when the nightly profile has not reached them yet (every first visit):
   * their own card_view events of the last seven days, scored against the cards served now, site
   * cards included (feed_week cannot see those: they carry no video_id). Views per player,
   * normalised to the top, the same shape as entity_weights.
   */
  async function watchedLive(env, who, live) {
    if (!who || !env.SUPABASE_SERVICE_KEY || !ID_SHAPE.test(who)) return {};
    try {
      const since = new Date(now().getTime() - 7 * 86400e3).toISOString();
      const rows = await rest(env, `feed_events?select=card_id&session_id=eq.${encodeURIComponent(who)}&event=eq.card_view&at=gte.${encodeURIComponent(since)}&order=at.desc&limit=200`, env.SUPABASE_SERVICE_KEY);
      const byId = new Map((live || []).map((i) => [i.id, i]));
      const n = {};
      for (const r of Array.isArray(rows) ? rows : []) {
        const card = byId.get(r.card_id);
        for (const slug of card?.entities?.players || []) if (SLUG.test(slug)) n[`player:${slug}`] = (n[`player:${slug}`] || 0) + 1;
      }
      const max = Math.max(0, ...Object.values(n));
      return max ? Object.fromEntries(Object.entries(n).map(([k, v]) => [k, Math.round((v / max) * 1000) / 1000])) : {};
    } catch (e) { console.error('feed_events watched read', e?.message); return {}; }
  }
  async function apiMine(request, env, ctx) {
    if (!env.SUPABASE_SERVICE_KEY) return new Response(JSON.stringify({ error: 'not enabled' }), { status: 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
    const url = new URL(request.url);
    const who = url.searchParams.get('sid') || url.searchParams.get('did') || '';
    if (!ID_SHAPE.test(who)) return new Response(JSON.stringify({ error: 'no id' }), { status: 400, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
    const built = await shared(request, env, ctx);
    const names = built.names || {};
    const [prefs, profile, calls] = await Promise.all([prefsFor(env, who), profileFor(env, who), callsFor(env, who)]);
    const p = publicPrefs(prefs);
    const picked = new Set(p?.players || []);
    // The profile is nightly; a fan on their first visit has none, so what they watched today
    // and what they read minutes ago are scored live, the way the feed itself ranks them.
    const rolledWatch = topEntities(profile?.entity_weights, names, picked);
    const watched = rolledWatch.length ? rolledWatch : topEntities(await watchedLive(env, who, built.live), names, picked);
    const skipRead = new Set([...picked, ...watched.map((w) => w.slug)]);
    const rolledRead = topEntities(profile?.site_weights, names, skipRead);
    const read = rolledRead.length ? rolledRead : topEntities(await siteWeightsLive(env, who), names, skipRead);
    return new Response(JSON.stringify({
      who, prefs: p, picks: (p?.players || []).filter((s) => names[s]).map((s) => ({ slug: s, name: displayName(s, names) })),
      watched, read, calls, events: Number(profile?.events) || 0, max_picks: MAX_PICKS, live: { watched: Boolean(watched.length && !rolledWatch.length), read: Boolean(read.length && !rolledRead.length) },
    }), { status: 200, headers: jsonHeaders({ 'cache-control': 'private, no-store', 'access-control-allow-origin': '*' }) });
  }
  /** The My Texans page at /mine, framed by the club's site like the feed (the feed navigates to it). */
  function minePage(env) {
    if (!mineHtml) return new Response('not found', { status: 404 });
    return new Response(mineHtml, {
      headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'content-security-policy': `frame-ancestors 'self' ${env.FRAME_ANCESTORS || FRAME_ANCESTORS_DEFAULT}`,
      },
    });
  }

  /**
   * The data-capture form, served with the fan's pseudonymous id and the card that led here
   * in its hidden fields, so a sweepstakes entry can later be joined to what that fan watched.
   * The markup is the club's own Eloqua template with the NFL privacy block; this only fills
   * placeholders, all escaped. Form and campaign names are shape-checked before they reach it.
   */
  function enter(request, env) {
    if (!enterHtml) return new Response('not found', { status: 404 });
    const q = new URL(request.url).searchParams;
    const pick = (v, re) => (re.test(String(v || '')) ? String(v) : '');
    const html = enterHtml
      .replaceAll('{{POCKET_ID}}', escHtml(pick(q.get('pid'), ID_SHAPE)))
      .replaceAll('{{FORM_NAME}}', escHtml(pick(q.get('form'), FORM_NAME) || env.ELOQUA_FORM_NAME || ''))
      .replaceAll('{{CAMPAIGN_ID}}', escHtml(pick(q.get('cid'), FORM_NAME) || env.ELOQUA_CAMPAIGN_ID || ''))
      .replaceAll('{{UTM_CONTENT}}', escHtml(pick(q.get('card'), /^[A-Za-z0-9._:-]{1,80}$/)))
      .replaceAll('{{UTM_TERM}}', escHtml(pick(q.get('term'), SLUG)))
      .replaceAll('{{TITLE}}', escHtml(pick(q.get('title'), /^[^<>]{1,80}$/) || 'Enter'));
    return new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'content-security-policy': `frame-ancestors 'self' ${env.FRAME_ANCESTORS || FRAME_ANCESTORS_DEFAULT}`,
      },
    });
  }

  function page(env) {
    return new Response(feedHtml || '<!doctype html><title>feed</title>feed.html was not bundled', {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
        // Framing is the whole point, but only by the club's own site.
        'content-security-policy': `frame-ancestors ${env.FRAME_ANCESTORS || FRAME_ANCESTORS_DEFAULT}`,
      },
    });
  }

  /**
   * Where a Short stands before a master is uploaded for it: is it a live card, is it in the
   * catalogue at all, and if it is not live, why (older than the window the feed serves).
   * GET /api/media/lookup?yt=<videoId>, with the upload key.
   */
  async function mediaLookup(request, env, ctx) {
    const denied = media.authorized(request, env); if (denied) return denied;
    const yt = new URL(request.url).searchParams.get('yt') || '';
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(yt)) return new Response(JSON.stringify({ error: 'yt= needs a YouTube video id' }), { status: 400, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
    const [built, rows] = await Promise.all([
      shared(request, env, ctx),
      rest(env, `videos?select=id,title,published_at,duration_seconds&id=eq.${encodeURIComponent(yt)}&limit=1`).catch(() => []),
    ]);
    const id = `yt-${yt}`;
    const card = built.live.find((i) => i.id === id) || null;
    const row = rows[0] || null;
    const shorts = built.live.filter((i) => i.id.startsWith('yt-')).map((i) => i.publishedAt).filter(Boolean).sort();
    const oldest = shorts[0] || null;
    let why = null;
    if (!card && row) why = oldest && String(row.published_at) < oldest
      ? `in the catalogue, but published ${String(row.published_at).slice(0, 10)}, before the oldest Short the feed serves (${oldest.slice(0, 10)}); the feed serves the ${env.CATALOGUE_MAX || 300} newest`
      : 'in the catalogue but not served, most often because its title names an excluded player';
    if (!card && !row) why = 'not in the catalogue: the pipeline has not ingested this video';
    return new Response(JSON.stringify({ id, live: Boolean(card), inCatalogue: Boolean(row), title: card?.headline || row?.title || null,
      publishedAt: card?.publishedAt || row?.published_at || null, poster: card ? (card.poster || [])[0] || null : null, master: Boolean(card?.flags?.master), why }),
      { headers: jsonHeaders({ 'cache-control': 'no-store' }) });
  }

  /**
   * Who is this fan, by the Eloqua visitor GUID the handshake passed? Read only, and only what the
   * feed can act on: the picks they saved in any earlier session (copied to this session, so the
   * feed is theirs on this device too), else the player they watch most across those sessions,
   * else nothing. "Known" also when Eloqua recognises the visitor. Never a name, never an email.
   *
   *   POST /api/who { guid, sid }  ->  { known, picks, player, player_name, source, copied }
   */
  async function apiWho(request, env, ctx) {
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: jsonHeaders({ 'cache-control': 'private, no-store', 'access-control-allow-origin': '*' }) });
    if (!env.SUPABASE_SERVICE_KEY) return reply({ known: false, reason: 'not enabled' }, 503);
    let body;
    try { body = JSON.parse((await request.text()) || '{}'); } catch { return reply({ error: 'bad json' }, 400); }
    const guid = String(body?.guid || '').toLowerCase();
    const sid = String(body?.sid || '');
    if (!ELQ_GUID.test(guid) || !ID_SHAPE.test(sid)) return reply({ error: 'guid and sid required' }, 400);
    const key = env.SUPABASE_SERVICE_KEY;
    const built = await shared(request, env, ctx);
    const names = built.names || {};
    // Every earlier session this GUID was seen on, newest first; never the session asking.
    const idRows = await rest(env, `feed_events?select=session_id&event=eq.identity&params->>eloqua_guid=eq.${encodeURIComponent(guid)}&order=at.desc&limit=100`, key).catch(() => []);
    const sessions = [...new Set(idRows.map((r) => r?.session_id).filter((x) => x && x !== sid && ID_SHAPE.test(x)))].slice(0, 25);
    let picks = null, player = null, source = null, copied = false;
    if (sessions.length) {
      const inList = sessions.map(encodeURIComponent).join(',');
      const prefRows = await rest(env, `feed_preferences?select=session_id,players,wants,format,follow,boosts,going,watch&session_id=in.(${inList})&order=updated_at.desc&limit=5`, key).catch(() => []);
      const pr = prefRows.find((r) => Array.isArray(r?.players) && r.players.some((x) => names[x]));
      if (pr) {
        picks = pr.players.filter((x) => names[x]).slice(0, MAX_PICKS);
        source = 'picks';
        // The feed ranks by session id. Copy the saved picks onto this session, once, so the
        // next /api/feed answer is already theirs; a session that has its own picks keeps them.
        const mine = await prefsFor(env, sid);
        if (!mine) {
          const { base } = supa(env);
          const row = { session_id: sid, players: picks, wants: pr.wants || [], format: pr.format || null, follow: pr.follow || null, boosts: pr.boosts || [], going: pr.going || null, watch: pr.watch || null, source: 'welcome', updated_at: now().toISOString() };
          const w = await get(`${base}/rest/v1/feed_preferences?on_conflict=session_id`, { method: 'POST',
            headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row) }).catch(() => null);
          copied = Boolean(w && w.ok);
        }
      } else {
        const profs = await rest(env, `feed_profiles?select=entity_weights&session_id=in.(${inList})&limit=25`, key).catch(() => []);
        const tally = {};
        for (const pf of profs) for (const [k, v] of Object.entries(pf?.entity_weights || {})) if (k.startsWith('player:')) tally[k.slice(7)] = (tally[k.slice(7)] || 0) + Number(v || 0);
        const top = Object.entries(tally).filter(([slug, w]) => names[slug] && w > 0).sort((a, b) => b[1] - a[1])[0];
        if (top) { player = top[0]; source = 'watch'; }
      }
    }
    let known = sessions.length > 0;
    if (!known && eloqua.configured(env)) { const v = await eloqua.visitor(env, guid).catch(() => ({ found: false })); known = Boolean(v.found); }
    return reply({ known, picks, picks_named: picks ? picks.map((x) => displayName(x, names)) : null, player, player_name: player ? displayName(player, names) : null, source, copied });
  }

  /**
   * Does a visitor GUID resolve to a contact? For Adam to test with his own GUID before anything
   * is built on it. Needs the upload key. Answers the contact id and first name, never more.
   * GET /api/eloqua/lookup?guid=<32 hex>
   */
  async function eloquaLookup(request, env) {
    const denied = media.authorized(request, env); if (denied) return denied;
    const guid = new URL(request.url).searchParams.get('guid') || '';
    const login = await eloqua.login(env);
    if (!login.ok) return new Response(JSON.stringify({ ok: false, configured: login.configured, error: login.error || 'ELOQUA_SITE, ELOQUA_USER and ELOQUA_PASSWORD are not all set' }), { status: 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
    const v = await eloqua.visitor(env, guid);
    const c = v.found && v.contactId ? await eloqua.contact(env, v.contactId) : null;
    return new Response(JSON.stringify({ ok: true, site: login.site || null, visitor: v, contact: c }), { headers: jsonHeaders({ 'cache-control': 'no-store' }) });
  }

  /** The upload page for Adam and Juan. Never framed; the key lives in their browser, not here. */
  function uploadPage(env) {
    if (!uploadHtml) return new Response('not found', { status: 404 });
    return new Response(uploadHtml, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer', 'content-security-policy': "frame-ancestors 'none'" },
    });
  }

  return {
    async fetch(request, env = {}, ctx) {
      const url = new URL(request.url);
      const p = url.pathname.replace(/\/+$/, '') || '/';
      // HEAD is answered like GET; the runtime strips the body.
      const method = request.method === 'HEAD' ? 'GET' : request.method;
      try {
        if (method === 'GET' && (p === '/' || p === '/feed' || p === '/feed.html')) return page(env);
        if (method === 'GET' && p.startsWith('/app/assets/')) return asset(p.slice('/app/assets/'.length));
        if (method === 'GET' && p === '/api/feed') return apiFeed(request, env, ctx);
        if (method === 'POST' && p === '/api/events') return apiEvents(request, env, ctx);
        if (method === 'POST' && p === '/api/prefs') return apiPrefs(request, env, ctx);
        if (method === 'POST' && p === '/api/who') return apiWho(request, env, ctx);
        if (method === 'POST' && p === '/api/pick') return apiPick(request, env, ctx);
        if (method === 'GET' && p === '/enter') return enter(request, env);
        if (method === 'GET' && p === '/mine') return minePage(env);
        if (method === 'GET' && p === '/api/mine') return apiMine(request, env, ctx);
        if (method === 'GET' && p.startsWith('/media/')) return media.serve(request, env, p.slice('/media/'.length));
        if (method === 'POST' && p === '/api/media') return media.upload(request, env);
        if (method === 'GET' && p === '/api/media') return media.list(request, env);
        if (method === 'GET' && p === '/api/media/lookup') return mediaLookup(request, env, ctx);
        if (method === 'GET' && p === '/api/eloqua/lookup') return eloquaLookup(request, env);
        if (method === 'GET' && p === '/api/eloqua/probe') {
          const denied = media.authorized(request, env); if (denied) return denied;
          const out = await eloqua.probe(env, new URL(request.url).searchParams.get('guid') || '');
          return new Response(JSON.stringify(out), { status: out.ok ? 200 : 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
        }
        if (method === 'DELETE' && p === '/api/media') return media.remove(request, env);
        // The model tagging pass by hand, with the upload key: POST runs it, GET is a dry run.
        if ((method === 'POST' || method === 'GET') && p === '/api/tag/model') {
          const denied = media.authorized(request, env); if (denied) return denied;
          const limit = Number(new URL(request.url).searchParams.get('limit')) || undefined;
          const out = await tagger.run(env, { limit, dry: method === 'GET' });
          return new Response(JSON.stringify(out), { status: out.configured ? 200 : 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
        }
        if (method === 'GET' && p === '/studio/upload') return uploadPage(env);
        if (p === '/studio/tags' || p === '/api/tags') { const r = await tags.handle(request, env, method, p); if (r) return r; }
        if (method === 'GET' && p === '/health') {
          const [built, elq] = await Promise.all([shared(request, env, ctx), eloqua.login(env)]);
          const { counts, warnings, experiments = [], offered = {}, withheld = [], presets = {}, nextGame = null } = built;
          return new Response(JSON.stringify({ ok: counts.served > 0, worker: 'txfeed', counts, warnings,
            media: Boolean(env.MEDIA), uploads: Boolean(env.MEDIA) && Boolean(env.MEDIA_UPLOAD_KEY),
            // Eloqua: not configured, ok (a login worked), or the reason it did not. Never the site or user.
            eloqua: !elq.configured ? 'not configured' : elq.ok ? 'ok' : (elq.error || 'login failed'),
            events: Boolean(env.SUPABASE_SERVICE_KEY), prefs: Boolean(env.SUPABASE_SERVICE_KEY) && built.prefsReady === true, ga4: Boolean(ga4(env)),
            model_tags: tagger.configured(env), pickem: pickemGame(nextGame, now().getTime())?.opponent || null,
            experiments: experiments.map((x) => x.key), offers: Object.keys(offered), offers_withheld: withheld, presets: Object.keys(presets) }),
            { status: counts.served > 0 ? 200 : 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
        }
        return new Response('not found', { status: 404 });
      } catch (e) {
        console.error('txfeed', e?.message);
        return new Response(JSON.stringify({ error: 'feed unavailable' }), { status: 503, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
      }
    },
    /** The cron ([triggers] in wrangler.toml): the model tagging pass, every two hours after the alias pass. */
    async scheduled(event, env = {}, ctx) {
      const job = tagger.run(env).then((out) => console.log('txfeed tagger', JSON.stringify({ asked: out.asked, found: out.found, labels: out.labels, cost_usd: out.cost_usd, stopped: out.stopped, errors: out.errors })))
        .catch((e) => console.error('txfeed tagger', e?.message));
      if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
    },
  };
}
