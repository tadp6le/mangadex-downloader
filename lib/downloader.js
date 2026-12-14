'use strict';

/**
 * Image downloader. MangaDex serves chapter pages through its "at-home"
 * servers in two flavors:
 *   /data/{hash}/<file>        -> original quality (usually PNG, big)
 *   /data-saver/{hash}/<file>  -> low quality, pre-compressed JPG (tiny)
 * quality 'low' uses data-saver and falls back to /data per page if the
 * data-saver copy is missing or broken; 'original' uses /data.
 */

const API = 'https://api.mangadex.org';
const UA = 'mangadex-cbz-scraper/1.0 (single-user chapter downloader; +https://github.com/)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ask MangaDex which at-home server hosts this chapter's pages. */
async function getAtHome(chapterId, { tries = 3 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(`${API}/at-home/server/${chapterId}`, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`at-home API ${res.status}`);
      const json = await res.json();
      const ch = json.chapter || {};
      if (!json.baseUrl || !ch.hash) throw new Error('at-home server returned no image host (chapter may be re-uploading).');
      return { baseUrl: json.baseUrl, hash: ch.hash, data: ch.data || [], dataSaver: ch.dataSaver || [] };
    } catch (err) {
      lastErr = err;
      if (attempt < tries) await sleep(800 * attempt);
    }
  }
  throw lastErr;
}

function pageUrl(baseUrl, hash, file, mode) {
  // mode: 'data' | 'data-saver'
  return `${baseUrl}/${mode}/${hash}/${file}`;
}

/** Download one image with retries; <100 bytes is treated as a failure. */
async function downloadImage(url, { tries = 3 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: 'https://mangadex.org/' },
      });
      if (!res.ok) throw new Error(`image ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 100) throw new Error('image too small / empty');
      const type = res.headers.get('content-type') || '';
      if (type && !type.startsWith('image/')) throw new Error(`unexpected content-type ${type}`);
      return buf;
    } catch (err) {
      lastErr = err;
      if (attempt < tries) await sleep(500 * attempt);
    }
  }
  throw lastErr;
}

function extOf(file) {
  const m = /\.([a-z0-9]+)$/i.exec(file || '');
  return m ? `.${m[1].toLowerCase()}` : '.jpg';
}

/**
 * Download every page of one chapter.
 * @param {string} chapterId      MangaDex chapter UUID
 * @param {object} opts
 *   quality: 'low' (data-saver) | 'original' (data)
 *   onImage: (index, total) => void   progress callback
 * @returns {Array<{name:string, buffer:Buffer}>}
 */
async function downloadChapterImages(chapterId, { quality = 'low', imageDelayMs = 100, onImage } = {}) {
  const home = await getAtHome(chapterId);
  const preferSaver = quality === 'low';

  let files = preferSaver ? home.dataSaver : home.data;
  let mode = preferSaver ? 'data-saver' : 'data';
  if (!files.length) {
    files = preferSaver ? home.data : home.dataSaver; // fall back to the other flavor
    mode = preferSaver ? 'data' : 'data-saver';
  }
  if (!files.length) throw new Error('Chapter has no page images on the at-home server.');

  const out = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    let buf = null;
    try {
      buf = await downloadImage(pageUrl(home.baseUrl, home.hash, file, mode));
    } catch (err) {
      // per-page fallback to the other quality flavor before giving up
      const altMode = mode === 'data' ? 'data-saver' : 'data';
      const altList = altMode === 'data' ? home.data : home.dataSaver;
      const altFile = altMode === 'data' ? altList[i] : altList[i];
      if (altFile) buf = await downloadImage(pageUrl(home.baseUrl, home.hash, altFile, altMode));
    }
    if (!buf) throw new Error(`Failed to download page ${i + 1} of chapter.`);
    out.push({ name: `p${String(i + 1).padStart(4, '0')}${extOf(file)}`, buffer: buf });
    if (onImage) onImage(i + 1, files.length);
    if (i < files.length - 1 && imageDelayMs) await sleep(imageDelayMs);
  }
  return out;
}

module.exports = { getAtHome, downloadImage, downloadChapterImages };
