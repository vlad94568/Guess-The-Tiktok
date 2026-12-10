// TikTok extraction. Everything TikTok-specific lives in this file, and every
// selector / URL / JSON path lives in the SELECTORS + ROUTES blocks at the top.
// When TikTok changes (it will), this is the only place to edit.
//
// ---------------------------------------------------------------------------
// HOW THIS ACTUALLY WORKS  (empirically verified 2026-08-01 against live TikTok)
// ---------------------------------------------------------------------------
// The original build spec said "prefer the hydration JSON blob over DOM scraping"
// for the video list. That is WRONG and was disproven in the spike: the blob's
// `userInfo.itemList` is always `[]` and no other part of the blob carries video
// ids. `SIGI_STATE` no longer exists at all. What is actually true:
//
//   1. Video ids come from XHR JSON endpoints (ROUTES below), not the DOM and not
//      the blob. Both return { itemList: [{id, ...}], cursor, hasMore, statusCode }.
//   2. The blob is still REQUIRED, but for metadata only: secUid (a mandatory query
//      param for both endpoints) and openFavorite (the only reliable "are likes
//      public" signal).
//   3. Those endpoints need ~42 device/app params (aid, msToken, X-Bogus, ...).
//      Synthesising them is a dead end. Instead we let TikTok fire its own request
//      on profile load, capture that query string, and reuse it as a template with
//      secUid/count/cursor overridden. Calls are then issued from *inside* the page
//      via fetch(credentials:'include') so they carry the real cookies.
//   4. Cursor semantics DIFFER between endpoints (reposts = integer offset, likes =
//      millisecond timestamp), so we always echo back the server's `cursor` and
//      never compute the next one ourselves.
//
// DOM scraping is kept only as a last-resort fallback and is genuinely bad: the
// Videos grid returned 0 anchors on every account tested even after 15s of
// scrolling — it never hydrates headless. The repost grid does render, so the
// fallback can rescue reposts mode and nothing else.
//
// The spec's "scroll to lazy-load, cap ~60 videos or 15s" requirement is superseded
// by cursor pagination, which is strictly faster and does not depend on grid markup
// rendering at all. The cap and the time budget are preserved — they are applied to
// the pagination loop instead of to a scroll loop (see LIMITS).

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ===========================================================================
// TIKTOK CONTRACT — LAST VERIFIED: 2026-08-01
// Everything below this line is what breaks when TikTok ships a change.
// ===========================================================================

export const ROUTES = {
  // Origin every API call is issued against.
  ORIGIN: 'https://www.tiktok.com',

  // Profile page. Loading this is what makes TikTok fire the template request.
  profile: (handle) => `https://www.tiktok.com/@${handle}`,

  // VERIFIED 2026-08-01: the only two live item-list endpoints for this use case.
  REPOSTS: '/api/repost/item_list/',
  LIKES: '/api/favorite/item_list/',

  // VERIFIED 2026-08-01: these plausible-looking likes routes are all DEAD —
  // they return {"status_msg":"url doesn't match"}. Kept here so nobody re-tries them.
  DEAD_LIKES_ROUTES: ['/api/user/liked/', '/api/user/favorite/', '/api/liked/item_list/'],

  // Which self-fired requests we are willing to harvest device params from.
  // Preference order matters: repost fires on plain profile load for public accounts.
  // /api/post/item_list/ is an acceptable donor because the device/app params are
  // identical across item_list endpoints — only secUid/count/cursor differ.
  TEMPLATE_DONORS: [/\/api\/repost\/item_list\//, /\/api\/post\/item_list\//, /\/api\/favorite\/item_list\//],
};

export const SELECTORS = {
  // VERIFIED 2026-08-01: hydration blob. SIGI_STATE is gone; this is the replacement.
  HYDRATION_SCRIPT_ID: '__UNIVERSAL_DATA_FOR_REHYDRATION__',
  HYDRATION_SCOPE: '__DEFAULT_SCOPE__',
  HYDRATION_USER_DETAIL_KEY: 'webapp.user-detail',
  // Path within the blob, applied as: blob[SCOPE][USER_DETAIL_KEY].userInfo
  //   .user.secUid          -> required query param for both endpoints
  //   .user.openFavorite    -> boolean, THE likes-are-public signal
  //   .user.privateAccount  -> boolean
  //   .stats.diggCount / .stats.videoCount

  // Last-resort DOM fallback (reposts only — see file header for why it is bad).
  VIDEO_ANCHOR: 'a[href*="/video/"]',
  VIDEO_ID_FROM_HREF: /\/video\/(\d{6,})/,

  // Interstitials that mean TikTok noticed us.
  // VERIFIED 2026-08-01: TikTok PRE-RENDERS empty captcha mount points on a normal,
  // un-challenged profile load, so mere presence in the DOM means nothing — an
  // earlier version of this check used `[id*="captcha"]` and produced false
  // `blocked` results on profiles that scraped perfectly well. The element must be
  // VISIBLE (non-zero box) to count as a real challenge. See isCaptchaVisible().
  CAPTCHA: '#captcha-verify-image, .captcha_verify_container, .captcha-disable-scroll',
};

export const RESPONSE_FIELDS = {
  ITEM_LIST: 'itemList',
  CURSOR: 'cursor',
  HAS_MORE: 'hasMore',
  STATUS_CODE: 'statusCode',
  ITEM_ID: 'id',
  // VERIFIED 2026-08-01: body returned by a dead/renamed route.
  DEAD_ROUTE_MSG: 'url doesn\'t match',
};

// ===========================================================================
// END TIKTOK CONTRACT
// ===========================================================================

const LIMITS = {
  // ---- per-room settings, chosen by the host (see clampScrapeOptions) ----------------
  //
  // DEFAULTS, applied when a /scrape body omits them. They are the values this file used
  // before the settings existed, so an old caller behaves exactly as it always did.
  //
  // poolSize    - final ids kept per PLAYER, chosen at RANDOM from everything fetched.
  //               The target for EVERY mode, not per source: 'both' with private likes
  //               must still return a full pool of reposts, otherwise that player has
  //               half the pool of everyone else and can own fewer rounds.
  // historyDepth- how far back through someone's list to look before sampling. The lists
  //               are newest-first, so this is "their most recent N reposts/likes".
  //
  //               NOT a date window, and it cannot be one: VERIFIED 2026-08-02 a repost
  //               item carries only createTime (when the VIDEO was posted) and the repost
  //               cursor is a plain offset. Filtering by date would filter on how old the
  //               clip is, dropping an ancient video someone reposted yesterday — the
  //               opposite of what "how far back" means here.
  DEFAULT_POOL_SIZE: 100,
  DEFAULT_HISTORY_DEPTH: 1000,
  // Hard bounds. The host UI offers a short menu of values, but a /scrape body is just
  // JSON from the network, so these — not the menu — are what actually constrain it.
  MIN_POOL_SIZE: 5,
  MAX_POOL_SIZE: 500,
  MIN_HISTORY_DEPTH: 30,
  // MAX_PAGES * PAGE_SIZE below. Asking for more than the pager can physically reach
  // would silently do nothing, so the clamp says so instead.
  MAX_HISTORY_DEPTH: 1200,
  // A page is ~30 ids and costs ~0.6s including the polite delay, so 1000 ids is ~34
  // pages ≈ 20s per source. This budget is the real limit on depth: whatever has been
  // collected when it expires is what gets sampled.
  //
  // COUNTED TWICE in 'both', which runs the two sources one after the other. Everything in
  // this block adds up to the worst case for a single player, and docs/js/host.js sizes its
  // client-side abort (SCRAPE_TIMEOUT_MS) off that sum — raise anything here and raise that
  // too, or the host abandons a scrape the server then finishes and caches anyway.
  PAGINATION_BUDGET_MS: 30_000,
  PAGE_SIZE: 30, // what TikTok's own client asks for
  MAX_PAGES: 40, // 40 * 30 = 1200, comfortably above MAX_FETCH
  INTER_PAGE_DELAY_MS: 400,
  // Cap on a single item_list request. Without it one request that never answers hangs the
  // scrape forever, and since scrapes run one at a time, everybody queued behind it too.
  PAGE_FETCH_TIMEOUT_MS: 10_000,
  PROFILE_GOTO_TIMEOUT_MS: 40_000,
  HYDRATION_SETTLE_MS: 5_000, // blob + template request both land well inside this
  TEMPLATE_WAIT_MS: 8_000,
  // 1.5-3s randomised gap between profile loads, per spec.
  MIN_GAP_MS: 1_500,
  MAX_GAP_MS: 3_000,
};

/**
 * Normalise the two per-room settings from an untrusted /scrape body.
 *
 * Anything missing, non-numeric or out of range becomes the default or the nearest bound,
 * so this ALWAYS returns two usable integers and callers never have to check. The host UI
 * only offers a fixed menu, but the body is plain JSON off the network — the menu is a
 * convenience, this is the actual constraint.
 *
 * Returned alongside the values is whether either was adjusted, which the server logs: a
 * silently clamped request looks identical to an honoured one otherwise, and "I asked for
 * 5000 and got 1200" is exactly the kind of thing that wastes an evening.
 */
export function clampScrapeOptions({ poolSize, historyDepth } = {}) {
  const clamp = (raw, def, min, max) => {
    // ABSENT means "use the default", and it has to be caught before Number() gets near it:
    // Number(null), Number('') and Number([]) are all 0, NOT NaN, so a missing field would
    // otherwise read as a request for zero and clamp to the MINIMUM. A room created before
    // these settings existed sends exactly that, and would silently get the shallowest
    // possible scan instead of the behaviour it used to have.
    if (raw === undefined || raw === null || raw === '') return { value: def, adjusted: false };
    // Anything that is not a number or a numeric string is junk, not a value to coerce.
    if (typeof raw !== 'number' && typeof raw !== 'string') return { value: def, adjusted: true };
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n)) return { value: def, adjusted: true };
    return { value: Math.min(Math.max(n, min), max), adjusted: n < min || n > max };
  };

  const pool = clamp(poolSize, LIMITS.DEFAULT_POOL_SIZE, LIMITS.MIN_POOL_SIZE, LIMITS.MAX_POOL_SIZE);
  const depth = clamp(
    historyDepth,
    LIMITS.DEFAULT_HISTORY_DEPTH,
    LIMITS.MIN_HISTORY_DEPTH,
    LIMITS.MAX_HISTORY_DEPTH
  );

  // Looking at fewer videos than we intend to keep is not a meaningful request — the
  // sample would just be "everything we found". Raise the depth to match rather than
  // quietly handing back a pool smaller than the host asked for.
  const historyDepthFinal = Math.max(depth.value, pool.value);

  return {
    poolSize: pool.value,
    historyDepth: historyDepthFinal,
    adjusted: pool.adjusted || depth.adjusted || historyDepthFinal !== depth.value,
  };
}

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Persistent profile lives inside .cache/ so it is covered by the single .gitignore entry.
// The desktop app points WHOSE_TIKTOK_DATA_DIR at its per-user data folder instead, because
// its install folder is read-only (see app/main.mjs).
const DATA_DIR = process.env.WHOSE_TIKTOK_DATA_DIR || path.join(HERE, '.cache');
const USER_DATA_DIR = path.join(DATA_DIR, 'browser-profile');

/** Structured error codes. Never leak a stack trace to the client. */
export const ERRORS = {
  LIKES_PRIVATE: 'likes_private',
  NO_VIDEOS: 'no_videos',
  PROFILE_NOT_FOUND: 'profile_not_found',
  REPOSTS_UNSUPPORTED: 'reposts_unsupported',
  BLOCKED: 'blocked',
  TIMEOUT: 'timeout',
};

/**
 * `code` is what goes over the wire. `reason` is a human note about WHICH branch
 * produced it — logged locally only, never serialised into a response. Several
 * different situations collapse to `blocked`, and without this you cannot tell a
 * captcha from a navigation failure from a 429 when debugging.
 */
class ScrapeError extends Error {
  constructor(code, reason) {
    super(reason ? `${code} (${reason})` : code);
    this.code = code;
    this.reason = reason || code;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomGap = () => LIMITS.MIN_GAP_MS + Math.random() * (LIMITS.MAX_GAP_MS - LIMITS.MIN_GAP_MS);

// ---------------------------------------------------------------------------
// Browser lifecycle — ONE persistent context, cold-started once, reused forever.
// Cookies and the warm profile survive across requests, which measurably reduces
// how often TikTok challenges us.
// ---------------------------------------------------------------------------

let contextPromise = null;
let contextReady = false;

/**
 * Where the browser comes from. Everything below talks to a small Playwright-shaped
 * surface — ctx.newPage()/close()/on('close'), and on a page: on('request'), goto(),
 * evaluate(), waitForTimeout(), close() — so the scraping logic is identical whichever
 * browser drives it.
 *
 *   default  headless Chromium via Playwright (the scraper/ folder, the .cmd launcher, tests)
 *   desktop  Electron's own Chromium (app/electron-browser.mjs), so the installed app needs
 *            no Playwright and no separate ~150 MB browser download
 *
 * Playwright is imported lazily so the desktop build never has to ship it.
 */
let launchContext = async ({ userDataDir, userAgent }) => {
  const { chromium } = await import('playwright');
  return chromium.launchPersistentContext(userDataDir, {
    headless: true,
    userAgent,
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
    args: ['--disable-blink-features=AutomationControlled'],
  });
};

/** Swap the browser backend. Must be called before the first scrape/warmup. */
export function setBrowserLauncher(fn) {
  launchContext = fn;
}

export function browserState() {
  return contextReady ? 'ready' : 'cold';
}

export async function getContext() {
  if (!contextPromise) {
    contextPromise = launchContext({ userDataDir: USER_DATA_DIR, userAgent: USER_AGENT })
      .then((ctx) => {
        contextReady = true;
        ctx.on('close', () => {
          contextReady = false;
          contextPromise = null;
        });
        return ctx;
      })
      .catch((err) => {
        contextPromise = null;
        throw err;
      });
  }
  return contextPromise;
}

export async function warmup() {
  await getContext();
}

export async function closeBrowser() {
  if (!contextPromise) return;
  const ctx = await contextPromise.catch(() => null);
  contextReady = false;
  contextPromise = null;
  if (ctx) await ctx.close().catch(() => {});
}

// Enforced 1.5-3s randomised delay between profile loads (process-wide).
let lastProfileLoadAt = 0;
async function throttleProfileLoad() {
  const wait = lastProfileLoadAt + randomGap() - Date.now();
  if (wait > 0) await sleep(wait);
  lastProfileLoadAt = Date.now();
}

// ---------------------------------------------------------------------------
// Step 1 — load the profile, read the hydration blob, harvest a param template.
// ---------------------------------------------------------------------------

/**
 * True challenge detection. Returns a describing string when a captcha is actually
 * being shown, or null otherwise.
 *
 * Presence in the DOM is NOT sufficient — TikTok ships empty captcha containers on
 * ordinary loads. Only a rendered element with a non-zero box is a real block.
 */
async function isCaptchaVisible(page) {
  return page
    .evaluate((sel) => {
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none') {
          return `${el.tagName.toLowerCase()}#${el.id || ''}.${el.className || ''}`.slice(0, 80);
        }
      }
      return null;
    }, SELECTORS.CAPTCHA)
    .catch(() => null);
}

async function openProfile(ctx, handle) {
  const page = await ctx.newPage();

  // Harvest the query string of TikTok's OWN item_list request. This is the only
  // practical way to get the ~42 device/app params (msToken, X-Bogus, device_id...).
  const donors = new Map();
  page.on('request', (req) => {
    const url = req.url();
    for (const re of ROUTES.TEMPLATE_DONORS) {
      if (re.test(url) && !donors.has(re.source)) {
        const qs = url.split('?')[1];
        if (qs) donors.set(re.source, Object.fromEntries(new URLSearchParams(qs).entries()));
      }
    }
  });

  await throttleProfileLoad();

  let httpStatus = null;
  try {
    const resp = await page.goto(ROUTES.profile(handle), {
      waitUntil: 'domcontentloaded',
      timeout: LIMITS.PROFILE_GOTO_TIMEOUT_MS,
    });
    httpStatus = resp?.status() ?? null;
  } catch (err) {
    await page.close().catch(() => {});
    if (/timeout/i.test(err?.message || '')) throw new ScrapeError(ERRORS.TIMEOUT, 'goto timed out');
    throw new ScrapeError(ERRORS.BLOCKED, `goto failed: ${String(err?.message || err).slice(0, 120)}`);
  }

  if (httpStatus === 404) {
    await page.close().catch(() => {});
    throw new ScrapeError(ERRORS.PROFILE_NOT_FOUND, 'http 404');
  }
  if (httpStatus === 403 || httpStatus === 429) {
    await page.close().catch(() => {});
    throw new ScrapeError(ERRORS.BLOCKED, `http ${httpStatus}`);
  }

  await page.waitForTimeout(LIMITS.HYDRATION_SETTLE_MS);

  const captcha = await isCaptchaVisible(page);
  if (captcha) {
    await page.close().catch(() => {});
    throw new ScrapeError(ERRORS.BLOCKED, `captcha visible: ${captcha}`);
  }

  const info = await page
    .evaluate(
      ({ scriptId, scope, key }) => {
        const el = document.getElementById(scriptId);
        if (!el) return { blob: false };
        let data;
        try {
          data = JSON.parse(el.textContent);
        } catch {
          return { blob: false };
        }
        const ui = data?.[scope]?.[key]?.userInfo;
        if (!ui?.user) return { blob: true, userDetail: false };
        return {
          blob: true,
          userDetail: true,
          secUid: ui.user.secUid,
          openFavorite: ui.user.openFavorite,
          privateAccount: ui.user.privateAccount,
          diggCount: ui.stats?.diggCount,
          videoCount: ui.stats?.videoCount,
        };
      },
      {
        scriptId: SELECTORS.HYDRATION_SCRIPT_ID,
        scope: SELECTORS.HYDRATION_SCOPE,
        key: SELECTORS.HYDRATION_USER_DETAIL_KEY,
      }
    )
    .catch(() => ({ blob: false }));

  // No blob, or a blob with no user-detail scope => the handle does not resolve.
  if (!info.blob || !info.userDetail || !info.secUid) {
    await page.close().catch(() => {});
    throw new ScrapeError(
      ERRORS.PROFILE_NOT_FOUND,
      `hydration blob=${info.blob} userDetail=${info.userDetail} secUid=${Boolean(info.secUid)}`
    );
  }

  // VERIFIED 2026-08-01: a private account exposes nothing at all — only
  // /api/user/list/ fires and no item list is reachable. Documented mapping:
  // privateAccount === true -> profile_not_found (the profile exists but is, for
  // this game's purposes, indistinguishable from absent).
  if (info.privateAccount === true) {
    await page.close().catch(() => {});
    throw new ScrapeError(ERRORS.PROFILE_NOT_FOUND, 'privateAccount=true');
  }

  // Give the donor request a moment longer if it has not fired yet.
  const deadline = Date.now() + LIMITS.TEMPLATE_WAIT_MS;
  while (donors.size === 0 && Date.now() < deadline) await page.waitForTimeout(250);

  let template = null;
  for (const re of ROUTES.TEMPLATE_DONORS) {
    if (donors.has(re.source)) {
      template = donors.get(re.source);
      break;
    }
  }

  return { page, info, template };
}

// ---------------------------------------------------------------------------
// Step 2 — paginate an item_list endpoint from inside the page.
// ---------------------------------------------------------------------------

/**
 * Page an item_list endpoint to the end, or until MAX_FETCH / the time budget stops it.
 *
 * There is deliberately no date filter. Sampling must be uniform over a player's WHOLE
 * liked/reposted history — an earlier version preferred likes from the last 90 days,
 * which meant an account that has been quiet for a year served up the same handful of
 * old videos every game instead of a random draw from all of them.
 *
 * `exclude` is a list of ids already claimed by an earlier source for the SAME player.
 * Filtering here rather than at merge time matters: MAX_FETCH and the time budget count
 * only ids we KEEP, so a player who likes everything they repost keeps paging until it
 * finds genuinely new videos instead of spending the whole budget on ids that are about
 * to be discarded. See collectLikes for why reposts always go first.
 *
 * @returns {Promise<{ids: string[], deadRoute: boolean, pages: object[], skipped: number}>}
 */
async function paginate(page, route, template, secUid, { maxFetch, exclude = [] } = {}) {
  return page.evaluate(
    async ({ origin, route, template, secUid, limits, fields, exclude, maxFetch }) => {
      const ids = [];
      const claimed = new Set(exclude); // ids a previous source already took
      const seen = new Set(exclude); // claimed + everything taken this pass
      const pages = [];
      let cursor = '0';
      let deadRoute = false;
      let skipped = 0; // dropped because a previous source already had them
      const started = Date.now();

      for (let i = 0; i < limits.MAX_PAGES; i++) {
        if (Date.now() - started > limits.PAGINATION_BUDGET_MS) break;

        const qs = new URLSearchParams({
          ...(template || {}),
          secUid,
          count: String(limits.PAGE_SIZE),
          cursor: String(cursor),
        });

        let body = null;
        let raw = '';
        try {
          const res = await fetch(`${origin}${route}?${qs}`, {
            credentials: 'include',
            signal: AbortSignal.timeout(limits.PAGE_FETCH_TIMEOUT_MS),
          });
          raw = await res.text();
          body = JSON.parse(raw);
        } catch {
          // Unparseable body: either the route was renamed or we got an HTML block page.
          if (raw.includes(fields.DEAD_ROUTE_MSG)) deadRoute = true;
          break;
        }

        // A renamed/removed route answers with {"status_msg":"url doesn't match"}.
        if (body && body.status_msg === fields.DEAD_ROUTE_MSG) {
          deadRoute = true;
          break;
        }

        const items = body?.[fields.ITEM_LIST] || [];
        let fresh = 0;
        for (const it of items) {
          const id = it?.[fields.ITEM_ID];
          if (!id) continue;
          if (seen.has(id)) {
            if (claimed.has(id)) skipped++;
            continue;
          }
          seen.add(id);
          ids.push(id);
          fresh++;
        }

        pages.push({
          page: i,
          got: items.length,
          fresh,
          cursor,
          nextCursor: body?.[fields.CURSOR],
          hasMore: body?.[fields.HAS_MORE],
          statusCode: body?.[fields.STATUS_CODE],
        });

        if (ids.length >= maxFetch) break;
        if (!body?.[fields.HAS_MORE] || items.length === 0) break;

        // CRITICAL: echo the server's cursor verbatim. reposts = integer offset,
        // likes = millisecond timestamp. Computing it ourselves breaks likes.
        cursor = String(body[fields.CURSOR]);

        await new Promise((r) => setTimeout(r, limits.INTER_PAGE_DELAY_MS));
      }

      return { ids: ids.slice(0, maxFetch), deadRoute, pages, skipped };
    },
    { origin: ROUTES.ORIGIN, route, template, secUid, limits: LIMITS, fields: RESPONSE_FIELDS, exclude, maxFetch }
  );
}

/**
 * Uniform random subset, order shuffled. Partial Fisher-Yates — unbiased, and it does
 * not walk the whole pool when n is much smaller than it.
 */
function sample(items, n) {
  const pool = items.slice();
  const take = Math.min(n, pool.length);
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(Math.random() * (pool.length - i));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return pool.slice(0, take);
}

/**
 * Last-resort fallback. Only useful for reposts — the Videos/Liked grids never
 * hydrate in headless Chromium (0 anchors after 15s of scrolling on every account
 * tested). Do not add scrolling here expecting it to help; it does not.
 *
 * VERIFIED 2026-12-03: "never" is no longer true. On a fresh browser profile the Videos
 * grid DOES render, and it holds the player's OWN uploads. Those are not reposts, and they
 * show the player's username on screen, so links by the profile's owner are skipped.
 */
async function domFallback(page, handle) {
  return page
    .evaluate(
      ({ sel, reSrc, own }) => {
        const re = new RegExp(reSrc);
        const out = [];
        for (const a of document.querySelectorAll(sel)) {
          const href = a.getAttribute('href') || '';
          if (href.toLowerCase().includes(own)) continue;
          const m = href.match(re);
          if (m && !out.includes(m[1])) out.push(m[1]);
        }
        return out;
      },
      { sel: SELECTORS.VIDEO_ANCHOR, reSrc: SELECTORS.VIDEO_ID_FROM_HREF.source, own: `/@${handle.toLowerCase()}/` }
    )
    .catch(() => []);
}

// ---------------------------------------------------------------------------
// Step 3 — mode handlers.
// ---------------------------------------------------------------------------

/**
 * EVERY repost we can reach, unsampled and UNFILTERED. Sampling is the caller's job,
 * because how many to keep depends on the mode.
 *
 * No date window is applied, and none can be: VERIFIED 2026-08-02 the repost item
 * carries only `createTime` (when the VIDEO was posted) and the cursor is a plain
 * offset. There is no "reposted at" timestamp anywhere in the response, so filtering by
 * recency would actually filter by how old the video is — excluding an old clip someone
 * reposted yesterday, which is the opposite of the intent.
 */
async function collectReposts(page, info, template, maxFetch, handle) {
  if (!template) {
    // Could not harvest device params; try the one grid that does render.
    const dom = await domFallback(page, handle);
    if (dom.length) return dom;
    throw new ScrapeError(ERRORS.REPOSTS_UNSUPPORTED);
  }

  const { ids, deadRoute, pages } = await paginate(page, ROUTES.REPOSTS, template, info.secUid, { maxFetch });

  // The repost route itself is gone / renamed -> the feature is unsupported, which is
  // a different problem from "this user has no reposts".
  if (deadRoute) throw new ScrapeError(ERRORS.REPOSTS_UNSUPPORTED);

  // No readable answer at all (empty body, block page, timeout) is NOT the same as "no
  // reposts". Only a real reply that lists nothing means this account has none.
  if (pages.length === 0) {
    const dom = await domFallback(page, handle);
    if (dom.length) return dom;
    throw new ScrapeError(ERRORS.BLOCKED, 'repost list gave no readable reply');
  }
  return ids;
}

/**
 * EVERY like we can reach, unsampled. Same contract as collectReposts.
 *
 * `exclude` is this player's already-collected repost ids. Reposting a video and liking
 * it is the normal thing to do on TikTok, so the two lists overlap heavily and the raw
 * union is much smaller than reposts+likes suggests. Excluding here (rather than only at
 * merge time) means the budget is spent finding videos this pool does not already have.
 * `stats.overlap` reports how many were dropped, for the operator console.
 */
async function collectLikes(page, info, template, { maxFetch, exclude = [], stats = {} } = {}) {
  // NON-NEGOTIABLE: check openFavorite BEFORE calling the endpoint.
  // VERIFIED 2026-08-01: with private likes the endpoint returns HTTP 200,
  // statusCode 0, hasMore true and an EMPTY itemList — byte-identical to a user
  // who simply has no likes. There is no error to catch downstream, so this flag
  // is the only way to tell "private" from "empty".
  if (info.openFavorite === false) throw new ScrapeError(ERRORS.LIKES_PRIVATE);

  if (!template) throw new ScrapeError(ERRORS.NO_VIDEOS);

  // No recency window. An earlier version paged only as far back as 90 days and fell back
  // to the full history when that came up short, which biased the draw towards whatever
  // the player happened to like lately. VERIFIED 2026-08-02 against @fitness, whose most
  // recent like is from 2023: the window matched exactly one page, so the "random 50"
  // was in fact the same 30 old videos every single game. Drawing from everything is
  // both fairer and one pagination pass cheaper.
  const { ids, skipped, pages } = await paginate(page, ROUTES.LIKES, template, info.secUid, { maxFetch, exclude });
  if (pages.length === 0) throw new ScrapeError(ERRORS.BLOCKED, 'likes list gave no readable reply');
  stats.overlap = skipped;
  return ids;
}

/**
 * Merge two source pools into one final list of at most `max` ids, at random.
 *
 * The `seen` set is defence in depth: in 'both' mode collectLikes already excludes the
 * repost ids, so the pools arrive disjoint. Keep the check anyway — it is what makes this
 * function safe to call with pools from any source, and the cost is nil.
 *
 * Take up to `perSource` from each pool first so neither source can crowd the other out,
 * then top the result up to `max` from whatever ids are left over in EITHER pool. That
 * backfill is the whole point: without it a player whose likes are private stops at
 * `perSource` videos while everyone else gets `max`, and pool size is what decides how
 * many rounds a player can own.
 */
function mergePools(pools, perSource, max) {
  const seen = new Set();
  const out = [];
  const spare = [];

  for (const pool of pools) {
    let taken = 0;
    // sample(pool, pool.length) is a full shuffle, so both the first slice and the
    // leftovers are in random order.
    for (const id of sample(pool, pool.length)) {
      if (taken < perSource && !seen.has(id)) {
        seen.add(id);
        out.push(id);
        taken++;
      } else {
        spare.push(id);
      }
    }
  }

  for (const id of sample(spare, spare.length)) {
    if (out.length >= max) break;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }

  return out.slice(0, max);
}

// ---------------------------------------------------------------------------
// Public entry point.
// ---------------------------------------------------------------------------

/**
 * Resolve a handle + mode into TikTok video ids.
 * Always resolves — never throws — to `{ok:true, videos}` or `{ok:false, error}`.
 *
 * `poolSize` and `historyDepth` are the host's per-room settings. Callers should have run
 * them through clampScrapeOptions already; passing raw or missing values is safe because
 * this runs them through it again rather than trusting the caller.
 *
 * @param {{handle: string, mode: 'likes'|'reposts'|'both', poolSize?: number, historyDepth?: number}} opts
 */
export async function scrape({ handle, mode, poolSize, historyDepth }) {
  const opts = clampScrapeOptions({ poolSize, historyDepth });
  const maxFetch = opts.historyDepth;
  let page = null;
  try {
    const ctx = await getContext();
    const opened = await openProfile(ctx, handle);
    page = opened.page;
    const { info, template } = opened;

    let videos;
    // Per-source breakdown, so 'both' can prove it was actually both. A private-likes
    // account silently yielding reposts-only is otherwise indistinguishable from a
    // working union, which is exactly the confusion this reports away.
    const sources = {};

    // Every mode aims for the SAME poolSize total. A single-source mode takes the whole
    // allowance from that one source rather than half of it.
    if (mode === 'reposts') {
      videos = sample(await collectReposts(page, info, template, maxFetch, handle), opts.poolSize);
      sources.reposts = videos.length;
    } else if (mode === 'likes') {
      videos = sample(await collectLikes(page, info, template, { maxFetch }), opts.poolSize);
      sources.likes = videos.length;
    } else {
      // mode 'both' = an even 50/50 split where possible, then backfilled from whichever
      // source has ids to spare, so the total still reaches poolSize.
      //
      // A failure in ONE half is tolerated as long as
      // the other half yields something — a player with public reposts and private
      // likes (by far the most common combination) should still get a playable round
      // rather than an error. That player now gets a FULL pool out of reposts alone:
      // capping them at half would leave them with fewer videos, and therefore fewer
      // ownable rounds, than everyone else in the room.
      //
      // Run the halves SEQUENTIALLY, not with Promise.all: they share one page and
      // firing both pagination loops at once doubles the instantaneous request rate
      // against TikTok, which is exactly what the delays elsewhere exist to avoid.
      //
      // Order is load-bearing, not incidental. People who repost a video usually like it
      // too, so the same id shows up in both lists. Reposts run FIRST and their ids are
      // handed to the likes pass as an exclusion set, so likes only ever contributes
      // videos the pool does not already have. Without that, the likes half spends its
      // budget on ids that mergePools throws away, and a heavy reposter ends up with a
      // pool well short of poolSize.
      const reposts = await collectReposts(page, info, template, maxFetch, handle).catch((e) => e);
      const repostIds = Array.isArray(reposts) ? reposts : [];
      const likeStats = {};
      const likes = await collectLikes(page, info, template, {
        maxFetch,
        exclude: repostIds,
        stats: likeStats,
      }).catch((e) => e);
      if (likeStats.overlap) {
        console.log(`[scrape]   likes overlapping reposts, skipped: ${likeStats.overlap}`);
      }
      const results = [reposts, likes];
      const ok = results.filter((r) => Array.isArray(r));
      if (ok.length === 0) {
        // Both halves failed. Surface the more informative of the two codes.
        const codes = results.map((r) => r?.code).filter(Boolean);
        throw new ScrapeError(codes.find((c) => c !== ERRORS.NO_VIDEOS) || codes[0] || ERRORS.NO_VIDEOS);
      }

      const repostPool = repostIds;
      const likePool = Array.isArray(likes) ? likes : [];
      // Half the pool from each source before backfilling, so neither can crowd the other
      // out. Derived from the room's setting rather than a constant — a host who asked for
      // 30 videos should get a 15/15 split, not the old fixed 50.
      videos = mergePools([repostPool, likePool], Math.ceil(opts.poolSize / 2), opts.poolSize);

      // Report what each source CONTRIBUTED to the final list, not how much it fetched —
      // the loading screen is there to show that 'both' really was both. These two now
      // sum to videos.length because the pools are disjoint by construction; when likes
      // were collected without the repost exclusion, a video in both lists was counted
      // twice here and the breakdown added up to more than the total shown next to it.
      const kept = new Set(videos);
      sources.reposts = Array.isArray(reposts)
        ? repostPool.filter((id) => kept.has(id)).length
        : reposts?.code || 'failed';
      sources.likes = Array.isArray(likes)
        ? likePool.filter((id) => kept.has(id)).length
        : likes?.code || 'failed';
    }

    if (!videos || videos.length === 0) throw new ScrapeError(ERRORS.NO_VIDEOS);
    return { ok: true, videos, sources };
  } catch (err) {
    if (err instanceof ScrapeError) {
      // Reason is for the operator's console only; the wire gets just the code.
      if (err.reason !== err.code) console.log(`[scrape]   reason: ${err.reason}`);
      return { ok: false, error: err.code };
    }
    const msg = String(err?.message || err);
    if (/timeout/i.test(msg)) return { ok: false, error: ERRORS.TIMEOUT };
    // Log internally, return a code. Never a stack trace over the wire.
    console.error('[scrape] unexpected failure:', msg);
    return { ok: false, error: ERRORS.BLOCKED };
  } finally {
    if (page) await page.close().catch(() => {});
  }
}
