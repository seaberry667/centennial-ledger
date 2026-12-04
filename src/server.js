'use strict';
/**
 * The Centennial Ledger - live public site.
 *
 * Server-rendered Express app. It does NOT write or cull stories; it
 * receives finished stories from the Muse newsroom through the
 * append-only ingest API and serves them to the public.
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const { createStore, SECTIONS, REGIONS, normalizeArticle, normalizeBriefPage, isSatire, sectionName } = require('./store');
const render = require('./render');
const newsletter = require('./newsletter');
const mailer = require('./mailer');
const { startWeatherUpdates } = require('./weather');
const podcastFeed = require('./podcast');
/* Podcast box episode with the daily-cover override (owner
 * directive, 2026-11-30): a weekday episode's companion page
 * carries that day's cover as its illustration, and the box
 * shows it immediately instead of waiting on the feed's item
 * image to refresh. History episodes keep the hard-wired
 * History cover (their page illustration is story art, not the
 * cover), so the override applies only when there is no blurb. */
function withDailyCover(ep, briefPages) {
  if (!ep || ep.blurb || !ep.publishedAt) return ep;
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Denver',
  }).format(new Date(ep.publishedAt));
  /* Speed pass, 2026-12-01: when the episode's own cover is
   * hosted on this site (public/images/podcast-cover-<date>.jpg),
   * the box serves the local resized variant via /podcast-cover/
   * instead of the feed's full-size episode image (a 3000x3000,
   * ~2.8 MB file displayed at rail width). */
  const localCover = path.join(
    __dirname, '..', 'public', 'images', 'podcast-cover-' + ymd + '.jpg'
  );
  if (fs.existsSync(localCover)) {
    return { ...ep, image: '/podcast-cover/' + ymd, imageAlt: ep.imageAlt || '' };
  }
  const page = (briefPages || []).find((p) => p.date === ymd);
  if (page && page.illustration && page.illustration.src) {
    return {
      ...ep,
      image: page.illustration.src,
      imageAlt: page.illustration.alt || '',
    };
  }
  return ep;
}
/* Self-heal for the local episode cover (speed pass, 2026-12-01):
 * the production pipeline uploads each episode's cover to Spotify
 * but does not install it on this site, so the first render after
 * a new episode would fall back to the feed's full-size image.
 * Fetch that image once per episode, store it as the local cover
 * file, and withDailyCover then serves the resized variant.
 * Attempts are remembered per date so a failure is not retried on
 * every request; any error leaves the fallback behavior intact. */
const coverFetchAttempted = new Set();
async function ensureLocalCover(ep) {
  if (!ep || ep.blurb || !ep.publishedAt || !ep.image || !/^https?:\/\//i.test(ep.image)) return;
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Denver',
  }).format(new Date(ep.publishedAt));
  if (coverFetchAttempted.has(ymd)) return;
  const file = path.join(
    __dirname, '..', 'public', 'images', 'podcast-cover-' + ymd + '.jpg'
  );
  if (fs.existsSync(file)) return;
  coverFetchAttempted.add(ymd);
  try {
    const resp = await fetch(ep.image);
    if (!resp.ok) return;
    const raw = Buffer.from(await resp.arrayBuffer());
    const jpg = await sharp(raw)
      .resize({ width: 1400, height: 1400, fit: 'cover' })
      .jpeg({ quality: 85 })
      .toBuffer();
    fs.writeFileSync(file, jpg);
  } catch (err) {
    /* the podcast box keeps the feed image; nothing else changes */
  }
}

const tracker = require('./tracker');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: false }));

// Static brand assets (the masthead artwork) from public/, cached
// for a week: these files change only with a redesign. Registered
// before the store-ready middleware so images serve immediately.
app.use(
  express.static(path.join(__dirname, '..', 'public'), {
    maxAge: 7 * 24 * 60 * 60 * 1000,
    /* Self-hosted font files never change under their names
     * (speed pass, 2026-12-01): cache them for a year. */
    setHeaders: (res, filePath) => {
      if (filePath.includes(path.sep + 'fonts' + path.sep)) {
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  })
);

let store;
const ready = createStore().then((s) => {
  store = s;
  console.log(
    'Store ready: ' + (process.env.DATABASE_URL ? 'Postgres' : 'local file store (data/db.json)')
  );
});
app.use(async (req, res, next) => {
  try {
    await ready;
    next();
  } catch (err) {
    next(err);
  }
});

// Rendered pages revalidate on every load (owner incident,
// 2026-11-22: the responses carried no Cache-Control, a browser
// heuristically cached a page, and it kept showing an old
// build's stretched divider long after the fix shipped — the
// same pages looked right in a private window). no-cache still
// allows the ETag check, so an unchanged page costs a 304, not
// a re-download. Static assets keep their week-long cache above
// (that middleware answers before this one runs), and handlers
// that set their own Cache-Control override this.
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-cache');
  next();
});

/**
 * Stories for the "Local & Statewide" strip (homepage and article
 * sidebar): the eight most recent stories that are Local OR carry a
 * region. Dual categorization (owner decision, 2026-11-12): a story
 * filed under a topic section that is specifically about one region
 * (e.g. Education & Health from the Western Slope) belongs in the
 * strip alongside pure-Local stories. Merged newest-first, deduped
 * by slug, capped at eight — the strip's existing size.
 */
async function localStripStories() {
  const [locals, ...byRegion] = await Promise.all([
    // Light projection (crash fix, 2026-12-04): the strip renders
    // only slug + headline, so the full bodies and plates the full
    // method pulls are never needed here.
    store.listArticlesLight({ section: 'local', limit: 8 }),
    ...REGIONS.map((r) => store.listArticlesLight({ region: r.slug, limit: 8 })),
  ]);
  const seen = new Set();
  return locals
    .concat(...byRegion)
    .filter((a) => {
      if (seen.has(a.slug)) return false;
      seen.add(a.slug);
      return true;
    })
    .sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt))
    .slice(0, 8);
}

/* ------------------------------ API ------------------------------ */

app.get('/api/health', async (req, res) => {
  const n = await store.countArticles();
  res.json({ ok: true, site: 'The Centennial Ledger', articles: n });
});

/**
 * POST /api/ingest
 * Header: x-ingest-secret must match INGEST_SECRET.
 * Body: a single article object, or { articles: [ ... ] }.
 * APPEND-ONLY: a slug that already exists is skipped; its text is never
 * updated. Two narrow fill-only exceptions: when the stored article has
 * no image and the incoming one carries a valid image, the image alone
 * is filled in (counted as "imaged"); and when the incoming source list
 * is longer than the stored one, the sources alone are replaced
 * (counted as "sourced"). One further exception, Opinion articles
 * only (owner instruction, 2026-11-03): their source lists were
 * restructured in the newsroom, so a differing incoming list replaces
 * the stored one outright, even when it is shorter. One more, any
 * section (owner instruction, 2026-11-04): when the payload article
 * carries imageReplace: true, which the newsroom sets only after the
 * owner orders a published plate replaced, the stored image alone is
 * replaced by the incoming one (counted as "reimaged").
 * Returns { received, inserted, skipped, imaged, sourced, reimaged },
 * where skipped counts items that were neither inserted nor filled.
 */
app.post('/api/ingest', async (req, res) => {
  const secret = process.env.INGEST_SECRET;
  if (!secret) return res.status(500).json({ error: 'INGEST_SECRET is not configured' });
  if (req.get('x-ingest-secret') !== secret) {
    return res.status(401).json({ error: 'invalid or missing x-ingest-secret' });
  }
  const body = req.body || {};
  const items = Array.isArray(body) ? body : Array.isArray(body.articles) ? body.articles : [body];
  let inserted = 0;
  let imaged = 0;
  let sourced = 0;
  let reimaged = 0;
  let skipped = 0;
  for (const raw of items) {
    const article = normalizeArticle(raw);
    if (!article) {
      skipped += 1;
      continue;
    }
    const result = await store.insertArticle(article);
    if (result === 'inserted') {
      inserted += 1;
      continue;
    }
    // Existing slug: the stored text stays untouched, but an image may
    // be filled in once if the article live has none, and a fuller
    // source list replaces a shorter stored one.
    let filled = false;
    // Owner-ordered plate replacement: only when the payload flags
    // this article (imageReplace: true on the raw item; the flag is
    // not a stored field). Checked before the fill-only backfill.
    if (
      raw &&
      raw.imageReplace === true &&
      article.image &&
      (await store.replaceImage(article.slug, article.image))
    ) {
      reimaged += 1;
      filled = true;
    } else if (article.image && (await store.backfillImageIfMissing(article.slug, article.image))) {
      imaged += 1;
      filled = true;
    }
    if (await store.backfillSourcesIfFewer(article.slug, article.sources)) {
      sourced += 1;
      filled = true;
    }
    // Breaking-flag fill (2026-11-08): a story the newsroom flags
    // breaking after it is already live gains the flag, so the
    // breaking news ticker can pick it up.
    if (article.breaking && (await store.markBreaking(article.slug))) {
      filled = true;
    }
    // Last-reviewed fill (2026-11-08): an explainer's recorded
    // review date follows the newsroom's value when the stored one
    // differs (the inaugural three arrived shifted by a day).
    if (
      article.lastReviewed &&
      (await store.fillLastReviewed(article.slug, article.lastReviewed))
    ) {
      filled = true;
    }
    // Opinion pieces: the newsroom's restructured list replaces the
    // stored one whenever it differs (see the route comment above).
    if (
      article.section === 'opinion' &&
      (await store.replaceSourcesIfDifferent(article.slug, article.sources))
    ) {
      sourced += 1;
      filled = true;
    }
    if (!filled) skipped += 1;
  }
  res.json({ received: items.length, inserted, skipped, imaged, sourced, reimaged });
});

/**
 * POST /api/ingest-brief
 * Header: x-ingest-secret must match INGEST_SECRET (the same secret
 * as /api/ingest). Body: one podcast brief page object, or
 * { pages: [...] }. Brief pages are keyed by episode date and are
 * REPLACED on re-ingest: unlike articles, a day's companion page is a
 * single document, and a corrected page must supersede the first
 * posting of that date.
 */
app.post('/api/ingest-brief', async (req, res) => {
  const secret = process.env.INGEST_SECRET;
  if (!secret) return res.status(500).json({ error: 'INGEST_SECRET is not configured' });
  if (req.get('x-ingest-secret') !== secret) {
    return res.status(401).json({ error: 'invalid or missing x-ingest-secret' });
  }
  const body = req.body || {};
  const items = Array.isArray(body) ? body : Array.isArray(body.pages) ? body.pages : [body];
  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  for (const raw of items) {
    const page = normalizeBriefPage(raw);
    if (!page) {
      skipped += 1;
      continue;
    }
    const result = await store.upsertBriefPage(page);
    if (result === 'inserted') inserted += 1;
    else updated += 1;
  }
  res.json({ received: items.length, inserted, updated, skipped });
});

/**
 * DELETE /api/ingest-brief/:date — same secret. Removes one brief
 * page (corrections, test rows). Brief pages are a single document
 * per date, so a delete is exact and reversible by re-ingesting.
 */
app.delete('/api/ingest-brief/:date', async (req, res) => {
  const secret = process.env.INGEST_SECRET;
  if (!secret) return res.status(500).json({ error: 'INGEST_SECRET is not configured' });
  if (req.get('x-ingest-secret') !== secret) {
    return res.status(401).json({ error: 'invalid or missing x-ingest-secret' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.date)) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  }
  const deleted = await store.deleteBriefPage(req.params.date);
  res.json({ date: req.params.date, deleted });
});

/* --------------------------- Public pages ------------------------- */

// Colorado Explained series membership (owner directive,
// 2026-11-08): an article carries the series designation in
// addition to its one primary section.
const isExplained = (a) =>
  // Series renamed "How Colorado Works" (owner order, 2026-11-08);
  // membership accepts the old stored name too (boot migration
  // renames stored rows; stragglers still count as members).
  ['colorado explained', 'how colorado works'].includes(
    String((a && a.series) || '').trim().toLowerCase());

// Breaking news ticker (owner request, 2026-11-08): before any
// public page renders, refresh the ticker contents from the store
// — the six most recent stories, newest first (owner instruction,
// 2026-11-08). News stories only: no Opinion/editorial pieces, no
// satire, and no Colorado Explained explainers ever appears in it
// (owner instructions, 2026-11-08; cartoons are likewise never
// listed among the site's article listings). The ticker is
// decorative: a failure here must never block a page.
app.use(async (req, res, next) => {
  if (
    req.method !== 'GET' ||
    req.path.startsWith('/api/') ||
    req.path.startsWith('/img/') ||
    req.path.endsWith('.xml') ||
    req.path.endsWith('.txt')
  ) {
    return next();
  }
  try {
    // Light projection (crash fix, 2026-12-04): the ticker reads
    // only slug, headline, section, format and series — this runs
    // on every page view, so it must not pull bodies and plates.
    const pool = (await store.listArticlesLight({ limit: 60 })).filter(
      (a) => a.section !== 'opinion' && !isSatire(a) && !isExplained(a)
    );
    render.setTickerItems({
      label: 'BREAKING',
      items: pool.slice(0, 6).map((a) => ({ slug: a.slug, headline: a.headline })),
    });
  } catch (err) {
    /* keep the previous ticker contents */
  }
  next();
});

app.get('/', async (req, res) => {
  // Fetch 32: the lead, second and third features, and the pool the
  // rail rows and Latest cards draw from. (The per-section rail picks
  // and the Local & Statewide list are fetched separately, below.)
  // Satire pieces are never featured or listed among the homepage
  // articles (owner instruction, 2026-11-02): they live on the
  // Opinion page and are reached from there, so they are
  // filtered out of the homepage pool before anything is picked.
  const articles = (await store.listArticles({ limit: 32 })).filter(
    (a) => !isSatire(a)
  );
  // The full-feature spots (lead and second feature) are
  // news only: Opinion pieces never take them (owner instruction,
  // 2026-11-02). Opinion reaches the homepage through the Editorial
  // Desk strip below, and Satire is already filtered out of the pool
  // above. The full features are simply the two most recent news
  // stories, newest first (owner instruction, 2026-11-08,
  // superseding the 2026-11-02 different-section rule), each shown
  // directly under the last in the same format. Since 2026-11-21
  // the next eight most recent follow as cards in a grid two wide
  // and four long under them (see gridFeatures below). All are
  // pulled out of the shared pool so no story appears twice on the
  // front page.
  // Colorado Explained explainers never take the featured spots
  // either (owner instruction, 2026-11-08): on the homepage they
  // appear only in their own module below.
  const newsPool = articles.filter(
    (a) => a.section !== 'opinion' && !isExplained(a)
  );
  // Homepage lead pin: REMOVED (owner order, 2026-12-03 — the
  // Opinion piece is no longer the feature article; the most
  // recent news story takes the lead). The pin stood 2026-12-01
  // to 2026-12-03 for the CORA records editorial. With the slug
  // null, pinnedLead is always null: lead = newest news story,
  // and the Editorial Desk strip again offers the newest
  // editorial (the CORA piece included) in its own slot.
  const PINNED_LEAD_SLUG = null;
  // listArticles hides Opinion by design; listOpinionArticles is
  // the dedicated route the Opinion page itself uses.
  const opinionPool = await store.listOpinionArticles(10);
  const pinnedLead =
    opinionPool.find((a) => a.slug === PINNED_LEAD_SLUG) || null;
  const lead = pinnedLead || newsPool[0] || null;
  const second = pinnedLead ? newsPool[0] || null : newsPool[1] || null;
  // Homepage feature grid (owner directive, 2026-11-21, revised the
  // same day): under the TWO full features, a grid of eight more
  // feature stories, two cards wide and four rows long — the next
  // most recent news stories after the full features, in the
  // compact card format. All ten featured stories are pulled out
  // of the shared pool so no story appears twice on the page.
  const gridFeatures = pinnedLead ? newsPool.slice(1, 9) : newsPool.slice(2, 10);
  const featuredSlugs = new Set(
    [lead, second, ...gridFeatures].filter(Boolean).map((a) => a.slug)
  );
  const rest = articles.filter((a) => !featuredSlugs.has(a.slug));
  // Rail groups (owner instruction, 2026-11-02): the right column
  // groups the five subject sections — Politics, Business, Energy
  // & Environment, Education & Health and Colorado Life, in that
  // order (2026-11-08 restructure) — with the TWO most recent stories
  // from each section under that section's heading, excluding the
  // features. A section whose newest stories are features
  // contributes its next stories instead; a section with nothing
  // left has no group.
  const featureSlugs = new Set(
    [lead, second, ...gridFeatures].filter(Boolean).map((a) => a.slug)
  );
  const railGroups = [];
  for (const slug of ['politics', 'business', 'energy-environment', 'education-health']) {
    const inSection = await store.listArticles({ section: slug, limit: 6 });
    const picks = inSection
      .filter((a) => !featureSlugs.has(a.slug) && !isExplained(a))
      .slice(0, 2);
    if (picks.length) railGroups.push({ section: slug, articles: picks });
  }
  const railTop = railGroups.flatMap((g) => g.articles);
  // "Latest from Colorado" grid (spec 3.10): the three most recent
  // stories after the features, also skipping anything the
  // rail rows already use, so features, rail rows and Latest cards
  // are all disjoint on the front page.
  const usedSlugs = new Set(
    [...featureSlugs, ...railTop.map((a) => a.slug)]
  );
  const latestRow = rest
    .filter((a) => !usedSlugs.has(a.slug) && !isExplained(a))
    .slice(0, 3);
  // Local & Statewide (design addendum): the eight most recently
  // published Local stories across all eight regions, newest first —
  // plus region-carrying topic stories (dual categorization, owner
  // decision 2026-11-12; see localStripStories).
  const localStories = await localStripStories();
  // Companion pages, fetched once for the podcast box's
  // daily-cover override and its page-link dates (below).
  const briefPagesHome = await store.listBriefPages();
  await ensureLocalCover(podcastFeed.latestEpisode());
  // The newest Opinion EDITORIAL feeds the "From Our Editorial
  // Desk" strip — never a satire piece (owner instruction,
  // 2026-11-08: cartoons live under Opinion since the restructure
  // but must not take the featured editorial spot). Null while the
  // store holds no editorial, and the strip is then absent.
  const opinion =
    opinionPool.find((a) => !isSatire(a) && a.slug !== PINNED_LEAD_SLUG) ||
    null;
  // How Colorado Works homepage module (owner directive,
  // 2026-11-13, superseding the 2026-11-08 TABOR-pinned curated
  // set): the latest explainer features big, followed by exactly
  // one row of the next three latest. Older explainers appear
  // only on the /explained archive, never on the homepage.
  // listArticles returns newest first.
  const explainedAll = (await store.listArticles({ limit: 100 })).filter(isExplained);
  let explained = null;
  if (explainedAll.length) {
    explained = { featured: explainedAll[0], items: explainedAll.slice(1, 4) };
  }
  res.type('html').send(
    render.homePage({
      lead: lead || null,
      second,
      third: null,
      gridFeatures,
      latest: rest.slice(0, 12),
      railGroups,
      latestRow,
      localStories,
      opinion,
      explained,
      briefingThanks: req.query.briefing === 'thanks',
      // Newest podcast episode for the rail's podcast box, from
      // the in-memory feed cache: null until the first fetch
      // lands, and the box renders its fallback copy meanwhile —
      // the homepage never waits on the podcast feed.
      podcast: withDailyCover(podcastFeed.latestEpisode(), briefPagesHome),
      // Dates that have a podcast companion page: the box links
      // its headlines to the episode's own page only when that
      // page exists, and to the /podcast archive otherwise.
      briefDates: new Set(briefPagesHome.map((p) => p.date)),
      // Sports score strip for the rail (owner order, 2026-11-23;
      // source changed 2026-12-03): brief plain-text lines derived
      // from the main sports scoreboard's own data, so the rail
      // always matches the sports page; the box is absent when the
      // scoreboard carries no score or upcoming game.
      sportsLines: render.scoreboardRailLines(),
    })
  );
});

// Retired section URLs (owner restructure, 2026-11-08): permanent
// redirects to the replacement category pages, so existing links
// and search results keep their equity.
const SECTION_REDIRECTS = {
  rights: 'politics',
  taxes: 'business',
  energy: 'energy-environment',
  schools: 'education-health',
  // Colorado Life retired as a section (owner order, 2026-11-08);
  // its one article moved to Local News.
  'colorado-life': 'local',
};

app.get('/section/:slug', async (req, res) => {
  // Opinion is a public section again (owner order, 2026-11-22,
  // superseding the 2026-11-08 hiding for this page): its old URL
  // /section/opinion lists every Opinion editorial and satire
  // piece, and the old Satire section URL lands there too. The
  // page is linked only from the footer — never the top nav —
  // and Opinion pieces stay out of the homepage, the other
  // sections, search and the sitemaps, because the store's
  // general listing filter is unchanged.
  if (req.params.slug === 'satire') {
    return res.redirect(301, '/section/opinion');
  }
  const redirect = SECTION_REDIRECTS[req.params.slug];
  if (redirect) return res.redirect(301, '/section/' + redirect);
  const section = SECTIONS.find((s) => s.slug === req.params.slug);
  if (!section) return res.status(404).type('html').send(notFound());
  if (section.slug === 'opinion') {
    const articles = await store.listOpinionArticles(500);
    return res.type('html').send(render.sectionPage({ section: 'opinion', articles, page: req.query.page }));
  }
  const articles = await store.listArticles({ section: section.slug, limit: 500 });
  if (section.slug === 'local') {
    return res.type('html').send(render.localHubPage({ articles, page: req.query.page }));
  }
  // Sports & Outdoors and Arts & Culture get the landing layout
  // from the owner's samples (2026-12-02): feature modules,
  // trending rail, feature tiles, resources band.
  if (section.slug === 'sports-outdoors' || section.slug === 'arts-culture') {
    return res.type('html').send(render.sectionLandingPage({ section: section.slug, articles, page: req.query.page }));
  }
  res.type('html').send(render.sectionPage({ section: section.slug, articles, page: req.query.page }));
});

app.get('/local/:region', async (req, res) => {
  const region = REGIONS.find((r) => r.slug === req.params.region);
  if (!region) return res.status(404).type('html').send(notFound());
  // Region pages list every story carrying the region, whatever its
  // primary category (owner restructure, 2026-11-08): a statewide
  // subject story keeps its regional association, and the region
  // page is where that association shows.
  const articles = await store.listArticles({ region: region.slug, limit: 500 });
  res.type('html').send(render.localRegionPage({ region, articles, page: req.query.page }));
});

/* Article plate images at a real URL, so social platforms can fetch
   them for link previews (og:image points here). Plates are stored
   inline as data URIs; this decodes and serves the bytes. An article
   whose image is already an http(s) URL redirects to it. Stored
   plates arrive as WebP, which Facebook's preview crawler will not
   process, so anything that is not already PNG/JPEG/GIF is converted
   to PNG on first request (falling back to a quality JPEG if the
   PNG is unexpectedly huge) and cached in memory. */
const shareImageCache = new Map();
/* Resized display variants for page rendering: /img/<slug>?w=<n>
   (no filename suffix) serves the plate resized to width n as
   WebP, so pages no longer inline full-size plates as data URIs.
   Keyed by slug+width, bounded like the share-image cache. */
const resizedImageCache = new Map();
/* Podcast episode covers at rail size (speed pass, 2026-12-01):
 * serves public/images/podcast-cover-<date>.jpg resized to a
 * 560px WebP. Episode covers never change after publication, so
 * the response is immutable-cached for a year. */
const podcastCoverCache = new Map();
app.get('/podcast-cover/:date', async (req, res) => {
  const date = req.params.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(404).type('text').send('Not found');
  }
  let buf = podcastCoverCache.get(date);
  if (!buf) {
    try {
      buf = await sharp(
        path.join(__dirname, '..', 'public', 'images', 'podcast-cover-' + date + '.jpg')
      )
        .resize({ width: 560, height: 560, fit: 'cover' })
        .webp({ quality: 78 })
        .toBuffer();
    } catch (err) {
      return res.status(404).type('text').send('Not found');
    }
    podcastCoverCache.set(date, buf);
  }
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  return res.type('image/webp').send(buf);
});
app.get('/img/:slug', async (req, res) => {
  // Accept an optional .png/.jpg suffix: a conventional image
  // filename is the safest shape for scrapers, and the suffix also
  // gives format changes a fresh URL for their caches.
  const hasSuffix = /\.(png|jpe?g)$/i.test(req.params.slug);
  const slug = req.params.slug.replace(/\.(png|jpe?g)$/i, '');
  const article = await store.getArticle(slug);
  if (!article || !article.image || !article.image.url) {
    return res.status(404).type('text').send('Not found');
  }
  const url = article.image.url;
  if (/^https?:\/\//i.test(url)) return res.redirect(302, url);
  const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(url);
  if (!m) return res.status(404).type('text').send('Not found');
  const storedType = (m[1] || '').toLowerCase();
  if (!/^image\//.test(storedType)) {
    return res.status(404).type('text').send('Not found');
  }
  const raw = m[2]
    ? Buffer.from(m[3], 'base64')
    : Buffer.from(decodeURIComponent(m[3]));
  /* Image version fingerprint (2026-11-30): the variant caches
   * below key on this as well as the slug, so when an article's
   * plate is replaced (the newsroom's imageReplace path) the old
   * resized variants stop being served instead of lingering in
   * memory until eviction or restart. */
  const imgVersion =
    raw.length +
    '-' +
    require('crypto').createHash('md5').update(raw).digest('hex').slice(0, 10);
  // Resized display variant (page rendering only): a bare slug
  // with a sane width parameter gets a WebP at that width, never
  // upscaled beyond the stored source. The suffixed share-image
  // path below is untouched and ignores w entirely.
  const wParam = parseInt(req.query && req.query.w, 10);
  if (!hasSuffix && Number.isFinite(wParam)) {
    const w = Math.min(1600, Math.max(50, wParam));
    const key = slug + '?w=' + w + ':' + imgVersion;
    let variant = resizedImageCache.get(key);
    if (!variant) {
      try {
        const buf = await sharp(raw)
          .resize({ width: w, withoutEnlargement: true })
          .webp({ quality: 78 })
          .toBuffer();
        variant = { type: 'image/webp', buf };
      } catch (err) {
        console.error('Image resize failed for', slug, err);
        return res.status(502).type('text').send('Image unavailable');
      }
      resizedImageCache.set(key, variant);
      if (resizedImageCache.size > 64) {
        resizedImageCache.delete(resizedImageCache.keys().next().value);
      }
    }
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    return res.type(variant.type).send(variant.buf);
  }
  let out = shareImageCache.get(slug + ':' + imgVersion);
  if (!out) {
    if (['image/png', 'image/jpeg', 'image/gif'].includes(storedType)) {
      out = { type: storedType, buf: raw };
    } else {
      try {
        let buf = await sharp(raw).png().toBuffer();
        let type = 'image/png';
        if (buf.length > 4500000) {
          buf = await sharp(raw).jpeg({ quality: 90 }).toBuffer();
          type = 'image/jpeg';
        }
        out = { type, buf };
      } catch (err) {
        console.error('Image conversion failed for', slug, err);
        return res.status(502).type('text').send('Image unavailable');
      }
    }
    shareImageCache.set(slug + ':' + imgVersion, out);
    if (shareImageCache.size > 16) {
      shareImageCache.delete(shareImageCache.keys().next().value);
    }
  }
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  return res.type(out.type).send(out.buf);
});

app.get('/article/:slug', async (req, res) => {
  const article = await store.getArticle(req.params.slug);
  if (!article) return res.status(404).type('html').send(notFound());
  // Satire pieces get their own bare page (owner instruction,
  // 2026-11-02): just the comic and its long caption, with
  // previous/next buttons to move between comics. Neighbors come
  // from the Satire list, newest first: "previous" is the older
  // comic, "next" is the newer one.
  if (isSatire(article)) {
    const comics = await store.listSatire();
    const idx = comics.findIndex((c) => c.slug === article.slug);
    const newer = idx > 0 ? comics[idx - 1] : null;
    const older = idx >= 0 && idx < comics.length - 1 ? comics[idx + 1] : null;
    return res.type('html').send(render.satirePage(article, older, newer));
  }
  const related = (await store.listArticles({ section: article.section, limit: 9 })).filter(
    (a) => a.slug !== article.slug
  );
  // Local & Statewide (design addendum): the eight most recently
  // published Local stories across all eight regions, newest first —
  // the same sidebar component the homepage uses, including
  // region-carrying topic stories (dual categorization, 2026-11-12).
  const localStories = await localStripStories();
  // Colorado Explained pieces link to fellow explainers at the end
  // (owner directive, 2026-11-08), same-section explainers first.
  let explainedRelated = [];
  if (isExplained(article)) {
    explainedRelated = (await store.listArticles({ limit: 100 }))
      .filter((x) => isExplained(x) && x.slug !== article.slug)
      .sort(
        (x, y) =>
          (y.section === article.section ? 1 : 0) -
          (x.section === article.section ? 1 : 0)
      )
      .slice(0, 3);
  }
  // Podcast box data for the article sidebar (owner order,
  // 2026-11-24: podcast box tops the article rail): the newest
  // episode from the in-memory feed cache, plus the dates that
  // have a companion page — the same inputs the homepage rail uses.
  const briefPagesArticle = await store.listBriefPages();
  await ensureLocalCover(podcastFeed.latestEpisode());
  const briefDates = new Set(briefPagesArticle.map((p) => p.date));
  // Rail section groups for the article sidebar (owner order,
  // 2026-11-24: the article right column matches the homepage
  // rail, minus the Sports strip): the two most recent stories
  // from each of the four subject sections, excluding this
  // article itself and the explainers — the homepage's picks.
  const railGroups = [];
  for (const slug of ['politics', 'business', 'energy-environment', 'education-health']) {
    const inSection = await store.listArticles({ section: slug, limit: 6 });
    const picks = inSection
      .filter((x) => x.slug !== article.slug && !isExplained(x))
      .slice(0, 2);
    if (picks.length) railGroups.push({ section: slug, articles: picks });
  }
  res.type('html').send(
    render.articlePage(
      article,
      related.slice(0, 8),
      localStories,
      explainedRelated,
      withDailyCover(podcastFeed.latestEpisode(), briefPagesArticle),
      briefDates,
      railGroups
    )
  );
});

// Colorado Explained series archive (owner directive, 2026-11-08).
// NOT a navigation item; reached from the homepage module and from
// explainer article pages. The category chips are an archive
// filter, not new sections.
app.get('/explained', async (req, res) => {
  const all = (await store.listArticles({ limit: 200 })).filter(isExplained);
  const cat = String(req.query.category || '');
  const valid = SECTIONS.some((s) => s.slug === cat);
  const cats = SECTIONS.filter((s) =>
    all.some((a) => a.section === s.slug)
  ).map((s) => ({ slug: s.slug, name: s.name }));
  const filtered = valid ? all.filter((a) => a.section === cat) : all;
  // Owner directive, 2026-11-19: the MOST RECENT explainer features
  // at the very top of /explained, and the rest follow underneath in
  // most-recent-first order (listArticles returns newest first). This
  // supersedes the earlier TABOR-pinned featured pick.
  const featured = !valid && filtered.length ? filtered[0] : null;
  const articles = featured
    ? filtered.filter((a) => a.slug !== featured.slug)
    : filtered;
  res.type('html').send(
    render.explainedPage({ articles, featured, category: valid ? cat : '', cats })
  );
});

// Podcast brief pages (owner order, 2026-11-16): every weekday
// episode of Colorado Daily News Brief gets one page carrying short
// article versions of its stories, each with its sources listed
// under it — the "full stories with sources" the episode
// descriptions promise at centennialledger.com.
app.get('/podcast', async (req, res) => {
  const pages = await store.listBriefPages();
  res.type('html').send(render.briefIndexPage(pages));
});

app.get('/podcast/:date', async (req, res) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.date)) {
    return res.status(404).type('html').send(notFound());
  }
  const page = await store.getBriefPage(req.params.date);
  if (!page) return res.status(404).type('html').send(notFound());
  const pages = await store.listBriefPages();
  const idx = pages.findIndex((p) => p.date === page.date);
  const newer = idx > 0 ? pages[idx - 1] : null;
  const older = idx >= 0 && idx < pages.length - 1 ? pages[idx + 1] : null;
  res.type('html').send(render.briefPage(page, newer, older));
});

app.get('/subscribe', (req, res) => {
  res.type('html').send(
    render.subscribePage({
      sent: req.query.sent === '1',
      error: req.query.error || '',
      email: String(req.query.email || ''),
    })
  );
});

// The paid tiers are retired; the free subscription lives at
// /subscribe. The old checkout URL redirects there permanently.
app.get('/subscribe/checkout', (req, res) => {
  res.redirect(301, '/subscribe');
});

app.get('/about', (req, res) => {
  res.type('html').send(render.aboutPage());
});

app.get('/privacy', (req, res) => {
  res.type('html').send(render.staticPage('privacy'));
});

app.get('/terms', (req, res) => {
  res.type('html').send(render.staticPage('terms'));
});

app.get('/editorial-standards', (req, res) => {
  res.type('html').send(render.staticPage('editorial-standards'));
});

// Perennial guide filed under Politics (owner order, 2026-11-23):
// the Federal Lawsuit Tracker, a designed page rather than a
// standard article (see src/tracker.js).
app.get('/politics/federal-lawsuit-tracker', (req, res) => {
  res.type('html').send(render.lawsuitTrackerPage());
});

app.get('/signin', (req, res) => {
  res.type('html').send(
    render.simplePage(
      'Sign in: reader accounts for Colorado news subscribers',
      'Sign In',
      'Reader accounts are coming soon. Subscribers will sign in here once checkout is live; in the meantime, the weekday newsletter and the front page are open to everyone.',
      '/signin',
      'Sign in to your reader account for Colorado political news: manage your subscription, saved stories and briefing preferences once checkout opens. Read the news.'
    )
  );
});

app.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const results = q ? await store.listArticles({ search: q, limit: 30 }) : [];
  res.type('html').send(render.searchPage(q, results));
});

/* --------------------------- Newsletter --------------------------- */

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function safeSource(raw, fallback) {
  const s = String(raw || '').toLowerCase();
  return /^[a-z0-9-]{1,40}$/.test(s) ? s : fallback;
}

function safeReturnPath(raw) {
  const s = String(raw || '');
  return s.startsWith('/') && !s.startsWith('//') ? s : '/';
}

/**
 * The legacy briefing signup keeps its exact redirect contract
 * (/?briefing=thanks / /?briefing=invalid) but now writes into the
 * unified subscriber system: a pending Daily Brief subscriber plus
 * a confirmation email (double opt-in).
 */
app.post('/briefing', async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim();
  if (!newsletter.isValidEmail(email)) {
    return res.redirect('/?briefing=invalid');
  }
  await newsletter.subscribeSignup(store, mailer, {
    email,
    dailyBrief: true,
    source: safeSource(req.body && req.body.source, 'briefing-box'),
    ip: req.ip,
  });
  res.redirect('/?briefing=thanks');
});

/** The full subscription form on /subscribe. */
app.post('/subscribe', async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim();
  if (!newsletter.isValidEmail(email)) {
    return res.redirect('/subscribe?error=invalid');
  }
  await newsletter.subscribeSignup(store, mailer, {
    email,
    firstName: b.first_name,
    lastName: b.last_name,
    zipCode: b.zip_code,
    dailyBrief: b.daily_brief === 'on' || b.daily_brief === 'true',
    topics: asArray(b.topics),
    regions: asArray(b.regions),
    source: 'subscribe-page',
    ip: req.ip,
  });
  res.redirect('/subscribe?sent=1&email=' + encodeURIComponent(email));
});

/**
 * Compact contextual forms (article, section and region modules):
 * email plus preselected topics/regions. The reader lands on a
 * short notice page; customization happens later, from the
 * confirmation email or the preference center, and skipping it
 * never blocks the signup.
 */
app.post('/subscribe-quick', async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim();
  if (!newsletter.isValidEmail(email)) {
    return res.redirect('/subscribe?error=invalid');
  }
  await newsletter.subscribeSignup(store, mailer, {
    email,
    dailyBrief: false,
    topics: asArray(b.topics),
    regions: asArray(b.regions),
    digestFrequency: 'daily',
    source: safeSource(b.source, 'module'),
    ip: req.ip,
  });
  res.type('html').send(
    render.newsletterNoticePage({
      heading: 'Please check your inbox',
      text:
        'We sent a confirmation email to ' + email +
        '. Click the link in that email to finish signing up. You can adjust your topics and regions there, or any time from the preference center.',
      linkHref: safeReturnPath(b.return),
      linkText: 'Back to reading',
    })
  );
});

/** Double opt-in confirmation link from the signup email. */
app.get('/confirm/:token', async (req, res) => {
  const sub = await newsletter.confirmSubscriber(store, req.params.token);
  if (!sub) {
    return res.status(400).type('html').send(
      render.newsletterNoticePage({
        heading: 'That link has expired',
        text: 'Confirmation links work for 7 days. Subscribe again and we will send a fresh one.',
        linkHref: '/subscribe',
        linkText: 'Go to the subscribe page',
      })
    );
  }
  res.type('html').send(
    render.newsletterNoticePage({
      heading: 'Subscription confirmed',
      text:
        'Thank you. Your subscription is active. You can set your topics and regions now, or change them any time.',
      linkHref: newsletter.preferencesUrlFor(sub),
      linkText: 'Set your topics and regions',
    })
  );
});

/** Confirmation link for an email-address change. */
app.get('/confirm-email/:token', async (req, res) => {
  const sub = await newsletter.applyEmailChange(store, req.params.token);
  if (!sub) {
    return res.status(400).type('html').send(
      render.newsletterNoticePage({
        heading: 'That link did not work',
        text: 'The change link may have expired, or the address may already be subscribed. Nothing was changed.',
        linkHref: '/preferences',
        linkText: 'Go to your preferences',
      })
    );
  }
  res.type('html').send(
    render.newsletterNoticePage({
      heading: 'Email address updated',
      text: 'Your Ledger emails will now go to ' + sub.email + '.',
      linkHref: newsletter.preferencesUrlFor(sub),
      linkText: 'Review your preferences',
    })
  );
});

app.get('/preferences', (req, res) => {
  res.type('html').send(
    render.preferencesLandingPage({ sent: req.query.sent === '1' })
  );
});

app.post('/preferences/request', async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim();
  if (newsletter.isValidEmail(email)) {
    // The response is the same whether or not the address is on
    // file, so the form cannot be used to probe the subscriber list.
    await newsletter.requestPreferencesLink(store, mailer, email);
  }
  res.redirect('/preferences?sent=1');
});

app.get('/preferences/:token', async (req, res) => {
  const sub = await newsletter.subscriberForPrefsToken(store, req.params.token);
  if (!sub) {
    return res.status(400).type('html').send(
      render.newsletterNoticePage({
        heading: 'That link has expired',
        text: 'Preference links work for 30 days. Enter your email address and we will send a fresh one.',
        linkHref: '/preferences',
        linkText: 'Get a new link',
      })
    );
  }
  res.type('html').send(
    render.preferencesPage({
      sub,
      token: req.params.token,
      saved: req.query.saved === '1',
      error: req.query.error || '',
    })
  );
});

app.post('/preferences/:token', async (req, res) => {
  const sub = await newsletter.subscriberForPrefsToken(store, req.params.token);
  if (!sub) return res.redirect('/preferences');
  const b = req.body || {};
  await newsletter.savePreferences(store, sub, {
    firstName: b.first_name,
    lastName: b.last_name,
    zipCode: b.zip_code,
    dailyBrief: b.daily_brief === 'on',
    topics: asArray(b.topics),
    regions: asArray(b.regions),
    digestFrequency: b.digest_frequency,
    breakingOptIn: b.breaking === 'on',
    paused: b.paused === 'on',
  });
  res.redirect('/preferences/' + encodeURIComponent(req.params.token) + '?saved=1');
});

app.post('/preferences/:token/change-email', async (req, res) => {
  const sub = await newsletter.subscriberForPrefsToken(store, req.params.token);
  if (!sub) return res.redirect('/preferences');
  const result = await newsletter.startEmailChange(
    store,
    mailer,
    sub,
    req.body && req.body.new_email
  );
  const err = result.ok ? 'email-sent' : result.error;
  res.redirect(
    '/preferences/' + encodeURIComponent(req.params.token) + '?error=' + encodeURIComponent(err)
  );
});

app.post('/preferences/:token/unsubscribe', async (req, res) => {
  const sub = await newsletter.subscriberForPrefsToken(store, req.params.token);
  if (!sub) return res.redirect('/preferences');
  await newsletter.unsubscribeSubscriber(store, sub);
  res.type('html').send(
    render.newsletterNoticePage({
      heading: 'You have been unsubscribed',
      text: 'All Ledger email to ' + sub.email + ' has stopped. If this was a mistake, you can subscribe again on the subscribe page.',
      linkHref: '/',
      linkText: 'Back to the front page',
    })
  );
});

app.get('/unsubscribe/:token', async (req, res) => {
  const sub = await newsletter.subscriberForUnsubToken(store, req.params.token);
  if (!sub) {
    return res.status(400).type('html').send(
      render.newsletterNoticePage({
        heading: 'That link did not work',
        text: 'The unsubscribe link could not be verified. You can manage everything from the preference center instead.',
        linkHref: '/preferences',
        linkText: 'Go to your preferences',
      })
    );
  }
  res.type('html').send(render.unsubscribeConfirmPage(req.params.token));
});

/** One-click unsubscribe (also the List-Unsubscribe-Post target). */
app.post('/unsubscribe/:token', async (req, res) => {
  const sub = await newsletter.subscriberForUnsubToken(store, req.params.token);
  if (!sub) {
    return res.status(400).type('html').send(
      render.newsletterNoticePage({
        heading: 'That link did not work',
        text: 'The unsubscribe link could not be verified. You can manage everything from the preference center instead.',
        linkHref: '/preferences',
        linkText: 'Go to your preferences',
      })
    );
  }
  await newsletter.unsubscribeSubscriber(store, sub);
  res.type('html').send(
    render.newsletterNoticePage({
      heading: 'You have been unsubscribed',
      text: 'All Ledger email to ' + sub.email + ' has stopped.',
      linkHref: '/',
      linkText: 'Back to the front page',
    })
  );
});

/* --------------------- Newsletter admin --------------------------- */

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

app.use('/admin/newsletter', (req, res, next) => {
  const secret = process.env.NEWSLETTER_ADMIN_SECRET;
  if (!secret) return res.status(404).send('Not found');
  const given = (req.query && req.query.key) || (req.body && req.body.key) || '';
  if (given !== secret) return res.status(403).send('Forbidden');
  next();
});

app.get('/admin/newsletter/export.csv', async (req, res) => {
  const subs = await store.nlListSubscribers();
  const header =
    'email,first_name,last_name,zip_code,status,daily_brief,topics,regions,digest_frequency,breaking,paused,signup_date,source';
  const lines = subs.map((s) =>
    [
      s.email,
      s.firstName,
      s.lastName || '',
      s.zipCode || '',
      s.status,
      s.dailyBrief ? 'yes' : 'no',
      (s.topics || []).join(';'),
      (s.regions || []).join(';'),
      s.digestFrequency,
      s.breakingOptIn ? 'yes' : 'no',
      s.paused ? 'yes' : 'no',
      s.signupDate,
      s.signupSource,
    ]
      .map(csvCell)
      .join(',')
  );
  res
    .type('text/csv')
    .set('Content-Disposition', 'attachment; filename="ledger-subscribers.csv"')
    .send(header + '\n' + lines.join('\n') + '\n');
});

app.get('/admin/newsletter', async (req, res) => {
  const subs = await store.nlListSubscribers();
  const now = Date.now();
  const todayStr = newsletter.denverDateString(new Date());
  const confirmed = subs.filter((s) => s.status === 'confirmed');
  const stats = {
    total: subs.length,
    confirmed: confirmed.length,
    newToday: subs.filter(
      (s) => newsletter.denverDateString(new Date(s.signupDate)) === todayStr
    ).length,
    new7d: subs.filter((s) => now - Date.parse(s.signupDate) < 7 * 24 * 3600 * 1000).length,
    new30d: subs.filter((s) => now - Date.parse(s.signupDate) < 30 * 24 * 3600 * 1000).length,
    unsubscribed: subs.filter((s) => s.status === 'unsubscribed').length,
  };
  const growthMap = new Map();
  for (let i = 29; i >= 0; i--) {
    growthMap.set(
      newsletter.denverDateString(new Date(now - i * 24 * 3600 * 1000)),
      0
    );
  }
  for (const s of subs) {
    const d = newsletter.denverDateString(new Date(s.signupDate));
    if (growthMap.has(d)) growthMap.set(d, growthMap.get(d) + 1);
  }
  const topicCounts = SECTIONS.map((sec) => ({
    slug: sec.slug,
    name: sec.name,
    count: confirmed.filter((s) => (s.topics || []).includes(sec.slug)).length,
  }));
  const regionCounts = REGIONS.map((r) => ({
    slug: r.slug,
    name: r.name,
    count: confirmed.filter((s) => (s.regions || []).includes(r.slug)).length,
  }));
  const freqCounts = { off: 0, daily: 0, weekly: 0 };
  confirmed.forEach((s) => {
    freqCounts[s.digestFrequency] = (freqCounts[s.digestFrequency] || 0) + 1;
  });
  const campaigns = await store.nlListCampaigns(50);
  for (const c of campaigns) {
    c.recipients = await store.nlCountDeliveries(c.id);
  }
  let preview = null;
  const previewId = Number(req.query.preview || 0);
  const previewCampaign = previewId
    ? await store.nlGetCampaign(previewId)
    : campaigns.find((c) => c.type === 'brief' && c.status === 'draft') || null;
  if (previewCampaign) {
    const rendered = await newsletter.renderCampaignEmail(store, previewCampaign, null);
    preview = { campaign: previewCampaign, html: rendered.html };
  }
  const recent = await store.listArticles({ limit: 30 });
  res.type('html').send(
    render.adminNewsletterPage({
      key: process.env.NEWSLETTER_ADMIN_SECRET,
      msg: String(req.query.msg || ''),
      stats,
      growth: [...growthMap.entries()].map(([date, count]) => ({ date, count })),
      topicCounts,
      regionCounts,
      dailyBriefCount: confirmed.filter((s) => s.dailyBrief).length,
      freqCounts,
      breakingCount: confirmed.filter((s) => s.breakingOptIn).length,
      pausedCount: confirmed.filter((s) => s.paused).length,
      campaigns,
      preview,
      breakingCandidates: recent.map((a) => ({
        slug: a.slug,
        headline: a.headline,
        sectionName: sectionName(a.section),
      })),
      outbox: await store.nlListOutbox(50),
      provider: mailer.providerName(),
      sendTime: process.env.NEWSLETTER_SEND_TIME || '06:00',
      autosend: process.env.NEWSLETTER_AUTOSEND === '1',
      testEmail: process.env.NEWSLETTER_TEST_EMAIL || '',
    })
  );
});

app.post('/admin/newsletter/generate', async (req, res) => {
  const dateStr = newsletter.denverDateString(new Date());
  await newsletter.buildBriefDraft(store, dateStr);
  res.redirect(
    '/admin/newsletter?key=' + encodeURIComponent(process.env.NEWSLETTER_ADMIN_SECRET) +
      '&msg=' + encodeURIComponent('Weekday newsletter draft is ready for ' + dateStr + '.')
  );
});

app.post('/admin/newsletter/campaign/:id/send', async (req, res) => {
  const key = encodeURIComponent(process.env.NEWSLETTER_ADMIN_SECRET);
  const campaign = await store.nlGetCampaign(Number(req.params.id));
  if (!campaign) {
    return res.redirect('/admin/newsletter?key=' + key + '&msg=Campaign+not+found.');
  }
  let msg;
  if (campaign.type === 'brief') {
    const result = await newsletter.sendBriefCampaign(store, mailer, campaign);
    const after = await store.nlGetCampaign(campaign.id);
    // Digests follow the brief so the combined-email rule can
    // leave today's brief stories out of brief readers' digests.
    await newsletter.buildAndSendDigests(store, mailer, campaign.sendDate, after);
    msg = result.alreadySent
      ? 'That brief was already sent.'
      : 'Brief sent. Digests built and sent for ' + campaign.sendDate + '.';
  } else if (campaign.type === 'breaking') {
    const result = await newsletter.sendBreakingCampaign(store, mailer, campaign);
    msg = result.alreadySent ? 'That campaign was already sent.' : 'Breaking campaign sent.';
  } else {
    msg = 'Digests send from the brief flow, not on their own.';
  }
  res.redirect('/admin/newsletter?key=' + key + '&msg=' + encodeURIComponent(msg));
});

app.post('/admin/newsletter/campaign/:id/test', async (req, res) => {
  const key = encodeURIComponent(process.env.NEWSLETTER_ADMIN_SECRET);
  const campaign = await store.nlGetCampaign(Number(req.params.id));
  const testEmail = process.env.NEWSLETTER_TEST_EMAIL || '';
  if (!campaign || !testEmail) {
    return res.redirect(
      '/admin/newsletter?key=' + key + '&msg=' +
        encodeURIComponent(
          !campaign ? 'Campaign not found.' : 'Set NEWSLETTER_TEST_EMAIL to send test emails.'
        )
    );
  }
  const rendered = await newsletter.renderCampaignEmail(store, campaign, null);
  await mailer.send(store, {
    to: testEmail,
    subject: '[TEST] ' + campaign.subject,
    html: rendered.html,
    text: rendered.text,
    kind: 'test',
  });
  res.redirect(
    '/admin/newsletter?key=' + key + '&msg=' + encodeURIComponent('Test email sent to ' + testEmail + '.')
  );
});

app.post('/admin/newsletter/campaign/:id/sponsor', async (req, res) => {
  const key = encodeURIComponent(process.env.NEWSLETTER_ADMIN_SECRET);
  const campaign = await store.nlGetCampaign(Number(req.params.id));
  if (campaign && campaign.status === 'draft') {
    const b = req.body || {};
    await store.nlUpdateCampaign(campaign.id, {
      sponsorName: String(b.sponsor_name || '').slice(0, 120),
      sponsorMessage: String(b.sponsor_message || '').slice(0, 400),
      sponsorUrl: String(b.sponsor_url || '').slice(0, 400),
    });
  }
  res.redirect(
    '/admin/newsletter?key=' + key + '&preview=' + req.params.id + '&msg=' +
      encodeURIComponent('Sponsor block saved.')
  );
});

app.post('/admin/newsletter/breaking', async (req, res) => {
  const key = encodeURIComponent(process.env.NEWSLETTER_ADMIN_SECRET);
  const b = req.body || {};
  const articleIds = asArray(b.articles).map(String);
  const subject = String(b.subject || '').trim();
  if (!subject || !articleIds.length) {
    return res.redirect(
      '/admin/newsletter?key=' + key + '&msg=' +
        encodeURIComponent('A breaking campaign needs a subject and at least one story.')
    );
  }
  const campaign = await newsletter.createBreakingCampaign(store, {
    subject,
    articleIds,
  });
  res.redirect(
    '/admin/newsletter?key=' + key + '&preview=' + campaign.id + '&msg=' +
      encodeURIComponent('Breaking draft created. Preview it, then Approve & Send.')
  );
});

/* ------------------------------ SEO ------------------------------- */

app.get('/sitemap.xml', async (req, res) => {
  // Light projection (crash fix, 2026-12-04): the sitemap needs
  // slug, date, headline and image presence/alt/caption only.
  const articles = await store.listArticlesLight({ limit: 5000 });
  const briefPages = await store.listBriefPages();
  const base = render.siteUrl();
  const urls = [
    { loc: base + '/', changefreq: 'hourly', priority: '1.0' },
    ...SECTIONS.filter((s) => s.slug !== 'opinion').map((s) => ({
      loc: base + '/section/' + s.slug,
      changefreq: 'hourly',
      priority: '0.8',
    })),
    ...REGIONS.map((r) => ({
      loc: base + '/local/' + r.slug,
      changefreq: 'hourly',
      priority: '0.7',
    })),
    { loc: base + '/explained', changefreq: 'weekly', priority: '0.8' },
    {
      loc: base + '/politics/federal-lawsuit-tracker',
      changefreq: 'weekly',
      priority: '0.8',
      images: tracker.TRACKER_IMAGES.map((im) => ({
        loc: base + im.src,
        title: im.title,
        caption: im.caption,
      })),
    },
    { loc: base + '/podcast', changefreq: 'daily', priority: '0.6' },
    ...briefPages.map((p) => ({
      loc: base + '/podcast/' + p.date,
      lastmod: p.date,
      changefreq: 'monthly',
      priority: '0.6',
      images:
        p.illustration && p.illustration.src
          ? [
              {
                loc: p.illustration.src.startsWith('http')
                  ? p.illustration.src
                  : base + p.illustration.src,
                title: p.episodeTitle || '',
                caption: p.illustration.caption || p.illustration.alt || '',
              },
            ]
          : [],
    })),
    { loc: base + '/subscribe', changefreq: 'monthly', priority: '0.5' },
    {
      loc: base + '/about',
      changefreq: 'monthly',
      priority: '0.5',
      images: [
        {
          loc: base + '/images/founder-john-seaberry.webp',
          title: 'John Seaberry, Founder & Editor-in-Chief',
          caption:
            'Illustrated portrait of John Seaberry, founder and editor-in-chief of The Centennial Ledger. AI illustration.',
        },
        {
          loc: base + '/images/newsroom-bronco.webp',
          title: 'The Centennial Ledger Newsroom',
          caption:
            'The Ledger Bronco at the news desk, under the paper\'s section boards. AI illustration.',
        },
      ],
    },
    { loc: base + '/editorial-standards', changefreq: 'monthly', priority: '0.5' },
    { loc: base + '/privacy', changefreq: 'yearly', priority: '0.2' },
    { loc: base + '/terms', changefreq: 'yearly', priority: '0.2' },
    ...articles.map((a) => ({
      loc: base + '/article/' + a.slug,
      lastmod: a.publishedAt.slice(0, 10),
      changefreq: 'monthly',
      priority: '0.7',
      images:
        a.image && a.image.url
          ? [
              {
                loc: base + '/img/' + a.slug + '.png',
                title: a.headline || '',
                caption: a.image.caption || a.image.alt || '',
              },
            ]
          : [],
    })),
  ];
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' +
    urls
      .map(
        (u) =>
          '  <url><loc>' + u.loc + '</loc>' +
          (u.lastmod ? '<lastmod>' + u.lastmod + '</lastmod>' : '') +
          '<changefreq>' + u.changefreq + '</changefreq><priority>' + u.priority + '</priority>' +
          (u.images || [])
            .map(
              (im) =>
                '<image:image><image:loc>' + xmlEscape(im.loc) + '</image:loc>' +
                (im.title ? '<image:title>' + xmlEscape(im.title) + '</image:title>' : '') +
                (im.caption ? '<image:caption>' + xmlEscape(im.caption) + '</image:caption>' : '') +
                '</image:image>'
            )
            .join('') +
          '</url>'
      )
      .join('\n') +
    '\n</urlset>';
  res.type('application/xml').send(xml);
});

/** Escape text for safe inclusion in XML output. */
function xmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Google News sitemap: only articles published within the last 48 hours
 * (Google News sitemaps carry recent articles only). Each entry uses the
 * news extension: publication name/language, the article's real stored
 * publication date, and its headline. With nothing recent, this returns a
 * valid empty urlset with the news namespace declared.
 */
app.get('/news-sitemap.xml', async (req, res) => {
  // Light projection (crash fix, 2026-12-04): slug, date, headline only.
  const articles = await store.listArticlesLight({ limit: 5000 });
  const base = render.siteUrl();
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  const recent = articles.filter((a) => {
    const t = new Date(a.publishedAt).getTime();
    return !isNaN(t) && t >= cutoff;
  });
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ' +
    'xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n' +
    recent
      .map(
        (a) =>
          '  <url><loc>' + xmlEscape(base + '/article/' + a.slug) + '</loc>' +
          '<news:news><news:publication>' +
          '<news:name>The Centennial Ledger</news:name>' +
          '<news:language>en</news:language>' +
          '</news:publication>' +
          '<news:publication_date>' + new Date(a.publishedAt).toISOString() + '</news:publication_date>' +
          '<news:title>' + xmlEscape(a.headline) + '</news:title>' +
          '</news:news></url>'
      )
      .join('\n') +
    (recent.length ? '\n' : '') +
    '</urlset>';
  res.type('application/xml').send(xml);
});

/**
 * Article RSS feed (SEO pass, owner order, 2026-11-27): the latest
 * 30 news stories (Opinion and Satire excluded, matching the
 * sitemap), generated from the live store on every request so feed
 * readers, aggregators and news-discovery tools always see the
 * current inventory.
 */
app.get('/rss.xml', async (req, res) => {
  const base = render.siteUrl();
  // Light projection (crash fix, 2026-12-04): headline, dek,
  // section, format and date only.
  const articles = await store.listArticlesLight({ limit: 5000 });
  const xesc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const items = articles
    .filter((a) => a.section !== 'opinion' && !isSatire(a))
    .sort((x, y) => new Date(y.publishedAt) - new Date(x.publishedAt))
    .slice(0, 30);
  const lastBuild = items.length
    ? new Date(items[0].publishedAt).toUTCString()
    : new Date().toUTCString();
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n<channel>\n' +
    '<title>The Centennial Ledger</title>\n' +
    '<link>' + base + '/</link>\n' +
    '<description>Independent Colorado news: politics, business and taxes, energy and environment, education and health, and local news from all 64 counties.</description>\n' +
    '<language>en-us</language>\n' +
    '<lastBuildDate>' + lastBuild + '</lastBuildDate>\n' +
    '<atom:link href="' + base + '/rss.xml" rel="self" type="application/rss+xml"/>\n' +
    items
      .map((a) => {
        const url = base + '/article/' + a.slug;
        return (
          '<item><title>' + xesc(a.headline) + '</title>' +
          '<link>' + url + '</link>' +
          '<guid isPermaLink="true">' + url + '</guid>' +
          '<pubDate>' + new Date(a.publishedAt).toUTCString() + '</pubDate>' +
          (a.dek ? '<description>' + xesc(a.dek) + '</description>' : '') +
          '<category>' + xesc(sectionName(a.section)) + '</category></item>'
        );
      })
      .join('\n') +
    '\n</channel>\n</rss>';
  res.type('application/rss+xml').send(xml);
});

/**
 * llms.txt: a plain-markdown site guide for AI search and answer
 * engines, generated from the live store on every request so it can
 * never go stale (owner order, 2026-11-27). Follows the llms.txt
 * convention: H1 title, a blockquote summary, then H2 sections of
 * link lists with one-line descriptions.
 */
app.get('/llms.txt', async (req, res) => {
  const base = render.siteUrl();
  // Light projection (crash fix, 2026-12-04): headline, dek,
  // section, format and date only.
  const articles = await store.listArticlesLight({ limit: 5000 });
  const briefPages = await store.listBriefPages();
  const clean = (s) => String(s == null ? '' : s).replace(/[\[\]\r\n]+/g, ' ').trim();
  const sectionDesc = {
    politics: 'Colorado state government, the Capitol, elections, courts and litigation involving the state.',
    business: 'Colorado business, taxes, budgets and the cost of government.',
    'energy-environment': 'Oil and gas, utilities, water, public lands and environmental policy.',
    'education-health': 'Colorado schools, higher education, health care and public health.',
    local: 'Community news from across Colorado, organized by region below.',
    opinion: 'Editorials and satire from The Centennial Ledger.',
  };
  const latest = articles
    .filter((a) => a.section !== 'opinion' && !isSatire(a))
    .sort((x, y) => new Date(y.publishedAt) - new Date(x.publishedAt))
    .slice(0, 25);
  const episodes = [...briefPages]
    .sort((x, y) => String(y.date).localeCompare(String(x.date)))
    .slice(0, 10);
  const lines = [];
  lines.push('# The Centennial Ledger');
  lines.push('');
  lines.push('> Independent Colorado news covering the State Capitol and all 64 counties: politics, business and taxes, energy and environment, education and health, and local news across eight regions. The Ledger also publishes How Colorado Works, a plain-language explainer series on how the state actually runs, and Colorado Daily News Brief, a weekday news podcast with a Saturday Colorado history edition. Articles are produced with AI-assisted tools under human editorial review, with sources linked on every story.');
  lines.push('');
  lines.push('## Sections');
  for (const s of SECTIONS) {
    lines.push('- [' + s.name + '](' + base + '/section/' + s.slug + '): ' + (sectionDesc[s.slug] || ''));
  }
  lines.push('');
  lines.push('## Local news by region');
  for (const r of REGIONS) {
    lines.push('- [' + r.name + '](' + base + '/local/' + r.slug + '): Local news from the ' + r.name + ' region of Colorado.');
  }
  lines.push('');
  lines.push('## Key pages');
  lines.push('- [How Colorado Works](' + base + '/explained): Plain-language explainers on TABOR, water rights, property taxes, school funding and the other systems that run Colorado.');
  lines.push('- [Federal Lawsuit Tracker](' + base + '/politics/federal-lawsuit-tracker): The status of major federal lawsuits involving Colorado, tracked case by case.');
  lines.push('- [Colorado Daily News Brief podcast](' + base + '/podcast): The weekday morning news podcast and Saturday Colorado history editions, with a page for every episode.');
  lines.push('- [Subscribe](' + base + '/subscribe): Sign up for The Centennial Ledger email briefing.');
  lines.push('- [About](' + base + '/about): About The Centennial Ledger.');
  lines.push('- [Editorial standards](' + base + '/editorial-standards): How Ledger stories are reported, sourced and corrected.');
  lines.push('');
  lines.push('## Latest stories');
  for (const a of latest) {
    lines.push('- [' + clean(a.headline) + '](' + base + '/article/' + a.slug + ')' + (a.dek ? ': ' + clean(a.dek) : ''));
  }
  lines.push('');
  lines.push('## Recent podcast episodes');
  for (const p of episodes) {
    lines.push('- [' + clean(p.episodeTitle || 'Colorado Daily News Brief') + '](' + base + '/podcast/' + p.date + '): Episode page for ' + p.date + ' with the full story list and sources.');
  }
  lines.push('');
  lines.push('## Optional');
  lines.push('- [Privacy policy](' + base + '/privacy)');
  lines.push('- [Terms of use](' + base + '/terms)');
  lines.push('- [Sitemap](' + base + '/sitemap.xml)');
  lines.push('- [News sitemap](' + base + '/news-sitemap.xml)');
  lines.push('- [Latest stories RSS feed](' + base + '/rss.xml)');
  lines.push('');
  res.type('text/plain').send(lines.join('\n'));
});

/* AdSense seller declaration: names Google as an authorized seller
   of this site's ad inventory under the owner's publisher ID. */
app.get('/ads.txt', (req, res) => {
  res
    .type('text/plain')
    .send('google.com, pub-6645873078235610, DIRECT, f08c47fec0942fa0\n');
});

app.get('/robots.txt', (req, res) => {
  // Owner policy (2026-11-08): the public site is open to readers,
  // search engines, AI search and AI agent crawlers. AI TRAINING
  // crawlers are disallowed by name. Multipurpose crawlers that
  // also power search or answer products (Meta-ExternalAgent,
  // Amazonbot and peers) are NOT listed: their discovery value
  // outweighs the training concern. Disallowing Google-Extended
  // and Applebot-Extended affects only AI training products, not
  // Google Search, AI Overviews, or Apple search results.
  res
    .type('text/plain')
    .send(
      '# The Centennial Ledger: the public site is open to readers, search\n' +
      '# engines, AI search and AI agent crawlers. AI training crawlers are\n' +
      '# not permitted.\n' +
      'User-agent: GPTBot\n' +
      'User-agent: ClaudeBot\n' +
      'User-agent: anthropic-ai\n' +
      'User-agent: CCBot\n' +
      'User-agent: Google-Extended\n' +
      'User-agent: Applebot-Extended\n' +
      'User-agent: cohere-ai\n' +
      'User-agent: Bytespider\n' +
      'Disallow: /\n\n' +
      'User-agent: *\n' +
      'Content-Signal: search=yes, ai-input=yes, ai-train=no\n' +
      'Allow: /\n' +
      'Disallow: /api/\n\n' +
      'Sitemap: ' + render.siteUrl() + '/sitemap.xml\n' +
      'Sitemap: ' + render.siteUrl() + '/news-sitemap.xml\n'
    );
});

function notFound() {
  return render.simplePage(
    'Page not found: Colorado news sections and site search',
    'Page not found',
    'That page is not on the site. Head back to the front page for the latest Colorado stories.',
    '/404',
    'That page is not on this Colorado news site. Head back to the front page, browse the sections or search for the story you wanted. Read the latest Colorado news.'
  );
}

app.use((req, res) => {
  res.status(404).type('html').send(notFound());
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).type('html').send(
    render.simplePage(
      'Something went wrong: Colorado news site error page',
      'Something went wrong',
      'The page could not be loaded. Please try again in a moment.',
      '/error',
      'The page could not be loaded on this Colorado news site. Please try again in a moment, or head to the front page for the latest stories. Read Colorado news today.'
    )
  );
});

/* --------------------- Newsletter scheduler ----------------------- */
/**
 * Once a minute, on weekdays at NEWSLETTER_SEND_TIME (America/Denver,
 * default 06:00), build today's Daily Brief draft if none exists.
 * With NEWSLETTER_AUTOSEND=1 and a live email provider the draft
 * sends at once and the day's digests follow it; otherwise the
 * draft waits for the admin Approve & Send button, which runs the
 * same digest step. Breaking campaigns are never automatic. The
 * tick is cheap: a date comparison, and buildBriefDraft is a no-op
 * once today's campaign exists.
 */
let newsletterSchedulerStarted = false;
function startNewsletterScheduler() {
  if (newsletterSchedulerStarted) return;
  newsletterSchedulerStarted = true;
  setInterval(async () => {
    try {
      const now = new Date();
      const parts = newsletter.denverParts(now);
      if (!['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(parts.weekday)) return;
      const sendTime = process.env.NEWSLETTER_SEND_TIME || '06:00';
      if (parts.hour + ':' + parts.minute < sendTime) return;
      const dateStr = newsletter.denverDateString(now);
      if (await store.nlFindCampaign('brief', dateStr)) return;
      const { campaign } = await newsletter.buildBriefDraft(store, dateStr);
      console.log(
        '[newsletter] Daily Brief draft built for ' + dateStr +
          ' (campaign ' + campaign.id + ')'
      );
      if (process.env.NEWSLETTER_AUTOSEND === '1' && mailer.isLive()) {
        await newsletter.sendBriefCampaign(store, mailer, campaign);
        const after = await store.nlGetCampaign(campaign.id);
        await newsletter.buildAndSendDigests(store, mailer, dateStr, after);
        console.log('[newsletter] Daily Brief sent for ' + dateStr + '; digests followed.');
      }
    } catch (err) {
      console.error('[newsletter] scheduler error:', err && err.message);
    }
  }, 60 * 1000);
}

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  startWeatherUpdates();
  podcastFeed.startPodcastUpdates();
  startNewsletterScheduler();
  app.listen(PORT, () => {
    console.log('The Centennial Ledger listening on port ' + PORT);
  });
}

module.exports = app;
