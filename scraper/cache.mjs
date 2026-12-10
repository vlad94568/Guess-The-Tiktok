// Disk cache for scrape results.
//
// Keyed `handle:mode:poolSize:historyDepth`, 24h TTL. The point is that re-running a game (or a host
// reloading the page mid-lobby) does not re-scrape TikTok — every avoided scrape
// is ~10s of browser work and one less request TikTok can rate-limit us for.
//
// Only SUCCESSFUL scrapes are cached. Failures (likes_private, no_videos, ...) are
// deliberately not persisted: they are usually a property of the account's current
// settings, and caching them for 24h would mean a user who flips their likes to
// public still gets told "private" for the rest of the day. Failures are cheap to
// re-derive relative to that confusion.

import { mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// WHOSE_TIKTOK_DATA_DIR: the desktop app's per-user data folder (its install folder is read-only).
export const CACHE_DIR = process.env.WHOSE_TIKTOK_DATA_DIR || path.join(HERE, '.cache');
export const TTL_MS = 24 * 60 * 60 * 1000;

/**
 * BUMP THIS whenever a change alters what a scrape *returns* — pool size, sampling,
 * filtering, mode semantics.
 *
 * Without it, changing the limits does nothing for up to 24h: entries written by the old
 * code stay valid and keep being served, so the game looks unchanged and you conclude the
 * edit did not work. That happened for real when the per-source cap went 60 -> 50/100;
 * every live game kept getting 60 because the caches were only a few hours old.
 *
 *   v1: 60 ids per scrape, newest-first
 *   v2: 50 per source, randomly sampled; 'both' = up to 100; likes prefer last 90 days
 *   v3: fetch pool deepened to 1000 before sampling
 *   v4: every mode targets 100; 'both' backfills past the 50/50 split when one source is
 *       short or unavailable; likes recency window dropped (uniform over all history)
 *   v5: 'both' collects reposts FIRST and excludes them from the likes pass, so the two
 *       sources are disjoint at fetch time rather than at merge time. Reposting a video
 *       and liking it is normal, so v4 entries spent the likes budget on ids that were
 *       then discarded — a v5 pool for the same account is larger and its `sources`
 *       breakdown sums to the total.
 *   v6: pool size and history depth are per-room settings rather than constants, and both
 *       are part of the cache KEY — see keyToFile
 *   v7: a player with no reposts no longer gets their own uploads passed off as reposts
 */
export const CACHE_VERSION = 7;

/**
 * Filesystem-safe filename for one scrape result.
 *
 * The key includes the POOL SIZE and HISTORY DEPTH, not just handle+mode. Those are room
 * settings now, and two rooms can ask for the same account with different ones — keying on
 * handle:mode alone would serve a 25-video entry to a host who asked for 200, or an entry
 * scraped 100 deep to one who asked for 1000. The result would look like the setting simply
 * did nothing, which is the hardest kind of bug to see.
 *
 * Handles are already validated to [A-Za-z0-9._] upstream and the numbers come from
 * clampScrapeOptions, but sanitise anyway so a bad key can never escape the directory.
 */
function keyToFile(handle, mode, poolSize, historyDepth) {
  const safe = `${handle}:${mode}:p${poolSize}:d${historyDepth}`
    .replace(/[^a-zA-Z0-9._:-]/g, '_')
    .replace(/:/g, '__');
  return path.join(CACHE_DIR, `${safe}.json`);
}

async function ensureDir() {
  if (!existsSync(CACHE_DIR)) await mkdir(CACHE_DIR, { recursive: true });
}

/**
 * @returns {Promise<{videos: string[], savedAt: number} | null>} null when missing/expired/corrupt.
 */
export async function readCache(handle, mode, { poolSize, historyDepth } = {}) {
  const file = keyToFile(handle, mode, poolSize, historyDepth);
  try {
    const raw = await readFile(file, 'utf8');
    const entry = JSON.parse(raw);
    if (!entry || !Array.isArray(entry.videos) || typeof entry.savedAt !== 'number') return null;
    // Written by an older build that returned a different shape/size — discard.
    if (entry.version !== CACHE_VERSION) {
      await rm(file, { force: true }).catch(() => {});
      return null;
    }
    if (Date.now() - entry.savedAt > TTL_MS) {
      await rm(file, { force: true }).catch(() => {});
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

/**
 * Delete every expired, wrong-version or unreadable entry. Run once at startup.
 *
 * readCache only ever deletes the ONE key it was asked for, so a handle that is never
 * looked up again keeps its entry on disk forever — long past the point where it can
 * still be served. Those files hold a player's TikTok handle and up to 100 of their video
 * ids, so keeping them past the TTL is storing personal data for no benefit at all.
 *
 * Only touches *.json. The persistent browser profile lives in this same directory and
 * must survive: it is what keeps TikTok from challenging every scrape.
 *
 * @returns {Promise<number>} how many files were removed
 */
export async function sweepCache() {
  if (!existsSync(CACHE_DIR)) return 0;

  let removed = 0;
  for (const name of await readdir(CACHE_DIR).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(CACHE_DIR, name);
    try {
      const entry = JSON.parse(await readFile(file, 'utf8'));
      const usable =
        entry?.version === CACHE_VERSION &&
        typeof entry?.savedAt === 'number' &&
        Date.now() - entry.savedAt <= TTL_MS;
      if (usable) continue;
    } catch {
      // Corrupt or unreadable — it could never produce a cache hit either, so bin it.
    }
    await rm(file, { force: true }).catch(() => {});
    removed++;
  }
  return removed;
}

export async function writeCache(handle, mode, videos, sources = null, { poolSize, historyDepth } = {}) {
  await ensureDir();
  const entry = {
    version: CACHE_VERSION,
    handle,
    mode,
    poolSize,
    historyDepth,
    videos,
    sources,
    savedAt: Date.now(),
  };
  await writeFile(
    keyToFile(handle, mode, poolSize, historyDepth),
    JSON.stringify(entry, null, 2),
    'utf8'
  ).catch(() => {});
  return entry;
}

/**
 * Delete EVERY scrape result, expired or not. The desktop app runs this when it quits —
 * the same "game over = data gone" rule STOP - End game.cmd enforces. The browser profile
 * (cookies only, nothing about players) is a directory and is left alone.
 *
 * @returns {Promise<number>} how many files were removed
 */
export async function purgeCache() {
  let removed = 0;
  for (const name of await readdir(CACHE_DIR).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    await rm(path.join(CACHE_DIR, name), { force: true }).catch(() => {});
    removed++;
  }
  return removed;
}
