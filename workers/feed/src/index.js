// The same feed.html the local studio serves, bundled in as text by the [[rules]] block in
// wrangler.toml. One file, two runtimes; the feed cannot drift between them.
import feedHtml from '../../../app/feed.html';
// The data-capture form (the club's Eloqua template with the NFL privacy block), served at
// /enter with the fan's pseudonymous id filled in.
import enterHtml from '../../../docs/eloqua-enter.html';
// The masters upload page for Adam and Juan, served at /studio/upload.
import uploadHtml from '../../../app/upload.html';
// The tag review page for Juan, served at /studio/tags.
import tagsHtml from '../../../app/tags.html';
// My Texans: what the feed has inferred about a fan, to keep or correct, served at /mine.
import mineHtml from '../../../app/mine.html';
// Brand assets, bundled as bytes (the Data rule in wrangler.toml) and served at /app/assets/*.
import plate from '../../../app/assets/steel-916.jpg';
import star from '../../../app/assets/texans-star.png';
import fontBlack from '../../../app/assets/fonts/HelveticaNeueLTStd-BlkEx.otf';
import fontMedium from '../../../app/assets/fonts/HelveticaNeueLTStd-MdEx.otf';
import { createApp } from './app.js';

const app = createApp({ feedHtml, enterHtml, uploadHtml, tagsHtml, mineHtml, assets: {
  'steel-916.jpg': { body: plate, type: 'image/jpeg' },
  'texans-star.png': { body: star, type: 'image/png' },
  'fonts/HelveticaNeueLTStd-BlkEx.otf': { body: fontBlack, type: 'font/otf' },
  'fonts/HelveticaNeueLTStd-MdEx.otf': { body: fontMedium, type: 'font/otf' },
} });

// Pause switch. FEED_PAUSED = "1" in wrangler.toml takes the whole Worker offline: every
// request gets a blank 503 that frames nothing and loads no scripts (so no GA4), and the
// model-tagging cron does nothing. Set it back to "0" (or delete it) and push to resume.
const PAUSED_PAGE = '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Paused</title>';
const paused = (env) => String(env?.FEED_PAUSED || '') === '1';

export default {
  async fetch(request, env, ctx) {
    if (paused(env)) {
      return new Response(PAUSED_PAGE, { status: 503, headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '86400',
      } });
    }
    return app.fetch(request, env, ctx);
  },
  async scheduled(event, env, ctx) {
    if (paused(env)) return;
    return app.scheduled(event, env, ctx);
  },
};
