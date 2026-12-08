'use strict';

/**
 * Chapter image downloader.
 * - quality 'low'  -> data-saver URLs (~80% smaller JPEG, same dimensions)
 * - anything else  -> full "data" URLs
 * - data-saver missing for a chapter -> automatic fallback to full
 * - sequential downloads with a politeness delay + retry/backoff
 */

const { MD_HEADERS } = require('./api');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Download a single image with retries. Returns {buffer, ext}. */
async function downloadImage(url, { retries = 3, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetch(url, { headers: MD_HEADERS, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentType = (res.headers.get('content-type') || '').split(';')[0].toLowerCase();
      if (!contentType.startsWith('image/')) throw new Error('not an image (' + contentType + ')');
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length < 100) throw new Error('suspiciously small response');
      const ext = url.split('?')[0].match(/\.([a-z0-9]{3,4})$/i)[1] || 'jpg';
      return { buffer, ext: contentType === 'image/jpeg' ? 'jpg' : ext };
    } catch (err) {
      lastErr = err;
      await sleep(600 * attempt);
    }
  }
  throw new Error(`Failed to download image ${url}: ${lastErr && lastErr.message}`);
}

/**
 * Download all pages of one chapter.
 * @param {{baseUrl:string, hash:string, full:string[], saver:string[]|null}} pages
 * @param {object} opts {quality, onImage, imageDelayMs}
 */
async function downloadChapterImages(pages, { quality = 'low', onImage, imageDelayMs = 350 } = {}) {
  const useSaver = quality === 'low' && pages.saver;
  const list = useSaver ? pages.saver : pages.full;
  const variant = useSaver ? 'data-saver' : 'data';
  const images = [];
  for (let i = 0; i < list.length; i++) {
    const url = `${pages.baseUrl}/${variant}/${pages.hash}/${list[i]}`;
    const img = await downloadImage(url);
    images.push({ ...img, name: `${String(i + 1).padStart(4, '0')}.${img.ext}` });
    if (onImage) onImage(i + 1, list.length);
    await sleep(imageDelayMs); // politeness: MangaDex throttles image CDNs
  }
  return images;
}

module.exports = { downloadImage, downloadChapterImages };
