# Know the fan: the preference layer

The feed's first job is to understand fans better than any other team. Watching tells us a lot;
asking tells us more, faster, and only works if the fan can see what answering bought them. So
every explicit signal does three things at once: it changes the next card, it labels the card
with the reason, and it carries a date or a name the fan recognises.

This document is the design. What is built is marked **live**; the rest is the next build or an
experiment the daily review can run.

## The ask: three taps and two questions

Offered on the third card (an experiment knob), to anyone we can save for (a pocket session or a
device id), once, and again after seven days if they said "not now".

| Step | Question | Why it matters | Status |
|---|---|---|---|
| 1 | **Pick up to three players.** Chips named from the dictionary, most-tagged first. | The strongest single predictor of what a fan will finish. Also the clearest proof the feed listened: "Because you picked Tank Dell." | live |
| 2 | **More of:** Game action · Mic'd up & inside · Fun & TORO · Community · Gameday & tickets. | Lanes map to the catalogue's content types, so one tap moves dozens of cards. "Gameday & tickets" is a declared intent we can act on. | live |
| 3 | **Watch or read?** Mostly video / Mix in articles. | Ranks the site's stories, galleries and podcast against the clips: a mix lifts them with "A read, as you asked" and spaces them every third card; mostly video drops them and spaces them every sixth. | live |
| 4 | **Follow TORO's picks.** | A preset: a named weight set a fan can adopt. A player's own picks need that player's sign-off before the row exists. | live (TORO seeded) |
| 5 | **Time-boxed boost.** "Draft news until Apr 24? Yes." Then back to normal. | The most honest kind of personalization: a promise with an end date, offered when news breaks. Editorial creates the offer; the fan accepts in one tap. | live (needs an offer row) |

Two more questions, each one tap, each tied to a KPI (approved 1 Nov, **live**):

| Question | KPI | What it does |
|---|---|---|
| **"Going to a game this season?"** Yes / Maybe / Not this year | Ticket intent | "Yes" lifts gameday and ticket cards and says "Gameday, since you're going"; "Maybe" nudges the schedule and gameday cards with "Gameday, if you go"; "Not this year" quietly puts every ticket push last, which is itself a kindness fans notice. Stored as `going`. |
| **"How do you watch?"** At Reliant Stadium · At home · On the go | Depth | Shapes pacing without a word: on-the-go fans get clips of 30 seconds or less first, at-home fans the longer ones, stadium fans a gameday nudge. Stored as `watch`. |

## What the fan sees for answering

- **Reason pills** on every card an explicit signal moved: "Because you picked C.J. Stroud", "More fun & TORO, as you asked", "TORO's picks", "Draft news · until Apr 24". Implicit reasons ("Because you watch...") are off by default and an experiment can turn them on.
- **The feed reorders on the spot** after Save and a toast says what came first and why.
- **"Your feed ✎"** chip, always first in the bar once anything is saved: one tap back to the picker, prefilled.
- **A date on every boost**, so the fan knows normal service resumes.

## How the signals combine

Explicit beats implicit. In `src/rank.js`: a picked player is worth 2.0 on a card, a live boost 2.5, a lane 0.8, a followed preset 0.8 × its weights; history (the nightly profile) adds the old affinity score and freshness adds 0.35 at most. A card the fan picked outranks any card their history alone would have chosen. Editorial cards are never moved.

## Keeping the value visible over time

All four approved 1 Nov and **live**. Each is a system card the feed inserts itself, placed by a
knob so the daily review can move or hide it per arm.

- **Weekly "your week" card** (`sys-week`, knob `week_position`, default the fifth slot). "14 clips this week: 9 C.J. Stroud, 3 Will Anderson Jr and 5 TORO skits." Then "Want more?" with up to three one-tap buttons: the lanes behind what they watched but have not asked for, and a player they watched but have not picked. One tap saves it, the feed moves, the toast says what came first. Once a week, and only with five or more views (`feed_week` in Supabase, service key only).
- **Boost expiry card** (`sys-expiry`, knob `expiry_position`, default right after the first card). When a boost's date passes: "Draft news is over. Back to your picks: Will Anderson Jr." with "Got it" and "Edit my feed". Boosts keep the offer's label when saved, so this works after the offer itself has stopped being served.
- **Follow a week** (`sys-offer`, knob `offer_position`, default the picker's slot). A fan who already has a feed meets each live offer as its own card: "Giants week? All things Giants before Sunday. We'll lift it until Nov 9, then your feed goes back to normal." Yes carries the date on the button; No is remembered for seven days. Fans without a feed meet offers inside the picker instead. Editorial or the daily review creates the offer row (`feed_boost_offers`): key, label, blurb, content types, keywords, end date.
- **Contest tied to preferences** (`sys-enter`, knob `capture_card`). `{{player}}` in the headline, blurb or button becomes the fan's first pick, or the page's player on a player page, or "Texans": "Win C.J. Stroud gear" to a Stroud fan. The entry form gets the player's slug in `utm_term`, so Eloqua knows which player drove each entry. The form is `fan_preference_web`.

## Data the program needs next

1. **Email ↔ pocket id**, only through the Eloqua form (NFL privacy block, Adam's language). The hidden `pocket_id` field makes the join possible later; nothing else does.
2. **Ticket intent as a declared field**: `going`, **live**; to be joined to D1 clicks and purchases by session id in the daily review.
3. **Article engagement**: story and gallery cards are live (`source: pocket`), so `card_action` on them is the read signal. **Live.**
4. **Which placement** a session came from (feed, roster, player, schedule), as `feed_placement` on `feed_load`, plus `feed_layout`, `feed_focus` and the returning-fan fields `visit_n`, `returning`, `days_since`. **Live**; see [roster-placement.md](roster-placement.md).

## Privacy

The picker stores pseudonymous preferences against a session id. No name, no email, no account. Personal data is collected only through the Eloqua form, which carries the NFL-approved agreement text above its submit button. The feed never stores what the form collects. The exclusion list (`excluded_players`) applies to picks as to everything else: the dictionary refuses an excluded name, so it can never be picked.

## Knob added 2 Nov 2026: `rail_preview`

Rail layout only. How many lead tiles play a muted, looping preview instead of a still (0 to 3,
default 0). The first review found the rail seen and scrolled past (17 loads, 0 taps by a
person), so the experiment `rail_preview` runs control 0 against preview 1 at 50/50. A preview
is our own file when a master exists, else the Short's embed muted with no controls; it stays
invisible until frames move, takes no taps, pauses while the stage is open, and is skipped for
fans with save-data or reduced motion on. Event: `tile_preview` (card, position, preview_kind),
once per previewing tile. Metric: rail_open per rail feed_load.

## Knob added 3 Nov 2026: `welcome_card`

A fan the handshake recognised (an Eloqua visitor GUID, passed only with Targeting consent) is
asked about once per load through `POST /api/who { guid, sid }`. The Worker answers with what the
feed can act on and nothing else: the picks that fan saved in any earlier session (copied onto
this session, so the ranking is already theirs), or the player they watch most across those
sessions, and whether Eloqua knows the visitor. Never a name, never an email. With something to
say, card 2 is "Welcome!" (never "welcome back", Adam 3 Nov): "Your picks are saved: C.J. Stroud,
Tank Dell. They lead this feed on this device too." with Keep going and Edit picks, or "You have
been watching Tank Dell. Want Dell first?" with one tap that saves the pick (source `welcome`).
Shown once a day. Events: `welcome_shown` (welcome_source picks|watch, welcome_copied),
`welcome_action` (keep|edit|more|skip), `welcome_skipped` (recognised but nothing to show).
Experiment `welcome`: control 0 against welcome 1. Metric: completion and return rate for
recognised sessions against shared.

## Knob added 3 Nov 2026: `pick_prompt`

`card` (default): the picker card at `picker_position`. `chip`: no picker card on its own; after a
fan completes a clip about a player, the next card carries one chip, "More Tank Dell". One tap
saves the pick (source `chip`) without leaving the card, lifts that player's unseen clips to come
next with "Because you picked" on each, and the chip reads "Dell first" for two seconds. Left
alone it fades after seven seconds; the same player is not offered again that day; a system card
never carries one. The picker card stays reachable from the Your feed chip. Events:
`pick_chip_shown` (pref_player, chip_from), `prefs_save` with save_source `chip`.

Also 3 Nov, both arms: a fan who looks at the picker card for a second and swipes past it has
said no; `prefs_swipe` is recorded and the card is not offered again for a day (`txfeed.prefs.swiped`).
Experiment `pick_prompt`: control card vs chip. Metric: saves per fan who completed a player clip.

## Lanes, 3 Nov 2026

Eight lanes, each a name and the content types, themes or collections that put a card in it:
Game action, Gameday hype, Mic'd up & inside, DeMeco & the coaches, Music & 713, Fun & TORO,
Community, Gameday & tickets. Themes are tagged like players, by alias (`feed_entity_aliases`
entity_type `theme`): music (That Mexican OT, 713 Sessions, Johnny Dang, halftime show, ...),
toro, london. The chip offers a lane when the completed clip has no player: "More Gameday hype",
one tap, saved as a want (source `chip`, `pref_lane`), and that lane's unseen cards come next.
An empty lane is never offered. Asked by data: of the 300 Shorts served on 3 Nov, 101 name a
player, 282 carry a content type, 11 are music and 8 are TORO.

## Model tags, 4 Nov 2026

Approved by Adam ("do the small spend"). Two thirds of the served Shorts say "QB1 👆", "Imi is
going to hold it down" or carry the player only as "Tank" in the description, so the alias tagger
sees no player, no chip asks the fan about them, and nothing is learned. The Worker's cron
(`workers/feed/src/tagger.js`, every two hours at :45, after the alias pass at :25) sends the
untagged clips ten at a time to Claude Opus 5.5 at low effort with the alias dictionary in a
cached system block, and writes back only slugs the dictionary knows (so an excluded name can
never come back) as `matched_on = 'model'`, confidence capped at 0.7 so an alias title match
(1.0 / 0.8) always outranks it and nothing existing is overwritten. Every clip asked gets a row in
`feed_model_tag_runs`, found or not, with its share of the tokens and cost; a clip is never asked
twice. The pass stops for the day at `MODEL_TAG_DAILY_USD` (1 dollar; the first run on 4 Nov cost
0.15 cents a clip, 40 clips for 6 cents, so about 650 clips a day) and asks `MODEL_TAG_PER_RUN` (40) per run. By hand, with the upload
key: `GET /api/tag/model?limit=5` is a dry run, `POST /api/tag/model` runs it. `/health` reports
`model_tags`. The review reads `select * from feed_model_tag_report()`.

## Knobs added 4 Nov 2026: `lead_tagged`, `chip_hold`

The 4 Nov review found 82% of card views on cards 1 to 3, the lead card naming no player, and
0 taps on 50 chips. Two knobs, each behind its own experiment:

- `lead_tagged` (0 | 1): the first player-tagged clip among the opening eight moves to card 1,
  so the first completed clip can earn a player chip ("More Tank Dell") instead of a lane.
  Experiment `lead_tagged`, control vs lead, since 4 Nov 12:16 UTC.
- `chip_hold` (0 | 1): the chip stays on its card until the fan swipes instead of fading after
  seven seconds. Experiment `chip_hold`, control vs hold, since 4 Nov 14:05 UTC; only sessions
  in the chip arm of `pick_prompt` see a chip. Both verified live in a session assigned to the
  lead, chip and hold arms.

`welcome` and `capture_pitch` are paused as drafts until twenty fans have saved picks; neither
could show a card while nobody had.

## Knob added 5 Nov 2026: `chip_copy`

`chip_copy` ('more' | 'next'): the chip reads "More Tank Dell" or "Next up: Tank Dell".
Experiment `chip_copy`, more vs next, since 5 Nov 12:00 UTC, after `lead_tagged` was stopped by
its rule (card 1 completion 18.6% against 45.9%: the lead card was a 22-second master in every
lead session against a short site card in control, so card type drove it). The first real chip
tap arrived 4 Nov 17:16 UTC on the news rail, in the hold arm, after the DeMeco card.

## Shipped 8 Nov 2026: the chip and the moving tile are the defaults; `site_rank` added

- `pick_prompt` defaults to `chip`. After 7 days: 432 chips in the chip arm and 1 tap, 186 picker
  views in the control arm and 0 saves with 197 swipes past it; completion 33.5% against 25.7%.
  Neither ask earned picks, so the one that costs the fan nothing and interrupts nothing wins. The
  picker card still opens from the Your feed chip.
- `rail_preview` defaults to 1. After 7 days: the share of rail sessions opening a tile was flat
  (12.4% against 12.7%), but the fans who opened watched more: 356 opens against 258, 132 card
  views against 88, completion 37.9% against 25.0%, 21 plays against 0.
- `site_rank` (0 | 1): a fan the feed has not watched enough to rank (under MIN_EVENTS) but who has
  read about players on the site is ranked on `feed_profiles.site_weights` (the same keys as the
  watch weights). `feed_rank` says `site`. Experiment `site_rank`, control vs site, since 8 Nov.
  On 8 Nov 1,393 profiles carried a site player and 50 carried both site and feed history.

## 9 Nov 2026: two chip experiments stopped by rule; the site rollup runs every two hours

- `chip_hold` stopped (started 4 Nov). 975 control chips and 887 hold chips, 0 taps each; the hold
  arm watched less (3.5 cards and 35.7% completion against 4.0 and 39.2%). Default stays 0.
- `chip_copy` stopped (started 5 Nov). 753 "More X" chips and 961 "Next up: X" chips, 0 taps each,
  so nothing to ship on the metric. The next arm watched deeper (4.1 cards and 39.7% against 3.5 and
  37.3%); that is a depth result, not an ask result, and is worth a retest with depth as the metric
  once an ask that converts exists. Default stays `more`.
- The chip has now shown 1,927 times for one tap. The chip is not the ask that will teach us a fan's
  player; the candidates that need Adam's word are the My Texans page ("mine") and pick'em ("pickem").
- `site_rank` measured nothing on 8 Nov: 4 feed sessions were eligible (site_weights, under
  MIN_EVENTS), 2 in the site arm, and all 4 had read the site the same day, after the 08:20 UTC
  rollup, so none carried site_weights at feed time. `feed_rollup_site()` now runs every two hours
  at :20 (the cron job keeps its name); the lookback is two days so each run touches only recent
  readers. Read site_rank from 9 Nov on.

## 11 Nov 2026: live site weights, and the "Because you read about" pill

The 10 Nov review found that fans who read the site and open the feed mostly do both in the same
visit, minutes apart, so even the two-hourly rollup leaves them without site_weights at feed
time: on 9 Nov the only site-ranked loads were on the news rail and every roster session in the
site arm was ranked shared. Now, when `site_rank` is on, the fan has no picks, the feed has under
MIN_EVENTS on them and the profile has no site_weights, the Worker asks
`feed_site_weights_live(sid)` (sql/410) for weights scored from the fan's own page views of the
last seven days, same scoring as the rollup. `analytics.site` says `rollup` or `live`, and the
page sends it as `feed_site` on feed_load, so the review can read each. Reach on 10 Nov: 8 of 433
roster feed sessions and 12 of 119 rail loads had read about a player before the load.

A profile built from reading carries `source: 'site'`, and `explain()` then labels the moved
card "Because you read about Tank Dell" (kind `read`) instead of "Because you watch". The page
shows `read` pills under the default `reason_pills = explicit`, because reading about a player on
the club's own site is the fan's own act and the pill is the first time a fan can see the feed
listening without having picked anything. Tests: verify-worker (live weights asked with the
service key, only when the knob is on and the rollup has nothing; rollup weights never re-scored)
and verify-rank (the read label).

## 14 Nov 2026: pick'em, the first ask after the chip

Adam, 14 Nov: "my texans page approved pick em approved. tickets rail approved". Pick'em ships
first because the Browns game is on 15 Nov; My Texans follows once pick'em has had its day.

The card (`sys-pickem`, knob `pickem_position`, default -1, the `pickem` experiment arm sets 2)
asks "Who wins Sunday?" with two buttons, Texans and the opponent by name, from six days before
kickoff until kickoff. One tap posts to `POST /api/pick` (pocket or device id, game id, side;
`feed_picks`, one row per fan per game, latest call wins), and the card answers on the spot:
"You and 78% of fans say Texans. Your pick is saved." Not now hides it for that game. A fan who
has called the game never sees the card again for it (`pickem.mine` from the Worker). The feed
JSON carries `pickem` only when the knob shows the card to that fan, so control loads never
touch the picks tables; /health names the game fans can call. qa loads are answered with the
split and never stored. Events: `pick_made` (game_id, pick, pick_share, picks_n), `pick_skip`.
The next game comes from `texans_games` (next kickoff from six hours before now), so the colts
card opens itself on 16 Nov with no row to create.

Why this is the ask after the chip: the chip asks for taste and offers more of the same, and
fans tapped it twice in 4,236 shows. Pick'em asks for an opinion every fan has and pays it back
with the room's answer in the same second. What it teaches us: which fans call games (a ticket
and gameday signal), how confident the base is, and, once the result card lands, a reason to
come back on Monday. Smallest widening next: "You called it" after the final, then the pick
feeding the gameday lane.

Tests: verify-worker (knob off never reads the picks tables; the fan's own call; upsert with the
service key; qa never stored; wrong game 409; wrong side 400; health), verify-pickem.mjs (browser,
PICK_BASE 4404 with pickem_position 2: card third, both sides, tap pays off, pick_made and
pick_skip reported, card gone on the next load, qa flagged, control shows nothing).

## 16 Nov 2026: My Texans, the page that shows a fan what the feed inferred

Approved by Adam 14 Nov ("my texans page approved"), promised for 15 Nov, built 16 Nov.

`/mine?pid=` (the feed navigates to it; `?did=` for a fan with only a device id) lists what the
feed has inferred about one fan and asks them to keep or correct each line: the picks they saved
(Remove), the three players they watch most (`feed_profiles.entity_weights`, Keep / Not me), the
three players they read about on houstontexans.com (`site_weights`, Keep / Not me), and every game
they called with the final where there is one ("Texans over the Browns. Final Browns 27, Texans
24. Not this time."). Keep saves the player as a pick through `POST /api/prefs` with source
`mine`, so the ranker honours it from the next load. Not me is recorded (`mine_correct`) and the
row says Noted; for a saved pick it is removed. A negative weight for a corrected player is the
next step once there are corrections to learn from, not before.

The account ask comes only after the first correction, once per visit: "Take your picks with
you", recognition on the site, the app and Reliant Stadium, never a newsletter, and it opens
the club's Eloqua form at `/enter` (the NFL privacy block is on the form) with the same id and
`card=sys-mine`. Nothing is asked of a fan who only keeps.

Entry point: one chip, "My Texans", first in the chip bar, for a fan the feed can name, in the
full feed layout, behind knob `mine_link` (default 0; the `mine` experiment arm sets 1, 50% of
traffic from 16 Nov). The week card link waits until the chip has had its day.

`GET /api/mine?sid=|did=` (service key; a missing or malformed id is a 400) returns `prefs`,
`picks`, `watched`, `read`, `calls`, `events`, `max_picks`, `live`; names come from the same alias
dictionary as the feed, and a player already in the picks is not offered again as watched or read.

Fixed 17 Nov: the first four fans to open the page (all first visits) saw it empty, because the
profile is nightly and `feed_week` cannot see site cards (no video_id), and 90% of what they had
watched was site cards. When the profile has no weights, `watched` is now scored live from the
fan's own card_view events of the last seven days against the cards served now, site cards
included (`watchedLive`), and `read` falls back to `feed_site_weights_live` the way the feed does.
`live.watched` and `live.read` say which happened.

Events, all with `card_id` sys-mine and the feed's `feed_placement`: `mine_open` (the chip, from
the feed), `mine_view` (mine_picks, mine_watched, mine_read, mine_calls), `mine_keep` and
`mine_correct` (pref_player, mine_source picks|watched|read), `mine_ask_shown`, `mine_enter_open`,
`mine_back`. Measures for the review: visitors per 1,000 named sessions, keeps and corrections per
visitor, entry opens after a correction, and whether a visitor's next session goes deeper.

Tests: verify-worker (page framed only by the club; 404 when not bundled; a fan's picks and calls
by name; watched and read; nothing offered twice; 400 on no or malformed id; 503 without the
service key; right/wrong after a final; the knob through the arm; the mine source on a save),
verify-mine.mjs (browser, MINE_BASE 4405 with mine_link 1: the chip, the navigation with the id
and the placement, the rows, Keep saves and says so, Not me is noted and shows the ask, the events,
the ask opens /enter with the id, the kept player is a pick on the next visit; control has no chip;
no id explains itself).

## 19 Nov 2026: the pick'em card walls the feed; the ask becomes a chip

The position-3 card (experiment pickem, 14 to 18 Nov) converted 40 times the player chip (5 calls
from 268 exposed fans, 1.9%) and stopped 81% of the fans who met it: 19.4% went on to card 4,
against 72% of control fans who reached card 3; completion after card 3 was 23.9% against 60.9%.
The same card at position 7 (pickem_late, 18 to 19 Nov) walled the same way: 24.2% of the 33 fans
who met it went on, against 76.6% of control fans continuing from card 7. A full-screen ask card
is a wall wherever it sits. Both rows stopped with their result jsonb.

Shipped 19 Nov: knob `pick_chip_game` (default 0; the `pickchip` experiment arm sets 1, 50% of
traffic). After the first completed clip, once per visit, for a fan with an id who has not called
the open game, the next card carries one line over the clip: "Who wins Thursday?" with Texans and
the opponent as buttons (`.pickchip.game`, left of the action rail). A tap posts to `POST /api/pick`
and the chip answers "You and 67% say Texans. Your pick is saved." and fades; an ignored chip fades
in ten seconds and leaves no skip behind. Events: `pick_chip_shown` with `chip_kind` game and
`game_id`; `pick_made` with `pick_from` chip. The Worker and the local studio carry `pickem` in the
feed JSON when either the card knob or the chip knob is on. Nothing takes a card.

Tests: verify-worker (the chip knob carries the game without the card knob), verify-pickchip.mjs
(browser, PICKCHIP_BASE 4406 with pick_chip_game 1: no card and no chip before a completion, the
chip on the next card with both sides, the tap answers with the split, the post, pick_made from
the chip, no chip once called, an ignored chip fades with no skip, control shows nothing).

## 23 Nov 2026: the lead card decides the day; knob `lead_site`

Seven days of roster sessions on the shared order, grouped by the card at position 1: from 16 to
21 Nov a site video (a houstontexans.com card, source pocket, format video: Nico Collins' catches,
the DeMeco presser, the Colts preview, Marlin Klein's touchdown, David Montgomery's best plays) led
every day, at 5.2 to 6.5 cards a session and 38.7% to 51.0% completion. On 22 Nov the shared order
put a Short at card 1 ("Never Satisfied", DeMeco's message) and the day ran 2.85 cards at 24.0%
over 505 sessions; the 55 sessions that still met the site video first ran 4.96 cards at 57.9%.
The rule set on 19 Nov (build it only if a Short leads again on a non-game day and depth falls
with it) was met, so the knob exists.

Knob `lead_site` (default 0; the `lead_site` experiment arm sets 1, 50% of traffic): in the page,
the first site video among the opening 24 cards moves to card 1 (`leadSite`, before `leadTagged`
and the system cards). Stories and podcasts (format read or listen) never lead; nothing else moves.
The experiment settles whether the site video or the news cycle held those fans: both arms see
the same day, only card 1 differs.

Tests: verify-lead-site.mjs (browser, PREVIEW_BASE 4401 with lead_site 1: the studio keeps source
and format on a patch, the first site video leads, the Short that opened the shared order follows
at card 2, a site story stays put, control keeps the shared order).

## 23 Nov 2026: My Texans at seven days; the one-tap "That's me" (knob `mine_tap`)

The mine experiment (16 to 23 Nov) stopped by its rule: 2.0% of named sessions in the arm opened
the page (76 of 3,765; the bar was 2%), but visitors kept or corrected almost nothing (5 keeps in
90 views, from 2 of 76 visitors; the bar was one per visit). Openers watched twice the cards of
the arm's other fans (7.84 against 3.89); depth by arm sat inside the stop rule (3.97 clips at
53.3% against 4.34 at 55.5%). The list of Keep / Not me rows is looked at and left.

Knob `mine_tap` (default 0; experiment mine_tap, arms control / tap, the tap arm sets mine_link 1
and mine_tap 1, 50% of traffic): the feed's My Texans link carries `tap=1`, and the page opens on
one block above the rows, "Sound like you? One tap saves Tank Dell, Will Anderson Jr. and C.J.
Stroud as your picks", with one button, "That's me". The tap saves the inferred players (watched
first, then read, as many as the picks allow) through the same `POST /api/prefs` with source mine,
settles each row as saved, and leaves the rows beneath so a wrong name can still be corrected. No
block when the picks are full or nothing was inferred. Events: `mine_tap` (mine_players, the
first pref_player) and one `mine_keep` per player with `mine_source` tap, so keeps by source still
read as one table.

Tests: verify-mine.mjs (MINE_BASE 4405 now runs mine_link 1 and mine_tap 1: the link carries
tap=1; the block names the three; one tap settles every row, posts all three with the mine source,
reports mine_tap with the count and three keeps from the tap; the next visit offers no tap with
the picks full; without tap=1 the rows stand alone).

## 25 Nov 2026: site cards name their players

The site's keywords rarely name the players a video is about: on 24 Nov the two cards that led
the roster feed all day ("Nick Caley on C.J. Stroud's Elite Play", "DeMeco Ryans on Will Anderson
Jr., C.J. Stroud & Ravens") carried `players: []`, so no chip could follow them, the implicit
profile learned nothing from 712 views, and three of the four fans who opened My Texans that day
saw an empty page. `pocketItems` now also reads the headline and dek for whole dictionary names
(the aliases the Worker already holds for Shorts), never a surname alone. Excluded names still
drop the card before it exists. Tests in verify-pocket.mjs.

## 30 Nov 2026: the one-tap earns no tap; the lead-card read needs its own population

The mine_tap experiment (23 to 30 Nov, arms control / tap) stopped by its rule at seven days.
Opens held (47 of 1,955 named sessions, 2.4%; the bar was 2%), and 35 of those visitors saw the
"Sound like you?" block with names on it, but none tapped "That's me", kept or corrected. Openers
again watched far more than the arm's other fans (6.60 clips against 3.97), and depth by arm sat
inside the stop rule (tap 3.97 at 48.6% against control 3.77 at 46.2%). Across both versions of
the page (16 to 30 Nov): 126 fans opened it, 148 views, 5 keeps, 0 taps, 0 corrections. With the
player chip (21,504 shown, 5 saves) and the game chip (372 shown, 1 call) this is the same finding
three times: fans in this feed do not tap a secondary control, and the only form that converted
(the full-screen pick'em card, 1.9%) walled the feed. The page stays built behind `mine_link`;
it needs a different door (a site-wide link) or a different moment, not another button.

lead_site is extended to 7 Dec rather than decided. The arms differed at card 1 on three days
(23 Nov in part, 28 Nov all day, 29 Nov until the game), and on each the site arm watched more
where the knob acted (+0.14, +0.72 and +0.23 clips against the Short-led control sessions, with
completion never below control), but pooled over the sessions where card 1 actually differed the
lift is about 0.4 clips, under the half-card bar, and the arm-level read over the three days is
+0.02 because most of 29 Nov was a day the shared order already led with a site video. The
decision metric from here is the exposed population: control sessions that opened on a Short
against the site arm on the same days, ship at +0.5 clips over at least three such days with
completion not below control.

The ravens-week boost offer ended at 05:59 UTC and steelers-week (keywords steelers, pittsburgh,
sunday night; 30 Nov 06:00 to 7 Dec 05:59 UTC) took its place from texans_games; the Steelers game
is away on Sunday night 6 Dec.

## 7 Dec 2026: the site video leads by default

The lead_site experiment (23 Nov to 7 Dec) was decided on the population it could change: the
days when the shared order opened on a Short. On those four read days (28 Nov, 29 Nov, 3 Dec and
6 Dec) fans who met the Short at card 1 watched 3.56 clips a session at 33.4% completion and
54.8% reached card 2; fans the knob gave a site video watched 4.89 clips at 50.7% completion and
72.0% reached card 2. The lift was +1.04, +0.78, +0.85 and +1.52 clips by day, with completion
higher every day. The rule was +0.5 clips over at least three read days with completion not
below, so the default flipped to 1 in src/rank.js and the page's KNOB_DEFAULTS. On the days the
shared order already opened on a site video the arms shared card 1 and differed by the day's
noise (+0.59, -1.16, -2.32 clips), which is why the decision used the exposed population and not
every session.

What it teaches about fans: a fan who arrives at a Short from the site, in a browser that opened
from texanstv, is a site fan first, and the first card should look like the place they came from.

Also this week: the Steelers game ended 10-13 and the pick'em tally paid out nothing live; the
commanders-week offer runs 7 Dec 06:00 to 14 Dec 05:59 UTC for the game in Washington. site_rank
stays running (92 site-ranked sessions at 38.0% completion against 454 control readers at 51.2%);
it reaches its 100-session decision point around 9 Dec. mine_tap stopped 30 Nov.

## 12 Dec 2026: the site read does not hold a fan, two site videos lead, a finished card never leads a return

site_rank stopped by its rule at 100 site-ranked sessions: fans whose feed opened on the players
they had read about on houstontexans.com watched 4.68 clips at 37.2% completion against 5.34 at
50.9% for control-arm readers on the shared order, 27% below, and the gap was 19% to 27% on every
daily read from 1 Dec. They reached card 2 slightly more often (71.0% against 68.2%) and finished
less of what they saw. The profile rollup had been frozen since 25 Nov, so most of those loads used
the live fallback over seven days of page views; that may be part of it, but the daily read never
moved toward the bar. What a fan reads on the site is a weak order signal next to what they watch
in the feed. It comes back when the rollup runs again and with a per-player completion signal.

lead2 started 11 Dec. With one site video at card 1 the Short it displaced sat at card 2 and on
10 Dec 79% of fans left on it (101 exits of 128 views, 18.0% completion) while a site video at
card 2 completed 59.5%. lead_site is now a count; the two arm moves the first two site videos to
the front. Its first day was not a read day: the shared order already opened on two site videos,
so both arms showed a site card at 2 (control 45 of 48, two 46 of 47) and the arm-level gap that
day (control 3.99 clips at 63.8%, two 2.83 at 39.9%) is the noise floor under the same cards, the
same lesson lead_site taught on 5 Dec. The decision reads only sessions where the arms differed at
card 2.

The eighth real save, 12 Dec 02:24 UTC, and the smallest fix it asked for: a new fan on the roster
page completed Will Anderson Jr.'s media availability and the Commanders preview, watched the
Short "Liza walked in like I'm home" to the end with the sound on, and tapped "More fun" from the
chip after it at card 4. Two minutes later they came back, the personal order opened on the very
Short they had just finished, and they left on it. fresh_lead (default 1) keeps the cards a fan
finished in the last day in the page (txfeed.done) and moves them out of the opening window, so a
return the same day opens on something new. The chip is still the rung that pays least: 32,884
exposures for six saves, against one like-to-pick and one week-card save.

## 13 Dec 2026: the clock carries a fan only so far

The 12 Dec roster day read 5.02 clips a session at 53.4% until two sessions were looked at. One
fan's tab, left open with the YouTube player blocked, ran the story hold through all 420 served
cards in two and a half hours, every one "completed" (419 completions, one play), so a single
fan counted as 420 views. Another session viewed 243 cards in 53 seconds, four and a half a
second, and was marked automated by the review. Without the two the day read 2.68 clips at 44.4%.

Two page fixes, no change to what a fan sees until they stop touching the feed:

- **idle_cap** (default 6, 0 off): how many cards the story clock may advance in a row with no
  touch, key or wheel from the fan. At the cap the card waits, the page says so once
  (`idle_stop`, with the card and `idle_n`), and the first touch starts the clock again. A video
  that plays to its end is the fan's own doing and does not count toward the cap.
- A hidden tab holds its clock. The hold is not armed while `document.visibilityState` is hidden
  and a running hold is cleared when the tab goes hidden; it starts again, from the top, when the
  tab is back.

test/verify-idle.mjs (11 checks; IDLE_BASE 4407 pinned to idle_cap 2, IDLE_OFF_BASE 4408 pinned to
idle_cap 0) drives the cap, the stop event, the resume on a tap, the hidden hold and the knob off.
The review reads depth with sessions over 200 card views listed separately until the fix has run
a day.

The first lead2 read day (12 Dec): the shared order opened site video, Short, Short, so the arms
differed at card 2. Among the 47 fans an arm who reached card 2 and met the card the knob chose,
control (a Short at 2) saw 63.8% leave at card 2 and 36.2% reach card 3, with the card completed
by 27.7%; two (a site video at 2) saw 23.4% leave, 76.6% reach card 3, and 70.2% complete the
card, at 4.85 clips against 4.45. Day 2 of 7; the rule wants 300 a side or seven days.

## 18 Dec 2026: two site videos lead by default

lead2 (11 to 18 Dec, arms control and two, the two arm with lead_site 2) shipped by its rule on
the three days the shared order held a Short at card 2 (12, 13 and 17 Dec), read only on the
sessions whose card 1 was the shared lead and whose card 2 was the card the knob chose:

| | sessions | left at card 2 | reached card 3 | card 2 completed | clips | completion |
|---|---|---|---|---|---|---|
| control, a Short at 2 | 146 | 58.9% | 41.1% | 23.1% to 40.4% by day | 4.82 | 36.0% to 49.8% |
| two, a site video at 2 | 186 | 22.0% | 78.0% | 70.2% to 72.5% by day | 4.95 | 48.5% to 52.6% |

The rule asked for 15 points fewer card-2 exits with clips not below control; the gap was 37
points on each of the three days and clips were level. On the four days between (11, 14, 15 and
16 Dec) the shared order already opened on two or more site videos, both arms showed the same
cards and the arm-level gaps were the noise floor; they were not read. lead_site is 2 in
KNOB_DEFAULTS in src/rank.js and app/feed.html; 0 still turns it off, 1 is the 7 Dec default.

The next test, started the same morning so one experiment is always running: chip_copy2, the
9 Nov chip_copy run read again on a depth metric ("Next up: Tank Dell" against "More Tank Dell",
clips per session among fans shown a chip, 7 days or 300 chip-shown sessions a side).

## 19 Dec 2026: may a stale site video still lead?

The 14 Dec postgame press conference led the roster feed for six days (14 to 19 Dec) because the
site published no new video all week, and its completion fell day by day: 50.8%, 47.2%, 51.1%,
43.0%, 39.3%, 27.4%. On 18 Dec it was the top exit again (165 of 270 views) and the day ran 2.37
clips a session at 30.7%. Every site video served on the morning of 19 Dec was more than five days
old, so the question is not which site video leads but whether a stale one should lead at all.

Knob lead_max_age (days; 0 no limit, the default) narrows lead_site to site videos published within
the last N days; when none qualifies nothing moves and the shared order's own card 1 leads. The
lead_age experiment (19 Dec, arms control and fresh, the fresh arm with lead_max_age 4, 50%) reads
only on the days when the shared order holds no site video younger than four days: control keeps
the stale site video at card 1, fresh opens on the shared order's own lead (a Short on 19 Dec).
Rule: 7 days or 300 sessions per arm on the read days; ship if clips per session on the read days
is not below control and the card-1 completion is 10 points higher; stop the fresh arm if its
completion is 20% or more below control after 100 read-day sessions. The day a fresh site video
arrives (a postgame day) both arms show the same cards and are not read. test/verify-lead-site.mjs
carries four checks for it (AGE_BASE 4409, pinned to lead_site 2 and lead_max_age 4).

## 20 Dec 2026: a stale site video still beats a fresh Short

lead_age (19 to 20 Dec, arms control and fresh, the fresh arm with lead_max_age 4) stopped by its
rule on its first read day. On 19 Dec every served site video was more than six days old, so the
control arm opened on the 14 Dec postgame press conference and the fresh arm on the shared order's
own card 1, the Short "Houston gave him chills". Roster sessions from 11:54 UTC:

| | sessions | card 1 | clips | completion | card 1 completed | reached card 2 | reached card 3 |
|---|---|---|---|---|---|---|---|
| control | 115 | site video, 6 days old | 2.90 | 43.2% | 44.3% | 60.0% | 43.5% |
| fresh | 101 | the Short | 2.26 | 19.7% | 22.8% | 40.6% | 24.8% |

The stop clause (completion 20% or more below control after 100 read-day sessions) was met at
54% below. The finding, now three times over (22 Nov, the lead_site read days, 19 Dec): a club
video at card 1 holds fans that a Short does not, even when the club video is a week old. The
lead's decay over a week is real (the press conference's card completion ran 50.8% to 27.4% from
14 to 18 Dec) but the remedy is a fresher site video, not a different card type. lead_max_age
stays 0 and the knob stays in the code for a day when a fresh site video exists to compare.
