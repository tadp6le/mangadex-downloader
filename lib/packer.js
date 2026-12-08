'use strict';

/**
 * Packer: builds one .cbz (a plain zip of images) per chapter into a Buffer,
 * then appends those buffers into a master zip written to disk.
 * Streaming design keeps memory low (one chapter in RAM at a time), which
 * matters on Render's 512MB free tier.
 */

const archiver = require('archiver');

/**
 * Build a single chapter CBZ into memory.
 * @param {Array<{name:string, buffer:Buffer}>} images
 * @returns {Promise<Buffer>}
 */
function buildChapterCbz(images) {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip', { store: true }); // PNG/JPEG are already compressed
    const chunks = [];
    archive.on('data', (c) => chunks.push(c));
    archive.on('warning', (err) => {
      if (err.code !== 'ENOENT') reject(err);
    });
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    for (const img of images) archive.append(img.buffer, { name: img.name });
    archive.finalize();
  });
}

/** Sanitize a string for use inside a filename. */
function safeName(name) {
  return String(name)
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
}

module.exports = { buildChapterCbz, safeName };
