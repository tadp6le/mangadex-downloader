'use strict';

/**
 * MangaDex API client (https://api.mangadex.org - official public JSON API).
 *
 * Verified against the live API (Dec 2026), Norigam af96ad04-08d2-4aff-ba50-6794e06c8404:
 *  - GET /manga/{uuid}?includes[]=cover_art
 *      attributes.title, availableTranslatedLanguages, altTitles
 *  - GET /manga/{uuid}/feed?translatedLanguage[]=en&limit=500&order[chapter]=asc&includeExternalUrl=0
 *      data[]: attributes {volume, chapter, title, translatedLanguage, pages, externalUrl}
 *  - GET /at-home/server/{chapterId}
 *      { baseUrl, chapter: { hash, data: [pages], dataSaver: [pages] } }
 *      full:  {baseUrl}/data/{hash}/{page}        (e.g. PNG 475KB)
 *      saver: {baseUrl}/data-saver/{hash}/{page}  (e.g. JPEG 91KB, same dimensions)
 *  - GET /chapter/{uuid}?includes[]=manga  -> resolve a chapter URL to its manga
 *  - GET /manga?legacyId={numericId}       -> legacy numeric id mapping (may be empty)
 *
 * MangaDex only offers two image variants: full ("data") and compressed
 * ("data-saver", ~80% smaller, same pixel dimensions). So quality: low ->
 * data-saver; medium/high/original -> full data. If a chapter has no
 * data-saver pages, we silently fall back to full.
 */

const API = 'https://api.mangadex.org';

const MD_HEADERS = {
  'User-Agent': 'md-cbz-downloader/1.0 (personal-use tool)',
  'Accept': 'application/json',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** GET a MangaDex API endpoint as JSON, with timeout + simple retries. */
async function apiGet(path, { retries = 3, timeoutMs = 20000 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(API + path, { headers: MD_HEADERS, signal: controller.signal });
      if (res.status === 429) throw new Error('Rate limited by MangaDex (HTTP 429)');
      if (!res.ok) {
        const err = new Error(`MangaDex API returned HTTP ${res.status} for ${path}`);
        err.status = res.status === 404 ? 404 : 502;
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (err.status === 404) throw err; // no point retrying a 404
      await sleep(600 * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * Resolve ANY mangadex.org URL (or bare uuid) to a manga UUID.
 * Accepted (all verified):
 *   https://mangadex.org/title/af96ad04-.../norigam?order=asc
 *   https://mangadex.org/title/af96ad04-...
 *   https://mangadex.org/chapter/{chapter-uuid}          -> resolved via API
 *   https://mangadex.org/title/{legacyNumericId}/...     -> mapped via API (may be gone)
 *   bare uuid string
 */
async function toMangaUuid(raw) {
  const input = String(raw || '').trim();
  const uuidMatch = input.match(UUID_RE);
  if (uuidMatch && input.includes(uuidMatch[0]) && input.includes('/title/')) {
    return uuidMatch[0];
  }
  if (uuidMatch && /^https?:\/\/mangadex\.org\/chapter\//i.test(input)) {
    const d = await apiGet(`/chapter/${uuidMatch[0]}?includes[]=manga`);
    const mangaRel = (d.data.relationships || []).find((r) => r.type === 'manga');
    if (!mangaRel) throw noManga();
    return mangaRel.id;
  }
  if (uuidMatch) return uuidMatch[0]; // bare uuid or uuid in some other URL shape
  const legacy = input.match(/mangadex\.org\/title\/(\d+)/i);
  if (legacy) {
    const d = await apiGet(`/manga?legacyId=${legacy[1]}`);
    if (d.data && d.data.length) return d.data[0].id;
    throw Object.assign(new Error('That legacy numeric ID is no longer mapped on MangaDex. Open the title page and copy its URL (it contains a UUID).'), { status: 400 });
  }
  throw Object.assign(
    new Error('Could not find a manga UUID in that URL. Example: https://mangadex.org/title/af96ad04-08d2-4aff-ba50-6794e06c8404/norigam'),
    { status: 400 }
  );
}

function noManga() {
  return Object.assign(new Error('That chapter is not linked to a MangaDex series.'), { status: 400 });
}

/** Pick the best display title: main title (any language) -> first altTitle. */
function pickTitle(attributes) {
  const t = attributes.title || {};
  const main = Object.values(t).find(Boolean);
  if (main) return main;
  for (const alt of attributes.altTitles || []) {
    if (alt.en) return alt.en;
    const v = Object.values(alt).find(Boolean);
    if (v) return v;
  }
  return 'mangadex-title';
}

/** Manga metadata + available translation languages. */
async function getManga(uuid) {
  const d = await apiGet(`/manga/${uuid}?includes[]=cover_art`);
  const a = d.data.attributes;
  const coverRel = (d.data.relationships || []).find((r) => r.type === 'cover_art');
  let coverUrl = null;
  if (coverRel) {
    const file = coverRel.attributes && coverRel.attributes.fileName;
    coverUrl = `https://uploads.mangadex.org/covers/${d.data.id}/${file}.256.jpg`;
  }
  return {
    uuid: d.data.id,
    title: pickTitle(a),
    languages: a.availableTranslatedLanguages || ['en'],
    coverUrl,
    status: a.status,
  };
}

/**
 * Chapter list for one language, ascending, paginated (limit 500/request).
 * Returns [{id, no, displayNo, chapterNo, title, volume, pages, lang}]
 *  - displayNo: what the user types in the range box. The real chapter number
 *    when present (23.5 works too), otherwise the sequential position.
 */
async function getChapters(uuid, lang, { onProgress, maxChapters = 2000 } = {}) {
  const chapters = [];
  let offset = 0;
  const limit = 500;
  while (offset < maxChapters) {
    const d = await apiGet(
      `/manga/${uuid}/feed?translatedLanguage%5B%5D=${encodeURIComponent(lang)}&limit=${limit}&offset=${offset}&order%5Bchapter%5D=asc&order%5Bvolume%5D=asc&includeExternalUrl=0`
    );
    const batch = d.data || [];
    for (const c of batch) {
      const a = c.attributes;
      if (a.externalUrl) continue; // hosted off-site (publisher chapters)
      chapters.push({
        id: c.id,
        no: chapters.length + 1, // sequential position in the list
        chapterNo: a.chapter !== null && a.chapter !== undefined && a.chapter !== '' ? Number(a.chapter) : null,
        title: (a.title || '').trim(),
        volume: a.volume,
        pages: a.pages || 0,
        lang: a.translatedLanguage,
      });
    }
    if (onProgress) onProgress({ current: Math.min(offset + limit, d.total || offset + batch.length), total: d.total || null });
    offset += batch.length;
    if (batch.length < limit || offset >= (d.total || 0)) break;
    await sleep(250);
  }
  // display numbers: real chapter number when present, else position
  chapters.forEach((c, i) => { c.displayNo = c.chapterNo !== null && !Number.isNaN(c.chapterNo) ? c.chapterNo : i + 1; });
  return chapters;
}

/** Image page lists for one chapter (both quality variants). */
async function getChapterPages(chapterId) {
  const d = await apiGet(`/at-home/server/${chapterId}`);
  const c = d.chapter || {};
  if (!d.baseUrl || !Array.isArray(c.data) || !c.data.length) {
    throw new Error(`MangaDex returned no pages for chapter ${chapterId} (it may have been taken down).`);
  }
  return {
    baseUrl: d.baseUrl,
    hash: c.hash,
    full: c.data,
    saver: Array.isArray(c.dataSaver) && c.dataSaver.length ? c.dataSaver : null,
  };
}

module.exports = { toMangaUuid, getManga, getChapters, getChapterPages, apiGet, MD_HEADERS };
