'use strict';

/** CBZ (zip of images, stored uncompressed) helpers. */

const archiver = require('archiver');

/** Clean a string for use in file/dir names. */
function safeName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
}

/** Pack one chapter's images into an in-memory .cbz (zip, store mode). */
function buildChapterCbz(images) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const archive = archiver('zip', { store: true });
    archive.on('data', (c) => chunks.push(c));
    archive.on('warning', () => {});
    archive.on('error', reject);
    archive.on('finish', () => resolve(Buffer.concat(chunks)));
    for (const img of images) {
      archive.append(img.buffer, { name: img.name });
    }
    archive.finalize();
  });
}

module.exports = { safeName, buildChapterCbz };
