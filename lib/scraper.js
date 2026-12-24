'use strict';

/**
 * MangaDex scraper. Uses the official public JSON API (api.mangadex.org),
 * so there is no fragile HTML parsing here. Accepts ANY mangadex.org title
 * URL (or even a bare UUID) and returns the full chapter list.
 */

const API = 'https://api.mangadex.org';
const UA = 'mangadex-cbz-scraper/1.0 (single-user chapter downloader; +https://github.com/)';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Extract a manga UUID from anything the user pastes. */
function parseTitleUrl(raw) {
  const m = String(raw || '').match(UUID_RE);
  if (!m) {
    const err = new Error(
      'Could not find a MangaDex title UUID in that input. Paste a URL like https://mangadex.org/title/<uuid>/series-name'
    );
    err.status = 400;
    throw err;
  }
  return m[0].toLowerCase();
}

/** Fetch with retries, backoff, and 429 rate-limit handling. */
async function apiFetch(url, { tries = 4 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after') || 2) * 1000;
        await sleep(Math.min(wait, 15000));
        lastErr = new Error('MangaDex API rate limit hit (429).');
        continue;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`MangaDex API ${res.status}: ${body.slice(0, 200) || res.statusText}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < tries) await sleep(600 * attempt);
    }
  }
  throw lastErr;
}

/** Pick the best title string out of MangaDex's localized title maps. */
function pickTitle(map) {
  if (!map || typeof map !== 'object') return '';
  return map.en || Object.values(map)[0] || '';
}

/** GET /manga/{uuid} -> {uuid, title, altTitle, status, coverUrl} */
async function fetchManga(uuid) {
  const json = await apiFetch(`${API}/manga/${uuid}?includes[]=cover_art`);
  const data = json.data;
  const attrs = data.attributes || {};
  let coverUrl = null;
  for (const rel of data.relationships || []) {
    if (rel.type === 'cover_art' && rel.attributes && rel.attributes.fileName) {
      coverUrl = `https://uploads.mangadex.org/covers/${uuid}/${rel.attributes.fileName}.512.jpg`;
      break;
    }
  }
  const altTitle = pickTitle((attrs.altTitles || []).find((t) => t.en) || (attrs.altTitles || [])[0] || null);
  return {
    uuid: data.id,
    title: pickTitle(attrs.title) || altTitle || 'Untitled',
    altTitle,
    status: attrs.status || null,
    coverUrl,
    originalLanguage: attrs.originalLanguage || null,
  };
}

/**
 * GET /manga/{uuid}/feed with pagination (limit 500/page).
 * Returns raw chapter entries (all languages).
 */
async function fetchFeed(uuid, { maxPages = 10 } = {}) {
  const LIMIT = 500;
  const all = [];
  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({
      limit: String(LIMIT),
      offset: String(page * LIMIT),
      'order[chapter]': 'asc',
      'includes[]': 'scanlation_group',
    });
    for (const cr of ['safe', 'suggestive', 'erotica']) params.append('contentRating[]', cr);
    const json = await apiFetch(`${API}/manga/${uuid}/feed?${params}`);
    const batch = json.data || [];
    all.push(...batch);
    const total = Number(json.total || 0);
    if (all.length >= total || batch.length < LIMIT) break;
  }
  return all;
}

function groupOf(chapter) {
  for (const rel of chapter.relationships || []) {
    if (rel.type === 'scanlation_group' && rel.attributes && rel.attributes.name) return rel.attributes.name;
  }
  return '';
}

/**
 * Normalize raw feed entries into episode objects, deduped per
 * (language, chapter number) keeping the most recently uploaded entry
 * (so multiple scanlation groups don't show as duplicate rows).
 */
function buildEpisodes(rawChapters) {
  const best = new Map(); // key `${lang}|${chapterNum ?? 'oneshot'}` -> entry
  for (const ch of rawChapters) {
    const a = ch.attributes || {};
    if (a.externalUrl) continue; // chapters hosted off-site can't be downloaded
    const lang = a.translatedLanguage || '??';
    const key = `${lang}|${a.chapter == null ? 'oneshot' : a.chapter}`;
    const prev = best.get(key);
    const createdAt = a.createdAt || a.publishAt || '';
    if (!prev || createdAt > (prev.createdAt || '')) {
      const num = a.chapter == null ? null : parseFloat(a.chapter);
      best.set(key, {
        id: ch.id,
        chapter: a.chapter, // string, e.g. "46.5", or null for oneshots
        num: Number.isFinite(num) ? num : null,
        title: a.title || null,
        lang,
        group: groupOf(ch),
        pages: Number(a.pages || 0),
        createdAt,
        external: false,
      });
    }
  }

  const byLanguage = {};
  for (const ep of best.values()) {
    (byLanguage[ep.lang] = byLanguage[ep.lang] || []).push(ep);
  }
  const languages = Object.keys(byLanguage)
    .map((code) => ({ code, count: byLanguage[code].length }))
    .sort((x, y) => y.count - x.count || x.code.localeCompare(y.code));

  for (const list of Object.values(byLanguage)) {
    list.sort((x, y) => {
      if (x.num == null && y.num == null) return 0;
      if (x.num == null) return -1;
      if (y.num == null) return 1;
      return x.num - y.num;
    });
  }

  return { languages, byLanguage };
}

/**
 * Main entry: parse any URL -> manga meta + deduped chapter list per language.
 */
async function fetchSeries(rawInput, { maxFeedPages = 10 } = {}) {
  const uuid = parseTitleUrl(rawInput);
  const manga = await fetchManga(uuid);
  const feed = await fetchFeed(uuid, { maxPages: maxFeedPages });
  const { languages, byLanguage } = buildEpisodes(feed);
  if (!languages.length) {
    const err = new Error('This series has no downloadable chapters on MangaDex (all are off-site or empty).');
    err.status = 404;
    throw err;
  }
  return { uuid, ...manga, languages, byLanguage, totalRaw: feed.length };
}

module.exports = { parseTitleUrl, fetchManga, fetchFeed, buildEpisodes, fetchSeries, UUID_RE };
